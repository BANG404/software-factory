import fs from 'node:fs';
import path from 'node:path';
import type { Config, Job, Runner, Store } from './issue-relay-core.ts';
import { assertPublicCopy } from './issue-relay-policy.ts';
import { RepositoryMutex, validateResult } from './issue-relay-core.ts';
import { assertValidation } from './issue-relay-validation.ts';
import { changedLines, coverageDiffArgs } from './issue-relay-diff-coverage.ts';
import type { AskDeliveryAgent } from './issue-relay-session-delivery.ts';

const checkoutMutex = new RepositoryMutex();

export async function integrateTask(config: Config, store: Store, job: Job, runner: Runner, signal: AbortSignal, ask: AskDeliveryAgent) {
  const git = (...args: string[]) => runner('git', args, { cwd: config.repositoryPath, signal });
  const ref = `refs/heads/${config.baseBranch}`;
  const localHead = async () => {
    if ((await git('branch', '--show-current')).trim() !== config.baseBranch || (await git('status', '--porcelain')).trim()) {
      throw new Error('Personal dev checkout must be clean and on dev; task changes preserved');
    }
    return (await git('rev-parse', 'HEAD')).trim();
  };
  const remoteHead = async () => {
    const sha = (await git('ls-remote', '--heads', config.forkRemote, ref)).trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Cannot verify the personal dev head');
    const kind = await runner('git', ['cat-file', '-t', sha], { cwd: config.repositoryPath, signal, allowedExitCodes: [128] });
    // Load missing objects without touching a shared tracking ref or FETCH_HEAD.
    if (kind.trim() !== 'commit') await git('fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', config.forkRemote, sha);
    return sha;
  };
  const incoming = job.commit!;
  for (let attempt = 0; attempt < 3; attempt++) {
    store.update(job, { phase: 'integrate' });
    const remote = await remoteHead();
    const local = await checkoutMutex.run(localHead, signal);
    const common = (await git('merge-base', local, remote)).trim();
    if (common !== local && common !== remote) throw new Error('Personal dev diverged from remote; task changes preserved');
    const head = common === local ? remote : local;
    const candidate = await prepareIntegration(config, store, job, runner, signal, head, incoming, ask);
    const stillCurrent = await checkoutMutex.run(async () => await localHead() === local, signal);
    if (!stillCurrent) continue;
    store.update(job, { phase: 'pushing-integration' });
    let pushError: unknown;
    if (candidate !== remote) {
      try { await git('push', config.forkRemote, `${candidate}:${ref}`); }
      catch (error) { signal.throwIfAborted(); pushError = error; }
    }
    const published = await remoteHead();
    if ((await git('merge-base', published, incoming)).trim() !== incoming) {
      if (published !== remote) continue; // Another normal push won the race. Rebuild on that head.
      throw pushError ?? new Error('Personal dev push verification failed');
    }
    await checkoutMutex.run(async () => {
      const current = await localHead();
      const base = (await git('merge-base', current, published)).trim();
      if (base === current && current !== published) await git('merge', '--ff-only', published);
      else if (base !== published) throw new Error('Personal dev changed during integration; candidate preserved');
    }, signal);
    return;
  }
  throw new Error('Personal dev advanced during three integration attempts; retry on the latest head');
}

async function prepareIntegration(config: Config, store: Store, job: Job, runner: Runner, signal: AbortSignal, head: string, incoming: string, ask: AskDeliveryAgent) {
  const git = (...args: string[]) => runner('git', args, { cwd: config.repositoryPath, signal });
  if ((await git('merge-base', head, incoming)).trim() === incoming) return head;
  const preview = await runner('git', ['merge-tree', '--write-tree', '--name-only', '-z', head, incoming], {
    cwd: config.repositoryPath, signal, allowedExitCodes: [1],
  });
  const tokens = preview.split('\0');
  if (!/^[0-9a-f]{40}$/.test(tokens[0])) throw new Error('Invalid merge preview');
  const boundary = tokens.indexOf('', 1);
  if (boundary < 0) throw new Error('Incomplete merge preview');
  const conflicts = tokens.slice(1, boundary);
  if (!conflicts.length) return (await git('commit-tree', tokens[0], '-p', head, '-p', incoming, '-m', `Merge ${job.branch} into ${config.baseBranch}`)).trim();

  store.update(job, { phase: 'resolving-integration' });
  const directory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const registered = async () => (await git('worktree', 'list', '--porcelain', '-z')).split('\0')
    .filter(field => field.startsWith('worktree ')).map(field => fs.realpathSync(field.slice(9)));
  const existing = job.integration?.baseSha === head ? job.integration : undefined;
  let worktree = existing?.worktree;
  if (!worktree) {
    const parent = path.join(config.stateDirectory, 'worktrees');
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    worktree = fs.mkdtempSync(path.join(fs.realpathSync(parent), `${job.number.toLowerCase()}-integration-`));
    await git('worktree', 'add', '--detach', worktree, head);
    await runner('git', ['merge', '--no-commit', '--no-ff', incoming], { cwd: worktree, signal, allowedExitCodes: [1] });
    store.update(job, { integration: { baseSha: head, worktree } });
  }
  const cwd = worktree;
  if (!(await registered()).includes(cwd) || cwd === fs.realpathSync(config.repositoryPath)
    || Object.values(store.state.jobs).some(other => other.worktree === cwd || other.id !== job.id && other.integration?.worktree === cwd)) {
    throw new Error('Unowned integration worktree');
  }
  const workGit = (...args: string[]) => runner('git', args, { cwd, signal });
  if ((await workGit('branch', '--show-current')).trim()) throw new Error('Integration must remain detached from every PR branch');
  const checkAncestry = async () => {
    if ((await workGit('rev-parse', 'HEAD')).trim() !== head || (await workGit('rev-parse', 'MERGE_HEAD')).trim() !== incoming) {
      throw new Error('Integration ancestry changed during conflict resolution');
    }
  };
  if (!existing?.commit) {
    await checkAncestry();
    const result = await ask({ stage: 'resolve-integration', worktree: cwd, head, incoming, conflicts });
    signal.throwIfAborted();
    await checkAncestry();
    validateResult(result);
    if (!['ready', 'blocked'].includes(result.status)) throw new Error('Invalid integration resolution result');
    if (result.worktreePath !== cwd) throw new Error('Unowned integration worktree');
    store.update(job, { integration: { ...job.integration!, result } });
    if (result.status === 'blocked') {
      assertPublicCopy(result.reason);
      const error = new Error(result.reason);
      error.name = 'NeedsIssueInput';
      Object.assign(error, { blocker: result.blocker });
      throw error;
    }
  }
  const checkUntracked = async () => {
    const untracked = (await workGit('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
    if (untracked.length) throw new Error('Integration worktree has untracked files outside the staged fix');
  };
  if (!existing?.commit) {
    if ((await workGit('branch', '--show-current')).trim()) throw new Error('Integration must remain detached from every PR branch');
    await checkAncestry();
    await checkUntracked();
    await workGit('add', '--all', '--', '.');
    await workGit('diff', '--cached', '--check');
    if ((await workGit('diff', '--name-only', '--diff-filter=U')).trim()) throw new Error('Unresolved integration conflicts');
    store.update(job, { phase: 'validating-integration' });
    const result = job.integration?.result;
    if (!result?.tests.length) throw new Error('Missing integration regression checks');
    const tree = (await workGit('write-tree')).trim();
    const paths = async (from: string, to: string) => (await git('diff', '--no-renames', '--name-only', '--diff-filter=ACMRT', '-z', from, to)).split('\0').filter(Boolean);
    const scope = [...new Set([...await paths(job.baseSha!, incoming), ...await paths(tokens[0], tree)])];
    const changes = changedLines(await git(...coverageDiffArgs, tokens[0], tree));
    assertValidation(result, scope, worktree, changes, config);
    for (const test of result.tests) {
      await runner(test.command, test.args, { cwd: worktree, signal, timeoutMs: 30 * 60_000,
        log: path.join(directory, `integration-tests-${job.attempts}.log`) });
    }
    if ((await workGit('write-tree')).trim() !== tree) throw new Error('Integration tests changed the staged source tree');
    assertValidation(result, scope, worktree, changes, config);
    await checkUntracked();
    await workGit('diff', '--exit-code');
    if ((await workGit('rev-parse', 'HEAD')).trim() !== head || (await workGit('rev-parse', 'MERGE_HEAD')).trim() !== job.commit) {
      throw new Error('Integration tests changed merge ancestry');
    }
    await workGit('commit', '--no-edit');
    store.update(job, { integration: { ...job.integration!, commit: (await workGit('rev-parse', 'HEAD')).trim() } });
  }
  const candidate = job.integration!.commit!;
  const ancestry = (await workGit('rev-list', '--parents', '-n', '1', candidate)).trim().split(' ');
  if (ancestry.length !== 3 || ancestry[1] !== head || ancestry[2] !== job.commit
    || (await workGit('rev-parse', 'HEAD')).trim() !== candidate || (await workGit('status', '--porcelain')).trim()) {
    throw new Error('Integration candidate differs from the validated two-parent merge');
  }
  return candidate;
}
