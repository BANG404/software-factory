import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { createApi, IssueInterrupt, messageKey, run, Store } from './issue-relay-core.ts';
import { prepareInterruptedResume } from './issue-relay-interruption.ts';
import { fixtureDaemon } from './issue-relay-test-fixtures.ts';
import { nativeSessionWorkspace, runNative } from './issue-relay-native.ts';
import { pollConversations, scheduleMessages } from './issue-relay-conversation.ts';
import { Scheduler } from './agent-automation.ts';
import type { Api, Config, Job } from './issue-relay-core.ts';

const THREAD = '018cc251-f400-7000-8000-000000000003';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-interrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'source'), worktree = path.join(root, 'native'); fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repo, 'init', '-b', 'dev'); git(repo, 'config', 'user.name', 'Interrupt fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'baseline\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'baseline');
  git(root, 'init', '--bare', path.join(root, 'fork.git')); git(repo, 'remote', 'add', 'contributor', path.join(root, 'fork.git'));
  git(repo, 'worktree', 'add', '--detach', worktree, 'HEAD');
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: repo, stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200,
    sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fixture-gitee', maxConcurrentJobs: 2 };
  const store = new Store(config);
  const job: Job = { id: 1, number: 'IINT1', status: 'running', phase: 'agent', attempts: 1, updatedAt: '', branch: 'codex/issue-relay-iint1',
    worktree, threadId: THREAD, baseSha: git(repo, 'rev-parse', 'HEAD'), reporter: 'reporter' };
  store.state.jobs['1'] = job; store.save();
  const mention = (id = 20, body = `@example-bot latest-${id}`) => {
    const message = { id, body, author: 'reporter', status: 'pending' as const, observedAt: new Date(Date.now() + id * 1000).toISOString() };
    job.messages ??= []; job.messages.push(message);
    job.interruption = { messageKey: messageKey(message), requestedAt: new Date().toISOString(), phase: job.phase, attempt: job.attempts };
    store.save(); return message;
  };
  return { root, repo, worktree, config, store, job, git, mention,
    prepare: () => prepareInterruptedResume(config, store, job, run, new AbortController().signal) };
}

test('interruption preserves dirty files and the original thread, invalidates stale results, and keeps only the latest mention', async t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.worktree, 'code.txt'), 'partial fix\n');
  f.job.result = { status: 'answered', title: '', body: 'stale answer', reason: '', worktreePath: f.worktree, tests: [] };
  f.mention(20); f.mention(21); await f.prepare();
  assert.equal(fs.readFileSync(path.join(f.worktree, 'code.txt'), 'utf8'), 'partial fix\n');
  assert.equal(f.job.threadId, THREAD); assert.equal(f.job.status, 'queued'); assert.equal(f.job.result, undefined);
  assert.equal(f.job.messages![0].status, 'superseded'); assert.equal(f.job.messages![1].status, 'pending'); assert.equal(f.job.interruption, undefined);
});

test('a commit completed before receipt persistence is recovered from its exact parent and tree intent', async t => {
  const f = fixture(t); f.git(f.worktree, 'switch', '-c', f.job.branch);
  fs.writeFileSync(path.join(f.worktree, 'code.txt'), 'committed fix\n'); f.git(f.worktree, 'add', '.');
  f.job.commitIntent = { parent: f.job.baseSha!, tree: f.git(f.worktree, 'write-tree') };
  const started = deferred(), ready = path.join(f.root, 'commit-started'), controller = new AbortController();
  const watcher = fs.watch(f.root, (_event, name) => { if (name?.toString() === 'commit-started') started.resolve(); }); t.after(() => watcher.close());
  const hook = f.git(f.repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit');
  fs.writeFileSync(hook, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(ready)},'1');setTimeout(()=>process.exit(0),150);\n`, { mode: 0o700 });
  const committing = run('git', ['commit', '-m', 'fix: interrupted after commit'], { cwd: f.worktree, signal: controller.signal });
  await started.promise; controller.abort(new IssueInterrupt()); await committing;
  const commit = f.git(f.worktree, 'rev-parse', 'HEAD');
  f.mention(); await f.prepare();
  assert.equal(f.job.previousCommit, commit); assert.equal(f.job.agentBaseSha, commit); assert.equal(f.job.commit, undefined);
  assert.equal(f.job.commitIntent, undefined); assert.equal(f.job.status, 'queued');
});

test('unowned local or remote history changes cannot be adopted during interruption recovery', async t => {
  const f = fixture(t); f.git(f.worktree, 'switch', '-c', f.job.branch); f.git(f.worktree, 'commit', '--allow-empty', '-m', 'unowned'); f.mention();
  await assert.rejects(f.prepare(), /without a matching commit receipt/); assert.ok(f.job.interruption);
  const second = fixture(t); second.git(second.worktree, 'switch', '-c', second.job.branch);
  second.git(second.worktree, 'commit', '--allow-empty', '-m', 'owned'); second.job.commit = second.git(second.worktree, 'rev-parse', 'HEAD');
  second.git(second.repo, 'commit', '--allow-empty', '-m', 'unowned remote');
  second.git(second.repo, 'push', 'contributor', `HEAD:refs/heads/${second.job.branch}`); second.mention();
  await assert.rejects(second.prepare(), /unowned change/);
});

test('restored interruption state cannot use the primary checkout or another Issue worktree', async t => {
  const f = fixture(t); f.mention(); f.job.worktree = f.repo;
  await assert.rejects(f.prepare(), /ownership does not match/);
  const second = fixture(t); second.mention(); second.store.state.jobs['2'] = { ...second.job, id: 2, number: 'IINT2' };
  await assert.rejects(second.prepare(), /ownership does not match/);
});

test('an older published head remains the push expectation when a newer owned local commit is preserved', async t => {
  const f = fixture(t); f.git(f.worktree, 'switch', '-c', f.job.branch); f.git(f.worktree, 'commit', '--allow-empty', '-m', 'owned published');
  const old = f.git(f.worktree, 'rev-parse', 'HEAD'); f.git(f.worktree, 'push', 'contributor', `HEAD:refs/heads/${f.job.branch}`); f.job.commit = old;
  fs.writeFileSync(path.join(f.worktree, 'code.txt'), 'newer local fix'); f.git(f.worktree, 'add', '.');
  f.job.commitIntent = { parent: old, tree: f.git(f.worktree, 'write-tree') }; f.git(f.worktree, 'commit', '-m', 'owned local');
  const current = f.git(f.worktree, 'rev-parse', 'HEAD'); f.mention(); await f.prepare();
  assert.equal(f.job.previousCommit, current); assert.equal(f.job.remoteBaseSha, old); assert.equal(f.job.agentBaseSha, current);
});

test('restart recovers a first native thread/worktree receipt and reconciles input using the interrupted attempt log', async t => {
  const f = fixture(t), codexHome = path.join(f.root, 'codex-home'), previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome; t.after(() => { if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; });
  const date = new Date(Number.parseInt(THREAD.replaceAll('-', '').slice(0, 12), 16)).toISOString().slice(0, 10).replaceAll('-', path.sep);
  const directory = path.join(codexHome, 'sessions', date); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `rollout-fixture-${THREAD}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: f.repo } })
    + '\n' + JSON.stringify({ type: 'turn_context', payload: { cwd: f.worktree } }) + '\n' + '{"type":"response_item","incomplete":');
  assert.equal(nativeSessionWorkspace(THREAD), f.worktree);
  const archive = path.join(codexHome, 'archived_sessions'); fs.mkdirSync(archive);
  const rollout = `rollout-fixture-${THREAD}.jsonl`;
  fs.renameSync(path.join(directory, rollout), path.join(archive, rollout));
  assert.equal(nativeSessionWorkspace(THREAD), f.worktree);
  const logDirectory = path.join(f.config.stateDirectory, 'jobs', 'iint1'); fs.mkdirSync(logDirectory, { recursive: true });
  fs.writeFileSync(path.join(logDirectory, 'codex-1.jsonl'), `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n${JSON.stringify({ type: 'turn.started' })}\n`);
  f.job.messages = [{ id: 10, author: 'reporter', body: '@example-bot old accepted input', status: 'sending' }]; f.mention(20);
  f.job.worktreesBefore = [f.repo]; f.job.worktree = ''; f.job.threadId = undefined; f.job.attempts = 2;
  await f.prepare();
  assert.equal(f.job.worktree, f.worktree); assert.equal(f.job.threadId, THREAD); assert.equal(f.job.messages![0].status, 'delivered');
  assert.equal(f.job.messages![1].status, 'pending'); assert.equal(f.job.status, 'queued');
});

test('withdrawing the interrupting mention stops automatic resume while retaining the worktree', async t => {
  const f = fixture(t); const message = f.mention(); message.body = '暂不继续'; await f.prepare();
  assert.equal(f.job.status, 'attention'); assert.equal(f.job.phase, 'awaiting-explicit-mention'); assert.equal(f.job.messages![0].status, 'superseded');
});

test('new mentions abort only their Issue, wait for cleanup rather than completion, and resume once with a fixed update notification', { timeout: 10_000 }, async t => {
  const f = fixture(t), started = deferred(), cleaned = deferred(), unrelated = deferred(), resumed = deferred();
  f.job.status = 'queued';
  f.store.state.jobs['2'] = { ...f.job, id: 2, number: 'IINT2', worktree: '', threadId: undefined };
  f.store.state.jobs['3'] = { ...f.job, id: 3, number: 'IINT3', worktree: '', threadId: undefined };
  const order: number[] = [], comments: any[] = []; let firstCalls = 0, activeFirst = 0, maximumFirst = 0, failures = 0;
  const api: Api = async (endpoint): Promise<any> => endpoint.includes('/issues?') || /\/issues\/IINT[23]\/comments/.test(endpoint) ? [] : comments;
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ resumed, threadId, prompt }) => {
    assert.ok(resumed); assert.equal(threadId, THREAD); assert.ok(prompt.includes('issue 已更新'));
    assert.ok(!prompt.includes('latest-business-message'));
  });
  const scheduler: Scheduler = new Scheduler(f.config, f.store, api, async (job, signal) => {
    order.push(job.id);
    if (job.id === 3) { f.store.update(job, { status: 'done' }); return; }
    if (job.id === 2) { await unrelated.promise; assert.equal(signal.aborted, false); f.store.update(job, { status: 'done' }); return; }
    maximumFirst = Math.max(maximumFirst, ++activeFirst);
    if (++firstCalls === 1) {
      started.resolve();
      try { await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); }
      finally { assert.ok(signal.reason instanceof IssueInterrupt); await cleaned.promise; activeFirst--; }
    } else {
      await runNative(f.config, f.store, job, signal, {
        schemaPath: '', resultPath: '', readResult: () => ({ status: 'answered', worktreePath: f.worktree, title: '', body: '已读取最新 Issue', reason: '', tests: [] }),
      });
      activeFirst--;
      f.store.update(job, { status: 'done' }); resumed.resolve();
    }
  }, {
    poll: () => pollConversations(f.config, f.store, api, Date.now(), job => scheduler.active.has(job.id)),
    afterWork: job => scheduleMessages(f.config, f.store, job, api), onFailure: async () => { failures++; },
    onInterrupted: (job, signal) => prepareInterruptedResume(f.config, f.store, job, run, signal),
  });
  const draining = scheduler.drain(); await started.promise;
  const comment = (id: number) => comments.push({ id, body: `@example-fork latest-business-message-${id}`, user: { login: 'reporter' }, created_at: new Date().toISOString(), target: { issue: { id: 1, number: f.job.number } } });
  comment(20); comment(21); await scheduler.poll();
  assert.equal(scheduler.executions.get(1)?.controller.signal.aborted, true); assert.equal(firstCalls, 1);
  assert.equal(scheduler.executions.get(2)?.controller.signal.aborted, false);
  comment(22); await scheduler.poll(); assert.equal(firstCalls, 1);
  cleaned.resolve(); await resumed.promise; unrelated.resolve(); await draining;
  assert.equal(firstCalls, 2); assert.equal(maximumFirst, 1); assert.equal(failures, 0); assert.equal(f.job.threadId, THREAD);
  assert.deepEqual(order, [1, 2, 1, 3]);
  assert.deepEqual(f.job.messages?.map(message => message.status), ['superseded', 'superseded', 'delivered']);
});

test('SIGINT reaches the native process and resume waits until a surviving child has also exited', { timeout: 15_000 }, async t => {
  const f = fixture(t), controller = new AbortController(), ready = path.join(f.root, 'child-ready'), interrupted = path.join(f.root, 'sigint');
  const childPid = path.join(f.root, 'child-pid'), late = path.join(f.root, 'late-write'), started = deferred();
  const watcher = fs.watch(f.root, (_event, name) => { if (name?.toString() === 'child-ready') started.resolve(); }); t.after(() => watcher.close());
  const child = `const fs=require('node:fs');process.on('SIGINT',()=>{});fs.writeFileSync(${JSON.stringify(childPid)},String(process.pid));fs.writeFileSync(${JSON.stringify(ready)},'1');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'unsafe'),10000);`;
  const parent = `const fs=require('node:fs');process.on('SIGINT',()=>{fs.writeFileSync(${JSON.stringify(interrupted)},'received');process.exit(0)});require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'inherit'});setInterval(()=>{},1000);`;
  const execution = run(process.execPath, ['-e', parent], { signal: controller.signal, timeoutMs: 12_000 });
  const rejected = assert.rejects(execution, error => error instanceof IssueInterrupt);
  await started.promise; controller.abort(new IssueInterrupt()); await rejected;
  assert.equal(fs.readFileSync(interrupted, 'utf8'), 'received'); assert.equal(fs.existsSync(late), false);
  const pid = fs.readFileSync(childPid, 'utf8');
  if (fs.existsSync(`/proc/${pid}/stat`)) { const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); assert.ok(['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0])); }
});

test('an already-started external POST completes once before the interrupted continuation can issue another request', async t => {
  const f = fixture(t), controller = new AbortController(), ready = path.join(f.root, 'post-started'), accepted = path.join(f.root, 'accepted');
  const started = deferred(); const watcher = fs.watch(f.root, (_event, name) => { if (name?.toString() === 'post-started') started.resolve(); }); t.after(() => watcher.close());
  const script = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'1');setTimeout(()=>{fs.writeFileSync(${JSON.stringify(accepted)},'one');console.log(JSON.stringify({id:77}));},150);`;
  const api = createApi(f.config, (_command, _args, options) => run(process.execPath, ['-e', script], options), controller.signal);
  const request = api('/repos/example-org/example-project/pulls', 'POST', { title: 'fix' }); await started.promise; controller.abort(new IssueInterrupt());
  assert.deepEqual(await request, { id: 77 }); assert.equal(fs.readFileSync(accepted, 'utf8'), 'one');
  await assert.rejects(api('/repos/example-org/example-project/pulls', 'POST', {}), error => error instanceof IssueInterrupt);
});
