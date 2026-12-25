import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { key } from './tls-server.ts';

// An HTTP server on 127.0.0.1, or HTTPS when a certificate is given.
export async function startHttpServer(handler: RequestListener, cert?: string) {
  // The path of every request received.
  const paths: string[] = [];
  const listener: RequestListener = (request, response) => {
    paths.push(request.url ?? '');
    handler(request, response);
  };
  const server = cert
    ? createHttpsServer({ key, cert }, listener)
    : createServer(listener);
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    port: (server.address() as AddressInfo).port,
    paths,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
