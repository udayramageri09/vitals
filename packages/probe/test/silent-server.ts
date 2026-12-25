import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';

// Listens, then blocks its own thread, so it never accepts a connection.
const script = `
  const { writeSync } = require('node:fs');
  const server = require('node:net').createServer();
  const [host, port] = process.argv.slice(1);
  server.listen({ host, port: Number(port), backlog: 1 }, () => {
    writeSync(1, String(server.address().port));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
`;

// A TCP server that never answers, like a firewall that drops packets. Linux
// ignores new connections once the queue of waiting ones is full, and a
// backlog of 1 is full after two.
export async function startSilentServer(host: string, port = 0) {
  const child = spawn(process.execPath, ['-e', script, host, String(port)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [output] = (await once(child.stdout, 'data')) as [Buffer];
  const actualPort = Number(output.toString());

  const fillers = [0, 1].map(() => connect(actualPort, host));
  await Promise.all(fillers.map((socket) => once(socket, 'connect')));

  return {
    port: actualPort,
    close: async () => {
      fillers.forEach((socket) => socket.destroy());
      child.kill('SIGKILL');
      await once(child, 'exit');
    },
  };
}
