import { readFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:https';
import { text } from 'node:stream/consumers';
import type { TLSSocket } from 'node:tls';
import { startFakeGitHub } from '../../apps/api/test/fake-github.ts';

// Runs in the container "internet". The names of GitHub and Let's Encrypt lead
// here, and no network of the test has a way to the real ones.

const USER = { id: 12345, login: 'tester' };
const gitHub = await startFakeGitHub();
/** Every name that somebody asked for. */
const names: string[] = [];

createServer(
  {
    key: readFileSync('/certs/key.pem'),
    cert: readFileSync('/certs/cert.pem'),
  },
  (request, response) => {
    void text(request).then(async (body) => {
      const path = request.url!;
      if (path === '/test/state') {
        response.end(JSON.stringify({ names, secrets: gitHub.secrets }));
        return;
      }
      if (path.startsWith('/login/oauth/authorize?')) {
        // The user agrees at once.
        const back = gitHub.agree(`https://github.com${path}`, USER);
        response.writeHead(302, { location: back.href }).end();
        return;
      }
      const { authorization = '', 'user-agent': agent = '' } = request.headers;
      const answer = await fetch(gitHub.url + path, {
        method: request.method!,
        headers: { authorization, 'user-agent': agent },
        ...(body && { body }),
      });
      response.writeHead(answer.status).end(await answer.text());
    });
  },
)
  .on('secureConnection', (socket: TLSSocket) => {
    names.push(String(socket.servername));
  })
  .listen(443);

// The site that the worker checks.
createHttp((_request, response) => response.end('ok')).listen(80, () =>
  console.log('ready'),
);
