import { readFileSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { text } from 'node:stream/consumers';

// Runs in the container of a caller. It reads a list of requests from stdin,
// sends one after the other, and prints the list of replies.

export interface Ask {
  url: string;
  headers?: Record<string, string>;
  family?: 4 | 6;
  /** Accepts any certificate. */
  insecure?: boolean;
}
export interface Reply {
  /** 0 if there was no reply. */
  status: number;
  error?: string;
  body: string;
  /** In the order of arrival, so a header that came twice is there twice. */
  headers: [name: string, value: string][];
}

function send(
  { url, headers = {}, family, insecure }: Ask,
  ca?: string[],
): Promise<Reply> {
  const options = {
    headers,
    family,
    timeout: 10_000,
    ...(ca && { ca }),
    rejectUnauthorized: !insecure,
  };
  return new Promise((resolve) => {
    const fail = (error: string) =>
      resolve({ status: 0, error, body: '', headers: [] });
    const request = (url.startsWith('https:') ? https : http)(url, options);
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', (error: NodeJS.ErrnoException) =>
      fail(error.code ?? error.message),
    );
    request.on('response', (response) => {
      const raw = response.rawHeaders;
      const pairs = raw.flatMap((name, i): [string, string][] =>
        i % 2 === 0 ? [[name.toLowerCase(), raw[i + 1]!]] : [],
      );
      text(response).then(
        (body) =>
          resolve({ status: response.statusCode!, body, headers: pairs }),
        () => fail('cut off'),
      );
    });
    request.end();
  });
}

if (import.meta.main) {
  const asks = JSON.parse(await text(process.stdin)) as Ask[];
  const ours = readFileSync('/certs/ca.pem', 'utf8');
  // Pebble makes a new root at each start. Without Pebble, Caddy has no
  // certificate that could be checked with it.
  const root = await send({ url: 'https://pebble:15000/roots/0' }, [ours]);
  const replies: Reply[] = [];
  for (const ask of asks) {
    replies.push(await send(ask, [ours, root.body]));
  }
  console.log(JSON.stringify(replies));
}
