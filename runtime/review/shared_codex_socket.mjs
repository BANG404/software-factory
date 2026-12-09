import { createInterface } from 'node:readline';
import WebSocket from '../executor/node_modules/ws/wrapper.mjs';

const socket = new WebSocket(`ws+unix://${process.argv[2]}:/`, {
  handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024,
});
socket.on('open', () => {
  const requests = createInterface({ input: process.stdin, crlfDelay: Infinity });
  requests.on('line', line => socket.send(line));
  requests.on('close', () => socket.close());
  socket.once('close', () => {
    requests.close();
    process.stdin.destroy();
  });
});
socket.on('message', frame => process.stdout.write(`${frame.toString()}\n`));
socket.on('error', error => {
  console.error(error.message);
  process.exitCode = 1;
  process.stdin.destroy();
});
