import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

/** Made up. It has the right format, but belongs to no bot. */
export const FAKE_TOKEN = '123456789:MADE-UP_token-for-tests-AAAAAAAAAAA';

export interface TelegramRequest {
  method: string | undefined;
  path: string | undefined;
  body: unknown;
}

export type TelegramReply = (
  response: ServerResponse,
  request: IncomingMessage,
) => void;

/** Answers with JSON, as Telegram does. */
export const reply =
  (status: number, body: object, headers = {}): TelegramReply =>
  (response) => {
    response
      .writeHead(status, { 'content-type': 'application/json', ...headers })
      .end(JSON.stringify(body));
  };

const accept = reply(200, { ok: true, result: { message_id: 1 } });

/** A Telegram Bot API on this machine that answers as a test wants it to. */
export async function startFakeTelegram() {
  const requests: TelegramRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        path: request.url,
        body: JSON.parse(Buffer.concat(chunks).toString()),
      });
      telegram.answer(response, request);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const telegram = {
    apiUrl: `http://127.0.0.1:${port}`,
    /** Every request received. */
    requests,
    /** Accepts each message, until a test sets something else. */
    answer: accept,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return telegram;
}
