import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_COMMENT_WAKE_RULES, isResumeComment, matchesIssue } from './agent-automation-rules.ts';
import type { CommentWakeRule, IssueCandidate, IssueCompletionPolicy } from './agent-automation-rules.ts';
import { validKubernetesExecution } from './issue-relay-kubernetes-executor.ts';
import type { KubernetesAttempt, KubernetesExecution } from './issue-relay-kubernetes-executor.ts';
import { validNativeWorktree } from './issue-relay-native-worktree.ts';
import type { NativeWorktree } from './issue-relay-native-worktree.ts';
import type { ResourceAdmission, ResourceAdmissionStatus } from './issue-relay-resource-admission.ts';
export { isResumeComment, mentionsAccount } from './agent-automation-rules.ts';

export type CodexSettings = { model: string; effort: string; serviceTier: string | null };
export type Provider = 'gitee' | 'github';

export type Config = {
  repositoryPath: string; stateDirectory: string; upstream: string; fork: string;
  upstreamRemote: string; forkRemote: string; baseBranch: string; label: string;
  intervalSeconds: number; jobTimeoutSeconds: number;
  provider?: Provider; giteeBin?: string; ghBin?: string; githubLogin?: string;
  githubPrCi?: { workflow: string; requiredJob: string };
  githubIssueLifecycle?: boolean;
  githubPrAttachments?: boolean;
  githubAutoMerge?: boolean;
  kubernetesExecution?: KubernetesExecution;
  maxConcurrentJobs?: number;
  resourceAdmission?: ResourceAdmission;
  evidenceRepository?: string;
  onVerifiedDelivery?: IssueCompletionPolicy['onVerifiedDelivery'];
  frontendPaths?: string[];
  integrationPaths?: string[];
  sharedDaemonSocket: string;
  nativeWorktree?: NativeWorktree;
  codex?: CodexSettings;
  trustedReplyUsers?: string[]; commentWatchSince?: string; commentWakeRules?: CommentWakeRule[];
};
export type Issue = IssueCandidate & {
  title: string; body: string | null; html_url: string;
  status?: { category: string } | null;
  user?: { login: string };
  closed_at?: string | null; closed_by?: { login: string } | null; state_reason?: string | null;
};
export type Result = {
  status: 'ready' | 'blocked' | 'answered'; worktreePath: string; title: string; body: string; reason: string;
  tests: { command: string; args: string[] }[];
  verification?: Verification[]; artifacts?: Artifact[];
  blocker?: Blocker | null;
  liveVerification?: 'pending' | 'passed';
};
export type Blocker = {
  kind: 'technical' | 'external-wait' | 'business-fact' | 'private-access' | 'new-permission';
  missing: string; evidence: string[]; attempted: string[];
  permission: 'none' | 'production-access' | 'environment-configuration-write' | 'new-paid-operation' | 'destructive-operation';
};
export function isHumanBlocker(blocker: Blocker | null | undefined) {
  return Boolean(blocker && ['business-fact', 'private-access', 'new-permission'].includes(blocker.kind)
    && typeof blocker.missing === 'string' && blocker.missing.trim()
    && Array.isArray(blocker.evidence) && blocker.evidence.length && blocker.evidence.every(item => typeof item === 'string' && item.trim())
    && Array.isArray(blocker.attempted) && blocker.attempted.length && blocker.attempted.every(item => typeof item === 'string' && item.trim())
    && (blocker.kind === 'new-permission' ? ['production-access', 'environment-configuration-write', 'new-paid-operation', 'destructive-operation'].includes(blocker.permission) : blocker.permission === 'none'));
}
export const verificationKinds = ['boundary', 'black-box', 'white-box', 'integration', 'e2e'] as const;
export type Verification = { kind: typeof verificationKinds[number]; status: 'passed' | 'not-applicable'; reason: string; testIndexes: number[] };
export type Artifact = { kind: 'coverage' | 'screenshot' | 'recording' | 'gif' | 'browser-report'; path: string; sha256: string; scenario: string };
export type Job = {
  id: number; number: string; status: 'queued' | 'running' | 'attention' | 'awaiting-input' | 'done' | 'skipped';
  phase: string; attempts: number; updatedAt: string; branch: string; worktree: string;
  baseSha?: string; commit?: string; pr?: string; error?: string; result?: Result;
  prCi?: GitHubPrCi;
  kubernetesAttempt?: KubernetesAttempt;
  githubAttachments?: { sourceCommit: string; verifiedAt: string };
  githubPrCopyHead?: string;
  githubMerge?: import('./issue-relay-github-merge.ts').GitHubMerge;
  worktreesBefore?: string[];
  nativeWorktreeThreadId?: string;
  integration?: { baseSha: string; worktree: string; commit?: string; result?: Result };
  threadId?: string; reporter?: string; agentBaseSha?: string; previousCommit?: string;
  sessionDelivering?: boolean;
  waitingForTerminalHook?: boolean;
  messages?: { id: number; author: string; body: string; version?: string; edited?: boolean; observedAt?: string; status: 'pending' | 'sending' | 'delivered' | 'superseded' }[];
  pendingInput?: { key: string; reason: string; blocker?: Blocker; needsReview?: boolean };
  pendingNotice?: string;
  notices?: Record<string, { body: string; attempted?: boolean; commentId?: number; attempts?: number; lastAttemptAt?: string; absentScans?: number; lastScanAt?: string }>;
  issueProgressState?: { round: number; status: 'pending' | 'requested' | 'verified' | 'unconfirmed'; error?: string };
  issueCompletionPending?: string;
  issueCompletionVerified?: boolean;
  githubIssueClosedPr?: string;
  githubIssueAutoClosedAt?: string | null;
  githubIssueCloseRequestedAt?: string;
  liveVerificationPending?: boolean;
  issueCompletionPolicy?: IssueCompletionPolicy;
  validationReceipt?: { commit: string; tree: string; validatedAt: string; verification: Verification[]; artifacts: Artifact[]; tests: Result['tests'] };
  publication?: { sourceCommit: string; result: import('./issue-relay-publication.ts').PublicationResult; verifiedAt?: string };
  autoRecoveryCount?: number;
  round?: number; previousPrs?: string[];
  answerKey?: string;
  recoveryPending?: { phase: string; reason: string };
  interruption?: { messageKey: string; requestedAt: string; phase: string; attempt: number; cleanupGroup?: number };
  commitIntent?: { parent: string; tree: string };
  remoteBaseSha?: string;
  resumePriority?: boolean;
  attemptedMessageKey?: string;
  answerBaseline?: { head: string; index: string; diff: string; untracked: string; dirty: boolean };
};
export type GitHubPrCi = {
  headSha: string;
  workflow: string;
  requiredJob: string;
  status: 'waiting' | 'running' | 'passed' | 'failed' | 'startup_failure';
  runId?: number;
  attempt?: number;
  conclusion?: string;
};
export type State = {
  version: 1; upstream: string; provider?: Provider; jobs: Record<string, Job>;
  executionUsage?: { activeJobs: number; ownedJobs: number; waitingForTerminalHook: number; codexActiveJobs: number; codexTrackingReady: boolean };
  resourceAdmission?: ResourceAdmissionStatus;
  lastPollAt?: string; lastPollCount?: number; lastPollError?: string;
  lastPollSource?: 'host' | 'kubernetes';
  kubernetesIssueCompletionPolicy?: IssueCompletionPolicy;
  commentsSince?: string;
  commentsWatchStart?: string; lastCommentReconcileAt?: string;
  lastConversationError?: string;
  lastPrCiError?: string;
  autonomyPolicyVersion?: number;
};
export type RunOptions = {
  cwd?: string; input?: string; log?: string; timeoutMs?: number; signal?: AbortSignal;
  env?: NodeJS.ProcessEnv; allowedExitCodes?: number[];
  finishOnInterrupt?: boolean;
};
export type Runner = (command: string, args: string[], options?: RunOptions) => Promise<string>;
export type Api = <T = any>(endpoint: string, method?: string, body?: unknown) => Promise<T>;

export function providerName(config: Config) { return config.provider === 'github' ? 'GitHub' : 'Gitee'; }
export function identityKey(config: Config, name: string) { return config.provider === 'github' ? name.toLowerCase() : name; }
export function sameIdentity(config: Config, actual: unknown, expected: string) {
  return typeof actual === 'string' && identityKey(config, actual) === identityKey(config, expected);
}
export function sameRepository(config: Config) { return sameIdentity(config, config.fork, config.upstream); }
export function deliveryLogin(config: Config) {
  return config.provider === 'github' && config.githubLogin ? config.githubLogin : config.fork.split('/')[0];
}

export function replyTriggerInstruction(rules: readonly CommentWakeRule[] = DEFAULT_COMMENT_WAKE_RULES) {
  const { mention, command } = rules[0];
  if (command) return `回复时请以 ${command} 开头${mention ? `并提及 @${mention}` : ''}。`;
  return `回复时请提及 ${mention}。`;
}

export function trustedReplyAccounts(config: Config, job: Job) {
  return [...new Set([deliveryLogin(config), config.upstream.split('/')[0], job.reporter, ...(config.trustedReplyUsers ?? [])]
    .filter((account): account is string => Boolean(account)).map(account => identityKey(config, account)))];
}

export function discardUnmatchedMessages(job: Job, config: Config) {
  const trusted = trustedReplyAccounts(config, job);
  let changed = false;
  for (const message of job.messages ?? []) {
    if (message.status === 'pending' && (!trusted.includes(identityKey(config, message.author)) || !isResumeComment(message.body, config.commentWakeRules))) {
      message.status = 'superseded'; changed = true;
    }
  }
  return changed;
}

export class IssueInterrupt extends Error {
  constructor() { super('New Issue mention interrupted the current execution'); this.name = 'IssueInterrupt'; }
}

export function processGroupAlive(pid: number) {
  if (process.platform === 'linux') return fs.readdirSync('/proc').some(name => {
    if (!/^\d+$/.test(name)) return false;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return Number(fields[2]) === pid && !['Z', 'X'].includes(fields[0]);
    } catch { return false; }
  });
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

export function latestPendingMessage(job: Job, config: Config) {
  const trusted = trustedReplyAccounts(config, job);
  return (job.messages ?? []).filter(message => message.status === 'pending' && trusted.includes(identityKey(config, message.author))
    && isResumeComment(message.body, config.commentWakeRules))
    .sort((a, b) => (Date.parse(a.observedAt ?? '') || 0) - (Date.parse(b.observedAt ?? '') || 0) || a.id - b.id).at(-1);
}

export function keepLatestMessage(job: Job, config: Config) {
  discardUnmatchedMessages(job, config);
  const latest = latestPendingMessage(job, config);
  for (const message of job.messages ?? []) if (message.status === 'pending' && message !== latest) message.status = 'superseded';
  return latest;
}

export function messageKey(message: NonNullable<Job['messages']>[number]) {
  return JSON.stringify([message.id, message.version ?? message.body]);
}

export function atomicJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

export function validateConfig(config: Config): Config {
  for (const key of ['repositoryPath', 'stateDirectory'] as const) {
    if (!path.isAbsolute(config[key])) throw new Error(`${key} must be absolute`);
  }
  for (const key of ['upstream', 'fork'] as const) {
    if (!/^[a-zA-Z0-9_][\w.-]*\/[a-zA-Z0-9_][\w.-]*$/.test(config[key])) throw new Error(`Invalid ${key}`);
  }
  for (const key of ['upstreamRemote', 'forkRemote', 'baseBranch'] as const) {
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(config[key])) throw new Error(`Invalid ${key}`);
  }
  if (config.provider !== undefined && !['gitee', 'github'].includes(config.provider)) throw new Error('Invalid provider');
  if (config.provider === 'github' && sameRepository(config)) {
    if (!config.githubLogin) throw new Error('githubLogin is required when publishing branches in the upstream repository');
  } else if (sameRepository(config) || config.upstreamRemote === config.forkRemote) throw new Error('Fork must be separate');
  if (config.githubLogin !== undefined && (typeof config.githubLogin !== 'string' || !/^[a-z\d]+(?:-[a-z\d]+)*$/i.test(config.githubLogin)
    || !sameRepository(config) && !sameIdentity(config, config.githubLogin, config.fork.split('/')[0]))) throw new Error('Invalid githubLogin');
  if (config.githubPrCi !== undefined) {
    const check = config.githubPrCi;
    if (config.provider !== 'github' || !check || typeof check.workflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(check.workflow)
      || typeof check.requiredJob !== 'string' || !check.requiredJob.trim() || /[\r\n]/.test(check.requiredJob)) {
      throw new Error('githubPrCi requires a GitHub workflow filename and required job name');
    }
  }
  if (config.githubPrAttachments !== undefined && (typeof config.githubPrAttachments !== 'boolean'
    || config.githubPrAttachments && (config.provider !== 'github' || config.evidenceRepository !== undefined))) {
    throw new Error('githubPrAttachments requires GitHub and cannot be combined with evidenceRepository');
  }
  if (config.githubAutoMerge !== undefined && (typeof config.githubAutoMerge !== 'boolean'
    || config.githubAutoMerge && (config.provider !== 'github' || !sameRepository(config) || !config.githubPrCi
      || config.onVerifiedDelivery === 'mark-completed'))) {
    throw new Error('githubAutoMerge requires same-repository GitHub delivery, githubPrCi, and an Issue that stays open at delivery');
  }
  if (config.kubernetesExecution !== undefined && (config.provider !== 'github' || !sameRepository(config)
    || !validKubernetesExecution(config.kubernetesExecution))) {
    throw new Error('kubernetesExecution requires same-repository GitHub delivery, a pinned image and explicit worker mounts');
  }
  if (typeof config.label !== 'string' || !config.label.trim() || /[\r\n,]/.test(config.label)) throw new Error('Invalid label');
  const maxTimerSeconds = Math.floor(2_147_483_647 / 1000); // Node timers accept signed 32-bit millisecond delays.
  if (!Number.isInteger(config.intervalSeconds) || config.intervalSeconds < 60 || config.intervalSeconds > maxTimerSeconds) {
    throw new Error('Invalid intervalSeconds');
  }
  if (!Number.isInteger(config.jobTimeoutSeconds) || config.jobTimeoutSeconds < 60 || config.jobTimeoutSeconds > maxTimerSeconds) {
    throw new Error('Invalid jobTimeoutSeconds');
  }
  config.maxConcurrentJobs ??= 3;
  if (typeof config.sharedDaemonSocket !== 'string' || !path.isAbsolute(config.sharedDaemonSocket)) {
    throw new Error('sharedDaemonSocket must be an absolute path to the shared Codex daemon');
  }
  if (config.nativeWorktree !== undefined && !validNativeWorktree(config.nativeWorktree)) {
    throw new Error('nativeWorktree requires absolute codexBin and codexHome paths');
  }
  if (config.codex !== undefined) {
    const settings = config.codex;
    const isSetting = (value: unknown) => typeof value === 'string' && /^[\w.-]+$/.test(value);
    if (!settings || !isSetting(settings.model) || !isSetting(settings.effort)
      || settings.serviceTier !== null && !isSetting(settings.serviceTier)) {
      throw new Error('codex requires model, effort and serviceTier (null for standard speed)');
    }
    config.codex = { model: settings.model, effort: settings.effort, serviceTier: settings.serviceTier };
  }
  if (!Number.isInteger(config.maxConcurrentJobs) || config.maxConcurrentJobs < 1 || config.maxConcurrentJobs > 8) {
    throw new Error('maxConcurrentJobs must be an integer from 1 to 8');
  }
  if (config.resourceAdmission !== undefined) {
    const policy = config.resourceAdmission;
    if (!policy || !Number.isSafeInteger(policy.reserveMemoryMiB) || policy.reserveMemoryMiB < 1
      || !Number.isSafeInteger(policy.memoryPerJobMiB) || policy.memoryPerJobMiB < 1
      || !Number.isSafeInteger(policy.cpuPerJob) || policy.cpuPerJob < 1
      || !Number.isFinite(policy.maxLoadPerCpu) || policy.maxLoadPerCpu <= 0) {
      throw new Error('resourceAdmission requires positive integer reserveMemoryMiB, memoryPerJobMiB and cpuPerJob, and positive maxLoadPerCpu');
    }
  }
  config.trustedReplyUsers ??= [];
  for (const key of ['trustedReplyUsers'] as const) {
    if (!Array.isArray(config[key]) || config[key]!.some(value => !/^[\w.-]+$/.test(value))) throw new Error(`Invalid ${key}`);
  }
  if (config.commentWatchSince && !Number.isFinite(Date.parse(config.commentWatchSince))) throw new Error('Invalid commentWatchSince');
  const rules = config.commentWakeRules;
  if (rules !== undefined && (!Array.isArray(rules) || !rules.length || rules.some(rule => !rule || typeof rule !== 'object'
    || Object.keys(rule).some(key => key !== 'mention' && key !== 'command')
    || rule.mention === undefined && rule.command === undefined
    || rule.mention !== undefined && (typeof rule.mention !== 'string' || !/^[\w.-]+$/.test(rule.mention))
    || rule.command !== undefined && (typeof rule.command !== 'string' || !/^\/[a-z][a-z0-9-]*$/.test(rule.command))))) {
    throw new Error('commentWakeRules must contain rules with a mention, a slash command, or both');
  }
  if (config.evidenceRepository !== undefined
    && (typeof config.evidenceRepository !== 'string' || !/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(config.evidenceRepository))) {
    throw new Error('evidenceRepository must name a GitHub owner/repository');
  }
  if (config.onVerifiedDelivery !== undefined && !['mark-completed', 'leave-open'].includes(config.onVerifiedDelivery)) {
    throw new Error('Invalid onVerifiedDelivery');
  }
  if (config.githubIssueLifecycle !== undefined && (typeof config.githubIssueLifecycle !== 'boolean'
    || config.githubIssueLifecycle && (config.provider !== 'github' || config.onVerifiedDelivery === 'mark-completed'))) {
    throw new Error('githubIssueLifecycle requires GitHub and an Issue that stays open after delivery');
  }
  for (const key of ['frontendPaths', 'integrationPaths'] as const) {
    const prefixes = config[key];
    if (prefixes !== undefined && (!Array.isArray(prefixes) || prefixes.some(prefix =>
      typeof prefix !== 'string' || !/^(?:[a-zA-Z0-9_][\w.-]*\/)+$/.test(prefix)))) {
      throw new Error(`${key} must contain repository-relative directory prefixes ending in /`);
    }
  }
  for (const key of ['ghBin', 'giteeBin'] as const) {
    const value = config[key];
    const required = key === 'giteeBin' && config.provider !== 'github';
    if ((required || value !== undefined) && (typeof value !== 'string' || !value.trim())) throw new Error(`Invalid ${key}`);
  }
  return config;
}

// Serialize only the shared operation passed by the caller.
// A rejected operation must not poison the queue or allow a timed-out waiter to write.
export class RepositoryMutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = this.tail.then(() => { signal?.throwIfAborted(); return operation(); });
    this.tail = result.catch(() => {});
    return result;
  }
}

// Process groups ensure a timeout/shutdown also stops Codex's test and shell children.
export const run: Runner = (command, args, options = {}) => new Promise((resolve, reject) => {
  if (options.signal?.aborted) return reject(options.signal.reason ?? new Error('Operation cancelled'));
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15' };
  for (const key of Object.keys(env)) if (/^CODEX_(?:THREAD|SESSION|TOOL_CALL|CI|PERMISSION_PROFILE)/.test(key)) delete env[key];
  const log = options.log ? fs.openSync(options.log, 'a', 0o600) : undefined;
  const child = spawn(command, args, { cwd: options.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', failure: Error | undefined, killTimer: NodeJS.Timeout | undefined;
  const kill = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch {} };
  const stop = (reason: Error) => {
    if (failure) return;
    failure = reason;
    kill(reason instanceof IssueInterrupt ? 'SIGINT' : 'SIGTERM');
    killTimer = setTimeout(() => kill('SIGKILL'), 5000);
  };
  const onAbort = () => {
    const gitWrite = /^git(?:\.exe)?$/i.test(path.basename(command)) && ['add', 'commit', 'switch', 'merge', 'push', 'fetch', 'update-ref'].includes(args[0]);
    if ((options.finishOnInterrupt || gitWrite) && options.signal?.reason instanceof IssueInterrupt) return;
    stop(options.signal?.reason instanceof IssueInterrupt ? options.signal.reason : new Error('Operation timed out or cancelled'));
  };
  const timer = setTimeout(() => stop(new Error('Operation timed out')), options.timeoutMs ?? 120_000);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdout.on('data', (chunk: Buffer) => {
    if (log !== undefined) fs.writeSync(log, chunk);
    stdout += chunk.toString();
    if (stdout.length > 32 * 1024 * 1024) { stdout = stdout.slice(-32 * 1024 * 1024); if (!options.log) stop(new Error('Command output exceeded its bound')); }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (log !== undefined) fs.writeSync(log, chunk);
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(options.input);
  child.on('error', error => { failure = error; });
  child.on('close', async (code, signal) => {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    if (log !== undefined) fs.closeSync(log);
    // Do not resume a worktree while an old child can still write into it.
    if (failure && killTimer && child.pid) {
      const alive = () => processGroupAlive(child.pid!);
      const deadline = Date.now() + 6000;
      while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      if (alive()) { failure = new Error('Interrupted process group has not exited; refusing concurrent resume'); failure.name = 'ProcessCleanupFailure'; Object.assign(failure, { processGroupId: child.pid }); }
    }
    if (killTimer) clearTimeout(killTimer);
    if (failure) reject(failure);
    else if (code !== 0 && !options.allowedExitCodes?.includes(code ?? -1)) {
      reject(new Error(`${path.basename(command)} exited ${code ?? signal}: ${(stderr.trim() || stdout).slice(-2000)}`));
    }
    else resolve(stdout);
  });
});

export class GitHubApiError extends Error {
  readonly retryAt?: number;
  constructor(message: string, retryAt?: number) {
    super(message);
    this.retryAt = retryAt;
  }
}

function parseGitHubResponse(output: string) {
  const boundary = /\r?\n\r?\n/.exec(output);
  if (!boundary) throw new GitHubApiError('GitHub CLI did not return an HTTP response');
  const [statusLine, ...headerLines] = output.slice(0, boundary.index).split(/\r?\n/);
  const status = Number(/^HTTP\/\S+ (\d{3})/.exec(statusLine)?.[1]);
  const response = output.slice(boundary.index + boundary[0].length);
  if (status >= 200 && status < 300) return JSON.parse(response || 'null');
  const headers = new Headers();
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  const retryAfter = headers.get('retry-after');
  const reset = headers.get('x-ratelimit-remaining') === '0' ? Number(headers.get('x-ratelimit-reset')) * 1000 : 0;
  const retry = retryAfter === null ? 0 : /^\d+$/.test(retryAfter)
    ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  let message;
  try { message = JSON.parse(response)?.message; } catch {}
  throw new GitHubApiError(`GitHub HTTP ${status}: ${message ?? 'request failed'}`, Math.max(reset || 0, retry || 0));
}

export function createApi(config: Config, runner: Runner = run, signal?: AbortSignal): Api {
  return async (endpoint, method = 'GET', body) => {
    if (!endpoint.startsWith('/') || endpoint.startsWith('//')) throw new Error(`Expected relative ${providerName(config)} API endpoint`);
    const options = { timeoutMs: 45_000, signal, finishOnInterrupt: method !== 'GET' };
    if (config.provider === 'github') {
      const args = ['api', '--hostname', 'github.com', '--method', method, endpoint];
      if (body !== undefined) args.push('--input', '-');
      const withHeaders = config.githubIssueLifecycle || config.githubAutoMerge;
      if (withHeaders) {
        args.push('--include');
        if (config.githubIssueLifecycle && /\/issues\/\d+$/.test(endpoint)) args.push('--header', 'X-GitHub-Api-Version: 2026-03-10');
      }
      const output = await runner(config.ghBin ?? 'gh', args, { ...options, input: body === undefined ? undefined : JSON.stringify(body),
        ...(withHeaders ? { allowedExitCodes: [1] } : {}) });
      return withHeaders ? parseGitHubResponse(output) : JSON.parse(output);
    }
    const args = ['--hostname', 'gitee.com', '--no-tui', 'api', endpoint, '--method', method];
    if (body !== undefined) args.push('--body', JSON.stringify(body));
    return JSON.parse(await runner(config.giteeBin ?? 'gitee', args, options));
  };
}

export async function pages<T>(api: Api, endpoint: string): Promise<T[]> {
  const result: T[] = [];
  for (let page = 1; page <= 1000; page++) {
    const batch = await api<T[]>(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Issue provider returned a non-array page');
    result.push(...batch);
    if (batch.length < 100) return result;
  }
  throw new Error('API pagination exceeded bound; refusing an incomplete scan');
}

export function eligible(issue: Issue, config: Config) {
  return matchesIssue(issue, config.label);
}

type GitHubIssue = Omit<Issue, 'number'> & { number: number; pull_request?: unknown };

function githubIssue(issue: GitHubIssue): Issue | undefined {
  if (!('pull_request' in issue) && Number.isSafeInteger(issue.number) && issue.number > 0) return { ...issue, number: String(issue.number) };
}

export async function readIssue(api: Api, config: Config, number: string): Promise<Issue> {
  const endpoint = `/repos/${config.upstream}/issues/${number}`;
  if (config.provider !== 'github') return api<Issue>(endpoint);
  const issue = githubIssue(await api<GitHubIssue>(endpoint));
  if (!issue) throw new Error(`GitHub #${number} is not an Issue`);
  return issue;
}

export async function readIssueCandidates(api: Api, config: Config) {
  const label = encodeURIComponent(config.label);
  const endpoint = `/repos/${config.upstream}/issues?state=all&labels=${label}&sort=created&direction=asc`;
  if (config.provider !== 'github') return pages<Issue>(api, endpoint);
  const result = await pages<GitHubIssue>(api, endpoint);
  return result.map(githubIssue).filter((issue): issue is Issue => issue !== undefined);
}

export async function listIssues(api: Api, config: Config) {
  const result = await readIssueCandidates(api, config);
  return result.filter(issue => eligible(issue, config));
}

export class Store {
  file: string;
  state: State;
  constructor(config: Config, file = path.join(config.stateDirectory, 'state.json')) {
    this.file = file;
    const provider = config.provider ?? 'gitee';
    this.state = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { version: 1, upstream: config.upstream, ...(provider === 'github' ? { provider } : {}), jobs: {} };
    if (this.state.version !== 1 || (this.state.provider ?? 'gitee') !== provider || this.state.upstream !== config.upstream
      || !this.state.jobs || Array.isArray(this.state.jobs)) {
      throw new Error('Invalid state file or repository mismatch');
    }
  }
  save() { atomicJson(this.file, this.state); }
  update(job: Job, values: Partial<Job>) {
    Object.assign(job, values, { updatedAt: new Date().toISOString() });
    this.save();
  }
  recover(configuresKubernetesRecovery = false) {
    const interrupted: Job[] = [];
    let retiredRetries = false;
    for (const job of Object.values(this.state.jobs)) {
      const legacy = job as Job & { retryAfter?: string; technicalFailureCount?: number };
      if ('retryAfter' in legacy || 'technicalFailureCount' in legacy) {
        delete legacy.retryAfter;
        delete legacy.technicalFailureCount;
        retiredRetries = true;
      }
      if (job.status === 'attention' && job.phase === 'technical-retry') {
        job.phase = 'technical-failure';
        job.error ??= job.recoveryPending?.reason;
        delete job.recoveryPending;
        retiredRetries = true;
      }
      if (job.status === 'running' && !(configuresKubernetesRecovery && job.kubernetesAttempt)) {
        this.update(job, { status: 'attention', error: 'Execution interrupted; native thread and external write state need reconciliation.' });
        interrupted.push(job);
      }
    }
    if (retiredRetries) this.save();
    return interrupted;
  }
  enqueue(issues: Issue[], config: Config) {
    let added = 0;
    for (const issue of issues) {
      if (!eligible(issue, config) || this.state.jobs[String(issue.id)]) continue;
      this.state.jobs[String(issue.id)] = {
        id: issue.id, number: issue.number, status: 'queued', phase: 'prepare', attempts: 0,
        updatedAt: new Date().toISOString(), branch: `codex/issue-relay-${issue.number.toLowerCase()}`,
        worktree: '',
        reporter: issue.user?.login,
      };
      added++;
    }
    if (added) this.save();
    return added;
  }
}

export const resultSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['ready', 'blocked', 'answered'] }, worktreePath: { type: 'string' }, title: { type: 'string' },
    body: { type: 'string' }, reason: { type: 'string' },
    liveVerification: { type: 'string', enum: ['pending', 'passed'] },
    tests: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } }, required: ['command', 'args'] } },
    verification: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: [...verificationKinds] }, status: { type: 'string', enum: ['passed', 'not-applicable'] }, reason: { type: 'string' },
      testIndexes: { type: 'array', items: { type: 'integer', minimum: 0 } },
    }, required: ['kind', 'status', 'reason', 'testIndexes'] } },
    artifacts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: ['coverage', 'screenshot', 'recording', 'gif', 'browser-report'] }, path: { type: 'string' },
      sha256: { type: 'string' }, scenario: { type: 'string' },
    }, required: ['kind', 'path', 'sha256', 'scenario'] } },
    blocker: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: ['technical', 'external-wait', 'business-fact', 'private-access', 'new-permission'] },
      missing: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } }, attempted: { type: 'array', items: { type: 'string' } },
      permission: { type: 'string', enum: ['none', 'production-access', 'environment-configuration-write', 'new-paid-operation', 'destructive-operation'] },
    }, required: ['kind', 'missing', 'evidence', 'attempted', 'permission'] }] },
  }, required: ['status', 'worktreePath', 'title', 'body', 'reason', 'tests', 'verification', 'artifacts', 'blocker'],
};

export function validateResult(value: any): asserts value is Result {
  if (!value || !['ready', 'blocked', 'answered'].includes(value.status) || ['worktreePath', 'title', 'body', 'reason'].some(key => typeof value[key] !== 'string')
    || !Array.isArray(value.tests) || value.tests.length > 20
    || value.tests.some((test: any) => !test || typeof test.command !== 'string' || !test.command || !Array.isArray(test.args)
      || test.args.some((arg: unknown) => typeof arg !== 'string'))) throw new Error('Invalid Codex result');
  if (value.liveVerification !== undefined && (value.liveVerification === 'pending' ? value.status === 'blocked'
    : value.liveVerification !== 'passed' || value.status !== 'answered' || !value.body.trim())) {
    throw new Error('Live verification must be pending on a delivery or passed in an evidence-bearing answer');
  }
  if (value.status === 'ready' && (!path.isAbsolute(value.worktreePath) || !value.title.trim() || value.title.length > 200 || !value.body.trim() || !value.tests.length)) {
    throw new Error('Ready result must include a PR title, body and executable regression checks');
  }
  if (value.status === 'ready') {
    if (!Array.isArray(value.verification) || value.verification.length !== verificationKinds.length
      || verificationKinds.some(kind => value.verification.filter((check: any) => check?.kind === kind).length !== 1)
      || value.verification.some((check: any) => !['passed', 'not-applicable'].includes(check.status) || typeof check.reason !== 'string' || !check.reason.trim()
        || !Array.isArray(check.testIndexes) || check.testIndexes.some((i: unknown) => !Number.isInteger(i) || Number(i) < 0 || Number(i) >= value.tests.length)
        || (check.status === 'passed' ? !check.testIndexes.length : check.testIndexes.length))
      || !Array.isArray(value.artifacts) || value.artifacts.length > 100
      || value.artifacts.some((artifact: any) => !artifact || !['coverage', 'screenshot', 'recording', 'gif', 'browser-report'].includes(artifact.kind)
        || typeof artifact.path !== 'string' || !path.isAbsolute(artifact.path) || !/^[a-f0-9]{64}$/.test(artifact.sha256)
        || typeof artifact.scenario !== 'string' || !artifact.scenario.trim())) {
      throw new Error('Ready result requires five scoped verification records, executable test references and hashed artifacts');
    }
  }
}
