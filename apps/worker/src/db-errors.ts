/**
 * Prisma: can't reach the server, timed out, the connection was closed, no
 * connection became free in time, a transaction took too long, or it was ended
 * because of a deadlock.
 */
const PRISMA_CODES = new Set([
  ...['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'],
]);

/**
 * Postgres: connection lost (class 08), too many connections, and shutting
 * down, crashed or starting up. Also a deadlock, for raw queries.
 */
const POSTGRES_CODES = /^(08...|53300|57P0[123]|40P01)$/;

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

/** For a person to read. Only the code, because the rest can name a user. */
export function databaseProblem(error: unknown): string {
  const code =
    error instanceof Error && 'code' in error ? ` (${String(error.code)})` : '';
  return `The database can't be used${code}.`;
}

/** Prisma keeps the code from Postgres deep inside its own error. */
function postgresCode(error: Error): string | undefined {
  const { meta } = error as {
    meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
  };
  return meta?.driverAdapterError?.cause?.originalCode;
}
