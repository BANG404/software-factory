import WebSocket from 'ws';

export type CodexActivity = { ready: boolean; active: ReadonlySet<string> };

/** Observe App Server status without resuming or starting any thread. */
export function watchCodexActivity(endpoint: string, tracked: () => Iterable<string>,
  update: (snapshot: CodexActivity) => void, signal: AbortSignal) {
  let retry: NodeJS.Timeout | undefined;
  let delay = 1_000;
  let current: WebSocket | undefined;
  const stop = () => { clearTimeout(retry); current?.terminate(); };
  if (signal.aborted) return;
  signal.addEventListener('abort', stop, { once: true });

  function connect() {
    if (signal.aborted) return;
    const socket = new WebSocket(`ws+unix://${endpoint}:/`, { handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024 });
    current = socket;
    const active = new Set<string>(), observed = new Set<string>();
    const requests = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
    let ready = false, sequence = 0;
    const report = () => update({ ready, active: new Set(active) });
    const request = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(new Error(`Codex activity request timed out: ${method}`));
      }, 10_000);
      requests.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }), error => {
        if (!error) return;
        clearTimeout(timer);
        requests.delete(id);
        reject(error);
      });
    });
    const status = (threadId: string, isActive: boolean) => {
      const changed = isActive ? !active.has(threadId) : active.has(threadId);
      if (isActive) active.add(threadId); else active.delete(threadId);
      if (ready && changed) report();
    };

    socket.on('open', async () => {
      try {
        await request('initialize', { clientInfo: { name: 'issue_relay_activity', version: '1.0' } });
        socket.send(JSON.stringify({ method: 'initialized' }));
        const wanted = new Set(tracked());
        let cursor: string | undefined;
        while (wanted.size) {
          const page = await request('thread/loaded/list', { limit: 100, cursor });
          if (!Array.isArray(page.data)) throw new Error('Invalid Codex loaded thread list');
          for (const id of page.data) {
            if (!wanted.delete(id) || observed.has(id)) continue;
            const { thread } = await request('thread/read', { threadId: id, includeTurns: false });
            if (thread?.id !== id || !thread.status?.type) throw new Error('Invalid Codex thread status');
            if (!observed.has(id)) status(id, thread.status.type === 'active');
          }
          if (!page.nextCursor) break;
          if (page.nextCursor === cursor) throw new Error('Codex loaded thread cursor did not advance');
          cursor = page.nextCursor;
        }
        ready = true;
        observed.clear();
        delay = 1_000;
        report();
      } catch {
        socket.terminate();
      }
    });
    socket.on('message', bytes => {
      try {
        const message = JSON.parse(String(bytes));
        const pending = requests.get(message.id);
        if (pending && !message.method) {
          requests.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error('Codex rejected an activity request'));
          else pending.resolve(message.result);
          return;
        }
        if (message.method !== 'thread/status/changed') return;
        const id = message.params?.threadId;
        if (typeof id !== 'string' || typeof message.params.status?.type !== 'string' || !new Set(tracked()).has(id)) return;
        if (!ready) observed.add(id);
        status(id, message.params.status.type === 'active');
      } catch {
        socket.terminate();
      }
    });
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      for (const waiter of requests.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Codex activity connection closed'));
      }
      requests.clear();
      if (signal.aborted) return;
      update({ ready: false, active: new Set(active) });
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    });
  }
  connect();
}
