import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { atomicJson } from './issue-relay-core.ts';

const exec = promisify(execFile);
const executable = fileURLToPath(import.meta.url);
const shaPattern = /^[a-f0-9]{40}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export type NativeWorktree = { codexBin: string; codexHome: string };
type Request = NativeWorktree & { endpoint: string; repository: string; baseSha: string; receipt: string; name?: string };
type Binding = { status: 'ready'; threadId: string; worktree: string; baseSha: string; repository: string };
type Receipt = Binding | { status: 'starting'; baseSha: string; repository: string; threadId?: string };

const safePath = (value: unknown) => typeof value === 'string' && path.isAbsolute(value)
  && path.normalize(value) === value && value !== '/' && !/[\0\r\n]/.test(value);
export function validNativeWorktree(value: NativeWorktree) {
  return Boolean(value && safePath(value.codexBin) && safePath(value.codexHome));
}
function inside(root: string, location: string) {
  const relative = path.relative(root, location);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

async function rpc<T>(endpoint: string, method: string, params: object, signal?: AbortSignal, timeoutMs = 150_000): Promise<T> {
  signal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${endpoint}:/`, { handshakeTimeout: 10_000, maxPayload: 4 * 1024 * 1024 });
    const wait = setTimeout(() => finish(new Error(`Shared Codex timed out for ${method}`)), timeoutMs);
    const abort = () => finish(signal!.reason);
    let done = false;
    function finish(error?: unknown, value?: T) {
      if (done) return;
      done = true;
      clearTimeout(wait);
      signal?.removeEventListener('abort', abort);
      ws.close();
      if (error !== undefined) reject(error);
      else resolve(value!);
    }
    const send = (value: object) => ws.send(JSON.stringify(value));
    signal?.addEventListener('abort', abort, { once: true });
    ws.on('error', error => finish(error));
    ws.on('close', () => finish(new Error(`Shared Codex disconnected during ${method}`)));
    ws.on('open', () => send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'software_factory_worktrees', version: '1' } } }));
    ws.on('message', data => {
      try {
        const response = JSON.parse(data.toString());
        if (!response.method && (response.id === 1 || response.id === 2) && response.error) {
          finish(new Error(response.error.message));
        } else if (response.id === 1 && response.result) {
          send({ method: 'initialized' });
          send({ id: 2, method, params });
        } else if (!response.method && response.id === 2) finish(undefined, response.result);
      } catch (error) { finish(error); }
    });
  });
}

async function git(cwd: string, ...args: string[]) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

function readReceipt(request: Request): Receipt | undefined {
  if (!fs.existsSync(request.receipt)) return;
  const value = JSON.parse(fs.readFileSync(request.receipt, 'utf8')) as Receipt;
  if (value.repository !== request.repository || value.baseSha !== request.baseSha) {
    throw new Error('Native allocation receipt belongs to a different repository or base');
  }
  if (value.status === 'starting') {
    if (!value.threadId || !idPattern.test(value.threadId)) throw new Error('Native worktree allocation is awaiting reconciliation');
    return value;
  }
  if (value.status !== 'ready' || !idPattern.test(value.threadId) || !safePath(value.worktree)
      || !inside(path.join(request.codexHome, 'worktrees'), value.worktree)) {
    throw new Error('Invalid native worktree binding');
  }
  return value;
}

function validate(request: Request) {
  if (!validNativeWorktree(request) || !safePath(request.repository) || !safePath(request.endpoint)
      || !safePath(request.receipt) || !shaPattern.test(request.baseSha)) throw new Error('Invalid native worktree request');
}

async function hostCall(request: Request, action: string, args: string[], signal?: AbortSignal) {
  const common = await git(request.repository, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const response = await rpc<{ exitCode: number; stderr: string; stdout: string }>(request.endpoint, 'command/exec', {
    command: [process.execPath, executable, action, JSON.stringify(request), ...args],
    cwd: request.repository, timeoutMs: 130_000, outputBytesCap: 16_384,
    sandboxPolicy: { type: 'workspaceWrite', networkAccess: true, writableRoots: [
      request.repository, common, request.codexHome, path.dirname(request.receipt),
    ] },
  }, signal);
  if (response.exitCode !== 0) throw new Error(`Native Codex worktree creation failed: ${response.stderr.trim().slice(-650)}`);
  return response.stdout;
}

export async function allocateNativeWorktree(request: Request, signal?: AbortSignal): Promise<Binding> {
  validate(request);
  let receipt = readReceipt(request);
  if (receipt?.status === 'ready') return receipt;
  if (!receipt) {
    fs.mkdirSync(path.dirname(request.receipt), { recursive: true, mode: 0o700 });
    await hostCall(request, 'allocate-on-host', [], signal);
    receipt = readReceipt(request);
  }
  const threadId = receipt?.threadId;
  if (!threadId) throw new Error('Shared Codex task finished without a native session identity');
  const history = await rpc<{ data: { status: string }[]; nextCursor: string | null }>(
    request.endpoint, 'thread/turns/list', { threadId, limit: 2, itemsView: 'summary' }, signal);
  if (history.data.length !== 1 || history.nextCursor || history.data[0].status !== 'completed') {
    throw new Error('Native initialization chat is still open or has additional turns');
  }
  const { thread } = await rpc<{ thread: { id: string; cwd: string; ephemeral: boolean } }>(
    request.endpoint, 'thread/read', { threadId, includeTurns: false }, signal);
  if (thread.id !== threadId || thread.ephemeral || !safePath(thread.cwd)) throw new Error('Invalid initialization chat from shared Codex');
  const binding = JSON.parse(await hostCall(request, 'pin-on-host', [threadId, thread.cwd], signal)) as Binding;
  if (binding.threadId !== threadId || binding.worktree !== thread.cwd || binding.baseSha !== request.baseSha
      || binding.repository !== request.repository || binding.status !== 'ready') {
    throw new Error('Host worktree pin did not match the allocation request');
  }
  await rpc(request.endpoint, 'thread/metadata/update', { threadId, gitInfo: { sha: request.baseSha } }, signal);
  if (request.name) await rpc(request.endpoint, 'thread/name/set', { threadId, name: request.name }, signal);
  atomicJson(request.receipt, binding);
  return binding;
}

async function allocateOnHost(request: Request) {
  validate(request);
  if (fs.existsSync(request.receipt)) return;
  if (await git(request.repository, 'status', '--porcelain')) throw new Error('Native Codex requires a clean source checkout');
  await git(request.repository, 'cat-file', '-e', `${request.baseSha}^{commit}`);
  const started: Receipt = { status: 'starting', repository: request.repository, baseSha: request.baseSha };
  fs.writeFileSync(request.receipt, JSON.stringify(started), { flag: 'wx', mode: 0o600 });

  const child = spawn(request.codexBin, ['--ask-for-approval', 'never', 'exec',
    '--worktree', '--cd', request.repository, '--json', '--sandbox', 'read-only',
    'Worktree initialization only. Reply READY without using tools.'], {
    cwd: request.repository, env: { ...process.env, CODEX_HOME: request.codexHome },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const completion = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let pending = '';
  for await (const chunk of child.stdout.setEncoding('utf8')) {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop()!;
    if (pending.length > 2 * 1024 * 1024) throw new Error('Native Codex emitted an oversized initialization event');
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      const event = JSON.parse(line);
      if (event.type !== 'thread.started' || !idPattern.test(event.thread_id)) continue;
      if (started.threadId) throw new Error('Native Codex returned more than one session');
      started.threadId = event.thread_id;
      atomicJson(request.receipt, started);
    }
  }
  if (await completion !== 0 || !started.threadId) throw new Error('Native Codex did not complete worktree initialization');

}

async function pinOnHost(request: Request, threadId: string, checkout: string): Promise<Binding> {
  validate(request);
  const saved = readReceipt(request);
  if (saved?.threadId !== threadId || !safePath(checkout)) throw new Error('Native allocation identity changed before pinning');
  const worktree = fs.realpathSync(checkout);
  const root = fs.realpathSync(path.join(request.codexHome, 'worktrees'));
  const common = await git(request.repository, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!inside(root, worktree) || worktree === request.repository
      || await git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common
      || await git(worktree, 'branch', '--show-current') || await git(worktree, 'status', '--porcelain')) {
    throw new Error('Codex returned a worktree outside the expected clean repository');
  }
  if (await git(worktree, 'rev-parse', 'HEAD') !== request.baseSha) {
    await git(worktree, 'switch', '--detach', request.baseSha);
  }
  if (await git(worktree, 'rev-parse', 'HEAD') !== request.baseSha) throw new Error('Native worktree base did not match');
  return { status: 'ready', threadId, worktree, repository: request.repository, baseSha: request.baseSha };
}

if (process.argv[1] && path.resolve(process.argv[1]) === executable) {
  const request = JSON.parse(process.argv[3] ?? '{}') as Request;
  const action = process.argv[2];
  const operation = action === 'allocate-on-host' ? allocateOnHost(request)
    : action === 'pin-on-host' ? pinOnHost(request, process.argv[4], process.argv[5]) : allocateNativeWorktree(request);
  operation.then(value => { if (value) console.log(JSON.stringify(value)); })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
