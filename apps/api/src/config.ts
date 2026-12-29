export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
}

/** Throws if a value is missing or wrong. Errors never show the value. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
    // Only this machine can connect. A container needs 0.0.0.0.
    host: env.API_HOST || '127.0.0.1',
    port: readPort(env.API_PORT),
  };
}

function readDatabaseUrl(value: string | undefined): string {
  if (!value) throw new Error('DATABASE_URL is not set. Add it to .env.');
  const protocol = URL.parse(value)?.protocol;
  if (protocol !== 'postgresql:' && protocol !== 'postgres:') {
    throw new Error(
      'DATABASE_URL must be a URL that starts with postgresql://',
    );
  }
  return value;
}

/** 0 means any free port, which only tests need. */
function readPort(value: string | undefined): number {
  if (!value) return 3001;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535) {
    throw new Error('API_PORT must be a whole number from 0 to 65535.');
  }
  return Number(value);
}
