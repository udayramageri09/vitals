import type { Db } from '@vitals/db';
import { signInAs } from '../../api/test/sign-in-as.ts';
import { startApp } from '../../api/test/start-app.ts';

/**
 * Changes the target of a monitor through the real API, as its owner. The API
 * refuses private targets, so use a name such as http://new.test/.
 */
export async function editTarget(
  db: Db,
  id: number,
  target: string,
): Promise<void> {
  const { userId } = await db.monitor.findUniqueOrThrow({ where: { id } });
  const app = await startApp(db);
  try {
    const call = await signInAs(db, app, userId);
    const reply = await call('PATCH', `/api/monitors/${id}`, { target });
    if (reply.status !== 200) throw new Error(reply.text);
  } finally {
    app.close();
  }
}
