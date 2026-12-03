import fs from 'node:fs';
import path from 'node:path';
import { createApi, IssueInterrupt, run, Store, validateConfig } from './issue-relay-core.ts';
import type { Runner } from './issue-relay-core.ts';
import { processJob } from './issue-relay-delivery.ts';
import { workerRequest, workerStateFile, writeWorkerReceipt } from './issue-relay-kubernetes-executor.ts';

async function main(filename: string) {
  const request = workerRequest(filename);
  const { job } = request, name = request.manifest.metadata.name;
  const config = validateConfig(request.config);
  const directory = path.dirname(filename);
  // A replacement Pod for the same Job must not replay an attempt after an ambiguous exit.
  fs.writeFileSync(path.join(directory, 'started'), name + '\n', { flag: 'wx', mode: 0o600 });
  const store = new Store(config, workerStateFile(config, name));
  store.state.jobs[String(job.id)] = job;
  store.save();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.jobTimeoutSeconds * 1000)]);
  const interruptFile = path.join(directory, 'interrupt.json');
  const interrupt = () => {
    if (!fs.existsSync(interruptFile) || controller.signal.aborted) return;
    const request = JSON.parse(fs.readFileSync(interruptFile, 'utf8'));
    if (request.name === name && request.attempt === job.attempts) controller.abort(new IssueInterrupt());
  };
  const watcher = fs.watch(directory, (_event, file) => {
    if (file === 'interrupt.json') interrupt();
  });
  const stop = () => controller.abort(new Error('Kubernetes worker is stopping'));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const gitLock = path.join(config.stateDirectory, 'kubernetes', 'git.lock');
  const runner: Runner = (command, args, options) => command === 'git' && ['fetch', 'worktree'].includes(args[0])
    ? run('flock', [gitLock, command, ...args], options)
    : run(command, args, options);
  try {
    interrupt();
    await processJob(config, store, job, createApi(config, runner, signal), runner, signal);
    writeWorkerReceipt(request, job, true);
  } catch (error) {
    writeWorkerReceipt(request, job, false, error);
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    watcher.close();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

main(process.argv[2] ?? '').catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
