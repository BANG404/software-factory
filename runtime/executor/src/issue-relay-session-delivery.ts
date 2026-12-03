import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

type Request = { action: 'deliver' } | { action: 'submit'; id: string; result: unknown };
type Reply = { status: 'needs-agent'; id: string; task: object }
  | { status: 'delivered'; pr?: string }
  | { status: 'busy' | 'failed'; reason: string };
export type AskDeliveryAgent = (task: object) => Promise<unknown>;
export type DeliveryCommand = { command: string; args: string[] };
const script = fileURLToPath(import.meta.url);

export async function deliveryRequest(socketPath: string, request: Request): Promise<Reply> {
  const body = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    const client = http.request({ socketPath, method: 'POST', path: '/', headers: { 'content-type': 'application/json',
      'content-length': Buffer.byteLength(body) } }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
      });
    });
    client.on('error', reject);
    client.end(body);
  });
}

export async function withDeliveryCommand<T>(signal: AbortSignal,
  deliver: (ask: AskDeliveryAgent, signal: AbortSignal) => Promise<string | undefined>,
  runAgent: (command: DeliveryCommand, failure: () => unknown) => Promise<T>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-delivery-'));
  const socketPath = path.join(directory, 'delivery.sock');
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  let operation: Promise<void> | undefined;
  let last: Reply | undefined, failure: unknown;
  let waiting: { reply: Extract<Reply, { status: 'needs-agent' }>; respond: (value: unknown) => void; cancel: (reason: unknown) => void } | undefined;
  let notify: ((reply: Reply) => void) | undefined;
  const publish = (reply: Reply) => {
    last = reply;
    notify?.(reply);
    notify = undefined;
  };
  const ask: AskDeliveryAgent = task => {
    lifetime.throwIfAborted();
    return new Promise((respond, cancel) => {
      const reply = { status: 'needs-agent' as const, id: randomUUID(), task };
      waiting = { reply, respond, cancel };
      publish(reply);
    });
  };
  const abort = () => { waiting?.cancel(lifetime.reason); waiting = undefined; };
  lifetime.addEventListener('abort', abort, { once: true });
  const server = http.createServer(async (request, response) => {
    const reply = (value: Reply) => {
      if (!response.destroyed) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
      }
    };
    try {
      if (request.method !== 'POST' || request.url !== '/') throw new Error('Invalid delivery route');
      let body = '';
      for await (const chunk of request) {
        body += chunk.toString();
        if (Buffer.byteLength(body) > 1024 * 1024) throw new Error('Delivery command is too large');
      }
      const input = JSON.parse(body) as Request;
      lifetime.throwIfAborted();
      if (input.action === 'deliver') {
        if (waiting || last?.status === 'delivered') { reply(last!); return; }
        if (operation) { reply({ status: 'busy', reason: 'Delivery is already running' }); return; }
        notify = reply;
        failure = undefined;
        operation = deliver(ask, lifetime).then(pr => publish({ status: 'delivered', pr }), error => {
          failure = error;
          publish({ status: 'failed', reason: error instanceof Error ? error.message : String(error) });
        }).finally(() => { operation = undefined; });
        return;
      }
      if (input.action !== 'submit' || !waiting || input.id !== waiting.reply.id) throw new Error('No matching delivery request');
      const pending = waiting;
      waiting = undefined;
      notify = reply;
      pending.respond(input.result);
    } catch (error) {
      reply({ status: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    return await runAgent({ command: process.execPath, args: [script, socketPath] }, () => failure);
  } finally {
    controller.abort(new Error('The Issue session stopped driving delivery'));
    await operation;
    lifetime.removeEventListener('abort', abort);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [socket, action, id, resultFile] = process.argv.slice(2);
  try {
    if (!socket || (action !== 'deliver' && action !== 'submit') || action === 'submit' && (!id || !resultFile)) {
      throw new Error('Use the delivery command from the task manifest with deliver or submit REQUEST_ID RESULT_FILE');
    }
    const request: Request = action === 'deliver' ? { action } : { action, id, result: JSON.parse(fs.readFileSync(resultFile, 'utf8')) };
    const reply = await deliveryRequest(socket, request);
    console.log(JSON.stringify(reply));
    if (reply.status === 'failed' || reply.status === 'busy') process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
