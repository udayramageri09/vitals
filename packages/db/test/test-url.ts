export interface TestTarget {
  url: string;
  /** Only a-z, 0-9 and _, so it is safe to put into SQL. */
  database: string;
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Throws unless the URL points at a database on this machine whose name is
 * allowed. For anything that drops or empties a whole database.
 */
export function checkLocalUrl(
  variable: string,
  value: string | undefined,
  allowedName: RegExp,
): TestTarget {
  if (!value) {
    throw new Error(`${variable} is not set. Add it to .env.`);
  }
  if (!URL.canParse(value)) {
    throw new Error(`${variable} is not a valid URL.`);
  }
  const url = new URL(value);

  if (!['postgresql:', 'postgres:'].includes(url.protocol)) {
    throw new Error(`${variable} must start with postgresql://.`);
  }
  // pg lets ?host= and ?port= override the host and port in the URL, so a
  // local-looking URL could connect somewhere else.
  if (url.search) {
    throw new Error(`${variable} must not have query parameters.`);
  }
  if (!LOCAL_HOSTS.includes(url.hostname)) {
    throw new Error(`${variable}: refusing to use host "${url.hostname}".`);
  }
  const database = url.pathname.slice(1);
  if (!allowedName.test(database)) {
    throw new Error(
      `${variable}: refusing to use database "${database}": the name must match ${allowedName.source}.`,
    );
  }
  return { url: url.href, database };
}

/** Throws unless the URL points at a local database made for tests. */
export function checkTestUrl(value: string | undefined): TestTarget {
  return checkLocalUrl('TEST_DATABASE_URL', value, /^[a-z0-9_]+_test$/);
}

export function testTarget(): TestTarget {
  return checkTestUrl(process.env.TEST_DATABASE_URL);
}
