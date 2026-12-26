import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * How many addresses the monitors are spread over. A monitor runs at the second
 * `id mod 60`, so this must share no factor with 60. With 200, about 17 checks
 * would reach one host in the same second.
 */
const HOSTS = 199;
/**
 * One monitor in 19 is slow and one gives errors. It shares no factor with 60
 * or 199 either, so they are spread over all seconds and hosts.
 */
const KINDS = 19;

export const REPLIES = {
  fast: { status: 200, ms: 50 },
  slow: { status: 200, ms: 3000 },
  error: { status: 500, ms: 50 },
};

export function replyFor(monitorId: number): keyof typeof REPLIES {
  const kind = monitorId % KINDS;
  return kind === 0 ? 'error' : kind === 1 ? 'slow' : 'fast';
}

/** Always a loopback address: 127.0.1.1 to 127.0.1.199. */
export function hostFor(monitorId: number): string {
  return `127.0.1.${(monitorId % HOSTS) + 1}`;
}

export interface FakeTarget {
  targetFor(monitorId: number): string;
  /** Requests received, by monitor. */
  requests: Map<number, number>;
  /** The most requests that were open at the same time. */
  most: { onOneHost: number; forOneMonitor: number; inTotal: number };
  close(): void;
}

/** Many small sites on this machine, one per loopback address. */
export async function startFakeTarget(): Promise<FakeTarget> {
  const requests = new Map<number, number>();
  const open = new Map<string, number>();
  const most = { onOneHost: 0, forOneMonitor: 0, inTotal: 0 };
  let total = 0;

  const change = (key: string, by: number) => {
    const count = (open.get(key) ?? 0) + by;
    open.set(key, count);
    return count;
  };
  const answer: RequestListener = (request, response) => {
    const id = Number(request.url?.slice(1));
    const [host, monitor] = [`host ${hostFor(id)}`, `monitor ${id}`];
    requests.set(id, (requests.get(id) ?? 0) + 1);
    most.onOneHost = Math.max(most.onOneHost, change(host, 1));
    most.forOneMonitor = Math.max(most.forOneMonitor, change(monitor, 1));
    most.inTotal = Math.max(most.inTotal, ++total);
    response.on('close', () => {
      change(host, -1);
      change(monitor, -1);
      total--;
    });
    const { status, ms } = REPLIES[replyFor(id)];
    void sleep(ms).then(() => response.writeHead(status).end());
  };

  const servers: Server[] = [];
  let port = 0; // The first server finds a free one, and the others use it too.
  for (let n = 0; n < HOSTS; n++) {
    const server = createServer(answer);
    servers.push(server);
    server.listen(port, hostFor(n));
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  }
  return {
    targetFor: (id) => `http://${hostFor(id)}:${port}/${id}`,
    requests,
    most,
    close() {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}
