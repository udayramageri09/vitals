import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Makes stand-ins in the folder that write down their arguments and then run the
 * real command. Every user of a server can see the arguments of a command, so a
 * script must never put a secret there. Put `path` in front of the PATH.
 */
export function spyOnCommands(folder: string) {
  const bin = join(folder, 'bin');
  const log = join(folder, 'arguments');
  mkdirSync(bin);
  const names = ['/usr/bin', '/bin'].flatMap((dir) => readdirSync(dir));
  for (const name of new Set(names)) {
    if (name === 'bash' || name === 'sh' || name === '[') continue;
    const real = `PATH=\${PATH#*:} exec ${name} "$@"`;
    const code = `#!/bin/sh\necho "${name} $*" >>'${log}'\n${real}\n`;
    writeFileSync(join(bin, name), code);
    chmodSync(join(bin, name), 0o755);
  }
  return { path: `${bin}:`, readUsed: () => readFileSync(log, 'utf8') };
}
