import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readIssueCompletionPolicy, selectGiteeEvents } from './agent-automation-rules.ts';
import type { IssueCompletionPolicy, ListenerCommit, ListenerSnapshot } from './agent-automation-rules.ts';
import type { Api, Config, Issue, Store } from './issue-relay-core.ts';
import { readIssueCandidates } from './issue-relay-core.ts';
import { readCommentObservation } from './issue-relay-conversation.ts';
import type { CommentObservation } from './issue-relay-conversation.ts';

const MAX_PAYLOAD = 8 * 1024 * 1024;
const SNAPSHOT_LIFETIME = 5 * 60_000;

export type AcceptedObservation = {
  issues: Issue[]; batch: CommentObservation; selected: ReadonlySet<number>; issueCompletionPolicy: IssueCompletionPolicy;
};
type Observation = { snapshot: ListenerSnapshot; issues: Issue[]; batch: CommentObservation; expires: number; settings: Config };

export function listenerSocket(config: Config) { return path.join(config.stateDirectory, 'listener', 'listener.sock'); }

async function readSelection(request: IncomingMessage): Promise<ListenerCommit | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_PAYLOAD) return;
    chunks.push(chunk);
  }
  let data: Partial<ListenerCommit> | null;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return; }
  if (!data || typeof data.id !== 'string' || !Array.isArray(data.issues) || !Array.isArray(data.comments)
    || ![...data.issues, ...data.comments].every(id => Number.isSafeInteger(id) && id > 0)) return;
  const issueCompletionPolicy = readIssueCompletionPolicy(data.issueCompletionPolicy);
  if (!issueCompletionPolicy) return;
  return { id: data.id, issues: data.issues, comments: data.comments, issueCompletionPolicy };
}

function sameIds(ids: number[], expected: number[]) {
  const actual = new Set(ids);
  return ids.length === expected.length && expected.every(id => actual.has(id));
}

export async function startListenerBridge(config: Config, store: Store, api: Api,
  paused: () => boolean, apply: (observation: AcceptedObservation) => Promise<void>) {
  let observation: Observation | undefined, preparing: Promise<Observation> | undefined;
  let committing: Promise<void> | undefined, lastCommitted: ListenerCommit | undefined;
  const socket = listenerSocket(config);
  const directory = path.dirname(socket);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) {
    throw new Error('Expected a private listener directory owned by the execution user');
  }
  const existing = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSocket()) throw new Error('Listener socket path is occupied');
    fs.unlinkSync(socket);
  }

  async function prepare(): Promise<Observation> {
    const settings = { ...config };
    const now = Date.now();
    const issues = await readIssueCandidates(api, settings);
    const batch = await readCommentObservation(settings, store, api, now, issues);
    const tracked = new Set([...Object.values(store.state.jobs), ...issues].map(issue => issue.id));
    const snapshot = { id: randomUUID(), label: settings.label, commentWakeRules: settings.commentWakeRules,
      issues: issues.map(({ id, number, state, labels }) => ({ id, number, state, labels })),
      comments: batch.comments.filter(comment => comment.target?.issue && tracked.has(comment.target.issue.id)
        && Date.parse(comment.updated_at ?? comment.created_at) >= Date.parse(batch.watchStart)
        && Number.isSafeInteger(comment.id) && comment.id > 0 && typeof comment.body === 'string').map(({ id, body }) => ({ id, body })) };
    return { snapshot, issues, batch, settings, expires: Date.now() + SNAPSHOT_LIFETIME };
  }

  const current = (observation: Observation) => Date.now() < observation.expires
    && observation.settings.label === config.label
    && observation.settings.commentWakeRules === config.commentWakeRules
    && observation.settings.trustedReplyUsers === config.trustedReplyUsers
    && observation.settings.commentWatchSince === config.commentWatchSince;

  const server = http.createServer(async (request, response) => {
    const reply = (status: number, data: object = {}) => {
      if (response.destroyed) return;
      const json = JSON.stringify(data);
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(json);
    };
    try {
      if (request.method === 'GET' && request.url === '/health') return reply(200, { intervalSeconds: config.intervalSeconds });
      if (paused()) return reply(503);
      if (request.method === 'GET' && request.url === '/snapshot') {
        if (committing) return reply(409);
        if (!observation || !current(observation)) {
          if (lastCommitted && Date.now() - Date.parse(store.state.lastPollAt ?? '') < config.intervalSeconds * 1000 - 1000) return reply(429);
          preparing ??= prepare().finally(() => { preparing = undefined; });
          observation = await preparing;
        }
        if (paused()) return reply(503);
        if (!current(observation)) return reply(409);
        if (Buffer.byteLength(JSON.stringify(observation.snapshot)) > MAX_PAYLOAD) return reply(413);
        return reply(200, observation.snapshot);
      }
      if (request.method === 'POST' && request.url === '/commit') {
        const selection = await readSelection(request);
        if (!selection) return reply(400);
        if (lastCommitted && selection.id === lastCommitted.id) {
          return lastCommitted.issueCompletionPolicy.version === selection.issueCompletionPolicy.version
            && sameIds(selection.issues, lastCommitted.issues) && sameIds(selection.comments, lastCommitted.comments)
            ? reply(200, { id: selection.id }) : reply(409);
        }
        if (paused()) return reply(503);
        if (committing || !observation || !current(observation) || selection.id !== observation.snapshot.id) return reply(409);
        const expected = selectGiteeEvents(observation.snapshot);
        if (!sameIds(selection.issues, expected.issues) || !sameIds(selection.comments, expected.comments)) return reply(400);
        const issues = new Set(selection.issues);
        const accepted: AcceptedObservation = { issues: observation.issues.filter(issue => issues.has(issue.id)), batch: observation.batch,
          selected: new Set(selection.comments), issueCompletionPolicy: selection.issueCompletionPolicy };
        committing = apply(accepted);
        try {
          await committing;
          lastCommitted = selection;
          observation = undefined;
        } finally { committing = undefined; }
        return reply(200, { id: selection.id });
      }
      return reply(404);
    } catch (error) {
      console.error(`Listener bridge failed: ${error instanceof Error ? error.message : String(error)}`);
      return reply(502);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      try { fs.chmodSync(socket, 0o600); resolve(); }
      catch (error) { server.close(); reject(error); }
    });
  });
  return server;
}
