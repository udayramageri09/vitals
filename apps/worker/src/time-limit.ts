/** Something took longer than it may. The work itself may still be running. */
export class TimeLimitError extends Error {}

/** Waits for the promise, but gives up with this message after `ms`. */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeLimitError(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 5000;

export interface RetryOptions {
  /** The longest it may take in total, attempts and waits together. */
  forMs: number;
  /** Whether trying again could help. Any other error is thrown at once. */
  retryIf: (error: unknown) => boolean;
  /** Once aborted, there are no more attempts. */
  signal: AbortSignal;
}

/** Tries again after 1, 2, 4 and then every 5 seconds. */
export async function retryFor<T>(
  action: () => Promise<T>,
  { forMs, retryIf, signal }: RetryOptions,
): Promise<T> {
  const endsAt = performance.now() + forMs;
  for (let wait = FIRST_WAIT_MS; ; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
    signal.throwIfAborted();
    try {
      return await withTimeout(
        action(),
        endsAt - performance.now(),
        `not finished after ${forMs / 1000} s`,
      );
    } catch (error) {
      if (!retryIf(error) || performance.now() + wait >= endsAt) throw error;
    }
    await waitUnlessAborted(wait, signal);
  }
}

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}
