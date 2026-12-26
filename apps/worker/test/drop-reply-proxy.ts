import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

/**
 * Passes everything on to Postgres, but loses its reply to the first message
 * that contains the given text. Postgres has then done the work, and the
 * client can't know that. Later connections work normally.
 */
export async function startDropReplyProxy(target: string, text: string) {
  const { hostname, port } = new URL(target);
  const sockets: Socket[] = [];
  const dropped = Promise.withResolvers<void>();
  let used = false;

  const server = createServer((client) => {
    const postgres = connect(Number(port), hostname);
    sockets.push(client, postgres);
    let dropping = false;
    client.on('data', (data) => {
      if (!used && data.includes(text)) used = dropping = true;
      postgres.write(data);
    });
    postgres.on('data', (data) => {
      if (dropping) dropped.resolve();
      else client.write(data);
    });
    for (const socket of [client, postgres]) {
      socket.on('error', () => {});
      socket.on('close', () => {
        client.destroy();
        postgres.destroy();
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.href,
    /** Resolves when a reply has been lost. */
    dropped: dropped.promise,
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
