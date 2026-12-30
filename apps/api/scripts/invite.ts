import { createDb, databaseLabel } from '@vitals/db';
import { errorType } from '../src/errors.ts';
import { findGitHubUser } from '../src/github.ts';
import { askYes, invite, InviteError } from '../src/invite.ts';

// npm run invite -- <login>
const [login, ...others] = process.argv.slice(2);
if (!login || others.length > 0) {
  console.error('Usage: npm run invite -- <login>');
  process.exit(1);
}
const { DATABASE_URL } = process.env;
try {
  console.log(`Using ${databaseLabel(DATABASE_URL)}`);
} catch (error) {
  // Its messages are our own, and never show the value.
  console.error((error as Error).message);
  process.exit(1);
}
try {
  await invite({
    db: createDb(DATABASE_URL!, { queryTimeoutMs: 10_000 }),
    login,
    findUser: findGitHubUser,
    confirm: (question) => askYes(question, process.stdin, process.stdout),
    print: (line) => console.log(line),
  });
} catch (error) {
  const reason =
    error instanceof InviteError ? error.message : errorType(error);
  console.error(`Failed: ${reason}`);
  process.exit(1);
}
process.exit(0);
