import { expect, test } from 'vitest';
import { createDb } from './client.ts';

test('first query fails with P1001 when the database is unreachable', async () => {
  // Nothing listens on port 1, so any connection attempt is refused.
  const db = createDb('postgresql://user:password@127.0.0.1:1/nothing');

  // P1001 is Prisma's code for "can't reach the database".
  await expect(db.user.count()).rejects.toMatchObject({ code: 'P1001' });
  await db.$disconnect();
});
