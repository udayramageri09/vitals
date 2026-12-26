import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/** Enough for a slow network that loses the first packet. */
const ADDRESS_MS = 2000;

/**
 * Gives each address of a host more time to accept a connection. Node's 500 ms
 * is too short for Telegram on a slow network. Every program that contacts
 * Telegram calls this first.
 *
 * It applies to the whole process, but only to connections made with a host
 * name. The probe connects to IP addresses, so its limits stay the same.
 */
export function allowSlowConnections(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(ADDRESS_MS);
}
