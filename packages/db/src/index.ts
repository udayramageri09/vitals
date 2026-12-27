export { createDb, type Db } from './client.ts';
export { databaseLabel } from './database-label.ts';
export type { CheckResult } from './generated/client.ts';
export { isMonitorLimitError } from './monitor-limit.ts';
export {
  maintainPartitions,
  type PartitionJobOptions,
  type PartitionJobResult,
} from './partitions.ts';

export const packageName: string = '@vitals/db';
