/** Says where a database URL points, without the user or password. */
export function databaseLabel(value: string | undefined): string {
  if (!value) {
    throw new Error('DATABASE_URL is not set. Add it to .env.');
  }
  // Never print the value itself. Without postgresql:// in front,
  // "user:password@host/db" still parses, with the password in the path.
  if (!URL.canParse(value) || !/^postgres(ql)?:\/\//.test(value)) {
    throw new Error('DATABASE_URL must be a URL like postgresql://...');
  }
  const url = new URL(value);
  // A host in the query replaces the one in the URL.
  const host = url.searchParams.get('host') ?? url.host;
  return `database "${url.pathname.slice(1)}" on ${host}`;
}
