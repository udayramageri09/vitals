import type { Db } from '@vitals/db';

/** The names of the check_results partitions, oldest first. */
export async function listPartitions(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT inhrelid::regclass::text AS name FROM pg_inherits
    WHERE inhparent = 'check_results'::regclass ORDER BY name`;
  return rows.map((row) => row.name);
}

/** Removes every partition from the test database. */
export async function dropPartitions(db: Db): Promise<void> {
  const [current] = await db.$queryRaw<{ name: string }[]>`
    SELECT current_database()::text AS name`;
  if (!current?.name.endsWith('_test')) {
    throw new Error(`Refusing to change database "${current?.name}".`);
  }
  for (const name of await listPartitions(db)) {
    await db.$executeRawUnsafe(`DROP TABLE "${name}"`);
  }
}
