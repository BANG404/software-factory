import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, Store } from './issue-relay-core.ts';
import type { Config } from './issue-relay-core.ts';

type RetryRequest = { version: 1; upstream: string; jobId: number; number: string; attempts: number };
export function controlDirectory(config: Config) { return path.join(config.stateDirectory, 'control/inbox'); }

type DispatchRequest = { id: string; paused: boolean };
const dispatchFile = (config: Config) => path.join(controlDirectory(config), 'dispatch.json');
const dispatchReceipt = (config: Config) => path.join(config.stateDirectory, 'control/results/dispatch.json');

function readControl<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function dispatchRequest(config: Config) { return readControl<DispatchRequest>(dispatchFile(config)); }

export function requestDispatch(config: Config, paused: boolean) {
  const request = { id: randomUUID(), paused };
  atomicJson(dispatchFile(config), request);
  return request;
}

export function dispatchStatus(config: Config) {
  const request = dispatchRequest(config);
  const acknowledgment = readControl<DispatchRequest & { activeJobs: number; ownedJobs?: number; polling: boolean }>(dispatchReceipt(config));
  return { request, acknowledgment: acknowledgment?.id === request?.id ? acknowledgment : undefined };
}

export function acknowledgeDispatch(config: Config, activeJobs: number, polling: boolean, ownedJobs = activeJobs) {
  const { request, acknowledgment } = dispatchStatus(config);
  if (request && (acknowledgment?.activeJobs !== activeJobs || acknowledgment.polling !== polling
    || (acknowledgment.ownedJobs ?? acknowledgment.activeJobs) !== ownedJobs)) {
    atomicJson(dispatchReceipt(config), { ...request, activeJobs, polling, ...(ownedJobs !== activeJobs ? { ownedJobs } : {}) });
  }
}

export async function waitForDrain(config: Config, request: DispatchRequest) {
  const results = path.dirname(dispatchReceipt(config));
  fs.mkdirSync(results, { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    const inboxWatcher = fs.watch(controlDirectory(config), check);
    const resultsWatcher = fs.watch(results, check);
    function finish(error?: unknown) {
      inboxWatcher.close(); resultsWatcher.close();
      if (error) reject(error); else resolve();
    }
    function check() {
      try {
        const { request: current, acknowledgment } = dispatchStatus(config);
        if (current?.id !== request.id) finish(new Error('Drain request was replaced'));
        else if (acknowledgment && (acknowledgment.ownedJobs ?? acknowledgment.activeJobs) === 0 && !acknowledgment.polling) finish();
      } catch (error) { finish(error); }
    }
    inboxWatcher.on('error', finish); resultsWatcher.on('error', finish);
    check();
  });
}
export function pendingRetryRequests(config: Config) {
  const directory = controlDirectory(config);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => /^retry-\d+-\d+\.json$/.test(name)).sort().map(name => {
    try {
      const request = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')) as RetryRequest;
      return { number: request.number, attempts: request.attempts, request: name };
    } catch { return { request: name, error: 'Unreadable request' }; }
  });
}

// Clients write requests, never the daemon's live state. One daemon remains the only state writer.
export function requestRetry(config: Config, number: string) {
  if (!/^[A-Z0-9]+$/.test(number)) throw new Error('Invalid Issue number');
  const store = new Store(config);
  const job = Object.values(store.state.jobs).find(job => job.number === number);
  if (!job) throw new Error('Unknown Issue number');
  if (['queued', 'running'].includes(job.status)) return { number, status: 'already-active', attempts: job.attempts };
  if (!['attention', 'awaiting-input', 'skipped'].includes(job.status)) throw new Error('Expected a paused job; completed jobs are not replayed');
  const name = `retry-${job.id}-${job.attempts}.json`;
  const request: RetryRequest = { version: 1, upstream: config.upstream, jobId: job.id, number, attempts: job.attempts };
  const receipt = path.join(config.stateDirectory, 'control/results', name);
  if (!fs.existsSync(receipt)) atomicJson(path.join(controlDirectory(config), name), request);
  return { number, status: 'retry-requested', attempts: job.attempts, receipt };
}

export function consumeRetryRequests(config: Config, store: Store) {
  const directory = controlDirectory(config);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let queued = 0;
  for (const name of fs.readdirSync(directory).filter(name => /^retry-\d+-\d+\.json$/.test(name)).sort()) {
    const file = path.join(directory, name);
    const receipt = path.join(config.stateDirectory, 'control/results', name);
    if (fs.existsSync(receipt)) { fs.rmSync(file); continue; }
    let result: { status: string; number?: string; error?: string };
    try {
      const request = JSON.parse(fs.readFileSync(file, 'utf8')) as RetryRequest;
      if (request.version !== 1 || request.upstream !== config.upstream || !Number.isSafeInteger(request.jobId)
        || !Number.isSafeInteger(request.attempts) || request.attempts < 0
        || !/^[A-Z0-9]+$/.test(request.number)
        || name !== `retry-${request.jobId}-${request.attempts}.json`) throw new Error('Invalid retry request');
      const job = store.state.jobs[String(request.jobId)];
      if (!job || job.number !== request.number) throw new Error('Retry request Issue identity mismatch');
      if (job.attempts !== request.attempts) result = { status: 'stale', number: job.number };
      else if (['queued', 'running'].includes(job.status)) result = { status: 'already-active', number: job.number };
      else if (!['attention', 'awaiting-input', 'skipped'].includes(job.status)) result = { status: 'rejected', number: job.number, error: 'Job is not paused' };
      else {
        const notice = job.pendingNotice ? job.notices?.[job.pendingNotice] : undefined;
        if (notice && !notice.commentId) Object.assign(notice, { attempts: 0, attempted: false, absentScans: 0, lastScanAt: undefined });
        store.update(job, { status: 'queued', resumePriority: job.threadId ? true : undefined, error: undefined, result: job.commit ? job.result : undefined,
          pendingInput: undefined, pendingNotice: undefined, autoRecoveryCount: 0 });
        result = { status: 'queued', number: job.number };
        queued++;
      }
    } catch (error) {
      // Invalid requests are acknowledged, but persistence failures must stop consumption.
      if (error instanceof Error && 'code' in error) throw error;
      result = { status: 'rejected', error: error instanceof Error ? error.message : String(error) };
    }
    atomicJson(receipt, { ...result, updatedAt: new Date().toISOString() });
    fs.rmSync(file);
  }
  return queued;
}
