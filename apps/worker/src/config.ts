import { isIP } from 'node:net';
import type { TelegramSettings } from './telegram.ts';

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  /** Most checks at once in this process. 0 means it only schedules. */
  checkConcurrency: number;
  /** Print each run just before it is probed, so repeats can be counted. */
  logChecks: boolean;
  /** Sites that are asked for an answer to see if we are online ourselves. */
  onlineUrls: string[];
  /** The public IPs of this server, which no check may connect to. */
  ownAddresses: string[];
  /** Null if there is no bot token, so alerts are off. */
  telegram: TelegramSettings | null;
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
    ownAddresses: readOwnAddresses(env.OWN_ADDRESSES),
    telegram: readTelegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_API_URL),
  };
}

/** Null without a token. */
export function readTelegram(
  token: string | undefined,
  url: string | undefined,
): TelegramSettings | null {
  const apiUrl = readTelegramUrl(url || 'https://api.telegram.org');
  if (!token) return null;
  // Such as 123456789:AAF... from BotFather.
  if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) {
    throw new Error(
      'TELEGRAM_BOT_TOKEN does not have the format of a bot token.',
    );
  }
  return { token, apiUrl };
}

/** The token is part of every URL, so it must not travel unencrypted. */
function readTelegramUrl(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const isSafe =
    url?.protocol === 'https:' ||
    (url?.protocol === 'http:' && isLoopback(url.hostname));
  if (!url || !isSafe || url.username || url.password) {
    throw new Error(
      'TELEGRAM_API_URL must start with https://, or be on this machine.',
    );
  }
  if (url.search || url.hash) {
    throw new Error('TELEGRAM_API_URL must not have a ? or # part.');
  }
  return url.href.replace(/\/+$/, '');
}

/** For a hostname from new URL(), which writes every IPv4 address in full. */
export function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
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

/**
 * One or more IPs, separated by commas. A server behind NAT, as at Azure, can't
 * see its own public IP, so it has to be told.
 */
export function readOwnAddresses(value: string | undefined): string[] {
  if (!value) return [];
  const addresses = value.split(',').map((address) => address.trim());
  // A zone, as in fe80::1%eth0, only has a meaning on one machine.
  if (!addresses.every((ip) => isIP(ip) !== 0 && !ip.includes('%'))) {
    throw new Error('OWN_ADDRESSES must be IPs, separated by commas.');
  }
  return addresses;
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
