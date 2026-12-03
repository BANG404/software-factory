import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { deliveryRequest, withDeliveryCommand } from './issue-relay-session-delivery.ts';

test('one session drives delivery through conflict and media requests, and a replay returns the same receipt', async () => {
  let calls = 0, socket = '';
  const pr = 'https://gitee.com/owner/project/pulls/42';
  await withDeliveryCommand(new AbortController().signal, async ask => {
    calls++;
    assert.deepEqual(await ask({ stage: 'resolve-integration' }), { status: 'ready' });
    assert.deepEqual(await ask({ stage: 'publish-evidence' }), { sha256: 'fixture' });
    return pr;
  }, async (command, failure) => {
    socket = command.args[1];
    assert.equal(fs.statSync(socket).isSocket(), true);
    const start = () => deliveryRequest(socket, { action: 'deliver' });
    const first = await start();
    assert.equal(first.status, 'needs-agent');
    assert.deepEqual(await start(), first);
    const wrong = await deliveryRequest(socket, { action: 'submit', id: 'wrong', result: {} });
    assert.match(wrong.status === 'failed' ? wrong.reason : '', /matching/);
    const second = await deliveryRequest(socket, { action: 'submit', id: first.id, result: { status: 'ready' } });
    assert.equal(second.status, 'needs-agent');
    assert.notEqual(second.id, first.id);
    const final = await deliveryRequest(socket, { action: 'submit', id: second.id, result: { sha256: 'fixture' } });
    assert.deepEqual(final, { status: 'delivered', pr });
    assert.deepEqual(await start(), final);
    assert.equal(failure(), undefined);
  });
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(socket), false);
});

test('an abandoned session cancels the pending action and closes its private endpoint', async () => {
  let socket = '', canceled = false;
  await withDeliveryCommand(new AbortController().signal, async ask => {
    await assert.rejects(ask({ stage: 'publish-evidence' }), /stopped driving delivery/);
    canceled = true;
    return undefined;
  }, async command => {
    socket = command.args[1];
    assert.equal((await deliveryRequest(socket, { action: 'deliver' })).status, 'needs-agent');
  });
  assert.equal(canceled, true);
  assert.equal(fs.existsSync(socket), false);
});

test('a failed command stays in the same session and can be retried without overlapping writes', async () => {
  let enter!: () => void, release!: () => void, calls = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  await withDeliveryCommand(new AbortController().signal, async () => {
    if (++calls > 1) return undefined;
    enter();
    await gate;
    throw new Error('readback unavailable');
  }, async (command, failure) => {
    const start = () => deliveryRequest(command.args[1], { action: 'deliver' });
    const first = start();
    await entered;
    assert.equal((await start()).status, 'busy');
    release();
    assert.equal((await first).status, 'failed');
    assert.match(String(failure()), /readback unavailable/);
    assert.deepEqual(await start(), { status: 'delivered' });
  });
  assert.equal(calls, 2);
});

test('the manifest command can be invoked by the shell in the original session', async () => {
  const exec = promisify(execFile);
  await withDeliveryCommand(new AbortController().signal, async ask => {
    assert.deepEqual(await ask({ stage: 'publish-evidence' }), { status: 'ready' });
    return undefined;
  }, async command => {
    const run = (...args: string[]) => exec(command.command, [...command.args, ...args]);
    await assert.rejects(run('invalid'), /Use the delivery command/);
    const request = JSON.parse((await run('deliver')).stdout);
    assert.equal(request.task.stage, 'publish-evidence');
    await assert.rejects(run('submit', 'unknown', '/missing.json'), /ENOENT/);
    const receipt = path.join(path.dirname(command.args[1]), 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({ status: 'ready' }));
    await assert.rejects(run('submit', 'unknown', receipt), error => {
      const failure = error as { stdout: string; code: number };
      assert.equal(failure.code, 1);
      assert.equal(JSON.parse(failure.stdout).reason, 'No matching delivery request');
      return true;
    });
    assert.deepEqual(JSON.parse((await run('submit', request.id, receipt)).stdout), { status: 'delivered' });
  });
});
