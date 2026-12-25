import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, expect } from 'vitest';

// Fails any test in the file that leaves a client socket open. Returns the
// sockets the current test has opened.
export function trackSockets(): Socket[] {
  const sockets: Socket[] = [];
  // Node announces every client socket it creates, so none can be missed.
  const record = (message: unknown) => {
    sockets.push((message as { socket: Socket }).socket);
  };
  beforeEach(() => {
    sockets.length = 0;
    subscribe('net.client.socket', record);
  });
  afterEach(() => {
    unsubscribe('net.client.socket', record);
    expect(sockets.filter((socket) => !socket.destroyed)).toEqual([]);
  });
  return sockets;
}
