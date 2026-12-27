/** The code of the error from the trigger monitors_limit_trigger. */
const MONITOR_LIMIT_CODE = 'VT001';

/**
 * True if Postgres refused a monitor because its user would go over their
 * limit. Nothing was saved then, also if the query had several monitors.
 */
export function isMonitorLimitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Prisma keeps the code from Postgres deep inside its own error.
  const { meta } = error as {
    meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
  };
  return meta?.driverAdapterError?.cause?.originalCode === MONITOR_LIMIT_CODE;
}
