import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { atomicJson, RepositoryMutex, run, Store, validateConfig } from './issue-relay-core.ts';
import { consumeRetryRequests, controlDirectory, dispatchStatus, pendingRetryRequests, requestDispatch, requestRetry, waitForDrain } from './issue-relay-control.ts';
import { processJob } from './issue-relay-delivery.ts';
import { Scheduler, watchConfig } from './agent-automation.ts';
import { fixtureDaemon, testVerification } from './issue-relay-test-fixtures.ts';
import type { Api, Config, Issue, Runner } from './issue-relay-core.ts';
import { defineIssueCompletionPolicy } from './agent-automation-rules.ts';
import { assessResourceAdmission } from './issue-relay-resource-admission.ts';

function setup(t: any, maxConcurrentJobs = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-parallel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { onVerifiedDelivery: 'mark-completed', commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: path.join(root, 'personal'), stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project',
    fork: 'example-fork/example-project', upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay',
    intervalSeconds: 60, jobTimeoutSeconds: 7200, sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee', maxConcurrentJobs };
  const issues: Issue[] = [1, 2, 3].map(id => ({ id, number: `IPAR${id}`, state: 'open', title: `Fix issue ${id}`, body: 'Regression fixture',
    html_url: `https://gitee.com/example-org/example-project/issues/IPAR${id}`, labels: [{ name: 'issue-relay' }] }));
  const store = new Store(config);
  return { root, config, issues, store };
}

function barrier(count: number) {
  let arrivals = 0;
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return async () => { if (++arrivals === count) release(); await promise; };
}

test('an atomic config update changes live scheduling without interrupting active workers', { timeout: 5000 }, async t => {
  const { root, config, issues, store } = setup(t, 1);
  issues.push({ ...issues[2], id: 4, number: 'IPAR4' });
  store.enqueue(issues, config);
  const filename = path.join(root, 'config.json');
  atomicJson(filename, config);

  const events = new EventEmitter();
  t.mock.method(console, 'error', (message: string) => { events.emit('rejected', message); });
  const jobs = issues.map(() => ({ started: Promise.withResolvers<void>(), finished: Promise.withResolvers<void>() }));
  const scheduler = new Scheduler(config, store, async () => assert.fail('Unexpected provider request'), async (job, signal) => {
    const { started, finished } = jobs[job.id - 1];
    started.resolve();
    await finished.promise;
    signal.throwIfAborted();
    store.update(job, { status: 'done' });
  });
  const close = watchConfig(filename, config, changed => {
    void scheduler.drain();
    events.emit('applied', changed.has('intervalSeconds'));
  });
  t.after(close);

  const drained = scheduler.drain();
  await jobs[0].started.promise;
  const rejected = once(events, 'rejected');
  atomicJson(filename, { ...config, maxConcurrentJobs: 0, intervalSeconds: 90 });
  assert.match((await rejected)[0], /maxConcurrentJobs.*Keeping the current settings/);
  assert.equal(config.intervalSeconds, 60);
  assert.deepEqual([...scheduler.active.keys()], [1]);

  const raised = once(events, 'applied');
  atomicJson(filename, { ...config, maxConcurrentJobs: 3, intervalSeconds: 90, jobTimeoutSeconds: 3600, label: 'other-label' });
  assert.deepEqual(await raised, [true]);
  await Promise.all([jobs[1].started.promise, jobs[2].started.promise]);
  assert.deepEqual([...scheduler.active.keys()], [1, 2, 3]);
  assert.equal(config.intervalSeconds, 90);
  assert.equal(config.jobTimeoutSeconds, 3600);
  assert.equal(config.label, 'other-label');

  const lowered = once(events, 'applied');
  atomicJson(filename, { ...config, maxConcurrentJobs: 1 });
  assert.deepEqual(await lowered, [false]);
  assert.deepEqual([...scheduler.active.keys()], [1, 2, 3]);
  for (const id of [1, 2]) {
    jobs[id - 1].finished.resolve();
    await scheduler.active.get(id);
  }
  assert.deepEqual([...scheduler.active.keys()], [3]);
  assert.equal(store.state.jobs['4'].status, 'queued');
  jobs[2].finished.resolve();
  await jobs[3].started.promise;
  jobs[3].finished.resolve();
  await drained;
  assert.deepEqual(Object.values(store.state.jobs).map(job => [job.status, job.attempts]), Array(4).fill(['done', 1]));
});

test('delivery and CI configuration reload together and reject changes to the bound repository', { timeout: 5000 }, async t => {
  const { root, config: fixture } = setup(t);
  const config = validateConfig({ ...fixture, provider: 'github', fork: fixture.upstream, forkRemote: fixture.upstreamRemote,
    githubLogin: 'example-user', onVerifiedDelivery: 'leave-open', githubPrCi: { workflow: 'ci.yml', requiredJob: 'Verified source' } });
  const filename = path.join(root, 'config.json');
  atomicJson(filename, config);
  const events = new EventEmitter();
  t.mock.method(console, 'error', (message: string) => { events.emit('rejected', message); });
  t.after(watchConfig(filename, config, changed => { events.emit('applied', changed); }));

  const first = once(events, 'applied');
  const initial = { ...config };
  atomicJson(filename, { ...config, githubPrAttachments: true, githubAutoMerge: true, frontendPaths: ['apps/ui/'] });
  const [changed] = await first;
  assert.deepEqual(changed, new Set(['githubPrAttachments', 'githubAutoMerge', 'frontendPaths']));
  assert.equal(initial.githubPrAttachments, undefined);
  assert.equal(config.githubPrAttachments, true);
  assert.equal(config.githubAutoMerge, true);
  assert.deepEqual(config.frontendPaths, ['apps/ui/']);

  const denied = once(events, 'rejected');
  atomicJson(filename, { ...config, baseBranch: 'other', githubAutoMerge: false });
  assert.match((await denied)[0], /requires a restart for baseBranch/);
  assert.equal(config.baseBranch, 'dev');
  assert.equal(config.githubAutoMerge, true);

  const removed = once(events, 'applied');
  atomicJson(filename, { ...config, githubAutoMerge: undefined, githubPrAttachments: false });
  await removed;
  assert.equal(config.githubAutoMerge, undefined);
  assert.equal(config.githubPrAttachments, false);
});

test('background-only workers free capacity and an awakened Codex thread is counted again', async t => {
  const { config, issues, store } = setup(t, 1);
  store.enqueue(issues, config);
  const jobs = issues.map(() => ({ started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() }));
  const scheduler = new Scheduler(config, store, async () => assert.fail('Unexpected provider request'), async job => {
    const event = jobs[job.id - 1];
    store.update(job, { threadId: `thread-${job.id}` });
    event.started.resolve();
    await event.finish.promise;
    store.update(job, { status: 'done', waitingForTerminalHook: undefined });
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  scheduler.observeCodex({ ready: false, active: new Set() });
  await scheduler.drain();
  assert.equal(store.state.jobs['1'].status, 'queued');
  scheduler.observeCodex({ ready: true, active: new Set() });
  await jobs[0].started.promise;
  const drained = scheduler.drain();

  store.update(store.state.jobs['1'], { waitingForTerminalHook: true });
  scheduler.capacityChanged();
  await jobs[1].started.promise;
  await flush();
  assert.equal(store.state.executionUsage?.activeJobs, 1);
  assert.equal(store.state.executionUsage?.ownedJobs, 2);
  assert.equal(store.state.executionUsage?.waitingForTerminalHook, 1);
  assert.equal(store.state.jobs['1'].status, 'running');

  scheduler.observeCodex({ ready: true, active: new Set(['thread-1']) });
  await flush();
  assert.equal(store.state.executionUsage?.activeJobs, 2);
  assert.equal(store.state.executionUsage?.waitingForTerminalHook, 0);
  jobs[1].finish.resolve();
  await scheduler.active.get(2);
  assert.equal(store.state.jobs['3'].status, 'queued');

  scheduler.observeCodex({ ready: true, active: new Set() });
  await jobs[2].started.promise;
  jobs[0].finish.resolve();
  jobs[2].finish.resolve();
  await drained;
  scheduler.observeCodex({ ready: true, active: new Set(['thread-1']) });
  await flush();
  assert.equal(store.state.executionUsage?.codexActiveJobs, 1);
  assert.equal(store.state.executionUsage?.activeJobs, 1);
  assert.equal(store.state.executionUsage?.ownedJobs, 0);
});

const resourcePolicy = { reserveMemoryMiB: 8192, memoryPerJobMiB: 8192, cpuPerJob: 4, maxLoadPerCpu: 1 };

test('resource admission checks the next job against host memory, CPU allocation and load', t => {
  const { config } = setup(t);
  assert.throws(() => validateConfig({ ...config, resourceAdmission: { ...resourcePolicy, memoryPerJobMiB: 0 } }),
    /resourceAdmission/);
  const host = { availableMemoryMiB: 16384, cpus: 8, load1: 3 };
  assert.equal(assessResourceAdmission(resourcePolicy, 0, undefined).blockedBy, 'metrics-unavailable');
  assert.equal(assessResourceAdmission(resourcePolicy, 0, host).blockedBy, null);
  assert.equal(assessResourceAdmission(resourcePolicy, 1, host).blockedBy, 'memory');
  assert.equal(assessResourceAdmission(resourcePolicy, 0, { ...host, cpus: 2 }).blockedBy, 'cpu-slots');
  assert.equal(assessResourceAdmission(resourcePolicy, 0, { ...host, load1: 8 }).blockedBy, 'cpu-load');
});

test('low memory leaves attempts queued and waiting workers retain their resource reservation', { timeout: 5000 }, async t => {
  const { config, issues, store } = setup(t);
  config.resourceAdmission = resourcePolicy;
  store.enqueue(issues.slice(0, 2), config);
  const host = { availableMemoryMiB: 16000, cpus: 8, load1: 2 };
  const jobs = issues.slice(0, 2).map(() => ({ started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() }));
  const scheduler = new Scheduler(config, store, async () => assert.fail('Unexpected provider request'), async job => {
    store.update(job, { threadId: `thread-${job.id}` });
    jobs[job.id - 1].started.resolve();
    await jobs[job.id - 1].finish.promise;
    store.update(job, { status: 'done', waitingForTerminalHook: undefined });
  }, { readHostResources: () => host });
  scheduler.observeCodex({ ready: true, active: new Set() });
  await scheduler.drain();
  assert.equal(store.state.jobs['1'].attempts, 0);
  assert.equal(store.state.resourceAdmission?.blockedBy, 'memory');

  host.availableMemoryMiB = 20000;
  scheduler.capacityChanged();
  await jobs[0].started.promise;
  store.update(store.state.jobs['1'], { waitingForTerminalHook: true });
  scheduler.capacityChanged();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.state.executionUsage?.activeJobs, 0);
  assert.equal(store.state.resourceAdmission?.reservedJobs, 1);
  assert.equal(store.state.jobs['2'].attempts, 0);

  jobs[0].finish.resolve();
  await jobs[1].started.promise;
  jobs[1].finish.resolve();
  await scheduler.drain();
  assert.equal(store.state.jobs['2'].attempts, 1);
});

test('K3s rule rollout pins an active and retried round while new rounds take the new policy', async t => {
  const { config, issues, store } = setup(t, 1);
  const oldPolicy = defineIssueCompletionPolicy('mark-completed')!;
  const newPolicy = defineIssueCompletionPolicy('leave-open')!;
  assert.notEqual(oldPolicy.version, newPolicy.version);
  assert.equal(defineIssueCompletionPolicy('arbitrary-write'), undefined);
  const api: Api = async () => assert.fail('K3s supplies the observations');
  const hooks = { requireKubernetesIssuePolicy: true };
  const observed = (policy: typeof oldPolicy, selected: Issue[]) => ({ issueCompletionPolicy: policy, issues: selected,
    batch: { now: Date.now(), watchStart: '', reconcile: false, comments: [] }, selected: new Set<number>() });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const running: string[] = [];
  const scheduler = new Scheduler(config, store, api, async (job, signal) => {
    running.push(job.number);
    if (job.id === 1) {
      await gate;
      assert.equal(signal.aborted, false);
      assert.deepEqual(job.issueCompletionPolicy, oldPolicy);
    } else assert.deepEqual(job.issueCompletionPolicy, newPolicy);
    store.update(job, { status: 'done' });
  }, hooks);
  store.enqueue(issues.slice(0, 1), config);
  await scheduler.drain();
  assert.deepEqual(running, []);
  await scheduler.poll(observed(oldPolicy, []));
  const drained = scheduler.drain();
  assert.deepEqual(running, ['IPAR1']);
  await scheduler.poll(observed(newPolicy, issues.slice(1, 2)));
  const duringRollout = new Store(config);
  assert.deepEqual(duringRollout.state.jobs['1'].issueCompletionPolicy, oldPolicy);
  assert.deepEqual(duringRollout.state.kubernetesIssueCompletionPolicy, newPolicy);
  release();
  await drained;
  assert.deepEqual(running, ['IPAR1', 'IPAR2']);

  const reopened = new Store(config);
  const recovered = reopened.state.jobs['1'];
  reopened.update(recovered, { status: 'queued' });
  const replacement = new Scheduler(config, reopened, api, async job => {
    assert.deepEqual(job.issueCompletionPolicy, oldPolicy);
    reopened.update(job, { status: 'done' });
  }, hooks);
  await replacement.drain();
  assert.equal(recovered.status, 'done');
});

test('parallel repairs can push personal dev concurrently and the rejected push retries without losing either fix', { timeout: 30_000 }, async t => {
  const { root, config, issues, store } = setup(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(config.repositoryPath);
  for (const name of ['upstream', 'fork']) git(root, 'init', '--bare', path.join(root, `${name}.git`));
  git(config.repositoryPath, 'init', '-b', 'dev');
  git(config.repositoryPath, 'config', 'user.email', 'parallel@example.invalid');
  git(config.repositoryPath, 'config', 'user.name', 'Parallel fixture');
  fs.writeFileSync(path.join(config.repositoryPath, 'README.md'), 'Upstream baseline\n');
  fs.writeFileSync(path.join(config.repositoryPath, '.gitignore'), 'node_modules/\n');
  git(config.repositoryPath, 'add', '.'); git(config.repositoryPath, 'commit', '-m', 'baseline');
  git(config.repositoryPath, 'remote', 'add', 'origin', path.join(root, 'upstream.git'));
  git(config.repositoryPath, 'remote', 'add', 'contributor', path.join(root, 'fork.git'));
  git(config.repositoryPath, 'push', 'origin', 'dev');
  fs.mkdirSync(path.join(config.repositoryPath, 'docs/personal'), { recursive: true });
  fs.writeFileSync(path.join(config.repositoryPath, 'docs/personal/development-workflow.md'), 'Personal-only workflow\n');
  git(config.repositoryPath, 'add', '.'); git(config.repositoryPath, 'commit', '-m', 'personal');
  git(config.repositoryPath, 'push', 'contributor', 'dev');
  store.enqueue(issues.slice(0, 2), config);
  const agentsMeet = barrier(2), testsMeet = barrier(2), pushesMeet = barrier(2);
  let agents = 0, maxAgents = 0, tests = 0, maxTests = 0, pushes = 0, collisions = 0;
  const pulls: any[] = [], comments: any[] = [];
  const runner: Runner = async (command, args, options = {}) => {
    if (command === process.execPath && args[0] === '-e') {
      maxTests = Math.max(maxTests, ++tests); await testsMeet();
      try { return await run(command, args, options); } finally { tests--; }
    }
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
      return `git@gitee.com:${args.at(-1) === 'origin' ? config.upstream : config.fork}.git\n`;
    }
    if (command === 'git' && args[0] === 'push' && args.at(-1)?.endsWith(':refs/heads/dev')) {
      assert.equal(args.some(arg => arg.includes('--force') || arg.startsWith('+')), false);
      if (++pushes <= 2) await pushesMeet();
      try { return await run(command, args, options); }
      catch (error) { collisions++; throw error; }
    }
    return run(command, args, options);
  };
  await fixtureDaemon(t, config.sharedDaemonSocket, async ({ cwd }) => {
    const job = Object.values(store.state.jobs).find(job => job.worktree === cwd)!;
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), job.baseSha);
    maxAgents = Math.max(maxAgents, ++agents);
    await agentsMeet();
    fs.writeFileSync(path.join(cwd, `${job.number}.txt`), `${job.number}\n`);
    agents--;
    return { status: 'ready', worktreePath: cwd, title: `fix: ${job.number}`,
      body: `Fix ${job.number}. Regression checks passed.`, reason: '', tests: [{ command: process.execPath,
        args: ['-e', `/* parallel-regression */ require('node:assert/strict').equal(require('node:fs').readFileSync('${job.number}.txt','utf8'), '${job.number}\\n');`] }], ...testVerification() };
  });
  const api: Api = async (endpoint, method = 'GET', body: any): Promise<any> => {
    const issue = issues.find(issue => endpoint === `/repos/${config.upstream}/issues/${issue.number}`);
    if (issue) return issue;
    if (method === 'PATCH' && endpoint.startsWith('/repos/example-org/issues/')) {
      const completed = issues.find(issue => endpoint.endsWith(`/${issue.number}`))!;
      assert.deepEqual(body, { repo: 'example-project', state: 'closed' });
      assert.ok(comments.some(comment => comment.endpoint.endsWith(`/${completed.number}/comments`) && comment.body.includes('待上游合并')));
      completed.state = body.state;
      return completed;
    }
    if (endpoint === `/repos/${config.upstream}/pulls` && method === 'POST') {
      const job = Object.values(store.state.jobs).find(job => body.head === `${config.fork}:${job.branch}`)!;
      assert.ok(job);
      const pr = { number: pulls.length + 1, state: 'open', head: { ref: job.branch, sha: job.commit, repo: { full_name: config.fork } },
        base: { ref: 'dev', repo: { full_name: config.upstream } } };
      pulls.push(pr); return pr;
    }
    if (endpoint.includes('/pulls?')) return pulls;
    if (/\/pulls\/\d+\/issues\?/.test(endpoint)) {
      const pr = pulls.find(pull => endpoint.includes(`/pulls/${pull.number}/issues?`));
      const job = Object.values(store.state.jobs).find(job => job.branch === pr.head.ref)!;
      return issues.filter(issue => issue.id === job.id);
    }
    const detail = /\/pulls\/(\d+)(\/files)?$/.exec(endpoint);
    if (detail) {
      const pr = pulls.find(pr => pr.number === Number(detail[1]));
      const job = Object.values(store.state.jobs).find(job => job.branch === pr.head.ref)!;
      return detail[2] ? [{ filename: `${job.number}.txt` }] : pr;
    }
    if (endpoint.includes('/comments')) {
      if (method === 'POST') { comments.push({ endpoint, ...body }); return { id: comments.length }; }
      return comments.filter(comment => endpoint.startsWith(comment.endpoint));
    }
    throw new Error(`Unexpected API ${endpoint}`);
  };
  const scheduler = new Scheduler(config, store, api, (job, signal) => processJob(config, store, job, api, runner, signal));
  await scheduler.drain();
  assert.equal(maxAgents, 2); assert.equal(maxTests, 2, JSON.stringify(Object.values(store.state.jobs).map(job => job.error)));
  assert.equal(collisions, 1); assert.equal(pushes, 3);
  assert.equal(pulls.length, 2);
  assert.equal(comments.filter(comment => comment.body.includes('待上游合并')).length, 2);
  assert.deepEqual(issues.map(issue => issue.state), ['closed', 'closed', 'open']);
  for (const job of Object.values(store.state.jobs)) {
    assert.equal(job.status, 'done');
    assert.equal(git(config.repositoryPath, 'merge-base', 'dev', job.commit!), job.commit);
    assert.equal(git(job.worktree, 'diff', '--name-only', `${job.baseSha}...HEAD`), `${job.number}.txt`);
  }
  assert.ok(fs.existsSync(path.join(config.repositoryPath, 'docs/personal/development-workflow.md')));
});

test('slot limit is enforced and a failed worker releases its slot for the next issue', async t => {
  const { config, issues, store } = setup(t);
  store.enqueue(issues, config);
  const meet = barrier(2);
  let running = 0, maximum = 0;
  const visited: number[] = [];
  const scheduler = new Scheduler(config, store, async () => [] as any, async job => {
    visited.push(job.id); maximum = Math.max(maximum, ++running);
    if (job.id < 3) await meet();
    running--;
    if (job.id === 1) throw new Error('isolated failure');
    store.update(job, { status: 'done' });
  });
  await scheduler.drain();
  assert.equal(maximum, 2);
  assert.deepEqual(visited, [1, 2, 3]);
  assert.equal(store.state.jobs['1'].status, 'attention');
  assert.equal(store.state.jobs['3'].status, 'done');
});

test('an Issue keeps its slot and receives no interrupt while its session is delivering', async t => {
  const { config, issues, store } = setup(t, 1);
  store.enqueue(issues.slice(0, 2), config);
  let finishDelivery!: () => void;
  const delivery = new Promise<void>(resolve => { finishDelivery = resolve; });
  const visited: number[] = [];
  const scheduler = new Scheduler(config, store, async () => [] as any, async (job, signal) => {
    visited.push(job.id);
    if (job.id === 1) {
      store.update(job, { sessionDelivering: true });
      await delivery;
      assert.equal(signal.aborted, false);
    }
    store.update(job, { status: 'done', sessionDelivering: undefined });
  });
  const drained = scheduler.drain();
  const job = store.state.jobs['1'];
  store.update(job, { messages: [{ id: 40, author: 'example-fork', body: '@example-bot 补充', status: 'pending' }] });
  scheduler.interruptForMessages();
  assert.equal(job.interruption, undefined);
  assert.equal(job.messages?.[0].status, 'pending');
  assert.deepEqual(visited, [1]);
  finishDelivery();
  await drained;
  assert.deepEqual(visited, [1, 2]);
});

test('online retry preserves live workers and is consumed exactly once by the state owner', async t => {
  const { config, issues, store } = setup(t);
  store.enqueue(issues.slice(0, 2), config);
  store.update(store.state.jobs['2'], { status: 'attention', attempts: 1 });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started: number[] = [];
  const scheduler = new Scheduler(config, store, async () => [] as any, async (job, signal) => {
    started.push(job.id); await hold; assert.equal(signal.aborted, false); store.update(job, { status: 'done' });
  });
  const draining = scheduler.drain();
  const before = fs.readFileSync(store.file, 'utf8');
  const request = requestRetry(config, 'IPAR2');
  assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  requestRetry(config, 'IPAR2');
  assert.equal(pendingRetryRequests(config).length, 1);
  assert.equal(scheduler.consumeControls(), 1);
  assert.equal(pendingRetryRequests(config).length, 0);
  assert.equal(scheduler.consumeControls(), 0);
  assert.equal(scheduler.drain(), draining);
  assert.deepEqual(started, [1, 2]);
  assert.equal(store.state.jobs['1'].status, 'running');
  assert.equal(store.state.jobs['2'].attempts, 2);
  assert.equal(JSON.parse(fs.readFileSync(request.receipt!, 'utf8')).status, 'queued');
  release(); await draining;
});

test('maintenance drain waits for delivery and the in-flight Gitee scan while leaving new jobs queued', { timeout: 5000 }, async t => {
  const { config, issues, store } = setup(t, 1);
  store.enqueue(issues.slice(0, 1), config);
  let finishScan!: (issues: Issue[]) => void, finishDelivery!: () => void;
  const scan = new Promise<Issue[]>(resolve => { finishScan = resolve; });
  const delivery = new Promise<void>(resolve => { finishDelivery = resolve; });
  const started: number[] = [];
  const scheduler = new Scheduler(config, store, async (): Promise<any> => scan, async (job, signal) => {
    started.push(job.id);
    if (job.id === 1) await delivery;
    assert.equal(signal.aborted, false);
    store.update(job, { status: 'done' });
  });
  const running = scheduler.drain();
  const polling = scheduler.poll();
  const request = requestDispatch(config, true);
  const drained = waitForDrain(config, request);
  scheduler.consumeControls();
  assert.deepEqual(dispatchStatus(config).acknowledgment, { ...request, activeJobs: 1, polling: true });
  finishDelivery();
  await running;
  assert.deepEqual(dispatchStatus(config).acknowledgment, { ...request, activeJobs: 0, polling: true });
  finishScan(issues.slice(1, 2));
  await polling;
  await drained;
  await scheduler.drain();
  assert.deepEqual(started, [1]);
  assert.equal(store.state.jobs['2'].status, 'queued');
  const recovered = new Scheduler(config, new Store(config), scheduler.api, scheduler.worker);
  await recovered.drain();
  assert.deepEqual(started, [1]);
  requestDispatch(config, false);
  await recovered.drain();
  assert.deepEqual(started, [1, 2]);
});

test('a superseded maintenance request wakes its filesystem waiter', { timeout: 5000 }, async t => {
  const { config } = setup(t);
  const drained = waitForDrain(config, requestDispatch(config, true));
  requestDispatch(config, false);
  await assert.rejects(drained, /request was replaced/);
});

test('stale, invalid and completed-job retry requests do not replay work', t => {
  const { config, issues, store } = setup(t);
  store.enqueue(issues.slice(0, 1), config);
  const job = store.state.jobs['1'];
  store.update(job, { status: 'attention', attempts: 1 });
  const request = requestRetry(config, job.number);
  store.update(job, { status: 'attention', attempts: 2 });
  assert.equal(consumeRetryRequests(config, store), 0);
  assert.equal(JSON.parse(fs.readFileSync(request.receipt!, 'utf8')).status, 'stale');
  atomicJson(path.join(controlDirectory(config), 'retry-1-2.json'), { version: 1, upstream: 'wrong/repository', jobId: 1, number: job.number, attempts: 2 });
  assert.equal(consumeRetryRequests(config, store), 0);
  assert.equal(job.status, 'attention');
  store.update(job, { status: 'done' });
  assert.throws(() => requestRetry(config, job.number), /completed/);
});

test('retry after a persisted commit preserves its validation evidence and reconciles after restart', t => {
  const { config, issues, store } = setup(t);
  store.enqueue(issues.slice(0, 1), config);
  const job = store.state.jobs['1'];
  const result = { status: 'ready' as const, worktreePath: '/fixture', title: 'fix: fixture', body: 'Verified', reason: '', tests: [] };
  store.update(job, { status: 'attention', attempts: 1, commit: 'a'.repeat(40), result });
  requestRetry(config, job.number);
  assert.equal(consumeRetryRequests(config, store), 1);
  assert.deepEqual(job.result, result);
  const reopened = new Store(config);
  assert.equal(consumeRetryRequests(config, reopened), 0);
  assert.equal(reopened.state.jobs['1'].status, 'queued');
});

test('shutdown cancels active workers and leaves remaining queued issues unstarted', async t => {
  const { config, issues, store } = setup(t);
  store.enqueue(issues, config);
  const scheduler = new Scheduler(config, store, async () => [] as any, async (_job, signal) => {
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  const draining = scheduler.drain();
  assert.equal(scheduler.active.size, 2);
  await scheduler.stop(); await draining;
  assert.equal(store.state.jobs['3'].status, 'queued');
  assert.equal(store.state.jobs['3'].attempts, 0);
  assert.equal(scheduler.active.size, 0);
});

test('repository mutex stays FIFO after failure and skips a cancelled waiter', async () => {
  const mutex = new RepositoryMutex(), controller = new AbortController();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const visited: number[] = [];
  const first = mutex.run(async () => { visited.push(1); await hold; throw new Error('first failed'); });
  const cancelled = mutex.run(async () => { visited.push(2); }, controller.signal);
  const third = mutex.run(async () => { visited.push(3); });
  const rejected = assert.rejects(first, /first failed/);
  const aborted = assert.rejects(cancelled, /abort/i);
  controller.abort(); release(); await Promise.all([rejected, aborted, third]);
  assert.deepEqual(visited, [1, 3]);
});

test('a recovery queue transition cannot start the same Issue while its original worker is still unwinding', async t => {
  const { config, issues, store } = setup(t); store.enqueue(issues.slice(0, 2), config);
  let recovering!: () => void, otherFinished!: () => void;
  const recoveryReady = new Promise<void>(resolve => { recovering = resolve; });
  const otherDone = new Promise<void>(resolve => { otherFinished = resolve; });
  let firstCalls = 0;
  const scheduler = new Scheduler(config, store, async () => [] as any, async job => {
    if (job.id === 1 && ++firstCalls === 1) throw new Error('recoverable');
    if (job.id === 2) { await recoveryReady; store.update(job, { status: 'done' }); otherFinished(); return; }
    store.update(job, { status: 'done' });
  }, { onFailure: async job => {
    store.update(job, { status: 'queued' }); recovering(); await otherDone;
    await Promise.resolve(); assert.equal(firstCalls, 1);
  } });
  await scheduler.drain(); assert.equal(firstCalls, 2); assert.equal(store.state.jobs['1'].status, 'done');
});
