// Only used by the fake native engine in tests; never creates production receipts.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { verificationKinds } from './issue-relay-core.ts';
import { sha256 } from './issue-relay-validation.ts';
import { deliveryRequest } from './issue-relay-session-delivery.ts';

export function testVerification(worktree?: string) {
  const artifacts: any[] = [];
  if (worktree) {
    const directory = path.join(worktree, 'node_modules/.cache/issue-relay-fixture');
    fs.mkdirSync(directory, { recursive: true });
    const exclude = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { cwd: worktree, encoding: 'utf8' }).trim();
    fs.appendFileSync(exclude, '\nnode_modules/\n');
    const report = Object.fromEntries(fs.readdirSync(worktree).filter(file => /\.mjs$/.test(file)).map(file => [file, { branchMap: {}, b: {} }]));
    const file = path.join(directory, 'coverage-final.json'), data = JSON.stringify(report);
    fs.writeFileSync(file, data);
    artifacts.push({ kind: 'coverage', path: file, sha256: sha256(data), scenario: 'Fake engine coverage fixture' });
  }
  return { verification: verificationKinds.map(kind => ({ kind, status: kind === 'integration' || kind === 'e2e' ? 'not-applicable' : 'passed',
    reason: 'Isolated regression fixture; no service or browser interaction', testIndexes: kind === 'integration' || kind === 'e2e' ? [] : [0] })), artifacts };
}

export function taskManifestPath(prompt: string): string | undefined {
  const value = /^读取任务清单 (.+)。$/m.exec(prompt)?.[1];
  return value && JSON.parse(value);
}

export function readTaskManifest(prompt: string) {
  const file = taskManifestPath(prompt);
  return file && JSON.parse(fs.readFileSync(file, 'utf8'));
}

export async function fixtureDaemon(t: TestContext, endpoint: string, onTurn: (turn: {
  cwd: string; threadId: string; resumed: boolean; prompt: string; schema?: object; deliveryTask?: any;
}) => unknown | Promise<unknown>, options: { threadId?: string; archived?: boolean; unarchiveId?: string; resumeError?: string;
  emptyThread?: boolean; driveDelivery?: () => boolean } = {}) {
  const server = http.createServer(), peers = new WebSocketServer({ server });
  const requests: { method: string; params: any }[] = [];
  let archived = options.archived;
  t.after(async () => {
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  peers.on('connection', peer => {
    let cwd = '', resolvedId = options.threadId ?? randomUUID(), resumed = false;
    peer.on('message', raw => {
      const req = JSON.parse(String(raw));
      if (req.id === undefined) return;
      requests.push(req);
      const reply = (body: object) => peer.send(JSON.stringify({ id: req.id, ...body }));
      const emit = (method: string, params: object) => peer.send(JSON.stringify({ method, params: { ...params, threadId: resolvedId } }));
      if (req.method === 'thread/start' || req.method === 'thread/resume') {
        cwd = req.params.cwd;
        resumed = req.method === 'thread/resume';
        if (resumed && !options.threadId) resolvedId = req.params.threadId;
        if (resumed && (archived || options.resumeError)) {
          reply({ error: { code: -32600, message: options.resumeError ?? `session ${req.params.threadId} is archived. Run \`codex unarchive ${req.params.threadId}\` to unarchive it first.` } });
        } else reply({ result: { thread: options.emptyThread ? undefined : { id: resolvedId, cwd } } });
        return;
      }
      if (req.method === 'thread/unarchive') {
        archived = false;
        reply({ result: { thread: { id: options.unarchiveId ?? resolvedId } } });
        return;
      }
      const turnId = randomUUID();
      if (req.method !== 'turn/start') { reply({ result: {} }); return; }
      reply({ result: { turn: { id: turnId } } });
      emit('turn/started', { turn: { id: turnId } });
      void Promise.resolve().then(async () => {
        const turn = { cwd, threadId: resolvedId, resumed, prompt: req.params.input[0].text, schema: req.params.outputSchema };
        const result: any = await onTurn(turn);
        if (!req.params.outputSchema) {
          const task = readTaskManifest(turn.prompt);
          const relative = task?.result?.path;
          if (relative) {
            const file = path.join(cwd, relative);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(result));
          }
          if (task?.delivery && result.status !== 'blocked' && (options.driveDelivery?.() ?? true)) {
            const deliverySocket = task.delivery.args[1];
            let reply = await deliveryRequest(deliverySocket, { action: 'deliver' });
            while (reply.status === 'needs-agent') {
              const response = await onTurn({ ...turn, deliveryTask: reply.task });
              reply = await deliveryRequest(deliverySocket, { action: 'submit', id: reply.id, result: response });
            }
          }
        }
        emit('item/completed', { turnId, item: { type: 'agentMessage', text: req.params.outputSchema ? JSON.stringify(result) : '已完成检查。' } });
        emit('turn/completed', { turn: { id: turnId, status: 'completed' } });
      }).catch(error => {
        t.diagnostic(String(error));
        emit('turn/completed', { turn: { id: turnId, status: 'failed' } });
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  return requests;
}
