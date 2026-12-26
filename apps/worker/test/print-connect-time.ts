import { writeSync } from 'node:fs';
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

// Loaded into a real program with --import. At every request it prints how
// long each address of a host may take to connect at that moment.
const realFetch = globalThis.fetch;
globalThis.fetch = (...request) => {
  const ms = getDefaultAutoSelectFamilyAttemptTimeout();
  writeSync(1, `fetch with ${ms} ms per address\n`);
  return realFetch(...request);
};
