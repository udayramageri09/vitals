import { maintainPartitions } from '../src/index.ts';
import { databaseLabel } from '../src/database-label.ts';

const url = process.env.DATABASE_URL;
try {
  console.log(`Checking partitions in ${databaseLabel(url)}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const { created, dropped, ok } = await maintainPartitions(url!);
if (ok && created.length + dropped.length === 0) console.log('Nothing to do.');
process.exit(ok ? 0 : 1);
