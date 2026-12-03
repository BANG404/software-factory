import fs from 'node:fs';
import { hydrateThread, hydrateWorkspace, reconcileMessages } from './issue-relay-native.ts';
import { keepLatestMessage, processGroupAlive } from './issue-relay-core.ts';
import type { Config, Job, Runner, Store } from './issue-relay-core.ts';

// Called only after the previous worker and its complete process group exited.
// Re-read local and remote receipts before invalidating the interrupted result.
export async function prepareInterruptedResume(config: Config, store: Store, job: Job, runner: Runner, signal: AbortSignal) {
  signal.throwIfAborted();
  hydrateThread(config, store, job);
  const interrupted = job.interruption;
  if (!interrupted) return;
  if (interrupted.cleanupGroup && processGroupAlive(interrupted.cleanupGroup)) throw new Error('Previous interrupted process group is still alive; refusing concurrent resume');
  reconcileMessages(config, store, job, interrupted.attempt);
  const git = (...args: string[]) => runner('git', args, { cwd: config.repositoryPath, signal });
  if (!job.threadId && interrupted.phase !== 'prepare') throw new Error('Original native thread receipt is missing; refusing a replacement conversation');
  await hydrateWorkspace(config, store, job, runner, signal);
  let head = job.agentBaseSha ?? job.baseSha;
  let committed = job.commit ?? job.previousCommit;
  let remoteBaseSha = job.remoteBaseSha;
  if (job.worktree) {
    const actual = fs.realpathSync(job.worktree);
    if (actual !== job.worktree || actual === fs.realpathSync(config.repositoryPath)
      || Object.values(store.state.jobs).some(other => other.id !== job.id && (other.worktree === actual || other.integration?.worktree === actual))) {
      throw new Error('Interrupted task worktree ownership does not match this Issue');
    }
    const registered = (await git('worktree', 'list', '--porcelain', '-z')).split('\0').includes(`worktree ${job.worktree}`);
    if (!registered) throw new Error('Interrupted task worktree is no longer registered');
    const workGit = (...args: string[]) => runner('git', args, { cwd: job.worktree, signal });
    head = (await workGit('rev-parse', 'HEAD')).trim();
    const expected = job.commit ?? job.agentBaseSha ?? job.baseSha;
    if (head !== expected) {
      const intent = job.commitIntent;
      if (!intent || (await workGit('branch', '--show-current')).trim() !== job.branch
        || (await workGit('rev-list', '--parents', '-n', '1', 'HEAD')).trim() !== `${head} ${intent.parent}`
        || (await workGit('rev-parse', 'HEAD^{tree}')).trim() !== intent.tree || intent.parent !== expected) {
        throw new Error('Interrupted task history changed without a matching commit receipt');
      }
    }
    committed = head === job.baseSha ? undefined : head;
    if (committed) {
      const remote = (await git('ls-remote', '--heads', config.forkRemote, `refs/heads/${job.branch}`)).trim().split(/\s/)[0];
      if (remote && (![job.commit, job.previousCommit, job.remoteBaseSha, committed].includes(remote)
        || (await workGit('merge-base', remote, head)).trim() !== remote)) throw new Error('Remote task branch has an unowned change after interruption');
      remoteBaseSha = remote || undefined;
    }
  }
  const latest = keepLatestMessage(job, config); // Includes comments that arrived during cleanup/reconciliation.
  store.update(job, {
    status: latest ? 'queued' : 'attention', phase: latest ? 'agent' : 'awaiting-explicit-mention',
    resumePriority: Boolean(latest),
    agentBaseSha: head, previousCommit: committed, remoteBaseSha, commit: undefined, result: undefined,
    validationReceipt: undefined, commitIntent: undefined, pendingInput: undefined, pendingNotice: undefined,
    recoveryPending: undefined, answerKey: undefined, autoRecoveryCount: 0, interruption: undefined, issueCompletionPolicy: undefined,
    error: latest ? undefined : 'The interrupting comment no longer matches a wake rule; waiting for a matching comment.',
  });
}
