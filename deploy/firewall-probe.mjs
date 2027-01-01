// Runs inside the worker or API container for check-firewall.sh, which sends it over
// stdin. It uses plain sockets, because the guard of the probe would refuse a
// private address before the firewall sees it.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { Resolver } from 'node:dns/promises';
import { connect } from 'node:net';
import process from 'node:process';

const [command, ...args] = process.argv.slice(2);
if (command === 'connect') await tryAll(args);
// check-firewall.sh sets this in a line that it puts before this file.
else if (command === 'own') {
  console.log(await tryConnect(globalThis.ownAddress, 443));
} else if (command === 'worker') await checkWorker(args);
else if (command === 'api') await checkApi();
else throw new Error('Unknown command');
process.exit(0);

/** Prints "<address> <port> <result>" for each address/port. */
async function tryAll(targets) {
  await Promise.all(
    targets.map(async (target) => {
      const [host, port] = target.split('/');
      console.log(host, port, await tryConnect(host, Number(port)));
    }),
  );
}

/**
 * "connected", "no-answer" or an error code. If `send` is given, it waits for
 * a reply to that too, and returns the reply.
 */
function tryConnect(host, port, send) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const end = (result) => {
      socket.destroy();
      resolve(result);
    };
    // Long enough to send the first packet twice.
    socket.setTimeout(2500, () => end('no-answer'));
    socket.on('error', (error) => end(error.code));
    socket.on('connect', () => (send ? socket.write(send) : end('connected')));
    socket.on('data', (data) => end(data.toString('latin1').trim()));
  });
}

/**
 * Prints "ok" or "FAIL" for everything that the worker needs. The options are
 * "ipv6", if the server has it, and "fake-token", to accept that Telegram
 * rejects the token.
 */
async function checkWorker(options) {
  const src = `${process.cwd()}/apps/worker/src`;
  const { readOnlineUrls, readTelegram } = await import(`${src}/config.ts`);
  const { createTelegram } = await import(`${src}/telegram.ts`);
  const { allowSlowConnections } = await import(`${src}/connect-time.ts`);
  const { probe } = await import('/app/packages/probe/src/index.ts');
  const { TELEGRAM_BOT_TOKEN, ONLINE_CHECK_URLS } = process.env;
  allowSlowConnections(); // As the worker does, or Telegram can look blocked.

  await checkDataAndDns();

  const sites = ['https://example.com/', ...readOnlineUrls(ONLINE_CHECK_URLS)];
  for (const target of sites) {
    const result = await probe({ type: 'http', target, timeoutMs: 10_000 });
    const { statusCode, failureReason } = result;
    const detail = statusCode === null ? failureReason : `HTTP ${statusCode}`;
    report(target, statusCode !== null, detail);
  }

  if (options.includes('ipv6')) {
    const result = await tryConnect('2606:4700:4700::1111', 443);
    report('a public IPv6 address', result === 'connected', result);
  } else {
    console.log('skip  a public IPv6 address: the server has no IPv6 route');
  }

  // The token comes from the container's own environment. It is never printed:
  // the errors of this client don't hold it.
  const telegram = readTelegram(TELEGRAM_BOT_TOKEN, undefined);
  if (!telegram) {
    const result = await tryConnect('api.telegram.org', 443);
    const detail = `${result}, but no token is set, so alerts are off`;
    report('Telegram', result === 'connected', detail);
    return;
  }
  const problem = await createTelegram(telegram)
    .getBotName()
    .then(() => null)
    .catch((error) => error);
  const isExpected =
    problem?.problem === 'bad_token' && options.includes('fake-token');
  const detail = problem ? problem.message : 'it accepts the token';
  report('Telegram', !problem || isExpected, detail);
}

/** Prints the same for everything that the API needs. */
async function checkApi() {
  await checkDataAndDns();
  for (const [name, url] of [
    ['GitHub sign-in', 'https://github.com/login'],
    ['GitHub API', 'https://api.github.com/'],
  ]) {
    // Any answer proves that it can be reached.
    const answer = await globalThis
      .fetch(url, { signal: globalThis.AbortSignal.timeout(10_000) })
      .then(({ status }) => `HTTP ${status}`)
      .catch((error) => error.name);
    report(name, answer.startsWith('HTTP'), answer);
  }
}

async function checkDataAndDns() {
  const redis = await tryConnect('redis', 6379, 'PING\r\n');
  report('Redis replies', redis === '+PONG', redis);
  // Asks if it supports TLS. Any Postgres answers with S or N.
  const question = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
  const postgres = await tryConnect('postgres', 5432, question);
  report('Postgres replies', /^[SN]$/.test(postgres), postgres);

  for (const server of ['1.1.1.1', '8.8.8.8']) {
    const resolver = new Resolver({ timeout: 2000, tries: 2 });
    resolver.setServers([server]);
    const answer = await resolver.resolve4('example.com').catch((e) => e.code);
    report(`DNS server ${server}`, Array.isArray(answer), answer);
  }
}

function report(name, isOk, detail) {
  console.log(`${isOk ? 'ok  ' : 'FAIL'}  ${name}: ${detail}`);
}
