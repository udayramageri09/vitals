export interface Config {
  databaseUrl: string;
  redisUrl: string;
  /** Most checks at once in this process. 0 means it only schedules. */
  checkConcurrency: number;
  /** Print each run just before it is probed, so repeats can be counted. */
  logChecks: boolean;
  /** Sites that are asked for an answer to see if we are online ourselves. */
  onlineUrls: string[];
}

/**
 * Checks mostly wait for the network, so one process can hold many. They share
 * the database connections, because each check needs one only briefly.
 */
const DEFAULT_CHECK_CONCURRENCY = 50;

/** Two companies, so one of them having an outage doesn't matter. */
export const DEFAULT_ONLINE_URLS = [
  'https://www.gstatic.com/generate_204',
  'https://one.one.one.one/',
];

/** Throws if a value is missing or wrong. Errors never show the value. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    databaseUrl: readUrl(env, 'DATABASE_URL', ['postgresql:', 'postgres:']),
    redisUrl: readUrl(env, 'REDIS_URL', ['redis:', 'rediss:']),
    checkConcurrency: readCheckConcurrency(env.CHECK_CONCURRENCY),
    logChecks: env.LOG_CHECKS === '1',
    onlineUrls: readOnlineUrls(env.ONLINE_CHECK_URLS),
  };
}

/** One or more URLs, separated by commas. */
export function readOnlineUrls(value: string | undefined): string[] {
  if (!value) return DEFAULT_ONLINE_URLS;
  const urls = value.split(',').map((url) => url.trim());
  const isHttp = (url: string) =>
    URL.canParse(url) && /^https?:$/.test(new URL(url).protocol);
  if (!urls.every(isHttp)) {
    throw new Error(
      'ONLINE_CHECK_URLS must be http or https URLs, separated by commas.',
    );
  }
  return urls;
}

function readCheckConcurrency(value: string | undefined): number {
  if (!value) return DEFAULT_CHECK_CONCURRENCY;
  if (!/^\d{1,3}$/.test(value)) {
    throw new Error('CHECK_CONCURRENCY must be a whole number from 0 to 999.');
  }
  return Number(value);
}

function readUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  protocols: string[],
): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .env.`);
  if (!URL.canParse(value) || !protocols.includes(new URL(value).protocol)) {
    throw new Error(`${name} must be a URL that starts with ${protocols[0]}//`);
  }
  return value;
}
