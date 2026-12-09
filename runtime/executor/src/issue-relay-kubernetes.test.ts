import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Scheduler } from './agent-automation.ts';
import { atomicJson, IssueInterrupt, Store, validateConfig } from './issue-relay-core.ts';
import type { Job } from './issue-relay-core.ts';
import type { KubernetesJob, KubernetesJobs } from './issue-relay-kubernetes-api.ts';
import { assignKubernetesAttempt, attemptDirectory, executeKubernetesAttempt, makeKubernetesJob, workerRequest, workerStateFile, writeWorkerReceipt } from './issue-relay-kubernetes-executor.ts';

test('mounts only the bound native task worktree in a new worker', t => {
  const f = fixture(t);
  f.config.nativeWorktree = { codexBin: '/opt/codex/codex', codexHome: '/host/codex' };
  const job: Job = { ...f.job(20), threadId: 'native-thread', nativeWorktreeThreadId: 'native-thread',
    baseSha: 'a'.repeat(40), worktree: '/host/codex/worktrees/abcd/platform' };
  const pod = makeKubernetesJob(f.config, job).spec.template.spec;
  assert.deepEqual(pod.volumes.at(-1), {
    name: 'task-worktree', hostPath: { path: job.worktree, type: 'Directory' },
  });
  assert.throws(() => makeKubernetesJob(f.config, { ...job, worktree: '/host/codex' }), /native worktree binding/);
});

function fixture(t: { after: (cleanup: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-kube-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = validateConfig({
    provider: 'github', upstream: 'example/platform', fork: 'example/platform', upstreamRemote: 'origin',
    forkRemote: 'origin', baseBranch: 'alpha', githubLogin: 'relay', label: 'issue-relay',
    repositoryPath: root, stateDirectory: root, sharedDaemonSocket: path.join(root, 'codex.sock'),
    intervalSeconds: 60, jobTimeoutSeconds: 7200, maxConcurrentJobs: 3,
    kubernetesExecution: { namespace: 'automation', nodeName: 'node-example', nodeBinary: '/usr/local/bin/node',
      workerImage: `registry.example/relay@sha256:${'a'.repeat(64)}`, uid: 1000, gid: 1000,
      workerEntrypoint: path.join(root, 'worker.js'), volumes: [{ path: root, readOnly: false }] },
  });
  const store = new Store(config);
  const job = (id: number): Job => ({
    id, number: String(id), status: 'running', phase: 'prepare', branch: `codex/issue-relay-${id}`,
    attempts: 1, updatedAt: '', worktree: '',
  });
  const remote = new Map<string, KubernetesJob>();
  const watches = new Map<string, ReturnType<typeof Promise.withResolvers<KubernetesJob>>>();
  const watchFor = (name: string) => {
    if (!watches.has(name)) watches.set(name, Promise.withResolvers<KubernetesJob>());
    return watches.get(name)!;
  };
  const created: KubernetesJob[] = [];
  let failCreateAfterSaving = false;
  const client: KubernetesJobs = {
    async get(name) { return remote.get(name); },
    async create(manifest) {
      const serverJob = structuredClone(manifest);
      serverJob.metadata.uid = `uid-${manifest.metadata.name}`;
      serverJob.metadata.resourceVersion = '1';
      remote.set(manifest.metadata.name, serverJob);
      created.push(serverJob);
      if (failCreateAfterSaving) throw new Error('Create acknowledgement lost');
      return serverJob;
    },
    async *watch(name, _version, signal) {
      let abort!: () => void;
      try {
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
        });
        yield await Promise.race([watchFor(name).promise, stopped]);
      } finally { signal.removeEventListener('abort', abort); }
    },
  };
  const finish = (name: string, succeeded = true) => {
    const original = remote.get(name)!;
    const serverJob = { ...original, status: { conditions: [{ type: succeeded ? 'Complete' : 'Failed', status: 'True' }] } };
    remote.set(name, serverJob);
    watchFor(name).resolve(serverJob);
  };
  return { root, config, store, job, client, created, finish, remote, failCreate: () => { failCreateAfterSaving = true; } };
}

test('controller rollover resumes original Jobs and assigns the new image to new Issues', async t => {
  const f = fixture(t);
  const first = f.job(7);
  f.store.state.jobs['7'] = first;
  assignKubernetesAttempt(f.config, f.store, first);
  const name = first.kubernetesAttempt!.name;
  const before = new AbortController();
  const running = executeKubernetesAttempt(f.config, f.store, first, f.client, before.signal, before.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.created.length, 1);
  before.abort(new Error('Controller replaced'));
  await assert.rejects(running, /Controller replaced/);
  assert.equal(f.store.state.jobs['7'].kubernetesAttempt?.uid, `uid-${name}`);

  const replacement = { ...f.config, kubernetesExecution: { ...f.config.kubernetesExecution!,
    workerImage: `registry.example/relay@sha256:${'b'.repeat(64)}` } };
  const restarted = new Store(replacement);
  assert.deepEqual(restarted.recover(true), []);
  const previous = restarted.state.jobs['7'];
  const next = f.job(8);
  next.status = 'queued';
  restarted.state.jobs['8'] = next;
  let scheduler!: Scheduler;
  scheduler = new Scheduler(replacement, restarted, async () => assert.fail('No provider calls in fixture'), async (job, signal) => {
    if (!job.kubernetesAttempt) assignKubernetesAttempt(replacement, restarted, job);
    await executeKubernetesAttempt(replacement, restarted, job, f.client, signal, scheduler.controller.signal);
  }, { externalWorkers: true });
  scheduler.reconnectWorkers();
  const drained = scheduler.drain();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.created.length, 2);
  const workerImage = (manifest: KubernetesJob) => (manifest.spec.template.spec.containers as { image: string }[])[0].image;
  assert.equal(workerImage(f.created[0]), f.config.kubernetesExecution!.workerImage);
  assert.equal(workerImage(f.created[1]), replacement.kubernetesExecution.workerImage);
  assert.equal(previous.status, 'running');
  assert.equal(previous.attempts, 1);
  assert.equal(next.attempts, 2);

  for (const job of [previous, next]) {
    const attemptName = job.kubernetesAttempt!.name;
    const assignment = workerRequest(path.join(attemptDirectory(f.config, attemptName), 'request.json'));
    const completed = { ...assignment.job, status: 'done' as const, phase: 'complete', threadId: `thread-${job.id}` };
    writeWorkerReceipt(assignment, completed, true);
    f.finish(attemptName);
  }
  await drained;
  assert.equal(previous.threadId, 'thread-7');
  assert.equal(next.threadId, 'thread-8');
  assert.equal(previous.kubernetesAttempt, undefined);
  assert.equal(next.kubernetesAttempt, undefined);
});

test('ambiguous create adopts the same Job and a missing worker receipt requires reconciliation', async t => {
  const f = fixture(t);
  const job = f.job(9);
  f.store.state.jobs['9'] = job;
  assignKubernetesAttempt(f.config, f.store, job);
  f.failCreate();
  const name = job.kubernetesAttempt!.name;
  const control = new AbortController(), interrupt = new AbortController();
  const running = executeKubernetesAttempt(f.config, f.store, job, f.client, interrupt.signal, control.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.created.length, 1);
  interrupt.abort(new IssueInterrupt());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(attemptDirectory(f.config, name), 'interrupt.json'), 'utf8')), { name, attempt: 1 });
  f.finish(name, false);
  await assert.rejects(running, (error: Error) => error.name === 'ProcessCleanupFailure' && /without a final worker receipt/.test(error.message));
  assert.equal(job.kubernetesAttempt, undefined);
  assert.equal(f.created.length, 1);
});

test('a worker checkpoint releases controller capacity while preserving the Kubernetes claim', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const job = f.job(10);
  f.store.state.jobs['10'] = job;
  assignKubernetesAttempt(f.config, f.store, job);
  const name = job.kubernetesAttempt!.name;
  const signal = new AbortController();
  const changed = Promise.withResolvers<void>();
  const running = executeKubernetesAttempt(f.config, f.store, job, f.client, signal.signal, signal.signal, changed.resolve);
  const checkpoint = { ...job, waitingForTerminalHook: true, threadId: 'thread-10' };
  atomicJson(workerStateFile(f.config, name), { jobs: { '10': checkpoint } });
  await changed.promise;
  assert.equal(job.waitingForTerminalHook, true);
  assert.equal(job.threadId, 'thread-10');
  assert.equal(job.kubernetesAttempt?.name, name);
  const request = workerRequest(path.join(attemptDirectory(f.config, name), 'request.json'));
  writeWorkerReceipt(request, { ...checkpoint, status: 'done', phase: 'complete' }, true);
  f.finish(name);
  await running;
  assert.equal(job.waitingForTerminalHook, undefined);
  assert.equal(job.kubernetesAttempt, undefined);
});
