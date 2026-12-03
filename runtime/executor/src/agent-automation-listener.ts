import http from 'node:http';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defineIssueCompletionPolicy, selectGiteeEvents } from './agent-automation-rules.ts';
import type { ListenerCommit, ListenerSnapshot } from './agent-automation-rules.ts';

export function localRequest<T>(socketPath: string, route: string, signal: AbortSignal, selection?: ListenerCommit): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = selection && JSON.stringify(selection);
    const request = http.request({ socketPath, path: route, method: body ? 'POST' : 'GET', signal,
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : undefined }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Host listener bridge returned ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function main() {
  const rule = JSON.parse(readFileSync(new URL('./issue-relay-issue-completion-policy.json', import.meta.url), 'utf8'));
  const issueCompletionPolicy = defineIssueCompletionPolicy(rule?.onVerifiedDelivery);
  if (!issueCompletionPolicy) throw new Error('Invalid IssueRelay Issue completion policy');
  const controller = new AbortController();
  const { signal } = controller;
  process.on('SIGTERM', () => controller.abort());
  process.on('SIGINT', () => controller.abort());
  const socketPath = process.env.ISSUE_RELAY_SOCKET ?? '/bridge/listener.sock';
  let interval = 60_000, failures = 0;
  while (!signal.aborted) {
    try {
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
      const settings = await localRequest<{ intervalSeconds: number }>(socketPath, '/health', attempt);
      interval = settings.intervalSeconds * 1000;
      const snapshot = await localRequest<ListenerSnapshot>(socketPath, '/snapshot', attempt);
      const selected = selectGiteeEvents(snapshot);
      await localRequest(socketPath, '/commit', attempt, { ...selected, issueCompletionPolicy });
      writeFileSync('/tmp/last-success', String(Date.now() + interval * 3));
      console.log(`Issue scan accepted ${snapshot.id} issues=${selected.issues.length} comments=${selected.comments.length} completionPolicy=${issueCompletionPolicy.version}`);
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      failures++;
      console.error(`Issue scan failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try { await setTimeout(Math.max(interval, failures ? Math.min(60_000 * 2 ** (failures - 1), 300_000) : 0), undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}

if (process.argv[1] && realpathSync(process.argv[1], { encoding: 'utf8' }) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(String(error)); process.exitCode = 1; });
}
