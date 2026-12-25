export type Log = Pick<Console, 'info' | 'error'>;

export interface Loop {
  /** Runs again now, or as soon as the current run ends. */
  wake(): void;
  /** Starts no more runs, and waits for the current one to end. */
  stop(): Promise<void>;
}

export interface LoopOptions {
  /** Used in the log, such as "Sync". */
  name: string;
  /** Returns how many milliseconds to wait before the next run. */
  run: () => Promise<number>;
  /** How long to wait after a run that failed. */
  retryMs: number;
  log: Log;
}

/** While something keeps failing, log it only this often. */
const LOG_FAILURE_MS = 60_000;

/**
 * Runs something again and again. The next run starts only after the last one
 * has ended, so two never overlap. A failed run is logged and tried again: it
 * never ends the loop.
 */
export function startLoop({ name, run, retryMs, log }: LoopOptions): Loop {
  let stopped = false;
  let woken = false;
  let failures = 0;
  let loggedAt = 0;
  let endWait: (() => void) | undefined;

  const runOnce = async (): Promise<number> => {
    try {
      const delay = await run();
      if (failures > 0) log.info(`${name} works again.`);
      failures = 0;
      return delay;
    } catch (error) {
      failures++;
      if (failures === 1 || Date.now() - loggedAt >= LOG_FAILURE_MS) {
        loggedAt = Date.now();
        log.error(
          `${name} failed ${failures} time(s), trying again every ` +
            `${retryMs / 1000} s: ${describeError(error)}`,
        );
      }
      return retryMs;
    }
  };

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      endWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const loop = async () => {
    while (!stopped) {
      woken = false;
      const delay = await runOnce();
      if (!stopped && !woken) await wait(delay);
    }
  };
  const ended = loop();

  return {
    wake() {
      // After a failure, keep to the retry delay.
      if (failures > 0) return;
      woken = true;
      endWait?.();
    },
    stop() {
      stopped = true;
      endWait?.();
      return ended;
    },
  };
}

/** One line. Prisma puts the useful part of its message on the last line. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const lastLine = error.message.trim().split('\n').at(-1);
  // A refused connection to "localhost" has a code but no message.
  return lastLine || ('code' in error ? String(error.code) : error.name);
}
