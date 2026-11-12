/**
 * SSRF guard for outbound fetches whose target is derived from someone else's
 * input — a claimant's LNURL / Lightning address, and the `callback` URL that
 * LNURL server hands back.
 *
 * Payouts run on the bounty creator's own machine, so an attacker-supplied
 * LNURL would otherwise be fetched from inside the creator's network: their
 * router admin page, a dev server on localhost, a cloud metadata endpoint.
 *
 * Usage: call `await assertPublicHttpUrl(url)` before fetching a user-derived
 * URL, then fetch it with `fetchPublicHttps`, which never follows redirects (so
 * a 3xx can't bounce past the check to an internal IP).
 *
 * DNS rebinding (the name resolving to a public IP for the check and a private
 * one for the connection) is closed by `fetchPublicHttps`: its socket's own DNS
 * lookup refuses non-public addresses, so the address that is checked is the
 * address that is dialled. TLS still validates against the hostname, because
 * only resolution is hooked, not the host the request names.
 */
import { lookup } from 'node:dns/promises';
import { lookup as lookupCallback, type LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export interface FetchGuardOptions {
  /**
   * Allow plaintext http and private/loopback addresses. Only for tests that
   * run a local LNURL server — never set from configuration a repository
   * could influence.
   */
  allowPrivateNetwork?: boolean;
}

/**
 * True for any address we refuse to fetch: loopback, RFC-1918 private,
 * link-local (incl. cloud metadata), CGNAT, multicast/reserved, and the
 * unspecified address. IPv6 forms that embed an IPv4 address (mapped,
 * compatible, NAT64, 6to4) are judged by that IPv4 address. Anything we can't
 * parse as an IP is treated as blocked (fail closed).
 */
export function isBlockedAddress(addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) {
    return isBlockedIPv4(addr);
  }
  if (family === 6) {
    return isBlockedIPv6(addr);
  }
  return true;
}

function isBlockedIPv4(addr: string): boolean {
  const parts = addr.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) {
    return true;
  } // 0.0.0.0/8 "this host"
  if (a === 10) {
    return true;
  } // 10.0.0.0/8 private
  if (a === 127) {
    return true;
  } // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) {
    return true;
  } // 169.254.0.0/16 link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  } // 172.16.0.0/12 private
  if (a === 192 && b === 168) {
    return true;
  } // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  } // 100.64.0.0/10 CGNAT
  if (a >= 224) {
    return true;
  } // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/**
 * Classifies on the parsed 16-bit groups, never on the string. Text matching
 * missed the forms that matter: Node's URL parser rewrites
 * `[::ffff:169.254.169.254]` to `::ffff:a9fe:a9fe`, so a dotted-quad-only
 * check let the metadata address through, and `startsWith('fe80')` covered
 * only a sliver of the fe80::/10 link-local range.
 */
function isBlockedIPv6(raw: string): boolean {
  const h = parseIPv6(raw);
  if (!h) {
    return true;
  } // fail closed

  if (h.every((g) => g === 0)) {
    return true;
  } // :: unspecified
  if (h.slice(0, 7).every((g) => g === 0) && h[7] === 1) {
    return true;
  } // ::1 loopback

  // Forms that carry an IPv4 address the packet can actually reach: judge
  // them by that address, with the IPv4 rules.
  const embedded = embeddedIPv4(h);
  if (embedded) {
    return isBlockedIPv4(embedded);
  }
  // NAT64 local-use 64:ff9b:1::/48 (RFC 8215): the embedded IPv4 position
  // depends on the operator's prefix length, so it can't be decoded reliably.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) {
    return true;
  }

  if ((h[0] & 0xfe00) === 0xfc00) {
    return true;
  } // fc00::/7 unique-local
  if ((h[0] & 0xffc0) === 0xfe80) {
    return true;
  } // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) {
    return true;
  } // fec0::/10 site-local (deprecated)
  if ((h[0] & 0xff00) === 0xff00) {
    return true;
  } // ff00::/8 multicast
  return false;
}

/** The dotted-quad IPv4 address carried by an IPv6 address, if any. */
function embeddedIPv4(h: number[]): string | undefined {
  const zero = (from: number, to: number) => h.slice(from, to).every((g) => g === 0);
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

  if (zero(0, 5) && h[5] === 0xffff) {
    return v4(h[6], h[7]);
  } // ::ffff:0:0/96 IPv4-mapped
  if (zero(0, 4) && h[4] === 0xffff && h[5] === 0) {
    return v4(h[6], h[7]);
  } // ::ffff:0:0:0/96 IPv4-translated
  if (zero(0, 6)) {
    return v4(h[6], h[7]);
  } // ::/96 IPv4-compatible (deprecated)
  if (h[0] === 0x64 && h[1] === 0xff9b && zero(2, 6)) {
    return v4(h[6], h[7]);
  } // 64:ff9b::/96 NAT64
  if (h[0] === 0x2002) {
    return v4(h[1], h[2]);
  } // 2002::/16 6to4
  return undefined;
}

/**
 * Expands an IPv6 literal to its eight 16-bit groups, or undefined if it isn't
 * one. Handles `::` compression, a trailing dotted quad, upper case, and a
 * `%zone` suffix.
 */
function parseIPv6(raw: string): number[] | undefined {
  let addr = raw.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) {
    addr = addr.slice(0, zone);
  }

  // A trailing dotted quad (::ffff:1.2.3.4) becomes two hex groups.
  const dotted = addr.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) {
      return undefined;
    }
    addr = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const gap = 8 - head.length - tail.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) {
    return undefined;
  }

  const groups = [...head, ...Array<string>(halves.length === 2 ? gap : 0).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) {
    return undefined;
  }
  return groups.map((g) => parseInt(g, 16));
}

/**
 * Throws unless `rawUrl` is safe to fetch:
 *   - parses as a URL,
 *   - uses https,
 *   - and does not resolve to a private/loopback/link-local IP.
 */
export async function assertPublicHttpUrl(
  rawUrl: string,
  opts: FetchGuardOptions = {}
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Refusing to fetch an invalid URL');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Refusing to fetch a non-http(s) URL (${url.protocol})`);
  }
  if (opts.allowPrivateNetwork) {
    return;
  }
  if (url.protocol === 'http:') {
    throw new Error('Refusing to fetch a plaintext http:// URL');
  }

  // Strip IPv6 brackets ("[::1]" → "::1") before classifying.
  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '');

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const records = await lookup(hostname, { all: true });
      addresses = records.map((r) => r.address);
    } catch {
      throw new Error('Refusing to fetch: could not resolve URL host');
    }
  }

  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new Error('Refusing to fetch a URL that resolves to a non-public address');
  }
}

/**
 * DNS lookup for outbound sockets that refuses non-public addresses. Used as
 * the socket's `lookup`, it runs at connection time, so a name can't pass
 * `assertPublicHttpUrl` and then resolve somewhere private for the connection.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  lookupCallback(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }
    const list = addresses as unknown as LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      const refused = Object.assign(
        new Error('Refusing to connect: host resolves to a non-public address'),
        { code: 'ENOTPUBLIC' }
      );
      callback(refused, '', 0);
      return;
    }
    if (options.all) {
      (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    } else {
      callback(null, list[0].address, list[0].family);
    }
  });
};

/**
 * A GET over https whose connection only ever reaches a public address (see
 * `publicOnlyLookup`). Redirects are not followed: a 3xx comes back as a
 * non-ok response. The body is the raw response stream, for the capped readers
 * below.
 */
export function fetchPublicHttps(
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string> } = {}
): Promise<{ ok: boolean; status: number; body: unknown }> {
  if (!url.startsWith('https://')) {
    return Promise.reject(new Error('Refusing to fetch a non-https URL'));
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      { method: 'GET', headers: init.headers, signal: init.signal, lookup: publicOnlyLookup },
      (res) => {
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, body: res });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Reads a JSON response body with a hard byte cap.
 *
 * `resp.json()` buffers the ENTIRE body before parsing. The LNURL servers those fetches
 * hit are attacker-controlled (a claimant/refund caller picks the URL, and the
 * LNURL server picks the callback), so an uncapped parse let any Nostr key make
 * the extension host allocate gigabytes and crash. LUD-06/LUD-16 payloads
 * are a few hundred bytes; anything over the cap is an attack or a bug, not a
 * wallet.
 *
 * Works on both response body types used here: node-fetch's Node Readable and
 * undici's web ReadableStream (both are async-iterable on Node 22). Throws
 * rather than falling back to an uncapped parse when no bounded stream exists.
 */
export async function readJsonCapped(resp: { body: unknown }, maxBytes = 65_536): Promise<unknown> {
  const body = bodyStream(resp);
  if (!body) {
    throw new Error('Refusing to read a response body without a bounded stream');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maxBytes) {
      // Tear the stream down rather than just abandoning it — an
      // unconsumed body holds its socket open, so throwing alone would
      // let the same attacker exhaust connections instead of memory.
      releaseBody(body);
      throw new Error(`Response body exceeds ${maxBytes} bytes — refusing to parse`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Reads a response body as text with a hard byte cap, for ERROR paths.
 *
 * `readJsonCapped` only covers the success path — every `!resp.ok` branch was
 * still calling `.text()`, which buffers without limit. That left the cap
 * trivially bypassable: an attacker-controlled LNURL server answers with a
 * non-2xx status and an enormous body, and we buffer all of it while building
 * the error message. Same DoS, one status code away.
 *
 * Unlike the JSON reader this TRUNCATES instead of throwing, and returns ''
 * when there's no readable stream. An error path must still surface the status
 * code it was reporting; replacing one failure with a different, noisier one
 * would hide the actual problem. The default cap is small because this text
 * only ever lands in an error message or a log line.
 */
export async function readTextCapped(resp: { body: unknown }, maxBytes = 2048): Promise<string> {
  const body = bodyStream(resp);
  if (!body) {
    return '';
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const remaining = maxBytes - total;
      if (chunk.length >= remaining) {
        chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        releaseBody(body);
        return `${Buffer.concat(chunks).toString('utf8')}… (truncated)`;
      }
      chunks.push(Buffer.from(chunk));
      total += chunk.length;
    }
  } catch {
    // Mid-read failure on an already-failing request — return whatever we
    // got rather than masking the original error with a read error.
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The response body as an async-iterable byte stream, or undefined when it
 * isn't one. Covers both types in use here: node-fetch's Node Readable and
 * undici's web ReadableStream (both async-iterable on Node 22).
 */
function bodyStream(resp: { body: unknown }): AsyncIterable<Uint8Array> | undefined {
  const body = resp?.body as AsyncIterable<Uint8Array> | null | undefined;
  if (!body || typeof (body as never)[Symbol.asyncIterator] !== 'function') {
    return undefined;
  }
  return body;
}

/** Best-effort teardown so an abandoned body doesn't hold its socket open. */
function releaseBody(body: unknown): void {
  try {
    const b = body as { destroy?: () => void; cancel?: () => Promise<void> };
    if (typeof b.destroy === 'function') {
      b.destroy();
    } else if (typeof b.cancel === 'function') {
      void b.cancel();
    }
  } catch {
    /* best effort — teardown must never mask the caller's error */
  }
}
