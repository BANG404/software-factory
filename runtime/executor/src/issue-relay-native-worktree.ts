import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
type StartingReceipt = { status: 'starting'; baseSha: string; repository: string; threadId?: string;
  worktree?: string; openingThread?: boolean };
type Receipt = Binding | StartingReceipt;
type Thread = { id: string; cwd: string; ephemeral: boolean };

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
    ws.on('open', () => send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'software_factory_worktrees', version: '1' }, capabilities: { experimentalApi: true } } }));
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
  if (value.threadId !== undefined && !idPattern.test(value.threadId)) throw new Error('Invalid native thread identity');
  if (value.worktree !== undefined && (!safePath(value.worktree)
      || !inside(path.join(request.codexHome, 'worktrees'), value.worktree))) {
    throw new Error('Invalid native worktree path');
  }
  if (value.status === 'starting') {
    if (!value.threadId && !value.worktree) throw new Error('Native worktree allocation is awaiting reconciliation');
    return value;
  }
  if (value.status !== 'ready' || !value.threadId || !value.worktree) throw new Error('Invalid native worktree binding');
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
  if (!receipt?.threadId) {
    fs.mkdirSync(path.dirname(request.receipt), { recursive: true, mode: 0o700 });
    await hostCall(request, 'allocate-on-host', [], signal);
    receipt = readReceipt(request);
    if (receipt?.status !== 'starting' || !receipt.worktree) throw new Error('Host did not record a worktree');
    if (receipt.openingThread) {
      const { data, nextCursor } = await rpc<{ data: Thread[]; nextCursor: string | null }>(
        request.endpoint, 'thread/list', { cwd: receipt.worktree, limit: 2 }, signal);
      if (data.length !== 1 || nextCursor) throw new Error('Native thread creation is awaiting reconciliation');
      receipt = saveThread(request, receipt, data[0]);
    } else {
      atomicJson(request.receipt, { ...receipt, openingThread: true });
      const { thread } = await rpc<{ thread: Thread }>(request.endpoint, 'thread/start', {
        cwd: receipt.worktree, ephemeral: false, historyMode: 'paginated',
      }, signal);
      receipt = saveThread(request, receipt, thread);
    }
  }
  const threadId = receipt.threadId!;
  const { thread } = await rpc<{ thread: Thread }>(
    request.endpoint, 'thread/read', { threadId, includeTurns: false }, signal);
  if (thread.id !== threadId || thread.ephemeral || !safePath(thread.cwd)
      || (receipt.worktree && thread.cwd !== receipt.worktree)) throw new Error('Invalid worktree chat from shared Codex');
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

function saveThread(request: Request, receipt: StartingReceipt, thread: Thread): StartingReceipt {
  if (!idPattern.test(thread.id) || thread.ephemeral || thread.cwd !== receipt.worktree) {
    throw new Error('Shared Codex returned a thread outside the allocated worktree');
  }
  const updated = { ...receipt, threadId: thread.id };
  atomicJson(request.receipt, updated);
  return updated;
}

async function allocateOnHost(request: Request) {
  validate(request);
  let receipt = readReceipt(request);
  if (!receipt) {
    if (await git(request.repository, 'status', '--porcelain')) throw new Error('Native Codex requires a clean source checkout');
    await git(request.repository, 'cat-file', '-e', `${request.baseSha}^{commit}`);
    const root = path.join(request.codexHome, 'worktrees');
    const worktree = path.join(root, randomBytes(4).toString('hex'), path.basename(request.repository));
    receipt = { status: 'starting', repository: request.repository, baseSha: request.baseSha, worktree };
    fs.writeFileSync(request.receipt, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  }
  if (receipt.status !== 'starting' || !receipt.worktree) return;
  if (!fs.existsSync(path.join(receipt.worktree, '.git'))) {
    await git(request.repository, 'worktree', 'add', '--detach', receipt.worktree, request.baseSha);
  }
  const worktree = await verifyWorktree(request, receipt.worktree);
  if (await git(worktree, 'rev-parse', 'HEAD') !== request.baseSha) throw new Error('Native worktree base did not match');
}

async function pinOnHost(request: Request, threadId: string, checkout: string): Promise<Binding> {
  validate(request);
  const saved = readReceipt(request);
  if (saved?.threadId !== threadId || !safePath(checkout)) throw new Error('Native allocation identity changed before pinning');
  const worktree = await verifyWorktree(request, checkout);
  if (await git(worktree, 'rev-parse', 'HEAD') !== request.baseSha) {
    if (saved.worktree) throw new Error('Native worktree base changed after allocation');
    await git(worktree, 'switch', '--detach', request.baseSha);
  }
  if (await git(worktree, 'rev-parse', 'HEAD') !== request.baseSha) throw new Error('Native worktree base did not match');
  return { status: 'ready', threadId, worktree, repository: request.repository, baseSha: request.baseSha };
}

async function verifyWorktree(request: Request, checkout: string) {
  const worktree = fs.realpathSync(checkout);
  const root = fs.realpathSync(path.join(request.codexHome, 'worktrees'));
  const common = await git(request.repository, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!inside(root, worktree) || worktree === request.repository
      || await git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common
      || await git(worktree, 'branch', '--show-current') || await git(worktree, 'status', '--porcelain')) {
    throw new Error('Codex returned a worktree outside the expected clean repository');
  }
  return worktree;
}

if (process.argv[1] && path.resolve(process.argv[1]) === executable) {
  const request = JSON.parse(process.argv[3] ?? '{}') as Request;
  const action = process.argv[2];
  const operation = action === 'allocate-on-host' ? allocateOnHost(request)
    : action === 'pin-on-host' ? pinOnHost(request, process.argv[4], process.argv[5]) : allocateNativeWorktree(request);
  operation.then(value => { if (value) console.log(JSON.stringify(value)); })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
