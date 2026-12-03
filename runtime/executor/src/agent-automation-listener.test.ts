import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Scheduler } from './agent-automation.ts';
import { listenerSocket, startListenerBridge } from './agent-automation-bridge.ts';
import { localRequest } from './agent-automation-listener.ts';
import { defineIssueCompletionPolicy, selectGiteeEvents } from './agent-automation-rules.ts';
import type { ListenerSnapshot } from './agent-automation-rules.ts';
import { pollConversations } from './issue-relay-conversation.ts';
import { Store } from './issue-relay-core.ts';
import type { Api, Config, Issue } from './issue-relay-core.ts';

test('listener polls, matches a slash command, and applies one authorized scan to existing state', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-bridge-'));
  const config: Config = { repositoryPath: root, stateDirectory: root, upstream: 'owner/repo', fork: 'maintainer/repo',
    upstreamRemote: 'origin', forkRemote: 'fork', baseBranch: 'dev', label: 'ready', intervalSeconds: 60,
    jobTimeoutSeconds: 3600, sharedDaemonSocket: path.join(root, 'codex.sock'), giteeBin: 'unused', commentWakeRules: [{ command: '/resume' }] };
  const store = new Store(config);
  const issue: Issue = { id: 11, number: 'IGITEE', state: 'open', title: 'Fixture', body: 'Do not forward the issue body', html_url: '',
    labels: [{ name: 'ready' }], user: { login: 'reporter' } };
  store.enqueue([issue], config);
  const job = store.state.jobs['11'];
  const threadId = '018cc251-f400-7000-8000-000000000001';
  store.update(job, { status: 'done', threadId });
  const created_at = new Date().toISOString();
  store.state.lastCommentReconcileAt = created_at;
  const comment = { id: 10, body: '/resume details', created_at, user: { login: 'reporter' }, target: { issue: { id: 11, number: 'IGITEE' } } };
  const calls: string[] = [];
  const api: Api = async <T>(endpoint: string, method?: string) => {
    assert.ok(!method || method === 'GET');
    calls.push(endpoint);
    if (endpoint.includes('/issues/comments?')) return [comment, { ...comment, id: 12, body: '/resume untrusted', user: { login: 'outsider' } },
      { ...comment, id: 13, body: 'regular comment' }] as T;
    if (endpoint.includes('/issues?')) return [issue, { ...issue, id: 14, number: 'ICLOSED', state: 'closed' }] as T;
    throw new Error(`Unexpected API ${endpoint}`);
  };
  const scheduler = new Scheduler(config, store, api, async () => assert.fail('The test does not execute jobs'), {
    poll: observed => pollConversations(config, store, api, observed?.batch.now, undefined, observed),
  });
  let paused = true, applications = 0;
  const server = await startListenerBridge(config, store, api, () => paused, async observation => {
    applications++;
    await scheduler.poll(observation);
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const socket = listenerSocket(config), signal = new AbortController().signal;
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
  await assert.rejects(localRequest(socket, '/snapshot', signal), /503/);
  assert.deepEqual(calls, []);
  paused = false;
  await assert.rejects(localRequest(socket, '/repos/owner/repo', signal), /404/);
  const [snapshot, duplicate] = await Promise.all([localRequest<ListenerSnapshot>(socket, '/snapshot', signal), localRequest<ListenerSnapshot>(socket, '/snapshot', signal)]);
  assert.equal(snapshot.id, duplicate.id);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /Do not forward/);
  const selected = selectGiteeEvents(snapshot);
  assert.deepEqual(selected, { id: snapshot.id, issues: [11], comments: [10, 12] });
  const policy = defineIssueCompletionPolicy('mark-completed')!;
  const selection = { ...selected, issueCompletionPolicy: policy };
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selected, issueCompletionPolicy: undefined! }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, issueCompletionPolicy: { ...policy, version: 'forged' } }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, id: undefined! }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, issues: undefined! }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, comments: [0] }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, id: 'stale-snapshot' }), /409/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, comments: [10] }), /400/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, issues: [14] }), /400/);
  config.label = 'new-ready';
  await assert.rejects(localRequest(socket, '/commit', signal, selection), /409/);
  const refreshed = await localRequest<ListenerSnapshot>(socket, '/snapshot', signal);
  assert.notEqual(refreshed.id, snapshot.id);
  assert.equal(refreshed.label, 'new-ready');
  config.label = 'ready';
  const current = await localRequest<ListenerSnapshot>(socket, '/snapshot', signal);
  Object.assign(selection, selectGiteeEvents(current));
  assert.equal(applications, 0);
  assert.deepEqual(await localRequest(socket, '/commit', signal, selection), { id: current.id });
  assert.deepEqual(await localRequest(socket, '/commit', signal, selection), { id: current.id });
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, issueCompletionPolicy: defineIssueCompletionPolicy('leave-open')! }), /409/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, issues: [14] }), /409/);
  await assert.rejects(localRequest(socket, '/commit', signal, { ...selection, comments: [12, 13] }), /409/);
  assert.equal(applications, 1);
  assert.equal(job.threadId, threadId);
  assert.deepEqual(job.messages?.map(item => [item.id, item.status]), [[10, 'pending']]);
  assert.equal(store.state.lastPollSource, 'kubernetes');
  assert.deepEqual(new Store(config).state.kubernetesIssueCompletionPolicy, policy);
  await assert.rejects(localRequest(socket, '/snapshot', signal), /429/);
  assert.equal(calls.length, 6);
});
