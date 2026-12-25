const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Throws unless the URL points at one exact database number in a Redis on
 * this machine. For anything that empties a whole Redis database. Dev data
 * is in database 0, which is also the default when a URL has no number.
 */
export function checkLocalRedisUrl(
  variable: string,
  value: string | undefined,
  database: number,
): string {
  if (!value) {
    throw new Error(`${variable} is not set. Add it to .env.`);
  }
  if (!URL.canParse(value)) {
    throw new Error(`${variable} is not a valid URL.`);
  }
  const url = new URL(value);

  if (url.protocol !== 'redis:') {
    throw new Error(`${variable} must start with redis://.`);
  }
  // ioredis reads options from the query, and they could change the target.
  if (url.search) {
    throw new Error(`${variable} must not have query parameters.`);
  }
  if (!LOCAL_HOSTS.includes(url.hostname)) {
    throw new Error(`${variable}: refusing to use host "${url.hostname}".`);
  }
  if (url.pathname !== `/${database}`) {
    throw new Error(
      `${variable}: refusing to use database "${url.pathname.slice(1)}": it must be ${database}.`,
    );
  }
  return url.href;
}

/** Throws unless the URL points at the local Redis database for tests. */
export function checkTestRedisUrl(value: string | undefined): string {
  return checkLocalRedisUrl('TEST_REDIS_URL', value, 15);
}
