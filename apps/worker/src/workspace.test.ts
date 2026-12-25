import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const run = promisify(execFile);
const workerDir = fileURLToPath(new URL('..', import.meta.url));

// Vitest compiles TypeScript itself, so importing the package in this file
// would not prove that Node can. Each test starts a real Node process.
test.each(['probe', 'alerts', 'db'])(
  'node runs @vitals/%s through its workspace link',
  async (name) => {
    const script = `
      import { packageName } from '@vitals/${name}';
      console.log(packageName);
      console.log(import.meta.resolve('@vitals/${name}'));
    `;
    const { stdout } = await run(
      process.execPath,
      ['--input-type=module', '--eval', script],
      { cwd: workerDir },
    );
    const [packageName, resolvedUrl] = stdout.trim().split('\n');

    expect(packageName).toBe(`@vitals/${name}`);
    // The real source file, not a path inside node_modules.
    expect(resolvedUrl).toBe(
      new URL(`../../../packages/${name}/src/index.ts`, import.meta.url).href,
    );
  },
);
