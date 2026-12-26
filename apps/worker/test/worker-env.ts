import { isLoopback, readOnlineUrls } from '../src/config.ts';

/**
 * The environment for a real worker process in a test or benchmark. Start every
 * worker with it. It throws if the worker would contact an outside address to
 * test its own connection or to send alerts, which is what it does without
 * ONLINE_CHECK_URLS, or with a bot token and without TELEGRAM_API_URL.
 */
export function workerEnv(
  settings: Record<string, string> & {
    DATABASE_URL: string;
    REDIS_URL: string;
  },
): NodeJS.ProcessEnv {
  const urls = [...readOnlineUrls(settings.ONLINE_CHECK_URLS)];
  if (settings.TELEGRAM_BOT_TOKEN) {
    urls.push(settings.TELEGRAM_API_URL ?? 'https://api.telegram.org');
  }
  for (const url of urls) {
    const { hostname } = new URL(url);
    if (!isLoopback(hostname)) {
      throw new Error(`Refusing to start a worker that contacts ${hostname}.`);
    }
  }
  return { PATH: process.env.PATH, ...settings };
}
