import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, IssueInterrupt, Store } from './issue-relay-core.ts';
import type { Config, Job } from './issue-relay-core.ts';
import { KubernetesApiError } from './issue-relay-kubernetes-api.ts';
import type { KubernetesJob, KubernetesJobs } from './issue-relay-kubernetes-api.ts';

export type WorkerVolume = { path: string; readOnly: boolean };
export type KubernetesExecution = {
  namespace: string; workerImage: string; nodeName: string; uid: number; gid: number;
  volumes: WorkerVolume[]; workerEntrypoint: string; nodeBinary: string; temporaryPath?: string;
  codexHome?: string; gitConfig?: string; ghConfig?: string;
  toolPath?: string[];
};
export type KubernetesAttempt = { name: string; attempt: number; uid?: string };
type JobRequest = { schema: 1; config: Config; job: Job; manifest: KubernetesJob };
type WorkerResult = { schema: 1; name: string; attempt: number; ok: boolean; job: Job; error?: string; cleanupFailed?: boolean };

const safePath = (value: unknown) => typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && value !== '/' && !/[\0\r\n]/.test(value);
export function validKubernetesExecution(input: KubernetesExecution) {
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  return input && dnsLabel.test(input.namespace) && dnsLabel.test(input.nodeName)
    && typeof input.workerImage === 'string' && /^[\w./:-]+@sha256:[0-9a-f]{64}$/.test(input.workerImage)
    && Number.isSafeInteger(input.uid) && input.uid > 0
    && Number.isSafeInteger(input.gid) && input.gid > 0
    && safePath(input.workerEntrypoint) && safePath(input.nodeBinary)
    && [input.temporaryPath, input.codexHome, input.gitConfig, input.ghConfig].every(value => value === undefined || safePath(value))
    && (input.toolPath === undefined || Array.isArray(input.toolPath) && input.toolPath.every(safePath))
    && Array.isArray(input.volumes) && input.volumes.length > 0 && input.volumes.length <= 20
    && new Set(input.volumes.map(volume => volume?.path)).size === input.volumes.length
    && input.volumes.every(volume => volume && safePath(volume.path) && typeof volume.readOnly === 'boolean');
}

export function attemptDirectory(config: Config, name: string) {
  if (!/^issue-relay-[a-f\d]{12}-[a-f\d]{12}-[1-9]\d*$/.test(name)) throw new Error('Invalid Kubernetes attempt name');
  return path.join(config.stateDirectory, 'kubernetes', name);
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function workerStateFile(config: Config, name: string) {
  return path.join(attemptDirectory(config, name), 'worker-state.json');
}
export { workerStateFile };

export function runtimeBindings(config: Config) {
  const settings = config.kubernetesExecution!;
  const temporaryPath = settings.temporaryPath ?? path.join(config.stateDirectory, 'kubernetes', 'tmp');
  if (Buffer.byteLength(path.join(temporaryPath, 'issue-relay-delivery-123456', 'delivery.sock')) >= 108) {
    throw new Error('Kubernetes temporaryPath is too long for the shared delivery socket');
  }
  const env = [
    { name: 'TMPDIR', value: temporaryPath },
    ...(settings.toolPath ? [{ name: 'PATH', value: [...settings.toolPath, '/usr/local/bin', '/usr/bin', '/bin'].join(':') }] : []),
    ...(settings.codexHome ? [{ name: 'CODEX_HOME', value: settings.codexHome }] : []),
    ...(settings.gitConfig ? [{ name: 'GIT_CONFIG_GLOBAL', value: settings.gitConfig }] : []),
    ...(settings.ghConfig ? [{ name: 'GH_CONFIG_DIR', value: settings.ghConfig }] : []),
  ];
  const volumes = settings.volumes.map(({ path: target }, index) => {
    const stat = fs.statSync(target);
    return { name: `shared-${index}`, hostPath: { path: target, type: stat.isFile() ? 'File' : 'Directory' } };
  });
  const volumeMounts = settings.volumes.map(({ path: mountPath, readOnly }, index) => ({ name: `shared-${index}`, mountPath, readOnly }));
  const nodeSelector = { 'kubernetes.io/hostname': settings.nodeName };
  const securityContext = { runAsNonRoot: true, runAsUser: settings.uid, runAsGroup: settings.gid, seccompProfile: { type: 'RuntimeDefault' } };
  return { env, volumes, volumeMounts, nodeSelector, securityContext };
}

export function makeKubernetesJob(config: Config, job: Job): KubernetesJob {
  const settings = config.kubernetesExecution!;
  const repository = createHash('sha256').update(config.upstream.toLowerCase()).digest('hex').slice(0, 12);
  const issue = createHash('sha256').update(String(job.id)).digest('hex').slice(0, 12);
  const name = `issue-relay-${repository}-${issue}-${job.attempts}`;
  const labels = { 'app.kubernetes.io/name': 'github-issue-relay-worker', 'issue-relay/repository': repository,
    'issue-relay/issue': issue, 'issue-relay/attempt': String(job.attempts) };
  const request = path.join(attemptDirectory(config, name), 'request.json');
  const { env, volumes, volumeMounts, nodeSelector, securityContext } = runtimeBindings(config);
  if (job.nativeWorktreeThreadId) {
    const root = config.nativeWorktree && path.join(config.nativeWorktree.codexHome, 'worktrees') + path.sep;
    if (!root || !safePath(job.worktree) || !job.worktree.startsWith(root) || !job.threadId || !job.baseSha) {
      throw new Error('Worker assignment lacks a valid native worktree binding');
    }
    volumes.push({ name: 'task-worktree', hostPath: { path: job.worktree, type: 'Directory' } });
    volumeMounts.push({ name: 'task-worktree', mountPath: job.worktree, readOnly: false });
  }
  return { apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace: settings.namespace, labels },
    spec: { backoffLimit: 0, activeDeadlineSeconds: config.jobTimeoutSeconds + 90,
      template: { metadata: { labels }, spec: {
        restartPolicy: 'Never', nodeSelector, automountServiceAccountToken: false, enableServiceLinks: false,
        terminationGracePeriodSeconds: 60,
        securityContext,
        containers: [{ name: 'worker', image: settings.workerImage, imagePullPolicy: 'IfNotPresent',
          command: [settings.nodeBinary, settings.workerEntrypoint, request], env,
          resources: { requests: { cpu: '250m', memory: '512Mi' } },
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
          volumeMounts,
        }], volumes,
      } },
    } };
}

function terminal(job: KubernetesJob) {
  return job.status?.conditions?.find(condition => condition.status === 'True' && ['Complete', 'Failed'].includes(condition.type));
}

function verifyJob(remote: KubernetesJob, request: JobRequest) {
  const expected = request.manifest;
  const labels = remote.metadata.labels;
  const containers = remote.spec.template.spec.containers as { image?: string; command?: string[] }[] | undefined;
  const original = expected.spec.template.spec.containers as typeof containers;
  if (remote.metadata.name !== expected.metadata.name || remote.metadata.namespace !== expected.metadata.namespace
    || Object.entries(expected.metadata.labels).some(([key, value]) => labels?.[key] !== value)
    || containers?.length !== 1 || containers[0].image !== original?.[0].image
    || JSON.stringify(containers[0].command) !== JSON.stringify(original?.[0].command)
    || !remote.metadata.uid || !remote.metadata.resourceVersion) throw new Error('Kubernetes Job does not match the saved worker dispatch');
}

function mergeReceipt(job: Job, receipt: Job) {
  const messages = new Map((receipt.messages ?? []).map(item => [JSON.stringify([item.id, item.version]), item]));
  const current = job.messages;
  const interruption = job.interruption;
  const runtime = job.kubernetesAttempt;
  const prCi = job.prCi?.headSha === receipt.commit ? job.prCi : receipt.prCi;
  const githubMerge = job.githubMerge?.headSha === receipt.commit ? job.githubMerge : receipt.githubMerge;
  const githubIssueClosedPr = job.githubIssueClosedPr;
  // Delete properties that the worker explicitly cleared in its own checkpoint.
  for (const key of Object.keys(job) as (keyof Job)[]) delete job[key];
  Object.assign(job, receipt, { kubernetesAttempt: runtime, interruption, prCi, githubMerge, githubIssueClosedPr,
    messages: current?.map(item => {
      const worker = messages.get(JSON.stringify([item.id, item.version]));
      return worker && item.status !== 'superseded' ? worker : item;
    }) ?? receipt.messages });
}

export function assignKubernetesAttempt(config: Config, store: Store, job: Job) {
  const manifest = makeKubernetesJob(config, job);
  const name = manifest.metadata.name;
  const directory = attemptDirectory(config, name);
  fs.mkdirSync(config.kubernetesExecution!.temporaryPath ?? path.join(config.stateDirectory, 'kubernetes', 'tmp'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
  atomicJson(path.join(directory, 'request.json'), { schema: 1, config, job, manifest } satisfies JobRequest);
  store.update(job, { kubernetesAttempt: { name, attempt: job.attempts } });
}

export function workerRequest(filename: string): JobRequest {
  const request = read<JobRequest>(filename);
  if (request?.schema !== 1 || request.config.provider !== 'github' || !validKubernetesExecution(request.config.kubernetesExecution!)
    || !request.job.id || !request.job.attempts || request.job.status !== 'running'
    || filename !== path.join(attemptDirectory(request.config, request.manifest.metadata.name), 'request.json')) {
    throw new Error('Invalid Kubernetes worker assignment');
  }
  return request;
}

export function writeWorkerReceipt(request: JobRequest, job: Job, ok: boolean, error?: unknown) {
  const name = request.manifest.metadata.name;
  atomicJson(path.join(attemptDirectory(request.config, name), 'result.json'), {
    schema: 1, name, attempt: request.job.attempts, job, ok,
    ...(error instanceof Error ? { error: error.message.slice(0, 1000), cleanupFailed: error.name === 'ProcessCleanupFailure' } : {}),
  } satisfies WorkerResult);
}

export async function executeKubernetesAttempt(config: Config, store: Store, job: Job, client: KubernetesJobs,
  workerSignal: AbortSignal, shutdown: AbortSignal, onCapacityChange?: () => void) {
  const attempt = job.kubernetesAttempt!;
  const directory = attemptDirectory(config, attempt.name);
  const request = workerRequest(path.join(directory, 'request.json'));
  if (request.job.id !== job.id || request.job.attempts !== attempt.attempt) throw new Error('Kubernetes dispatch belongs to a different attempt');
  const checkpointPath = workerStateFile(config, attempt.name);
  const interrupt = () => {
    if (!shutdown.aborted && workerSignal.reason instanceof IssueInterrupt) {
      atomicJson(path.join(directory, 'interrupt.json'), { name: attempt.name, attempt: attempt.attempt });
    }
  };
  const inspect = () => {
    const checkpoint = read<{ jobs: Record<string, Job> }>(checkpointPath)?.jobs?.[String(job.id)];
    if (checkpoint?.attempts === attempt.attempt) {
      const changes = { threadId: checkpoint.threadId, sessionDelivering: checkpoint.sessionDelivering,
        waitingForTerminalHook: checkpoint.waitingForTerminalHook,
        issueCompletionPending: checkpoint.issueCompletionPending, phase: job.interruption ? job.phase : checkpoint.phase };
      if (Object.entries(changes).some(([key, value]) => job[key as keyof Job] !== value)) {
        const capacityChanged = job.waitingForTerminalHook !== changes.waitingForTerminalHook || job.threadId !== changes.threadId;
        store.update(job, changes);
        if (capacityChanged) onCapacityChange?.();
      }
    }
  };
  const watcher = fs.watch(directory, { signal: shutdown }, (_event, file) => {
    if (file === path.basename(checkpointPath)) inspect();
  });
  workerSignal.addEventListener('abort', interrupt, { once: true });
  if (workerSignal.aborted) interrupt();
  try {
    inspect();
    let remote = await client.get(attempt.name, shutdown);
    if (!remote) {
      if (attempt.uid) throw new Error('The claimed Kubernetes Job disappeared; reconcile its receipts before retrying');
      try { remote = await client.create(request.manifest, shutdown); }
      catch (error) {
        shutdown.throwIfAborted();
        remote = await client.get(attempt.name, shutdown);
        if (!remote) throw error;
      }
    }
    for (;;) {
      verifyJob(remote, request);
      const uid = remote.metadata.uid!;
      if (attempt.uid && uid !== attempt.uid) throw new Error('Kubernetes Job was replaced under the same name');
      if (!attempt.uid) { attempt.uid = uid; store.save(); }
      if (terminal(remote)) break;
      try {
        for await (const updated of client.watch(attempt.name, remote.metadata.resourceVersion!, shutdown)) {
          verifyJob(updated, request);
          if (updated.metadata.uid !== uid) throw new Error('Kubernetes Job changed ownership');
          remote = updated;
          if (terminal(remote)) break;
        }
      } catch (error) {
        if (!(error instanceof KubernetesApiError) || error.status !== 410) throw error;
      }
      if (terminal(remote)) break;
      const current = await client.get(attempt.name, shutdown);
      if (!current) throw new Error('The claimed Kubernetes Job disappeared while running');
      remote = current;
    }
    const result = read<WorkerResult>(path.join(directory, 'result.json'));
    const checkpoint = read<{ jobs: Record<string, Job> }>(checkpointPath)?.jobs?.[String(job.id)];
    if (result && (result.schema !== 1 || result.name !== attempt.name || result.attempt !== attempt.attempt || result.job.id !== job.id)) {
      throw new Error('Invalid Kubernetes worker receipt');
    }
    if (result?.job ?? checkpoint) mergeReceipt(job, (result?.job ?? checkpoint)!);
    store.update(job, { kubernetesAttempt: undefined, sessionDelivering: undefined, waitingForTerminalHook: undefined });
    if (result?.cleanupFailed || !result) {
      const error = new Error(result?.error ?? 'Kubernetes Job ended without a final worker receipt; reconcile the shared session and GitHub before retrying');
      error.name = 'ProcessCleanupFailure';
      throw error;
    }
    workerSignal.throwIfAborted();
    if (!result.ok) throw new Error(result.error ?? 'Kubernetes worker failed');
  } finally { workerSignal.removeEventListener('abort', interrupt); watcher.close(); }
}
