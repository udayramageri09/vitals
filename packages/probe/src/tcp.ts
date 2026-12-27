import { connect, isIP, type Socket } from 'node:net';
import type { CheckedAddress } from './address.ts';
import type { FailureReason } from './types.ts';

type TcpFailure = Extract<
  FailureReason,
  'connection_refused' | 'connection_failed' | 'tcp_timeout'
>;

export type TcpResult =
  // The caller must destroy the socket.
  | { ok: true; socket: Socket; ms: number }
  | { ok: false; failureReason: TcpFailure; ms: number };

export interface TcpOptions {
  // Aborts at the deadline of the whole check.
  signal: AbortSignal;
  // The same deadline as a performance.now() time, to share out what is left.
  endsAt: number;
}

const maxAddresses = 3;

// Tries the addresses in order and returns the first socket that connects.
// ms includes the failed tries.
export async function connectTcp(
  addresses: CheckedAddress[],
  port: number,
  { signal, endsAt }: TcpOptions,
): Promise<TcpResult> {
  const start = performance.now();
  const candidates = addresses.slice(0, maxAddresses);
  let failureReason: TcpFailure = 'connection_failed';

  for (const [index, address] of candidates.entries()) {
    // An equal share of the time left, so one silent IP can't use it all.
    const triesLeft = candidates.length - index;
    const limitMs = (endsAt - performance.now()) / triesLeft;
    const outcome = await connectOnce(address, port, signal, limitMs);

    const ms = performance.now() - start;
    if (typeof outcome !== 'string') return { ok: true, socket: outcome, ms };
    if (signal.aborted) return { ok: false, failureReason: 'tcp_timeout', ms };
    failureReason = outcome;
  }
  return { ok: false, failureReason, ms: performance.now() - start };
}

function connectOnce(
  address: CheckedAddress,
  port: number,
  signal: AbortSignal,
  limitMs: number,
): Promise<Socket | TcpFailure> {
  // Given a name, net.connect would look it up again and could reach an IP
  // that was never checked.
  if (!isIP(address)) throw new TypeError(`Not an IP address: ${address}`);
  if (signal.aborted) return Promise.resolve('tcp_timeout');

  return new Promise((resolve) => {
    const socket = connect({ host: address, port });

    const finish = (outcome: Socket | TcpFailure) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onTimeout);
      if (typeof outcome === 'string') socket.destroy();
      resolve(outcome);
    };
    const onTimeout = () => finish('tcp_timeout');

    const timer = setTimeout(onTimeout, Math.max(0, limitMs));
    signal.addEventListener('abort', onTimeout, { once: true });
    socket.once('connect', () => finish(socket));
    // Stays after connecting: a reset before the next stage listens would
    // otherwise crash the process.
    socket.on('error', (error) => finish(failureReasonOf(error)));
  });
}

function failureReasonOf(error: NodeJS.ErrnoException): TcpFailure {
  switch (error.code) {
    case 'ECONNREFUSED':
      return 'connection_refused';
    case 'ETIMEDOUT':
      return 'tcp_timeout';
    default:
      return 'connection_failed';
  }
}
