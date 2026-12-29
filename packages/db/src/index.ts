export { createDb, type Db } from './client.ts';
export { databaseLabel } from './database-label.ts';
export { databaseProblem, isConnectionError } from './db-errors.ts';
export type { CheckResult } from './generated/client.ts';
export { isMonitorLimitError } from './monitor-limit.ts';
export {
  lockMonitor,
  TRANSACTION_WAIT_MS,
  type Transaction,
} from './monitor-lock.ts';
export {
  maintainPartitions,
  type PartitionJobOptions,
  type PartitionJobResult,
} from './partitions.ts';
export { CANCELLED, resetMonitor, type ResetReason } from './reset-monitor.ts';

export const packageName: string = '@vitals/db';
