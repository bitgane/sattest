import { isIP } from 'node:net';
import { isBlockedAddress } from '../lightning/ssrf.js';

/**
 * Relay URL checks, kept free of `vscode` so the relay layer and the inspector
 * script can share them.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True for a relay URL we'll connect to from the user's settings: wss anywhere, ws only on localhost. */
export function isSafeRelayUrl(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol === 'wss:') {
    return true;
  }
  return parsed.protocol === 'ws:' && LOCAL_HOSTS.has(parsed.hostname);
}

const MAX_RELAY_URL_LENGTH = 256;

/**
 * Stricter check for relay URLs that come from someone else's event (a bounty
 * creator's NIP-65 relay list): wss only, a plain ASCII host name or public IP,
 * no credentials, no localhost or private address. Connecting to such a relay
 * tells its operator this machine's IP, so it must at least not be a way to
 * reach the user's own network.
 *
 * Host names are not resolved here, so a public name that points at a private
 * address still passes; that residual matches the LNURL SSRF guard's.
 */
export function isPublicRelayUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_RELAY_URL_LENGTH) {
    return false;
  }
  if (/[^\x21-\x7e]/.test(value)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password) {
    return false;
  }
  // Plain path only: these URLs end up in logs and messages, and markup
  // characters have no business in a relay address.
  if (parsed.search || parsed.hash || !/^[A-Za-z0-9\-._~/%]*$/.test(parsed.pathname)) {
    return false;
  }
  const host = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!host || LOCAL_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local')) {
    return false;
  }
  if (isIP(host)) {
    return !isBlockedAddress(host);
  }
  // A dotted host name of letters, digits and hyphens.
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host);
}
