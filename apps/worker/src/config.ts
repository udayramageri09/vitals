export interface Config {
  databaseUrl: string;
  redisUrl: string;
}

/** Throws if a value is missing or wrong. Errors never show the value. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    databaseUrl: readUrl(env, 'DATABASE_URL', ['postgresql:', 'postgres:']),
    redisUrl: readUrl(env, 'REDIS_URL', ['redis:', 'rediss:']),
  };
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
