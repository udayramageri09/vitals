import type { Socket } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/client.ts';

export type Db = PrismaClient;

/** Creates a client. It connects on the first query, not here. */
export function createDb(
  connectionString: string,
  options: {
    maxConnections?: number;
    /**
     * The longest one query may take. After it the query fails, and its
     * connection is closed instead of going back to the pool. Postgres may
     * still finish the query, so a write that timed out may have worked.
     */
    queryTimeoutMs?: number;
    /** Creates the socket of each connection, so the caller can close it. */
    createSocket?: () => Socket;
  } = {},
): Db {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: withUtcSession(connectionString),
      max: options.maxConnections,
      // Without this, a server that never answers would block for ever.
      connectionTimeoutMillis: 10_000,
      query_timeout: options.queryTimeoutMs,
      stream: options.createSocket,
    }),
  });
}

/**
 * Makes every connection use UTC, whatever the server's default is. Prisma's
 * adapter sends times without an offset and ignores the offset on the way
 * back, so in any other time zone they would be saved and read wrongly.
 */
function withUtcSession(connectionString: string): string {
  // new URL() would put the whole value, password included, in its error.
  if (!URL.canParse(connectionString)) {
    throw new Error('The database URL is not a valid URL.');
  }
  const url = new URL(connectionString);
  const options = url.searchParams.get('options') ?? '';
  // Postgres uses the last value if the URL already sets a time zone.
  url.searchParams.set('options', `${options} -c timezone=UTC`.trim());
  return url.href;
}
