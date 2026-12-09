import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { testVerification } from './issue-relay-test-fixtures.ts';
import { run, Store } from './issue-relay-core.ts';
import { integrateTask } from './issue-relay-integration.ts';
import type { Config, Job, Runner } from './issue-relay-core.ts';
import { visibleRegisteredWorktrees } from './issue-relay-workspace.ts';

test('registered worktrees only include paths visible to the worker', t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-visible-'));
  t.after(() => fs.rmdirSync(checkout));
  const outsideWorker = path.join(checkout, 'unmounted', 'another-checkout');
  const listing = `worktree ${outsideWorker}\0HEAD stale\0\0worktree ${checkout}\0HEAD current\0\0`;
  assert.deepEqual(visibleRegisteredWorktrees(listing), [fs.realpathSync(checkout)]);
});

async function fixture(t: any, withUpstreamChanges = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-merge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'main'); fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'dev'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'exposed.txt'), 'recordCreated\n'); git('add', '.'); git('commit', '-m', 'baseline');
  const initial = git('rev-parse', 'HEAD');
  git('switch', '-c', 'codex/fix');
  if (withUpstreamChanges) {
    fs.writeFileSync(path.join(repo, 'baseline-only.ts'), 'export const upstreamValue = 42;\n');
    git('add', 'baseline-only.ts'); git('commit', '-m', 'upstream initializer');
  }
  const baseSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'exposed.txt'), 'recordCreated, refreshSchedules\n'); git('commit', '-am', 'schedule refresh');
  const commit = git('rev-parse', 'HEAD');
  git('switch', 'dev'); fs.writeFileSync(path.join(repo, 'exposed.txt'), 'refresh, recordCreated\n'); git('commit', '-am', 'project refresh');
  const head = git('rev-parse', 'HEAD');
  assert.equal(git('merge-base', head, commit), initial);
  const remote = path.join(root, 'fork.git');
  execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
  git('remote', 'add', 'contributor', remote);
  git('push', 'contributor', 'dev');
  const product = path.join(root, 'product'); git('worktree', 'add', product, 'codex/fix');
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: repo, stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60,
    jobTimeoutSeconds: 7200, sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
  const store = new Store(config);
  const job: Job = { id: 1, number: 'IMERGE1', attempts: 1, status: 'running', phase: 'integrate', branch: 'codex/fix', worktree: product,
    updatedAt: '', baseSha, commit, result: { status: 'ready', worktreePath: product, title: 'fix: refresh', body: 'Keep both refresh operations', reason: '',
      tests: [{ command: process.execPath, args: ['-e', 'const s=require("node:fs").readFileSync("exposed.txt","utf8");require("node:assert/strict").equal(s,"refresh, recordCreated, refreshSchedules\\n");'] }] } };
  store.state.jobs['1'] = job; store.save();
  let calls = 0, checks = 0, blocked = false, rogue = false, failed = false, humanEdit = false;
  type Turn = { cwd: string };
  const resolve = ({ cwd }: Turn) => {
    calls++;
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(execFileSync('git', ['rev-parse', 'MERGE_HEAD'], { cwd, encoding: 'utf8' }).trim(), commit);
    fs.writeFileSync(path.join(cwd, 'exposed.txt'), 'refresh, recordCreated, refreshSchedules\n');
    if (rogue) fs.writeFileSync(path.join(cwd, 'unrelated.txt'), 'must not publish');
    return { ...job.result, ...testVerification(), status: blocked ? 'blocked' : 'ready', worktreePath: cwd, reason: blocked ? '请确认刷新范围？' : '' };
  };
  let onTurn: (turn: Turn) => unknown | Promise<unknown> = resolve;
  const runner: Runner = async (command, args, options = {}) => {
    if (command === process.execPath) {
      checks++; if (failed) throw new Error('Integration regression failed');
      if (humanEdit) fs.writeFileSync(path.join(repo, 'human.txt'), 'preserve');
    }
    return run(command, args, options);
  };
  const execute = (override = runner) => integrateTask(config, store, job, override, new AbortController().signal, async task => {
    const request = task as { stage: string; worktree: string; head: string; incoming: string; conflicts: string[] };
    assert.equal(request.stage, 'resolve-integration');
    assert.equal(request.head, head);
    assert.equal(request.incoming, commit);
    assert.deepEqual(request.conflicts, ['exposed.txt']);
    return onTurn({ cwd: request.worktree });
  });
  return { config, store, job, git, head, commit, execute, runner, resolve, onTurn: (fn: typeof onTurn) => { onTurn = fn; }, get calls() { return calls; }, get checks() { return checks; },
    block: () => { blocked = true; }, rogue: () => { rogue = true; }, fail: () => { failed = true; }, human: () => { humanEdit = true; } };
}

test('conflict resolution preserves both behaviors, validates in a native worktree and never dirties main', async t => {
  const f = await fixture(t); await f.execute();
  assert.equal(f.calls, 1); assert.equal(f.checks, 1);
  assert.equal(fs.readFileSync(path.join(f.config.repositoryPath, 'exposed.txt'), 'utf8'), 'refresh, recordCreated, refreshSchedules\n');
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.git('rev-parse', f.job.branch), f.commit);
  assert.equal(f.git('rev-list', '--parents', '-n', '1', 'HEAD'), `${f.job.integration!.commit} ${f.head} ${f.commit}`);
});

test('the same caller can resolve an existing uncommitted integration and submit checks', async t => {
  const f = await fixture(t);
  const worktree = path.join(path.dirname(f.config.repositoryPath), 'native');
  f.git('worktree', 'add', '--detach', worktree, f.head);
  assert.equal(spawnSync('git', ['merge', '--no-commit', '--no-ff', f.commit], { cwd: worktree }).status, 1);
  f.job.integration = { baseSha: f.head, worktree };
  const check = { command: process.execPath, args: ['-e', 'console.log("managed merge check")'] };
  let checks = 0;
  f.onTurn(turn => {
    assert.equal(turn.cwd, worktree);
    return { ...f.resolve(turn), tests: [check] };
  });
  await f.execute(async (command, args, options) => {
    if (command === check.command && args[1] === check.args[1]) {
      assert.equal(options?.cwd, worktree);
      checks++;
    }
    return run(command, args, options);
  });
  assert.equal(f.calls, 1);
  assert.equal(checks, 1);
  assert.equal(f.git('rev-list', '--parents', '-n', '1', 'HEAD'), `${f.job.integration!.commit} ${f.head} ${f.commit}`);
});

test('business ambiguity returns an Issue question and leaves main clean', async t => {
  const f = await fixture(t); f.block();
  await assert.rejects(f.execute(), error => error instanceof Error && error.name === 'NeedsIssueInput');
  assert.equal(f.git('rev-parse', 'HEAD'), f.head); assert.equal(f.git('status', '--porcelain'), '');
});

test('failed validation and out-of-scope edits cannot enter personal dev', async t => {
  for (const mode of ['fail', 'rogue'] as const) {
    const f = await fixture(t); f[mode]();
    await assert.rejects(f.execute(), /regression failed|outside the staged fix/);
    assert.equal(f.git('rev-parse', 'HEAD'), f.head); assert.equal(f.git('status', '--porcelain'), '');
  }
});

test('the resolver may stage related tests and inherits upstream-only code without revalidating its coverage', async t => {
  const f = await fixture(t, true);
  f.onTurn(async turn => {
    const result = f.resolve(turn);
    fs.writeFileSync(path.join(turn.cwd, 'combined.spec.ts'), 'export const expected = "combined";\n');
    await run('git', ['add', 'combined.spec.ts'], { cwd: turn.cwd });
    return result;
  });
  await f.execute();
  assert.ok(fs.existsSync(path.join(f.config.repositoryPath, 'baseline-only.ts')));
  assert.ok(fs.existsSync(path.join(f.config.repositoryPath, 'combined.spec.ts')));
});

test('human edits are preserved and a validated merge candidate is reused without another agent call', async t => {
  const f = await fixture(t); f.human();
  await assert.rejects(f.execute(), /Personal dev checkout must be clean/);
  assert.ok(f.job.integration?.commit); assert.equal(f.calls, 1);
  const file = path.join(f.config.repositoryPath, 'human.txt'); assert.equal(fs.readFileSync(file, 'utf8'), 'preserve');
  fs.unlinkSync(file); await f.execute();
  assert.equal(f.calls, 1); assert.equal(f.checks, 1); assert.equal(f.git('rev-parse', 'HEAD'), f.job.integration!.commit);
});

test('command failures include Git conflict text emitted only on stdout', async () => {
  await assert.rejects(run(process.execPath, ['-e', 'console.log("CONFLICT (content): refresh methods");process.exit(1)']), /CONFLICT.*refresh methods/);
});

test('an already-integrated fix is idempotent and does not launch another resolver', async t => {
  const f = await fixture(t); await f.execute(); const head = f.git('rev-parse', 'HEAD'); await f.execute();
  assert.equal(f.calls, 1); assert.equal(f.git('rev-parse', 'HEAD'), head);
});

test('resolver cannot substitute the primary worktree, a text answer, a new branch or an unapproved merge commit', async t => {
  for (const mode of ['primary', 'answered', 'branch', 'commit'] as const) {
    const f = await fixture(t);
    f.onTurn(async turn => {
      const result = f.resolve(turn);
      if (mode === 'primary') result.worktreePath = f.config.repositoryPath;
      if (mode === 'answered') result.status = 'answered';
      if (mode === 'branch' || mode === 'commit') {
        await run('git', ['add', '.'], { cwd: turn.cwd });
        await run('git', ['commit', '-m', 'unauthorized resolver commit'], { cwd: turn.cwd });
        if (mode === 'branch') await run('git', ['switch', '-c', 'unapproved'], { cwd: turn.cwd });
      }
      return result;
    });
    await assert.rejects(f.execute(), /Unowned|Invalid integration|detached|ancestry/);
    assert.equal(f.git('rev-parse', 'HEAD'), f.head); assert.equal(f.git('status', '--porcelain'), '');
  }
});

test('integration regression cannot modify the staged source or reuse a candidate that was edited afterwards', async t => {
  const f = await fixture(t);
  const runner: Runner = async (command, args, options) => {
    const output = await f.runner(command, args, options);
    if (command === process.execPath) {
      fs.writeFileSync(path.join(options!.cwd!, 'exposed.txt'), 'changed after the test passed\n');
      await run('git', ['add', '.'], { cwd: options!.cwd });
    }
    return output;
  };
  await assert.rejects(f.execute(runner), /changed the staged source/); assert.equal(f.git('rev-parse', 'HEAD'), f.head);
  const second = await fixture(t); second.human(); await assert.rejects(second.execute(), /Personal dev checkout must be clean/);
  fs.unlinkSync(path.join(second.config.repositoryPath, 'human.txt'));
  fs.writeFileSync(path.join(second.job.integration!.worktree, 'exposed.txt'), 'human edit of candidate');
  await assert.rejects(second.execute(), /candidate differs/); assert.equal(second.git('rev-parse', 'HEAD'), second.head);
});

test('an Issue with a paused conflict resolver does not delay another Issue’s clean integration', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const repo = f.config.repositoryPath;
  const branch = 'codex/independent';
  f.git('switch', '-c', branch, f.job.baseSha!);
  fs.writeFileSync(path.join(repo, 'independent.txt'), 'independent change\n');
  f.git('add', 'independent.txt'); f.git('commit', '-m', 'independent fix');
  const commit = f.git('rev-parse', 'HEAD');
  f.git('switch', 'dev');
  const other: Job = { ...f.job, id: 2, number: 'IMERGE2', branch, commit };
  f.store.state.jobs['2'] = other;
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  f.onTurn(async turn => {
    entered(); await paused;
    return { ...f.job.result, worktreePath: turn.cwd, status: 'blocked', reason: 'Resolver could not finish' };
  });
  const rejected = assert.rejects(f.execute(), /Resolver could not finish/);
  try {
    await waiting;
    await integrateTask(f.config, f.store, other, run, new AbortController().signal, async () => assert.fail('Unrelated clean integration'));
    assert.equal(f.git('merge-base', 'HEAD', commit), commit);
    assert.equal(f.git('status', '--porcelain'), '');
  } finally { release(); }
  await rejected;
});
