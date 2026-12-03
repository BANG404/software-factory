import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { watchCodexActivity } from './issue-relay-codex-activity.ts';
import type { CodexActivity } from './issue-relay-codex-activity.ts';

test('the activity observer snapshots bound threads, tracks detached wakeups, and reinitializes after disconnect',
  { timeout: 5000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-activity-'));
    const endpoint = path.join(root, 'daemon.sock');
    const server = http.createServer();
    const peers = new WebSocketServer({ server });
    const signal = new AbortController();
    t.after(async () => {
      signal.abort();
      for (const peer of peers.clients) peer.terminate();
      peers.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    });
    const reads: string[] = [];
    let running = 'first';
    peers.on('connection', peer => {
      peer.on('message', raw => {
        const { id, method, params } = JSON.parse(String(raw));
        if (id === undefined) return;
        let result: object = {};
        if (method === 'thread/loaded/list') result = { data: ['first', 'external', 'second'] };
        if (method === 'thread/read') {
          reads.push(params.threadId);
          result = { thread: { id: params.threadId, status: { type: params.threadId === running ? 'active' : 'idle' } } };
        }
        peer.send(JSON.stringify({ id, result }));
      });
    });
    await new Promise<void>(resolve => server.listen(endpoint, resolve));
    let next = Promise.withResolvers<CodexActivity>();
    watchCodexActivity(endpoint, () => ['first', 'second'], snapshot => next.resolve(snapshot), signal.signal);
    assert.deepEqual(await next.promise, { ready: true, active: new Set(['first']) });
    assert.deepEqual(reads, ['first', 'second']);
    const emit = (id: string, type: string) => {
      for (const peer of peers.clients) peer.send(JSON.stringify({ method: 'thread/status/changed', params: { threadId: id, status: { type } } }));
    };
    next = Promise.withResolvers();
    emit('external', 'active');
    emit('first', 'idle');
    assert.deepEqual(await next.promise, { ready: true, active: new Set() });
    next = Promise.withResolvers();
    emit('second', 'active');
    assert.deepEqual(await next.promise, { ready: true, active: new Set(['second']) });
    next = Promise.withResolvers();
    for (const peer of peers.clients) peer.terminate();
    assert.equal((await next.promise).ready, false);
    next = Promise.withResolvers();
    running = 'first';
    assert.deepEqual(await next.promise, { ready: true, active: new Set(['first']) });
  });
