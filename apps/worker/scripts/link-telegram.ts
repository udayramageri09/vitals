import { createDb, databaseLabel } from '@vitals/db';
import { readTelegram } from '../src/config.ts';
import { allowSlowConnections } from '../src/connect-time.ts';
import { describeError } from '../src/loop.ts';
import { createTelegram } from '../src/telegram.ts';
import { linkTelegram } from '../src/telegram-link.ts';

// npm run telegram:link -- <login>
try {
  const [login, ...others] = process.argv.slice(2);
  if (!login || others.length > 0) {
    throw new Error('Usage: npm run telegram:link -- <login>');
  }
  const { DATABASE_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_API_URL } = process.env;
  console.log(`Using ${databaseLabel(DATABASE_URL)}`);
  const settings = readTelegram(TELEGRAM_BOT_TOKEN, TELEGRAM_API_URL);
  if (!settings) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set. Add it to .env.');
  }

  allowSlowConnections();
  const db = createDb(DATABASE_URL!);
  await linkTelegram({
    db,
    telegram: createTelegram(settings),
    login,
    print: (line) => console.log(line),
  });
} catch (error) {
  // Only the message. The errors of the client never hold the token.
  console.error(`Failed: ${describeError(error)}`);
  process.exit(1);
}
process.exit(0);
