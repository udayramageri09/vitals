import { FLAPPING_RECOVERY_MS } from './state.ts';

/** Longer names are shortened. Telegram allows 4,096 characters in all. */
const MAX_NAME = 100;
/** The longest name that DNS allows. */
const MAX_HOST = 253;

export interface Site {
  /** Chosen by the user, so it can hold anything. */
  name: string;
  /** Not the whole URL, which may hold a secret. Null if it has no host. */
  host: string | null;
}

export interface Opened {
  openedAt: Date;
  /** A failure reason of the probe. */
  cause: string;
  flapping: boolean;
}

export interface Closed {
  openedAt: Date;
  closedAt: Date;
}

const REASONS: Record<string, string> = {
  invalid_target: 'the address is not valid',
  blocked_address:
    'the site leads to an address that is not public, so Vitals does not check it',
  dns_not_found: 'the host name does not exist',
  dns_failed: 'the DNS lookup failed',
  dns_timeout: 'the DNS lookup took too long',
  connection_refused: 'the connection was refused',
  connection_failed: 'the connection failed',
  tcp_timeout: 'connecting took too long',
  cert_expired: 'the certificate has expired',
  cert_wrong_host: 'the certificate is for another host',
  cert_untrusted: 'the certificate is not trusted',
  tls_failed: 'the secure connection failed',
  tls_timeout: 'the secure connection took too long',
  http_failed: 'the reply was broken',
  http_timeout: 'the site took too long to answer',
  http_status: 'the site answered with an error',
  bad_redirect: 'the site sent a broken redirect',
  too_many_redirects: 'the site redirects too many times',
};

/** Says in plain words why a check failed. Takes a failure reason. */
export function reasonText(reason: string): string {
  return REASONS[reason] ?? shorten(reason, MAX_NAME);
}

/** The message for an incident that has opened. Plain text. */
export function downMessage(
  site: Site,
  { openedAt, cause, flapping }: Opened,
): string {
  const lines = [
    `${flapping ? 'DOWN AGAIN' : 'DOWN'}: ${title(site)}`,
    `Reason: ${reasonText(cause)}`,
    `Since: ${utc(openedAt)}`,
  ];
  if (flapping) {
    lines.push(
      `It keeps going up and down. The next message comes once it has ` +
        `stayed up for ${FLAPPING_RECOVERY_MS / 60_000} minutes.`,
    );
  }
  return lines.join('\n');
}

/** The message for an incident that has closed. Plain text. */
export function upMessage(site: Site, { openedAt, closedAt }: Closed): string {
  return [
    `BACK UP: ${title(site)}`,
    `The outage lasted ${duration(closedAt.getTime() - openedAt.getTime())}.`,
    `From: ${utc(openedAt)}`,
    `To: ${utc(closedAt)}`,
  ].join('\n');
}

function title({ name, host }: Site): string {
  const shortName = shorten(name, MAX_NAME);
  return host === null
    ? shortName
    : `${shortName} (${shorten(host, MAX_HOST)})`;
}

/** One line of at most `max` characters. It never cuts an emoji in half. */
function shorten(text: string, max: number): string {
  const characters = Array.from(text.replace(/[\s\p{Cc}]+/gu, ' ').trim());
  if (characters.length <= max) return characters.join('');
  return `${characters.slice(0, max - 1).join('')}…`;
}

function utc(time: Date): string {
  return `${time.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** The two largest units, such as "4 min 12 s" or "2 d 3 h". */
function duration(ms: number): string {
  let rest = Math.round(ms / 1000);
  const parts: string[] = [];
  for (const [unit, seconds] of [
    ['d', 86_400],
    ['h', 3600],
    ['min', 60],
    ['s', 1],
  ] as const) {
    const count = Math.floor(rest / seconds);
    rest %= seconds;
    if (count > 0) parts.push(`${count} ${unit}`);
  }
  return parts.slice(0, 2).join(' ') || '0 s';
}
