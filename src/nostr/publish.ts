import type { Event } from 'nostr-tools/pure';

/**
 * Publish an event to several relays and report, per relay, what actually
 * happened.
 *
 * Why not `SimplePool.publish`: when it can't connect to a relay it RESOLVES
 * with the string `"connection failure: …"` instead of rejecting, so a caller
 * that counts fulfilled promises sees an unreachable relay as having accepted
 * the event. Every money-moving decision here depends on telling those apart,
 * so this connects first (`ensureRelay`, which does reject) and only then
 * sends.
 *
 * Outcomes:
 *   'accepted'    — the relay answered OK true (or OK false "duplicate:", which
 *                   means it already holds the event).
 *   'rejected'    — the relay answered OK false: it received the event and
 *                   refused it.
 *   'unreachable' — no connection, so the event was never sent.
 *   'unknown'     — sent, but no answer came back (timeout, or the connection
 *                   dropped). The relay may or may not have it.
 */
export type RelayOutcome = 'accepted' | 'rejected' | 'unreachable' | 'unknown';

export interface RelayPublishResult {
  relay: string;
  outcome: RelayOutcome;
  reason?: string;
}

/** The connected-relay surface used here (nostr-tools' AbstractRelay satisfies it). */
export interface PublishableRelay {
  publish(event: Event): Promise<string>;
}

/** The pool surface used here (nostr-tools' SimplePool satisfies it). */
export interface ConnectingPool {
  ensureRelay(url: string, params?: { connectionTimeout?: number }): Promise<PublishableRelay>;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_PUBLISH_TIMEOUT_MS = 8_000;

/** Messages nostr-tools uses when a publish ends without a relay verdict. */
function isNoVerdict(message: string): boolean {
  return message === 'publish timed out' || message.startsWith('relay connection');
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Classify a rejected `relay.publish`. Exported for tests. */
export function classifyPublishError(err: unknown): RelayOutcome {
  const message = messageOf(err);
  if ((err as { name?: string } | null)?.name === 'SendingOnClosedConnection') {
    return 'unreachable';
  }
  if (isNoVerdict(message)) {
    return 'unknown';
  }
  if (message.startsWith('duplicate:')) {
    return 'accepted';
  }
  return 'rejected';
}

async function publishOne(
  pool: ConnectingPool,
  relay: string,
  event: Event,
  connectTimeoutMs: number,
  publishTimeoutMs: number
): Promise<RelayPublishResult> {
  let connected: PublishableRelay;
  try {
    connected = await pool.ensureRelay(relay, { connectionTimeout: connectTimeoutMs });
  } catch (err) {
    return { relay, outcome: 'unreachable', reason: messageOf(err) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reason = await Promise.race([
      connected.publish(event),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('publish timed out')), publishTimeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    return { relay, outcome: 'accepted', reason };
  } catch (err) {
    return { relay, outcome: classifyPublishError(err), reason: messageOf(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Publish `event` to every relay (deduplicated) and report each outcome. Never throws. */
export async function publishToRelays(
  pool: ConnectingPool,
  relays: string[],
  event: Event,
  opts: { connectTimeoutMs?: number; publishTimeoutMs?: number } = {}
): Promise<RelayPublishResult[]> {
  const unique = Array.from(new Set(relays));
  return Promise.all(
    unique.map((relay) =>
      publishOne(
        pool,
        relay,
        event,
        opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        opts.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS
      )
    )
  );
}
