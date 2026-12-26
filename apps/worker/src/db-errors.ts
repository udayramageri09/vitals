/** Prisma: can't reach the server, timed out, or the connection was closed. */
const PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017']);

/**
 * Postgres: connection lost (class 08), too many connections, and shutting
 * down, crashed or starting up.
 */
const POSTGRES_CODES = /^(08...|53300|57P0[123])$/;

/** The driver's own errors have no code, only a message. */
const DRIVER_MESSAGES =
  /^(Query read timeout|Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error)/;

/**
 * True if the query failed because of the connection or a timeout, so the same
 * query may work later. False if Postgres refused it, or for anything unknown.
 */
export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (!('code' in error)) return DRIVER_MESSAGES.test(error.message);
  if (PRISMA_CODES.has(String(error.code))) return true;
  return POSTGRES_CODES.test(postgresCode(error) ?? '');
}

/** Prisma keeps the code from Postgres deep inside its own error. */
function postgresCode(error: Error): string | undefined {
  const { meta } = error as {
    meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
  };
  return meta?.driverAdapterError?.cause?.originalCode;
}
