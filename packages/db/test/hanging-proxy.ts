import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

/**
 * Passes everything on to Postgres until the client sends the given text.
 * From then on it stays connected but passes nothing on, in either
 * direction. An empty text means that it hangs from the start.
 *
 * With tellServer false, Postgres isn't told when the client closes its
 * connection, as when a network cable is pulled out.
 */
export async function startHangingProxy(
  target: string,
  hangOn: string,
  tellServer: boolean,
) {
  const { hostname, port } = new URL(target);
  const sockets: Socket[] = [];
  let hanging = false;

  const server = createServer((client) => {
    const postgres = connect(Number(port), hostname);
    sockets.push(client, postgres);
    client.on('data', (data) => {
      if (data.includes(hangOn)) hanging = true;
      if (!hanging) postgres.write(data);
    });
    postgres.on('data', (data) => {
      if (!hanging) client.write(data);
    });
    client.on('error', () => {});
    postgres.on('error', () => {});
    client.on('close', () => {
      if (tellServer) postgres.destroy();
    });
    postgres.on('close', () => client.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.href,
    hanging: () => hanging,
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
