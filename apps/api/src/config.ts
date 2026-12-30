import { isIP } from 'node:net';
import { ipv6Groups } from './client-address.ts';
import type { GitHubSettings } from './github.ts';

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  host: string;
  port: number;
  /** Where users open Vitals, without a path or a slash at the end. */
  publicOrigin: string;
  /** The only address whose X-Forwarded-For is believed. */
  trustedProxy: string | null;
  /** Null if a value is missing, so nobody can sign in. */
  github: GitHubSettings | null;
  /** Which GitHub values are missing. */
  missingGitHub: string[];
  signUps: 'open' | 'closed';
}

/** Throws if a value is missing or wrong. Errors never show the value. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    databaseUrl: readUrl(env, 'DATABASE_URL', ['postgresql:', 'postgres:']),
    redisUrl: readUrl(env, 'REDIS_URL', ['redis:', 'rediss:']),
    // Only this machine can connect. A container needs 0.0.0.0.
    host: env.API_HOST || '127.0.0.1',
    port: readPort(env.API_PORT),
    publicOrigin: readPublicOrigin(env.PUBLIC_URL),
    trustedProxy: readTrustedProxy(env.TRUSTED_PROXY),
    ...readGitHub(env),
    signUps: readSignUps(env.SIGN_UPS),
  };
}

function readUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  protocols: string[],
): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .env.`);
  if (!protocols.includes(URL.parse(value)?.protocol ?? '')) {
    throw new Error(`${name} must be a URL that starts with ${protocols[0]}//`);
  }
  return value;
}

/**
 * An IP or a range, such as 172.20.0.0/16. Not everything that Express accepts:
 * "true" or a very large range would let any caller fake its address.
 */
function readTrustedProxy(value: string | undefined): string | null {
  if (!value) return null;
  const [address = '', bits, ...rest] = value.split('/');
  const version = isIP(address);
  const [least, most] = version === 4 ? [8, 32] : [32, 128];
  const isRange =
    bits === undefined ||
    (/^\d{1,3}$/.test(bits) && Number(bits) >= least && Number(bits) <= most);
  // All IPv4 addresses are inside ::/32 too, as ::ffff:1.2.3.4.
  const isSafe =
    version === 4 ||
    (version === 6 && (value === '::1' || ipv6Groups(address)[0] !== '0'));
  if (!isSafe || !isRange || rest.length > 0) {
    throw new Error(
      'TRUSTED_PROXY must be one IP, or a range from /8 (IPv6: /32).',
    );
  }
  return value;
}

/** Without HTTPS the session cookie would travel unencrypted. */
function readPublicOrigin(value: string | undefined): string {
  const url = URL.parse(value || 'http://localhost:3001');
  const isSafe =
    url?.protocol === 'https:' ||
    (url?.protocol === 'http:' && url.hostname === 'localhost');
  if (!url || !isSafe || url.href !== `${url.origin}/`) {
    throw new Error(
      'PUBLIC_URL must be like https://example.com, without a path. ' +
        'Only http://localhost may be without HTTPS.',
    );
  }
  return url.origin;
}

/**
 * With only one of them, every sign-in would fail at GitHub. A missing value is
 * no reason to stop: everyone who is signed in can still use the API.
 */
function readGitHub(
  env: NodeJS.ProcessEnv,
): Pick<Config, 'github' | 'missingGitHub'> {
  const { GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret } =
    env;
  const values = {
    GITHUB_CLIENT_ID: clientId,
    GITHUB_CLIENT_SECRET: clientSecret,
  };
  const missingGitHub: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (!value) missingGitHub.push(name);
    else if (!/^[\x21-\x7e]{1,200}$/.test(value)) {
      throw new Error(`${name} must not have spaces or special characters.`);
    }
  }
  if (!clientId || !clientSecret) return { github: null, missingGitHub };
  return { github: { clientId, clientSecret }, missingGitHub };
}

/** Closed by default, so a missing setting lets nobody in. */
function readSignUps(value: string | undefined): 'open' | 'closed' {
  if (!value || value === 'closed') return 'closed';
  if (value === 'open') return 'open';
  throw new Error('SIGN_UPS must be open or closed.');
}

/** 0 means any free port, which only tests need. */
function readPort(value: string | undefined): number {
  if (!value) return 3001;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535) {
    throw new Error('API_PORT must be a whole number from 0 to 65535.');
  }
  return Number(value);
}
