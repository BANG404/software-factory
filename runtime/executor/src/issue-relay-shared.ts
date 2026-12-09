import fs from 'node:fs';
import WebSocket from 'ws';
import type { CodexSettings } from './issue-relay-core.ts';

class SharedRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`Shared Codex RPC: ${message}`);
    this.code = code;
  }
}

export async function sharedTurn<T>(options: {
  endpoint: string; cwd: string; threadId?: string; prompt: string;
  signal: AbortSignal; log: string; terminalHook?: boolean;
  codex?: CodexSettings;
  workspaceWrite?: boolean;
  bind: (threadId: string) => void; accepted?: () => void;
  onBackgroundWait?: (waiting: boolean) => void;
} & ({ schema: object; readResult?: never; readDeliveredResult?: never }
  | { schema?: never; readResult: () => T; readDeliveredResult?: () => T | undefined })): Promise<T> {
  const { signal } = options;
  signal.throwIfAborted();
  const socket = new WebSocket(`ws+unix://${options.endpoint}:/`, { handshakeTimeout: 10_000, maxPayload: 32 * 1024 * 1024 });
  const events = fs.createWriteStream(options.log, { flags: 'a', mode: 0o600 });
  let counter = 0, threadId = options.threadId, turnId: string | undefined, last: string | undefined;
  let starting = false, initialObserved = false, callbackTurn = false, interrupting: string | undefined;
  let waiting = false;
  const pendingTasks = new Set<string>(), deliveredTasks = new Set<string>();
  let cleanup: NodeJS.Timeout | undefined;
  const requests = new Map<number, { resolve: (value: any) => void; reject: (reason: Error) => void; timeout: NodeJS.Timeout }>();
  const send = (value: object) => socket.send(JSON.stringify(value));
  const setWaiting = (value: boolean) => {
    if (value === waiting) return;
    waiting = value;
    options.onBackgroundWait?.(value);
  };
  function rpc(method: string, params: object): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++counter;
      const timeout = setTimeout(() => {
        requests.delete(id);
        reject(new Error(`Shared Codex RPC timed out: ${method}`));
      }, 15_000);
      requests.set(id, { resolve, reject, timeout });
      send({ id, method, params });
    });
  }
  async function resume(id: string) {
    const params = { threadId: id, cwd: options.cwd, excludeTurns: true };
    try { return await rpc('thread/resume', params); }
    catch (error) {
      if (!(error instanceof SharedRpcError) || error.code !== -32600
        || !error.message.startsWith(`Shared Codex RPC: session ${id} is archived.`)) throw error;
      signal.throwIfAborted();
      const restored = await rpc('thread/unarchive', { threadId: id });
      if (restored.thread?.id !== id) throw new Error('Shared Codex unarchived a different thread');
      signal.throwIfAborted();
      return rpc('thread/resume', params);
    }
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    function finish(error: unknown, value?: T) {
      if (settled) return;
      settled = true;
      if (cleanup) clearTimeout(cleanup);
      signal.removeEventListener('abort', abort);
      for (const request of requests.values()) {
        clearTimeout(request.timeout);
        request.reject(new Error('Shared Codex connection ended'));
      }
      requests.clear();
      socket.close();
      try { setWaiting(false); } catch (persistenceError) { error ??= persistenceError; }
      events.end(() => { if (error) reject(error); else resolve(value!); });
    }
    function cleanupFailure() {
      const error = new Error('Shared Codex turn or TerminalHook callback did not finish after cancellation');
      error.name = 'ProcessCleanupFailure';
      finish(error);
    }
    function abort() {
      if (!turnId && !starting && !pendingTasks.size) { finish(signal.reason); return; }
      cleanup ??= setTimeout(cleanupFailure, 35_000);
      if (!turnId || interrupting === turnId || callbackTurn && pendingTasks.size) return;
      interrupting = turnId;
      void rpc('turn/interrupt', { threadId, turnId }).catch(() => {}); // A completion can race this request.
    }
    events.on('error', error => finish(error));
    socket.on('error', error => signal.aborted && (turnId || pendingTasks.size) ? cleanupFailure() : finish(error));
    socket.on('close', () => signal.aborted && (turnId || pendingTasks.size) ? cleanupFailure() : finish(new Error('Shared Codex daemon disconnected')));
    signal.addEventListener('abort', abort, { once: true });
    socket.on('open', async () => {
      try {
        await rpc('initialize', { clientInfo: { name: 'issue_relay', version: '1.0' }, capabilities: { experimentalApi: true } });
        send({ method: 'initialized' });
        signal.throwIfAborted();
        const response = threadId
          ? await resume(threadId)
          : await rpc('thread/start', { cwd: options.cwd, ephemeral: false });
        const thread = response.thread;
        if (!thread?.id || thread.cwd !== options.cwd || threadId && threadId !== thread.id) throw new Error('Shared Codex returned a different thread or worktree');
        if (thread.status?.type === 'active') throw new Error('Shared Issue thread is still active, awaiting its previous turn');
        threadId = thread.id as string;
        options.bind(threadId);
        signal.throwIfAborted();
        starting = true;
        const start = await rpc('turn/start', { threadId, input: [{ type: 'text', text: options.prompt }],
          ...options.codex,
          ...(options.workspaceWrite ? { approvalPolicy: 'never',
            sandboxPolicy: { type: 'workspaceWrite', writableRoots: [options.cwd], networkAccess: true } } : {}),
          ...(options.schema ? { outputSchema: options.schema } : {}) });
        starting = false;
        if (!initialObserved) turnId = start.turn.id;
        options.accepted?.();
        if (signal.aborted) abort();
      } catch (error) { finish(error); }
    });
    socket.on('message', (data: Buffer) => {
      if (settled) return;
      try {
        const line = data.toString();
        const message = JSON.parse(line);
        const request = requests.get(message.id);
        if (request && !message.method) {
          requests.delete(message.id);
          clearTimeout(request.timeout);
          if (message.error) request.reject(new SharedRpcError(message.error.code, message.error.message));
          else request.resolve(message.result);
          return;
        }
        const { method, params } = message;
        if (message.id != null && method) {
          send({ id: message.id, error: { code: -32601, message: 'The issue-relay observer does not supply interactive approvals or inputs' } });
          return;
        }
        if (!threadId || params?.threadId !== threadId) return;
        events.write(`${line}\n`);
        if (method === 'turn/started') {
          const initial = !initialObserved;
          if (initial && !starting && params.turn.id !== turnId) return;
          if (!initial && (!pendingTasks.size || turnId)) return;
          initialObserved = true;
          callbackTurn = !initial;
          turnId = params.turn.id;
          last = undefined;
          setWaiting(false);
          if (signal.aborted) abort();
          return;
        }
        if ((params.turnId ?? params.turn?.id) !== turnId) return;
        if (method === 'item/completed') {
          const item = params.item;
          if (item.type === 'agentMessage') last = item.text;
          if (options.terminalHook && item.type === 'mcpToolCall' && item.server === 'terminalhook' && item.tool === 'submit_task' && item.status === 'completed') {
            const receipt = item.result?.structuredContent;
            if (receipt?.thread_id === threadId && typeof receipt.task_id === 'string' && !deliveredTasks.has(receipt.task_id)) {
              pendingTasks.add(receipt.task_id);
            }
          }
          if (options.terminalHook && item.type === 'functionCallOutput' && item.name === 'terminalhook_background_result') {
            const receipt = JSON.parse(item.output);
            if (typeof receipt.task_id === 'string') {
              deliveredTasks.add(receipt.task_id);
              pendingTasks.delete(receipt.task_id);
              if (signal.aborted) abort();
            }
          }
        }
        if (method !== 'turn/completed') return;
        turnId = undefined;
        // The delivery receipt already owns the outcome. A background command
        // keeps its independent callback, without holding this execution slot.
        const delivered = options.readDeliveredResult?.();
        if (delivered !== undefined) { finish(undefined, delivered); return; }
        if (pendingTasks.size) {
          setWaiting(true);
          if (signal.aborted) abort();
          return;
        }
        if (signal.aborted) { finish(signal.reason); return; }
        if (params.turn.status !== 'completed' || !last) throw new Error(`Shared Codex turn ended ${params.turn.status} without a final reply`);
        if (options.readResult) { finish(undefined, options.readResult()); return; }
        const value = JSON.parse(last.replace(/^\s*\x60{3}(?:json)?\s*|\s*\x60{3}\s*$/g, ''));
        if (value?.status === 'waiting') throw new Error('Agent reported waiting without a successful TerminalHook task submission');
        finish(undefined, value);
      } catch (error) { finish(error); }
    });
  });
}
