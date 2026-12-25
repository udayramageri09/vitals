import type { Db } from '../src/index.ts';

/** Empties every table in the test database. Call it before each test. */
export async function resetDatabase(db: Db): Promise<void> {
  const [current] = await db.$queryRaw<{ name: string }[]>`
    SELECT current_database()::text AS name`;
  if (!current?.name.endsWith('_test')) {
    throw new Error(`Refusing to empty database "${current?.name}".`);
  }

  // Partitions are left out: truncating the parent table empties them.
  // _prisma_migrations is left out: it records which migrations have run.
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND c.relname <> '_prisma_migrations'`;
  if (tables.length === 0) return;

  const names = tables.map((table) => table.name).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE ${names} RESTART IDENTITY CASCADE`);
}
