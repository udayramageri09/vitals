import { reasonText } from '@vitals/alerts';
import { isMonitorLimitError, type Db } from '@vitals/db';
import { targetHost, type ProbeInput, type ProbeResult } from '@vitals/probe';
import { databaseProblem } from './db-errors.ts';

const INTERVAL_SECONDS = 30;
/** For the first check here, and for every later one. */
const TIMEOUT_MS = 10_000;
/** The same as in the messages, which shorten a longer name. */
const MAX_NAME = 100;
const MAX_URL = 2000;
/** The largest number that fits in the database. */
const MAX_GITHUB_ID = 2n ** 63n - 1n;
/** Any fixed number works, if nothing else in Vitals locks the same one. */
const ADD_LOCK = 20_261_227;

/** Its message is meant for the person who runs the script. */
export class AddSiteError extends Error {}

export interface AddSiteOptions {
  db: Db;
  /** Must have the guard against private addresses. */
  probe: (input: ProbeInput) => Promise<ProbeResult>;
  /** As typed, so nothing in it is checked yet. */
  site: { githubId: string; login: string; url: string; name: string };
  print: (line: string) => void;
}

interface Site {
  githubId: bigint;
  login: string;
  /** Written in one way, so the same site is recognised again. */
  target: string;
  host: string;
  name: string;
}

type Client = Pick<Db, 'user' | 'monitor'>;

/**
 * Adds a site to check, and its user if they are new. The site must pass one
 * check first. Throws an AddSiteError if it can't be added, and then nothing
 * was saved.
 */
export async function addSite(options: AddSiteOptions): Promise<void> {
  const { db, probe, print } = options;
  const site = readSite(options.site);

  // Look before the check, so a mistake is reported at once.
  if (await askDb(site, db, () => updateKnownSite(db, site, print))) return;

  print(`Checking ${site.host} ...`);
  const result = await probe({
    type: 'http',
    target: site.target,
    timeoutMs: TIMEOUT_MS,
  });
  if (!result.ok) throw new AddSiteError(describeFailure(site, result));
  print(`It works: HTTP ${result.statusCode}, ${result.totalMs} ms.`);

  const lines: string[] = [];
  await askDb(site, db, () =>
    db.$transaction(async (tx) => {
      // One at a time. Otherwise two runs at once could both see that the site
      // or the login isn't there yet. It ends with the transaction.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADD_LOCK})`;
      // The check took a while, so look again.
      if (await updateKnownSite(tx, site, (line) => lines.push(line))) return;

      const { githubId, login, name, target } = site;
      const user = await tx.user.upsert({
        where: { githubId },
        create: { githubId, login },
        update: { login },
      });
      const monitor = await tx.monitor.create({
        data: {
          userId: user.id,
          name,
          type: 'http',
          target,
          intervalSeconds: INTERVAL_SECONDS,
          timeoutMs: TIMEOUT_MS,
        },
      });
      lines.push(
        `Added monitor ${monitor.id} for ${login}: ${name}, every ` +
          `${INTERVAL_SECONDS} s.`,
      );
      if (user.telegramChatId === null) {
        lines.push(`${login} has no Telegram chat yet, so gets no alerts.`);
      }
    }),
  );
  // Only now is it really saved.
  lines.forEach((line) => print(line));
}

/**
 * If the user already has the site, only updates their login and returns true.
 * Throws if somebody else has the login.
 */
async function updateKnownSite(
  db: Client,
  { githubId, login, target }: Site,
  print: (line: string) => void,
): Promise<boolean> {
  // GitHub ignores upper and lower case in logins.
  const other = await db.user.findFirst({
    where: {
      login: { equals: login, mode: 'insensitive' },
      githubId: { not: githubId },
    },
  });
  if (other) {
    throw new AddSiteError(
      `Another user, with the GitHub ID ${other.githubId}, already has the ` +
        `login "${other.login}". Logins can be renamed, so look up both IDs at ` +
        'https://api.github.com/user/<id>. Nothing was saved.',
    );
  }

  const user = await db.user.findUnique({
    where: { githubId },
    include: { monitors: { where: { type: 'http' } } },
  });
  // A site that was added with SQL may be written in another way.
  const known = user?.monitors.find(
    (monitor) => normalizeUrl(monitor.target) === target,
  );
  if (!user || !known) return false;

  if (user.login !== login) {
    await db.user.update({ where: { githubId }, data: { login } });
    print(`The login changed from ${user.login} to ${login}.`);
  }
  print(
    `${login} already has this site: monitor ${known.id}` +
      `${known.isActive ? '' : ', which is paused'}. No site was added.`,
  );
  return true;
}

function readSite(typed: AddSiteOptions['site']): Site {
  const { githubId, login, url } = typed;
  if (!/^[1-9]\d{0,18}$/.test(githubId) || BigInt(githubId) > MAX_GITHUB_ID) {
    throw invalid(
      'The GitHub ID must be a number: the "id" at ' +
        'https://api.github.com/users/<login>.',
    );
  }
  if (!/^[a-z\d][a-z\d-]{0,38}$/i.test(login)) {
    throw invalid(
      'The login must be a GitHub login: letters, digits and hyphens, at ' +
        'most 39.',
    );
  }
  const target = normalizeUrl(url);
  const host = target && targetHost('http', target);
  if (!target || !host) {
    throw invalid(
      'The URL must start with http:// or https://, and must not have a ' +
        'username or password.',
    );
  }
  if (target.length > MAX_URL) {
    throw invalid(`The URL is longer than ${MAX_URL} characters.`);
  }
  const name = typed.name.trim();
  // Counted like the messages do, so an emoji is one character.
  if (name === '' || Array.from(name).length > MAX_NAME) {
    throw invalid(`The name must have 1 to ${MAX_NAME} characters.`);
  }
  if (/\p{Cc}/u.test(name)) {
    throw invalid('The name must be one line, without control characters.');
  }
  return { githubId: BigInt(githubId), login, target, host, name };
}

function invalid(message: string): AddSiteError {
  return new AddSiteError(`${message} Nothing was saved.`);
}

/** Null if it isn't a URL that the probe accepts. */
function normalizeUrl(value: string): string | null {
  if (targetHost('http', value) === null) return null;
  const url = new URL(value);
  url.hash = ''; // It is never sent to the site.
  return url.href;
}

function describeFailure({ host }: Site, result: ProbeResult): string {
  const { failureReason, statusCode } = result;
  const reason = reasonText(String(failureReason));
  const status = failureReason === 'http_status' ? ` (HTTP ${statusCode})` : '';
  const hint =
    status !== '' && [401, 403, 429].includes(statusCode!)
      ? ' It may block programs like Vitals.'
      : '';
  return `The check of ${host} failed: ${reason}${status}.${hint} Nothing was saved.`;
}

/** Turns every other error into one that is safe to show. */
async function askDb<T>(
  { githubId, login }: Site,
  db: Db,
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof AddSiteError) throw error;
    if (!isMonitorLimitError(error)) {
      throw new AddSiteError(databaseProblem(error));
    }
    const user = await db.user.findUnique({ where: { githubId } });
    throw new AddSiteError(
      `${login} has reached the limit of ${user?.monitorLimit ?? 0} ` +
        'monitors, and paused ones count. Nothing was saved. Remove a monitor, ' +
        'or raise monitor_limit for this user.',
    );
  }
}
