import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';

/** Made up. A test searches everything for these. */
export const SETTINGS = {
  clientId: 'fake-client-id',
  clientSecret: 'fake-client-SECRET-1',
};

interface Agreed {
  user: object;
  challenge: string | null;
  redirectUri: string | null;
  used: boolean;
}

export type Answer = (response: ServerResponse) => void;

export const json =
  (status: number, body: unknown): Answer =>
  (response) => {
    response
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(body));
  };

/** A GitHub on this machine. It is as strict as the real one. */
export async function startFakeGitHub() {
  const agreed = new Map<string, Agreed>();
  const secrets: string[] = [];
  const secret = (kind: string) => {
    const value = `${kind}_${randomBytes(12).toString('hex')}`;
    secrets.push(value);
    return value;
  };
  const users = new Map<string, object>();

  const server = createServer((request, response) => {
    void text(request).then((body) => {
      const path = request.url!;
      const { authorization } = request.headers;
      gitHub.requests.push({ path, body, authorization });
      const answer = gitHub.answers[path];
      if (answer) return answer(response);
      if (!request.headers['user-agent']) return json(403, {})(response);
      if (path === '/login/oauth/access_token') {
        return json(200, swap(new URLSearchParams(body)))(response);
      }
      if (path === '/user') {
        const user = users.get(authorization ?? '');
        return json(user ? 200 : 401, user ?? {})(response);
      }
      json(404, {})(response);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  function swap(form: URLSearchParams): object {
    const isUs =
      form.get('client_id') === SETTINGS.clientId &&
      form.get('client_secret') === SETTINGS.clientSecret;
    if (!isUs) return { error: 'incorrect_client_credentials' };
    const known = agreed.get(form.get('code') ?? '');
    const challenge = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    if (!known || known.used || known.challenge !== challenge) {
      return { error: 'bad_verification_code', error_description: 'x' };
    }
    if (known.redirectUri !== form.get('redirect_uri')) {
      return { error: 'redirect_uri_mismatch' };
    }
    known.used = true;
    const token = secret('gho');
    users.set(`Bearer ${token}`, known.user);
    return {
      access_token: token,
      token_type: 'bearer',
      scope: '',
      // As with "Expire user access tokens".
      expires_in: 28_800,
      refresh_token: secret('ghr'),
      refresh_token_expires_in: 15_897_600,
    };
  }

  const gitHub = {
    url: `http://127.0.0.1:${port}`,
    requests: [] as { path: string; body: string; authorization?: string }[],
    /** Answers of some paths, instead of the normal ones. */
    answers: {} as Record<string, Answer>,
    /** Every code and token that was given out. */
    secrets,
    /** What the page of GitHub does if the user agrees. Returns the way back. */
    agree(signInUrl: string, user: object): URL {
      const { searchParams: asked } = new URL(signInUrl);
      const code = secret('code');
      agreed.set(code, {
        user,
        challenge: asked.get('code_challenge'),
        redirectUri: asked.get('redirect_uri'),
        used: false,
      });
      const back = new URL(asked.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', asked.get('state')!);
      return back;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return gitHub;
}

export type FakeGitHub = Awaited<ReturnType<typeof startFakeGitHub>>;
