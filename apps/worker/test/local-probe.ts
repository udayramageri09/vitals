import { BlockList } from 'node:net';
import {
  probe,
  type ProbeInput,
  type ProbeOptions,
  type ProbeResult,
} from '@vitals/probe';

const allowLoopback = new BlockList();
allowLoopback.addSubnet('127.0.0.0', 8);

/** The real probe, but it may connect to 127.x. All else stays blocked. */
export function localProbe(
  input: ProbeInput,
  options?: Pick<ProbeOptions, 'dnsServers' | 'alsoBlocked'>,
): Promise<ProbeResult> {
  return probe(input, { ...options, allowLoopback });
}
