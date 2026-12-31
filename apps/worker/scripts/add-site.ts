import { createDb, databaseLabel } from '@vitals/db';
import { probe } from '@vitals/probe';
import { addSite } from '../src/add-site.ts';
import { readOwnAddresses } from '../src/config.ts';
import { describeError } from '../src/loop.ts';

// npm run site:add -- <github-id> <login> <url> <name>
try {
  const [githubId, login, url, name, ...others] = process.argv.slice(2);
  if (!githubId || !login || !url || !name || others.length > 0) {
    throw new Error(
      'Usage: add-site.ts <github-id> <login> <url> <name>. ' +
        'Put quotes around a name with spaces.',
    );
  }
  const { DATABASE_URL, OWN_ADDRESSES } = process.env;
  const alsoBlocked = readOwnAddresses(OWN_ADDRESSES);
  console.log(`Using ${databaseLabel(DATABASE_URL)}`);

  await addSite({
    db: createDb(DATABASE_URL!, { queryTimeoutMs: 10_000 }),
    probe: (input) => probe(input, { alsoBlocked }),
    site: { githubId, login, url, name },
    print: (line) => console.log(line),
  });
} catch (error) {
  console.error(`Failed: ${describeError(error)}`);
  process.exit(1);
}
process.exit(0);
