import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { databaseProblem, type Db } from '@vitals/db';
import { GitHubError, isLogin, type PublicUser } from './github.ts';

/** Its message is meant for the person who runs the script. */
export class InviteError extends Error {}

export interface InviteOptions {
  db: Db;
  /** As typed. */
  login: string;
  findUser: (login: string) => Promise<PublicUser | null>;
  confirm: (question: string) => Promise<boolean>;
  print: (line: string) => void;
}

/**
 * Lets somebody sign in while sign-ups are closed, by adding a row for them.
 * The ID comes from GitHub, because a mistyped one would let in a stranger.
 * Throws an InviteError if that doesn't work, and then nothing was saved.
 */
export async function invite(options: InviteOptions): Promise<void> {
  const { db, confirm, print } = options;
  if (!isLogin(options.login)) {
    throw new InviteError('That is not a GitHub login.');
  }
  const { id, login, createdAt } = await lookUp(options);
  const day = createdAt.toISOString().slice(0, 10);
  print(`GitHub: ${login}, ID ${id}, has an account since ${day}.`);
  print(`Check that it is the right person: https://github.com/${login}`);

  const known = await askDb(db.user.findUnique({ where: { githubId: id } }));
  if (known) {
    print(`They can already sign in, as ${known.login}. Nothing was changed.`);
    return;
  }
  for (const other of await askDb(findByLogin(db, login))) {
    print(
      `Another user, with the GitHub ID ${other.githubId}, had this login ` +
        'before. They stay a separate user.',
    );
  }

  if (!(await confirm(`Let ${login} sign in? Type yes: `))) {
    print('Nothing was saved.');
    return;
  }
  // Not an error if they were added while the question was open.
  await askDb(
    db.user.upsert({
      where: { githubId: id },
      create: { githubId: id, login },
      update: {},
    }),
  );
  print(`Saved: ${login} can sign in.`);
}

async function lookUp({ login, findUser }: InviteOptions): Promise<PublicUser> {
  let user: PublicUser | null;
  try {
    user = await findUser(login);
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    throw new InviteError(`GitHub: ${error.message}. Nothing was saved.`);
  }
  // GitHub ignores upper and lower case in logins.
  if (user?.login.toLowerCase() !== login.toLowerCase()) {
    throw new InviteError(`GitHub knows no person with the login "${login}".`);
  }
  return user;
}

function findByLogin(db: Db, login: string) {
  return db.$queryRaw<{ githubId: bigint }[]>`
    SELECT github_id AS "githubId" FROM users
    WHERE lower(login) = lower(${login}) ORDER BY id`;
}

async function askDb<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    throw new InviteError(databaseProblem(error));
  }
}

/** True only for "yes". Also false if the input ends without an answer. */
export async function askYes(
  question: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<boolean> {
  const lines = createInterface({ input, output });
  try {
    const answer = await Promise.race([
      lines.question(question),
      once(lines, 'close').then(() => ''),
    ]);
    return answer.trim().toLowerCase() === 'yes';
  } finally {
    lines.close();
  }
}
