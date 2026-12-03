import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { run } from './issue-relay-core.ts';
import { withIssueResultFile } from './issue-relay-workspace.ts';
import { sharedTurn } from './issue-relay-shared.ts';

async function daemon(t: any, finish: (emit: (method: string, args: object) => void) => void) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-shared-test-'));
  const endpoint = path.join(cwd, 'daemon.sock');
  const server = http.createServer(), peers = new WebSocketServer({ server });
  const calls: string[] = [];
  const turnParams: object[] = [];
  const threadId = '018cc251-f400-7000-8000-000000000004';
  t.after(async () => {
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  peers.on('connection', (peer: WebSocket) => {
    const emit = (method: string, args: object) => peer.send(JSON.stringify({ method, params: { ...args, threadId } }));
    peer.on('message', raw => {
      const request = JSON.parse(String(raw));
      calls.push(request.method);
      if (request.id === undefined) return;
      const result = request.method === 'thread/start' ? { thread: { id: threadId, cwd } }
        : request.method === 'turn/start' ? { turn: { id: 'initial' } } : {};
      peer.send(JSON.stringify({ id: request.id, result }));
      if (request.method === 'turn/start') {
        turnParams.push(request.params);
        emit('turn/started', { turn: { id: 'initial' } });
        finish(emit);
      }
      if (request.method === 'turn/interrupt') emit('turn/completed', { turn: { id: request.params.turnId, status: 'interrupted' } });
    });
  });
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  type FixtureResult = { status: string; body: string };
  const turn = (signal = AbortSignal.timeout(5_000), readResult?: () => FixtureResult,
    readDeliveredResult?: () => FixtureResult | undefined, onBackgroundWait?: (waiting: boolean) => void) => sharedTurn({
    endpoint, cwd, signal, terminalHook: true, prompt: 'test', log: path.join(cwd, 'turns.log'),
    ...(readResult ? { readResult, readDeliveredResult } : { schema: {} }),
    onBackgroundWait,
    bind: id => assert.equal(id, threadId),
  });
  return { calls, turn, turnParams };
}

const complete = (id: string) => ({ turn: { id, status: 'completed' } });
const task = 'task_fixture';
const submitted = {
  type: 'mcpToolCall', server: 'terminalhook', tool: 'submit_task', status: 'completed',
  result: { structuredContent: { task_id: task, thread_id: '018cc251-f400-7000-8000-000000000004' } },
};
const delivered = { type: 'functionCallOutput', name: 'terminalhook_background_result', output: JSON.stringify({ task_id: task }) };

test('shared Codex displays plain-language progress and reads the result only after the native callback', async t => {
  const result = { status: 'ready', body: 'verified' };
  let reads = 0;
  const waiting: boolean[] = [];
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: submitted });
    emit('item/completed', { turnId: 'initial', item: { type: 'agentMessage', text: '正在跑回归测试，完成后继续。' } });
    emit('turn/completed', complete('initial'));
    emit('turn/started', { turn: { id: 'callback' } });
    emit('item/completed', { turnId: 'callback', item: delivered });
    emit('item/completed', { turnId: 'callback', item: { type: 'agentMessage', text: '回归通过，PR 已核验。' } });
    emit('turn/completed', complete('callback'));
  });
  assert.deepEqual(await f.turn(undefined, () => { reads++; return result; }, undefined, value => waiting.push(value)), result);
  assert.equal(reads, 1);
  assert.deepEqual(waiting, [true, false]);
  assert.equal('outputSchema' in f.turnParams[0], false);
  assert.equal(f.calls.filter(call => call === 'turn/start').length, 1);
});

test('an ordinary chat reply cannot substitute for the Issue result file', async t => {
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: { type: 'agentMessage', text: '正在等待测试。' } });
    emit('turn/completed', complete('initial'));
  });
  await assert.rejects(f.turn(undefined, () => { throw new Error('missing Issue result file'); }), /missing Issue result file/);
});

test('a delivered turn releases its worker while a post-delivery TerminalHook task waits', async t => {
  const result = { status: 'ready', body: 'verified' };
  const emitted = Promise.withResolvers<Parameters<Parameters<typeof daemon>[1]>[0]>();
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: submitted });
    emitted.resolve(emit);
  });
  let receiptReads = 0;
  let freed = false;
  const running = f.turn(undefined, () => { assert.fail('The delivered result is already persisted'); }, () => {
    receiptReads++;
    return result;
  }).then(value => { freed = true; return value; });
  const emit = await emitted.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(freed, false);
  emit('turn/completed', complete('initial'));
  assert.deepEqual(await running, result);
  assert.equal(receiptReads, 1);
  assert.ok(!f.calls.includes('turn/interrupt'));
});

test('a quick TerminalHook result can arrive before the active turn closes', async t => {
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: submitted });
    emit('item/completed', { turnId: 'initial', item: delivered });
    emit('item/completed', { turnId: 'initial', item: { type: 'agentMessage', text: '{"status":"ready","body":"fast"}' } });
    emit('turn/completed', complete('initial'));
  });
  assert.deepEqual(await f.turn(), { status: 'ready', body: 'fast' });
  assert.equal(f.calls.filter(call => call === 'turn/start').length, 1);
});

test('a waiting result without a TerminalHook submission fails closed', async t => {
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: { type: 'agentMessage', text: '{"status":"waiting"}' } });
    emit('turn/completed', complete('initial'));
  });
  await assert.rejects(f.turn(), /without a successful TerminalHook/);
});

test('an interrupted job consumes the outstanding callback before allowing another execution', async t => {
  const controller = new AbortController();
  const stopped = new Error('new mention');
  const f = await daemon(t, emit => {
    emit('item/completed', { turnId: 'initial', item: submitted });
    emit('turn/completed', complete('initial'));
    setTimeout(() => controller.abort(stopped), 25);
    setTimeout(() => {
      emit('turn/started', { turn: { id: 'callback' } });
      emit('item/completed', { turnId: 'callback', item: delivered });
    }, 50);
  });
  await assert.rejects(f.turn(controller.signal), error => error === stopped);
  assert.equal(f.calls.filter(call => call === 'turn/interrupt').length, 1);
  assert.equal(f.calls.filter(call => call === 'turn/start').length, 1);
});

test('the result handoff provides a Git-ignored result file and schema', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-hook-result-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await run('git', ['init', '-q'], { cwd });
  fs.writeFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'node_modules/\n');
  const value = { status: 'blocked', worktreePath: cwd, reason: '依赖尚未合入。' };
  const result = await withIssueResultFile(cwd, async ({ schemaPath, resultPath, readResult }) => {
    assert.equal(JSON.parse(fs.readFileSync(schemaPath, 'utf8')).properties.status.enum.includes('waiting'), false);
    assert.throws(readResult, /without writing the local Issue result file/);
    const file = path.join(cwd, resultPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
    return readResult();
  });
  assert.deepEqual(result, value);
});
