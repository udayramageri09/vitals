import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createSecureContext, createServer } from 'node:tls';

// Self-signed, for site.test and 127.0.0.1, and used only by tests. All three
// share key.pem. Made with OpenSSL 3.5, changing the name and the dates:
//   openssl req -x509 -key key.pem -out valid.pem \
//     -subj "/CN=Vitals test only" \
//     -addext "subjectAltName=DNS:site.test,IP:127.0.0.1" \
//     -not_before 20260101000000Z -not_after 21260101000000Z
const read = (name: string) =>
  readFileSync(new URL(`certs/${name}.pem`, import.meta.url), 'utf8');

export const key = read('key');
export const certs = {
  valid: read('valid'),
  // From 2020-01-01 to 2021-01-01.
  expired: read('expired'),
  // Starts in 2120.
  future: read('future'),
};

export async function startTlsServer(cert: string) {
  // Every name a client asked for with SNI.
  const serverNames: string[] = [];
  const context = createSecureContext({ key, cert });
  const server = createServer({
    key,
    cert,
    SNICallback: (name, done) => {
      serverNames.push(name);
      done(null, context);
    },
  });
  // Clients that reject the certificate hang up, which is expected.
  server.on('tlsClientError', () => {});
  server.on('secureConnection', (socket) => socket.on('error', () => {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    port: (server.address() as AddressInfo).port,
    serverNames,
    close: () => server.close(),
  };
}
