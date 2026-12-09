import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { Api, Config, Job, Result, Runner, Store } from './issue-relay-core.ts';
import { eligible, keepLatestMessage, readIssue, trustedReplyAccounts, validateResult } from './issue-relay-core.ts';
import { sharedTurn } from './issue-relay-shared.ts';
import { agentDeliveryPolicy, assertPublicResult, issueSkillPath } from './issue-relay-policy.ts';
import { assertLinkedWorktree, withTaskManifest } from './issue-relay-workspace.ts';
import { allocateNativeWorktree } from './issue-relay-native-worktree.ts';
import type { IssueResultFile } from './issue-relay-workspace.ts';
import type { DeliveryCommand } from './issue-relay-session-delivery.ts';

export function nativeThread(output: string) {
  for (const line of output.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'thread.started' && /^[0-9a-f-]{36}$/.test(event.thread_id)) return event.thread_id as string;
    } catch {}
  }
}

function logPrefix(file: string) {
  if (!fs.existsSync(file)) return '';
  const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(65536);
  try { return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString(); }
  finally { fs.closeSync(fd); }
}

function acceptedInput(events: string, threadId: string | undefined) {
  return events.split('\n').some(line => {
    try {
      const event = JSON.parse(line);
      return event.type === 'turn.started' || Boolean(threadId && event.method === 'turn/started' && event.params?.threadId === threadId);
    } catch { return false; }
  });
}

export function reconcileMessages(config: Config, store: Store, job: Job, attempt = job.attempts) {
  if (!job.messages?.some(message => message.status === 'sending')) return;
  const directory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  const files = ['codex', 'recovery'].map(kind => path.join(directory, `${kind}-${attempt}.jsonl`))
    .filter(file => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const events = files[0] ? logPrefix(files[0]) : '';
  const threadId = nativeThread(events);
  if (threadId && job.threadId && threadId !== job.threadId) throw new Error('Cannot reconcile messages from an unrelated native thread');
  if (threadId) job.threadId = threadId;
  for (const message of job.messages) if (message.status === 'sending') message.status = acceptedInput(events, job.threadId) ? 'delivered' : 'pending';
  store.save();
}

export function hydrateThread(config: Config, store: Store, job: Job) {
  if (job.threadId) return;
  const directory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  if (!fs.existsSync(directory)) return;
  const files = fs.readdirSync(directory).filter(file => /^codex-\d+\.jsonl$/.test(file))
    .sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
  for (const file of files) {
    const threadId = nativeThread(logPrefix(path.join(directory, file)));
    if (threadId) { store.update(job, { threadId }); return; }
  }
}

export function nativeSessionWorkspace(threadId: string, codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')) {
  if (!/^[a-f0-9-]{36}$/.test(threadId)) throw new Error('Invalid native thread identity');
  const timestamp = Number.parseInt(threadId.replaceAll('-', '').slice(0, 12), 16);
  const directories = Array.from({ length: 5 }, (_, index) => {
    const date = new Date(timestamp + (index - 2) * 86_400_000).toISOString().slice(0, 10).replaceAll('-', path.sep);
    return path.join(codexHome, 'sessions', date);
  });
  directories.push(path.join(codexHome, 'archived_sessions'));
  for (const directory of directories) {
    if (!fs.existsSync(directory)) continue;
    const files = fs.readdirSync(directory).filter(file => file.endsWith(`-${threadId}.jsonl`))
      .sort((a, b) => fs.statSync(path.join(directory, b)).mtimeMs - fs.statSync(path.join(directory, a)).mtimeMs);
    for (const file of files) {
      const meta = JSON.parse(logPrefix(path.join(directory, file)).split('\n')[0]);
      if (meta.type !== 'session_meta' || meta.payload?.id !== threadId || !path.isAbsolute(meta.payload?.cwd ?? '')) throw new Error('Native session workspace receipt is invalid');
      // A resumed thread can move to a fresh native worktree. Its original
      // session_meta stays unchanged; the latest turn_context owns the cwd.
      let workspace = meta.payload.cwd as string, pending = '';
      const fd = fs.openSync(path.join(directory, file), 'r'), buffer = Buffer.alloc(65536), decoder = new StringDecoder('utf8');
      const inspect = (line: string) => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'turn_context' && path.isAbsolute(event.payload?.cwd ?? '')) workspace = event.payload.cwd;
        } catch {} // An interrupted final append can be incomplete.
      };
      try {
        let length: number;
        while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          pending += decoder.write(buffer.subarray(0, length));
          const lines = pending.split('\n'); pending = lines.pop()!;
          for (const line of lines) inspect(line);
          if (pending.length > 32 * 1024 * 1024) throw new Error('Native session receipt line exceeded its bound');
        }
        pending += decoder.end(); if (pending) inspect(pending);
      } finally { fs.closeSync(fd); }
      return workspace;
    }
  }
  throw new Error('Native session workspace receipt is missing');
}

export async function hydrateWorkspace(config: Config, store: Store, job: Job, runner: Runner, signal: AbortSignal) {
  if (job.worktree || !job.threadId) return;
  const actual = fs.realpathSync(nativeSessionWorkspace(job.threadId));
  if (actual === fs.realpathSync(config.repositoryPath) || job.worktreesBefore?.includes(actual)
    || Object.values(store.state.jobs).some(other => other.id !== job.id && (other.worktree === actual || other.integration?.worktree === actual))) {
    throw new Error('Native session returned an unowned worktree');
  }
  await assertLinkedWorktree(config.repositoryPath, actual, runner, signal);
  store.update(job, { worktree: actual });
}

export async function prepareNativeDispatch(config: Config, store: Store, job: Job, api: Api, runner: Runner, signal: AbortSignal) {
  if (!config.nativeWorktree || job.worktree) return;
  const issue = await readIssue(api, config, job.number);
  const state = issue.state === 'closed' && (job.issueCompletionVerified || job.issueCompletionPending) ? 'open' : issue.state;
  if (issue.id !== job.id || issue.number !== job.number || !eligible({ ...issue, state }, config)) {
    throw new Error('Issue closed, label removed, or identity changed');
  }
  hydrateThread(config, store, job);
  if (job.threadId && !job.previousPrs?.length) {
    await hydrateWorkspace(config, store, job, runner, signal);
    return;
  }
  if (!job.baseSha) {
    const options = { cwd: config.repositoryPath, signal };
    const ref = `refs/remotes/${config.upstreamRemote}/${config.baseBranch}`;
    await runner('git', ['fetch', '--no-tags', '--no-write-fetch-head', config.upstreamRemote,
      `+refs/heads/${config.baseBranch}:${ref}`], options);
    const baseSha = (await runner('git', ['rev-parse', ref], options)).trim();
    if (!/^[a-f0-9]{40}$/.test(baseSha)) throw new Error('Invalid native Issue base revision');
    store.update(job, { baseSha });
  }
  const receipt = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase(), `native-worktree-${job.round ?? 1}.json`);
  const binding = await allocateNativeWorktree({
    ...config.nativeWorktree, endpoint: config.sharedDaemonSocket, repository: config.repositoryPath,
    baseSha: job.baseSha!, receipt, name: `IssueRelay · #${job.number}`,
  }, signal);
  if (Object.values(store.state.jobs).some(other => other.id !== job.id
      && (other.worktree === binding.worktree || other.threadId === binding.threadId))) {
    throw new Error('Native worktree or chat is already bound to another Issue');
  }
  store.update(job, { worktree: binding.worktree, nativeWorktreeThreadId: binding.threadId,
    threadId: job.threadId ?? binding.threadId, worktreesBefore: undefined });
}

export async function runNative(config: Config, store: Store, job: Job, signal: AbortSignal,
  resultFile: IssueResultFile, delivery?: DeliveryCommand, onCapacityChange?: () => void): Promise<Result> {
  const directory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const trigger = keepLatestMessage(job, config);
  const selected = (job.messages ?? []).filter(message => message.status === 'pending');
  for (const message of selected) message.status = 'sending';
  store.save();
  const trusted = trustedReplyAccounts(config, job);
  const notice = selected.length ? 'issue 已更新。' : '';
  const action = job.threadId ? '继续处理' : '处理';
  const task = {
    issue: job.number,
    repository: config.upstream,
    ...(config.provider === 'github' ? { provider: 'github', ghBin: config.ghBin ?? 'gh' } : { giteeBin: config.giteeBin ?? 'gitee' }),
    trustedReplyUsers: trusted,
    wakeComment: trigger && { id: trigger.id, author: trigger.author, updatedAt: trigger.observedAt },
    previousPr: job.pr ?? job.previousPrs?.at(-1),
    liveVerificationPending: job.liveVerificationPending,
    coverage: { scope: 'changed-branches', baseline: job.baseSha, minimumPercent: 80, artifact: 'Istanbul coverage-final.json' },
    skillPath: issueSkillPath,
    ...(delivery ? { delivery: { ...delivery, usage: 'Read the current skill. Write the result file, then call this command with deliver. Continue any needs-agent work in this session and submit its result. Finish only after delivered or a concrete blocker.' },
      committedCandidate: job.commit, completingIssue: Boolean(job.issueCompletionPending) } : {}),
    result: { schemaPath: resultFile.schemaPath, path: resultFile.resultPath },
  };
  try {
    return await withTaskManifest(task, manifestPath => sharedTurn<Result>({
      endpoint: config.sharedDaemonSocket, cwd: job.worktree, threadId: job.threadId, signal,
      codex: config.codex,
      workspaceWrite: Boolean(job.nativeWorktreeThreadId),
      log: path.join(directory, `codex-${job.attempts}.jsonl`), terminalHook: true,
      prompt: `${agentDeliveryPolicy}\n${notice}${action} Issue ${job.number}。\n读取任务清单 ${JSON.stringify(manifestPath)}。`,
      readDeliveredResult: () => delivery && job.status === 'done' ? job.result : undefined,
      onBackgroundWait: waiting => {
        store.update(job, { waitingForTerminalHook: waiting || undefined });
        onCapacityChange?.();
      },
      readResult: () => {
        if (delivery && job.status === 'done' && job.result) return job.result;
        const value = resultFile.readResult();
        validateResult(value);
        assertPublicResult(value);
        if (value.worktreePath !== job.worktree) throw new Error('Issue result names a different worktree');
        return value;
      },
      bind: threadId => store.update(job, { threadId }),
      accepted: () => {
        for (const message of selected) if (message.status === 'sending') message.status = 'delivered';
        store.save();
      },
    }));
  } catch (error) {
    reconcileMessages(config, store, job);
    throw error;
  }
}
