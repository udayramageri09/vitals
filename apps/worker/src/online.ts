import type { ProbeInput, ProbeResult } from '@vitals/probe';
import type { Log } from './loop.ts';
import { withTimeout } from './time-limit.ts';

/**
 * The longest one test may take. A DNS retry alone can take 2 s, so with much
 * less, one lost packet could make us look offline.
 */
export const ONLINE_MS = 5000;

export interface OnlineTestOptions {
  /** Sites that have nothing to do with each other. One answer is enough. */
  urls: string[];
  probe: (input: ProbeInput) => Promise<ProbeResult>;
  log: Log;
  /** Shorter, for tests. */
  limitMs?: number;
}

/**
 * Returns a function that tells if this machine can reach the internet. It
 * makes a full check of each site, so a DNS server of ours that is broken also
 * counts as offline.
 *
 * Calls made while a test is running share it, so many failures at once cause
 * one test. A finished answer is never used again.
 */
export function createOnlineTest(
  options: OnlineTestOptions,
): () => Promise<boolean> {
  const { urls, probe, log, limitMs = ONLINE_MS } = options;
  const hosts = urls.map((url) => new URL(url).host).join(', ');
  let running: Promise<boolean> | undefined;
  let wasOnline = true;

  return () => {
    running ??= run().finally(() => (running = undefined));
    return running;
  };

  async function run(): Promise<boolean> {
    const online = await reachesOne();
    if (!online && wasOnline) {
      log.error(
        `Vitals looks offline: no answer from ${hosts}. ` +
          `Until one answers, checks without an answer are not saved.`,
      );
    }
    if (online && !wasOnline) log.info('Vitals is online again.');
    wasOnline = online;
    return online;
  }

  async function reachesOne(): Promise<boolean> {
    const answers = urls.map(async (target) => {
      const { statusCode, failureReason } = await probe({
        type: 'http',
        target,
        timeoutMs: limitMs,
      });
      // Any status will do. Even an error page came from the other side.
      if (statusCode === null) throw new Error(String(failureReason));
    });
    try {
      // The first answer wins, so a slow site doesn't hold up the other one.
      await withTimeout(Promise.any(answers), limitMs, 'no answer');
      return true;
    } catch {
      return false;
    }
  }
}
