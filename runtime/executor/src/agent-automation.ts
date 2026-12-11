import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createApi, deliveryLogin, isHumanBlocker, IssueInterrupt, latestPendingMessage, listIssues, messageKey, pages, providerName, run, sameIdentity, sameRepository, Store, validateConfig } from './issue-relay-core.ts';
import { processJob, verifyRepository } from './issue-relay-delivery.ts';
import { acknowledgeDispatch, consumeRetryRequests, controlDirectory, dispatchRequest, dispatchStatus, pendingRetryRequests, requestDispatch, requestRetry, waitForDrain } from './issue-relay-control.ts';
import type { Api, Config, Job, Runner } from './issue-relay-core.ts';
import { pollConversations, scheduleMessages } from './issue-relay-conversation.ts';
import { superviseFailure } from './issue-relay-supervision.ts';
import { prepareNativeDispatch, reconcileMessages } from './issue-relay-native.ts';
import { prepareInterruptedResume } from './issue-relay-interruption.ts';
import { recordTechnicalFailure, reviewLegacyQuestions } from './issue-relay-autonomy.ts';
import { trackGitHubPulls } from './issue-relay-pr-ci.ts';
import { startListenerBridge } from './agent-automation-bridge.ts';
import type { AcceptedObservation } from './agent-automation-bridge.ts';
import type { IssueCompletionPolicy } from './agent-automation-rules.ts';
import { kubernetesJobs } from './issue-relay-kubernetes-api.ts';
import { assignKubernetesAttempt, executeKubernetesAttempt } from './issue-relay-kubernetes-executor.ts';
import { watchCodexActivity } from './issue-relay-codex-activity.ts';
import type { CodexActivity } from './issue-relay-codex-activity.ts';
import { assessResourceAdmission, readHostResources } from './issue-relay-resource-admission.ts';

const script = fileURLToPath(import.meta.url);
const configFile = path.resolve(process.env.ISSUE_RELAY_CONFIG
  ?? path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'issue-relay', 'config.json'));
export const serviceName = 'issue-relay.service';

export function userBusEnvironment(env = process.env, uid = process.getuid?.(), exists = fs.existsSync): NodeJS.ProcessEnv {
  const runtime = env.XDG_RUNTIME_DIR ?? (uid === undefined ? undefined : path.join('/run/user', String(uid)));
  if (!runtime || !exists(path.join(runtime, 'bus'))) return {};
  return {
    ...(!env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: runtime } : {}),
    ...(!env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtime, 'bus')}` } : {}),
  };
}

export function servicePath(envPath: string) {
  return [...new Set(envPath.split(path.delimiter).filter(entry => path.isAbsolute(entry)
    && !/[\\/]\.codex[\\/](?:tmp[\\/]|packages[\\/]app-server-daemon[\\/])/.test(entry)))].join(path.delimiter);
}

export class Scheduler {
  config: Config;
  store: Store;
  api: Api;
  worker: (job: Job, signal: AbortSignal) => Promise<void>;
  active = new Map<number, Promise<void>>();
  executions = new Map<number, { controller: AbortController; inputKey?: string }>();
  draining?: Promise<void>;
  private finishDrain?: () => void;
  polling?: Promise<void>;
  stopping = false;
  controller = new AbortController();
  private codexActivity?: CodexActivity;
  private capacityRequested = false;
  private issueCompletionPolicy?: IssueCompletionPolicy;
  hooks: { poll?: (observed?: AcceptedObservation) => Promise<void>; afterWork?: (job: Job) => Promise<void>;
    readHostResources?: typeof readHostResources;
    externalWorkers?: boolean;
    requireKubernetesIssuePolicy?: boolean;
    onFailure?: (job: Job, error: unknown, signal: AbortSignal) => Promise<void>;
    onInterrupted?: (job: Job, signal: AbortSignal) => Promise<void>;
    onInterruptionError?: (job: Job) => Promise<void> };
  constructor(config: Config, store: Store, api: Api, worker: Scheduler['worker'], hooks: Scheduler['hooks'] = {}) {
    this.config = config; this.store = store; this.api = api; this.worker = worker;
    this.hooks = hooks;
  }
  consumeControls() {
    this.acknowledgeDispatch();
    const count = consumeRetryRequests(this.config, this.store);
    if (count) console.log(`Requeued ${count} paused issue(s) without interrupting active workers`);
    return count;
  }
  poll(observed?: AcceptedObservation) {
    if (this.polling || this.stopping) return this.polling ?? Promise.resolve();
    this.reconnectWorkers();
    this.consumeControls();
    if (dispatchRequest(this.config)?.paused) return Promise.resolve();
    this.polling = (async () => {
      const issues = observed?.issues ?? await listIssues(this.api, this.config);
      if (this.stopping) return;
      if (observed) {
        this.issueCompletionPolicy = observed.issueCompletionPolicy;
        this.store.state.kubernetesIssueCompletionPolicy = observed.issueCompletionPolicy;
      }
      const added = this.store.enqueue(issues, this.config);
      try { await this.hooks.poll?.(observed); this.store.state.lastConversationError = undefined; }
      catch (error) { this.store.state.lastConversationError = error instanceof Error ? error.message : String(error); }
      this.interruptForMessages();
      Object.assign(this.store.state, { lastPollAt: new Date().toISOString(), lastPollCount: issues.length, lastPollError: undefined,
        lastPollSource: observed ? 'kubernetes' : 'host' });
      this.store.save();
      if (added) console.log(`Queued ${added} issue-relay issue(s)`);
    })().catch(error => {
      this.store.state.lastPollError = error instanceof Error ? error.message : String(error);
      this.store.save();
      throw error;
    }).finally(() => { this.polling = undefined; this.acknowledgeDispatch(); });
    return this.polling;
  }
  private acknowledgeDispatch() {
    const { reservedJobs: _reservedJobs, ...usage } = this.executionUsage();
    if (this.codexActivity && JSON.stringify(usage) !== JSON.stringify(this.store.state.executionUsage)) {
      this.store.state.executionUsage = usage;
      this.store.save();
    }
    acknowledgeDispatch(this.config, usage.activeJobs, Boolean(this.polling), usage.ownedJobs);
  }
  private isOwned(job: Job) {
    return this.active.has(job.id) || Boolean(this.hooks.externalWorkers && job.kubernetesAttempt);
  }
  private isCodexActive(job: Job) {
    return Boolean(job.threadId && this.codexActivity?.active.has(job.threadId));
  }
  ownsOrRuns(job: Job) {
    return this.isOwned(job) || this.isCodexActive(job);
  }
  private executionUsage() {
    const codexTrackingReady = this.codexActivity?.ready ?? true;
    let activeJobs = 0, ownedJobs = 0, waitingForTerminalHook = 0, codexActiveJobs = 0, reservedJobs = 0;
    for (const job of Object.values(this.store.state.jobs)) {
      const owned = this.isOwned(job), codexActive = this.isCodexActive(job);
      if (owned) ownedJobs++;
      if (codexActive) codexActiveJobs++;
      if (owned || codexActive) reservedJobs++;
      const waiting = owned && job.waitingForTerminalHook === true && !codexActive;
      if (waiting) waitingForTerminalHook++;
      if (codexActive || owned && (!waiting || !codexTrackingReady)) activeJobs++;
    }
    return { activeJobs, ownedJobs, waitingForTerminalHook, codexActiveJobs, codexTrackingReady, reservedJobs };
  }
  private hasResourceCapacity(reservedJobs: number) {
    const policy = this.config.resourceAdmission;
    const status = policy
      ? assessResourceAdmission(policy, reservedJobs, (this.hooks.readHostResources ?? readHostResources)())
      : undefined;
    if (!isDeepStrictEqual(status, this.store.state.resourceAdmission)) {
      this.store.state.resourceAdmission = status;
      this.store.save();
    }
    return !status?.blockedBy;
  }
  observeCodex(snapshot: CodexActivity) {
    this.codexActivity = snapshot;
    this.capacityChanged();
  }
  capacityChanged() {
    if (this.capacityRequested || this.stopping) return;
    this.capacityRequested = true;
    queueMicrotask(() => {
      this.capacityRequested = false;
      if (this.stopping) return;
      this.fillSlots();
      this.acknowledgeDispatch();
    });
  }
  reconnectWorkers() {
    if (!this.hooks.externalWorkers || this.stopping) return;
    for (const job of Object.values(this.store.state.jobs)) {
      if (job.kubernetesAttempt && !this.active.has(job.id)) this.start(job, job.attemptedMessageKey);
    }
  }
  drain() {
    this.fillSlots();
    if (!this.executionUsage().ownedJobs) return Promise.resolve();
    this.draining ??= new Promise<void>(resolve => { this.finishDrain = resolve; });
    return this.draining;
  }
  interruptForMessages() {
    if (dispatchRequest(this.config)?.paused) return;
    for (const job of Object.values(this.store.state.jobs)) {
      if (this.active.has(job.id) || !job.interruption || ['queued', 'running'].includes(job.status)) continue;
      const latest = latestPendingMessage(job, this.config);
      if (latest && messageKey(latest) !== job.interruption.messageKey) {
        this.store.update(job, { status: 'queued', resumePriority: true, interruption: { ...job.interruption, messageKey: messageKey(latest) } });
      }
    }
    for (const [id, execution] of this.executions) {
      if (execution.controller.signal.aborted && !this.store.state.jobs[String(id)].interruption) continue;
      const job = this.store.state.jobs[String(id)], latest = latestPendingMessage(job, this.config);
      if (!latest || job.sessionDelivering || job.issueCompletionPending || messageKey(latest) === execution.inputKey) continue;
      const key = messageKey(latest);
      if (job.interruption?.messageKey !== key) this.store.update(job, { phase: 'interrupting', interruption: {
        ...job.interruption,
        messageKey: key, requestedAt: new Date().toISOString(), phase: job.interruption?.phase ?? job.phase,
        attempt: job.interruption?.attempt ?? job.attempts,
      } });
      execution.controller.abort(new IssueInterrupt());
    }
  }
  private fillSlots() {
    while (!this.stopping && (this.codexActivity?.ready ?? true)) {
      const usage = this.executionUsage();
      if (!this.hasResourceCapacity(usage.reservedJobs) || usage.activeJobs >= (this.config.maxConcurrentJobs ?? 3)) break;
      if (dispatchRequest(this.config)?.paused) break;
      const queued = Object.values(this.store.state.jobs).filter(item => item.status === 'queued' && !this.ownsOrRuns(item)
        && (!this.hooks.requireKubernetesIssuePolicy || this.issueCompletionPolicy || item.issueCompletionPolicy || item.issueCompletionPending));
      const job = queued.find(item => item.resumePriority) ?? queued[0];
      if (!job) break;
      const latest = latestPendingMessage(job, this.config);
      const inputKey = latest ? messageKey(latest) : undefined;
      this.store.update(job, { status: 'running', attempts: job.attempts + 1, error: undefined, resumePriority: undefined,
        sessionDelivering: undefined, waitingForTerminalHook: undefined,
        attemptedMessageKey: inputKey, issueCompletionPolicy: job.issueCompletionPolicy ?? this.issueCompletionPolicy });
      this.start(job, inputKey);
    }
  }
  private start(job: Job, inputKey?: string) {
    const execution = { controller: new AbortController(), inputKey };
    this.executions.set(job.id, execution);
    const task = this.execute(job, execution.controller).finally(() => {
      this.active.delete(job.id);
      this.executions.delete(job.id);
      this.fillSlots();
      this.acknowledgeDispatch();
      if (!this.executionUsage().ownedJobs) {
        const finish = this.finishDrain;
        this.draining = undefined; this.finishDrain = undefined;
        finish?.();
      }
    });
    this.active.set(job.id, task);
    void task.catch(error => { console.error(error.message); process.exitCode = 1; });
  }
  private async execute(job: Job, execution: AbortController) {
    console.log(`Starting #${job.number} (attempt ${job.attempts})`);
    const signal = AbortSignal.any([this.controller.signal, execution.signal,
      ...(this.hooks.externalWorkers ? [] : [AbortSignal.timeout(this.config.jobTimeoutSeconds * 1000)])]);
    let cleanupFailed = false;
    let cleanupGroup: number | undefined;
    try {
      await this.worker(job, signal);
      if (job.status !== 'done') signal.throwIfAborted();
      if (job.status === 'running') throw new Error('Worker returned without completing the job');
      if (this.stopping) return;
      try { await this.hooks.afterWork?.(job); }
      catch (error) {
        this.store.state.lastConversationError = error instanceof Error ? error.message : String(error);
        this.store.save();
      }
      if (job.status !== 'done') signal.throwIfAborted();
      console.log(`#${job.number}: ${job.status}${job.pr ? ` ${job.pr}` : ''}`);
    } catch (error) {
      if (this.stopping && this.hooks.externalWorkers) return;
      const message = error instanceof Error ? error.message : String(error);
      if (job.kubernetesAttempt && this.hooks.externalWorkers) {
        if (!this.stopping && job.error !== message) {
          storeWorkerError(this.store, job, message);
        }
        return;
      }
      cleanupFailed = error instanceof Error && error.name === 'ProcessCleanupFailure';
      if (cleanupFailed) cleanupGroup = (error as Error & { processGroupId?: number }).processGroupId;
      if (job.interruption && !cleanupFailed) return;
      this.store.update(job, { status: 'attention', error: message.slice(0, 4000) });
      if (!this.stopping && !cleanupFailed && this.hooks.onFailure) {
        try { await this.hooks.onFailure(job, error, signal); }
        catch (recoveryError) {
          if (recoveryError instanceof Error && recoveryError.name === 'ProcessCleanupFailure') { cleanupFailed = true; cleanupGroup = (recoveryError as Error & { processGroupId?: number }).processGroupId; }
          if (job.interruption && !cleanupFailed) return;
          this.store.update(job, { status: job.status === 'awaiting-input' ? 'awaiting-input' : 'attention',
            error: `Recovery/reporting: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`.slice(0, 4000) });
        }
      }
      console.error(`#${job.number}: ${job.status} at ${job.phase}`);
    } finally {
      if (job.interruption && !job.kubernetesAttempt && !this.stopping) {
        if (cleanupFailed) {
          this.store.update(job, { status: 'attention', phase: 'interruption-cleanup-failed', interruption: { ...job.interruption, cleanupGroup } });
          try { await this.hooks.onInterruptionError?.(job); } catch (error) { this.store.update(job, { error: String(error) }); }
        }
        else {
          try {
            if (!this.hooks.onInterrupted) throw new Error('No interruption reconciliation handler configured');
            await this.hooks.onInterrupted(job, this.controller.signal);
          } catch (error) {
            this.store.update(job, { status: 'attention', phase: 'interruption-reconciliation', error: String(error) });
            try { await this.hooks.onInterruptionError?.(job); } catch (reportError) { this.store.update(job, { error: String(reportError) }); }
          }
        }
      }
    }
  }
  async stop() {
    this.stopping = true;
    if (this.codexActivity) {
      this.codexActivity = { ...this.codexActivity, ready: false };
      this.acknowledgeDispatch();
    }
    this.controller.abort();
    await Promise.allSettled([...this.active.values(), this.polling]);
  }
}

function storeWorkerError(store: Store, job: Job, message: string) {
  store.update(job, { error: message.slice(0, 1000) });
  console.error(`Kubernetes worker #${job.number}: ${message}`);
}

export function systemdUnit(config: Config, filename: string, executable = process.execPath, envPath = process.env.PATH ?? '/usr/bin:/bin') {
  const quote = (value: string, command = false) => {
    if (/[\r\n\0]/.test(value)) throw new Error('Invalid systemd value');
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
    return `"${command ? escaped.replace(/\$/g, () => '$$') : escaped}"`;
  };
  // WorkingDirectory is a scalar path, not an ExecStart-style quoted argument list.
  if (/[\r\n\0]/.test(config.repositoryPath)) throw new Error('Invalid systemd directory');
  const workingDirectory = config.repositoryPath.replace(/%/g, '%%').replace(/[\\\s"']/g,
    character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `[Unit]\nDescription=IssueRelay\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory}\nEnvironment=${quote(`PATH=${envPath}`)}\nEnvironment=${quote(`ISSUE_RELAY_CONFIG=${filename}`)}\nExecStart=${quote(executable, true)} ${quote(script, true)} run\nRestart=on-failure\nRestartSec=60\nKillMode=control-group\nTimeoutStopSec=25\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
}

function loadConfig(filename = configFile) {
  if (!fs.existsSync(filename)) throw new Error(`IssueRelay config is missing: ${filename}. Start with examples/config.example.json.`);
  return validateConfig(JSON.parse(fs.readFileSync(filename, 'utf8')));
}

const configReload = {
  repositoryPath: 'restart', stateDirectory: 'restart', upstream: 'restart', fork: 'restart',
  upstreamRemote: 'restart', forkRemote: 'restart', baseBranch: 'restart', provider: 'restart',
  giteeBin: 'restart', ghBin: 'restart', githubLogin: 'restart', sharedDaemonSocket: 'restart', nativeWorktree: 'restart',
  kubernetesExecution: 'restart',
  label: 'live', intervalSeconds: 'live', jobTimeoutSeconds: 'live', maxConcurrentJobs: 'live',
  resourceAdmission: 'live',
  githubPrCi: 'live', githubIssueLifecycle: 'live', githubPrAttachments: 'live', githubAutoMerge: 'live',
  evidenceRepository: 'live', onVerifiedDelivery: 'live', frontendPaths: 'live', integrationPaths: 'live',
  codex: 'live', trustedReplyUsers: 'live', commentWatchSince: 'live', commentWakeRules: 'live',
} satisfies Record<keyof Config, 'live' | 'restart'>;

export function watchConfig(filename: string, config: Config, onReload: (changed: ReadonlySet<keyof Config>) => void) {
  const reload = () => {
    let updated: Config;
    try { updated = loadConfig(filename); }
    catch (error) {
      const reason = error instanceof SyntaxError ? 'Invalid JSON' : error instanceof Error ? error.message : String(error);
      console.error(`IssueRelay configuration reload failed: ${reason}. Keeping the current settings.`);
      return;
    }
    const changed = (Object.keys(configReload) as (keyof Config)[]).filter(key => !isDeepStrictEqual(config[key], updated[key]));
    if (!changed.length) return;
    const restart = changed.filter(key => configReload[key] === 'restart');
    if (restart.length) {
      console.error(`IssueRelay configuration requires a restart for ${restart.join(', ')}. Keeping the current settings.`);
      return;
    }
    Object.assign(config, Object.fromEntries(changed.map(key => [key, updated[key]])));
    console.log(`Reloaded IssueRelay configuration: ${changed.join(', ')}`);
    onReload(new Set(changed));
  };

  const basename = path.basename(filename);
  let pending: NodeJS.Timeout | undefined;
  // Watch the directory so atomic file replacements keep the watcher attached.
  const watcher = fs.watch(path.dirname(filename), (_event, name) => {
    if (name && name !== basename) return;
    clearTimeout(pending);
    pending = setTimeout(reload, 100);
  });
  watcher.on('error', error => console.error(`Scheduling configuration watch failed: ${error.message}`));
  reload();
  return () => { watcher.close(); clearTimeout(pending); };
}

function checkSharedSocket(config: Config) {
  if (!fs.statSync(config.sharedDaemonSocket, { throwIfNoEntry: false })?.isSocket()) {
    throw new Error('Configured shared Codex daemon socket is unavailable');
  }
}

async function check(config: Config, runner: Runner = run) {
  await verifyRepository(config, runner);
  checkSharedSocket(config);
  if (config.githubPrAttachments && !(await runner(config.ghBin ?? 'gh', ['pr', 'edit', '--help'])).includes('--attach')) {
    throw new Error('githubPrAttachments requires a GitHub CLI with gh pr edit --attach');
  }
  const api = createApi(config, runner);
  const account = await checkAccount(api, config);
  const labelEndpoint = `/repos/${config.upstream}/labels`;
  const labels = config.provider === 'github' ? await pages<{ name: string }>(api, labelEndpoint) : await api<{ name: string }[]>(labelEndpoint);
  const issues = await listIssues(api, config);
  console.log(JSON.stringify({ provider: config.provider ?? 'gitee', upstream: config.upstream, fork: config.fork, account: account.login, label: config.label,
    labelExists: labels.some(label => label.name === config.label), intervalSeconds: config.intervalSeconds, maxConcurrentJobs: config.maxConcurrentJobs,
    issues: issues.map(issue => ({ number: issue.number, title: issue.title })) }, null, 2));
  return labels;
}

async function checkAccount(api: Api, config: Config) {
  const account = await api<{ login: string }>('/user');
  if (!sameIdentity(config, account.login, deliveryLogin(config))) throw new Error(`${providerName(config)} CLI login does not match the configured delivery account`);
  if (config.provider === 'github' && sameRepository(config)) {
    const repository = await api<{ full_name: string; permissions?: { push: boolean } }>(`/repos/${config.upstream}`);
    if (!sameIdentity(config, repository.full_name, config.upstream) || !repository.permissions?.push) {
      throw new Error('GitHub delivery account must be able to push task branches to the configured repository');
    }
  }
  return account;
}

async function install() {
  if (process.platform !== 'linux') throw new Error('This installer requires Linux with systemd user services');
  const config = loadConfig();
  const labels = await check(config);
  if (!labels.some(label => label.name === config.label)) {
    throw new Error(`Create the ${config.label} label in the configured upstream repository before installing the service`);
  }
  const env = userBusEnvironment();
  const directory = path.join(os.homedir(), '.config/systemd/user');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, serviceName), systemdUnit(config, configFile, process.execPath,
    servicePath(process.env.PATH ?? '/usr/bin:/bin')), { mode: 0o600 });
  await run('systemd-analyze', ['--user', 'verify', path.join(directory, serviceName)], { env });
  await run('systemctl', ['--user', 'daemon-reload'], { env });
  await run('systemctl', ['--user', 'enable', '--now', serviceName], { env });
  const status = await run('systemctl', ['--user', 'is-active', serviceName], { env });
  console.log(`Installed ${serviceName}: ${status.trim()}`);
}

async function withLock(config: Config, args: string[]) {
  // flock is a kernel lock shared by every config using this repository; it is released on process exit.
  const common = (await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: config.repositoryPath })).trim();
  const lock = path.join(common, 'issue-relay.lock');
  const child = spawn('flock', ['--no-fork', '--nonblock', '--conflict-exit-code', '73', lock, process.execPath, script, ...args, '--lock-held'], { stdio: 'inherit' });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  const term = () => forward('SIGTERM'), interrupt = () => forward('SIGINT');
  process.on('SIGTERM', term); process.on('SIGINT', interrupt);
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject); child.on('exit', code => resolve(code ?? 1));
  });
  process.off('SIGTERM', term); process.off('SIGINT', interrupt);
  if (code === 73) throw new Error('Another scheduler/maintenance command owns the repository lock');
  process.exitCode = code;
}

const usage = 'Usage: issue-relay check|status|run|once|install|drain|resume|retry ISSUE_NUMBER';

export async function main() {
  const args = process.argv.slice(2);
  const [action, number] = args;
  if (action === '--help' || action === '-h' || action === 'help') {
    console.log(usage);
    return;
  }
  if (action === 'install') return install();
  if (!['run', 'once', 'check', 'status', 'retry', 'drain', 'resume'].includes(action)) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  const config = loadConfig();
  if (action === 'check') return void await check(config);
  if (action === 'status') {
    const store = new Store(config);
    console.log(JSON.stringify({ intervalSeconds: config.intervalSeconds, maxConcurrentJobs: config.maxConcurrentJobs,
      label: config.label, commentWakeRules: config.commentWakeRules, codex: config.codex, dispatch: dispatchStatus(config),
      githubPrCi: config.githubPrCi, githubIssueLifecycle: config.githubIssueLifecycle, githubPrAttachments: config.githubPrAttachments,
      githubAutoMerge: config.githubAutoMerge, pendingRetries: pendingRetryRequests(config), ...store.state }, null, 2));
    return;
  }
  if (action === 'retry') {
    console.log(JSON.stringify(requestRetry(config, number), null, 2));
    return;
  }
  if (action === 'drain' || action === 'resume') {
    const paused = action === 'drain';
    const request = requestDispatch(config, paused);
    if (paused) await waitForDrain(config, request);
    console.log(JSON.stringify({ status: paused ? 'drained' : 'resume-requested', ...request }));
    return;
  }
  checkSharedSocket(config);
  if (!args.includes('--lock-held')) return withLock(config, args);
  const store = new Store(config);
  if (!config.kubernetesExecution && Object.values(store.state.jobs).some(job => job.kubernetesAttempt)) {
    throw new Error('Active Kubernetes attempts must be reconciled before starting the standalone scheduler');
  }
  const workers = config.kubernetesExecution ? kubernetesJobs(config.kubernetesExecution.namespace) : undefined;
  const recovered = new Set(store.recover(Boolean(workers)));
  reviewLegacyQuestions(store);
  for (const job of Object.values(store.state.jobs)) {
    if (job.kubernetesAttempt) continue;
    if (job.status === 'attention' && job.phase === 'technical-failure') continue;
    if (job.interruption) { store.update(job, { status: 'queued', resumePriority: true, recoveryPending: undefined }); continue; }
    if (!recovered.has(job)) continue;
    reconcileMessages(config, store, job);
    store.update(job, { status: 'queued', recoveryPending: { phase: job.phase, reason: job.error! } });
  }
  const controller = new AbortController();
  const api = createApi(config, run, controller.signal);
  const scanPulls = trackGitHubPulls(config, store, api, controller.signal);
  const followPulls = () => {
    void scanPulls().catch(error => console.error(`Could not reconcile GitHub pull requests: ${error.message}`));
  };
  if (config.provider === 'github') await checkAccount(api, config);
  const inCluster = action === 'run' && process.env.ISSUE_RELAY_LISTENER === 'kubernetes';
  const recover = async (job: Job, error: unknown, signal: AbortSignal) => {
    try { await superviseFailure(config, store, job, api, error, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (isHumanBlocker(job.pendingInput?.blocker)) {
        store.update(job, { status: 'attention', phase: 'delivering-issue-question', error: String(error) }); return;
      }
      recordTechnicalFailure(store, job, error instanceof Error ? error.message : String(error));
    }
  };
  const scheduler: Scheduler = new Scheduler(config, store, api, async (job, signal) => {
    const jobConfig = { ...config };
    if (workers && job.kubernetesAttempt) {
      await executeKubernetesAttempt(jobConfig, store, job, workers, signal, scheduler.controller.signal, () => scheduler.capacityChanged());
    } else if (job.interruption) await prepareInterruptedResume(jobConfig, store, job, run, signal);
    else {
      if (job.recoveryPending) store.update(job, { phase: job.recoveryPending.phase, recoveryPending: undefined });
      if (workers) {
        if (jobConfig.nativeWorktree && !job.worktree) {
          await verifyRepository(jobConfig, run, signal);
          await prepareNativeDispatch(jobConfig, store, job, createApi(jobConfig, run, signal), run, signal);
        }
        assignKubernetesAttempt(jobConfig, store, job);
        await executeKubernetesAttempt(jobConfig, store, job, workers, signal, scheduler.controller.signal, () => scheduler.capacityChanged());
      } else await processJob(jobConfig, store, job, createApi(jobConfig, run, signal), run, signal, () => scheduler.capacityChanged());
    }
  }, {
    externalWorkers: Boolean(workers),
    requireKubernetesIssuePolicy: inCluster,
    poll: observed => pollConversations(config, store, api, observed?.batch.now ?? Date.now(), job => scheduler.ownsOrRuns(job), observed),
    afterWork: job => scheduleMessages(config, store, job, api),
    onFailure: recover,
    onInterrupted: (job, signal) => prepareInterruptedResume(config, store, job, run, signal),
    onInterruptionError: async job => recordTechnicalFailure(store, job, job.error ?? 'Interruption receipts require reconciliation'),
  });
  const dispatchQueued = async () => {
    try { await scheduler.drain(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  };
  const tick = async () => {
    followPulls();
    try { await scheduler.poll(); void dispatchQueued(); }
    catch (error) { console.error(`Issue query failed: ${error instanceof Error ? error.message : String(error)}`); }
  };
  if (action === 'once') {
    await scheduler.poll();
    await scheduler.drain();
    await scanPulls();
    if (Object.values(store.state.jobs).some(job => job.status === 'attention')) process.exitCode = 1;
    return;
  }
  scheduler.observeCodex({ ready: false, active: new Set() });
  watchCodexActivity(config.sharedDaemonSocket, () => Object.values(store.state.jobs).flatMap(job => job.threadId ? [job.threadId] : []),
    snapshot => scheduler.observeCodex(snapshot), scheduler.controller.signal);
  const bridge = inCluster ? await startListenerBridge(config, store, api,
    () => scheduler.stopping || Boolean(dispatchRequest(config)?.paused), async observation => {
      const previous = store.state.lastPollAt;
      await scheduler.poll(observation);
      void dispatchQueued();
      followPulls();
      if (store.state.lastPollAt === previous || store.state.lastConversationError) throw new Error(`${providerName(config)} scan application did not complete`);
    }) : undefined;
  let timer: NodeJS.Timeout | undefined;
  const schedulePolling = () => {
    clearInterval(timer);
    if (!inCluster) timer = setInterval(() => { void tick(); }, config.intervalSeconds * 1000);
    else if (config.resourceAdmission) timer = setInterval(() => scheduler.capacityChanged(), config.intervalSeconds * 1000);
  };
  schedulePolling();
  const stopWatchingConfig = watchConfig(configFile, config, changed => {
    if (changed.has('intervalSeconds') || changed.has('resourceAdmission')) schedulePolling();
    void dispatchQueued();
  });
  fs.mkdirSync(controlDirectory(config), { recursive: true, mode: 0o700 });
  const controls = fs.watch(controlDirectory(config), () => {
    if (scheduler.stopping) return;
    try { scheduler.consumeControls(); void dispatchQueued(); }
    catch (error) { console.error(`Retry request failed: ${error instanceof Error ? error.message : String(error)}`); }
  });
  const stop = () => {
    if (scheduler.stopping) return;
    clearInterval(timer);
    stopWatchingConfig();
    controls.close();
    bridge?.close();
    controller.abort();
    void scheduler.stop().catch(error => { console.error(error.message); process.exitCode = 1; });
  };
  // systemd signals the cgroup while the flock wrapper also forwards its signal.
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  console.log(`${inCluster ? 'Waiting for Kubernetes scans' : `Polling ${providerName(config)}`} for ${config.upstream}; ${config.maxConcurrentJobs} parallel workers`);
  if (inCluster) { scheduler.consumeControls(); void dispatchQueued(); followPulls(); }
  else await tick();
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
