import type { Event } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { SimplePool } from 'nostr-tools/pool';
import { KeyedCollection, type KeyValueStore } from '../lightning/payout.js';
import { ConnectingPool, publishToRelays } from './publish.js';
import { isPublicRelayUrl } from './relay-url.js';
import { log } from '../util/log.js';

/**
 * Talks to the bounty relays. Bounty state lives in signed events spread over
 * several independent relays, so this layer's job is to treat them as one
 * unreliable, eventually-consistent store:
 *
 *  - publish to every relay and report which accepted (callers that move money
 *    require at least one acceptance),
 *  - read from every relay and merge (de-duplicated by event id; picking the
 *    newest version of an addressable event is `bounty-events.ts`'s job),
 *  - keep signed events that couldn't be published in a persisted outbox and
 *    retry them later — a signed event can be re-sent any number of times,
 *  - re-broadcast the user's own events so a relay that dropped them (or never
 *    saw them) gets them back.
 */

const PUBLISH_TIMEOUT_MS = 8_000;
const QUERY_MAX_WAIT_MS = 4_000;
const OUTBOX_KEY = 'sattest.relayOutbox';
const OUTBOX_LIMIT = 200;
/** Inbox relays taken from someone else's relay list, at most. */
const MAX_INBOX_RELAYS = 3;
/**
 * Events one query keeps from any one relay. A relay can ignore `limit` and
 * stream without end; past this its subscription is closed, so a flooding
 * relay can't fill memory or crowd out what the other relays returned. Far
 * above what a repository's bounties and claims need.
 */
export const MAX_EVENTS_PER_RELAY = 5_000;

/** The SimplePool operations used here (a fake implements them in tests). */
export interface RelayPool extends ConnectingPool {
  subscribeMany(
    relays: string[],
    filter: Filter,
    params: {
      onevent?: (event: Event) => void;
      oneose?: () => void;
      onclose?: (reasons: string[]) => void;
      maxWait?: number;
    }
  ): { close: () => void };
  close(relays: string[]): void;
}

export interface PublishResult {
  accepted: string[];
  failed: string[];
  /** Sent, but no verdict came back: the relay may hold the event. */
  unknown: string[];
}

export class PublishError extends Error {
  constructor(public readonly result: PublishResult) {
    // Relay URLs are deliberately left out of the message: some come from
    // another user's relay list, and this message is shown in a notification.
    const tried = result.failed.length + result.unknown.length;
    super(
      `No Nostr relay accepted the event (tried ${tried}). Check your connection and try again.`
    );
    this.name = 'PublishError';
  }
}

export class RelayClient {
  private readonly pool: RelayPool;
  private readonly ownsPool: boolean;
  private readonly usedRelays = new Set<string>();

  constructor(
    private readonly relays: () => string[],
    opts: { pool?: RelayPool; store?: KeyValueStore } = {}
  ) {
    this.ownsPool = !opts.pool;
    // Reconnect dropped relays, so the live subscription survives a network
    // blip instead of silently going quiet until the next reload.
    this.pool = opts.pool ?? (new SimplePool({ enableReconnect: true }) as unknown as RelayPool);
    this.store = opts.store;
  }

  private readonly store: KeyValueStore | undefined;
  private flushing: Promise<number> | undefined;

  private targets(extra: string[] = []): string[] {
    const list = Array.from(new Set([...this.relays(), ...extra]));
    list.forEach((r) => this.usedRelays.add(r));
    return list;
  }

  /**
   * Publish to every relay. Rejects with PublishError unless at least one
   * relay explicitly accepted it (an unreachable relay never counts).
   */
  async publish(event: Event, extraRelays: string[] = []): Promise<PublishResult> {
    const relays = this.targets(extraRelays);
    const outcomes = await publishToRelays(this.pool, relays, event, {
      publishTimeoutMs: PUBLISH_TIMEOUT_MS,
    });
    const result: PublishResult = { accepted: [], failed: [], unknown: [] };
    for (const o of outcomes) {
      if (o.outcome === 'accepted') {
        result.accepted.push(o.relay);
      } else if (o.outcome === 'unknown') {
        result.unknown.push(o.relay);
      } else {
        result.failed.push(o.relay);
      }
    }
    if (result.accepted.length === 0) {
      throw new PublishError(result);
    }
    return result;
  }

  /**
   * Publish, or — if no relay accepts — queue for a later retry. Use for
   * events whose consequences already happened (a payout receipt) and must
   * eventually reach the network. Returns whether it went out now.
   */
  async publishEventually(event: Event, extraRelays: string[] = []): Promise<boolean> {
    try {
      await this.publish(event, extraRelays);
      // The network is evidently reachable again; send anything still queued.
      if (this.outbox().length > 0) {
        void this.flushOutbox().catch(() => undefined);
      }
      return true;
    } catch {
      await this.enqueue(event);
      return false;
    }
  }

  /**
   * Query every relay and merge, de-duplicated by event id. Each relay is
   * read separately, so the per-relay cap only ever cuts off the relay that
   * overflows it.
   */
  async query(filter: Filter, maxWait = QUERY_MAX_WAIT_MS): Promise<Event[]> {
    const perRelay = await Promise.all(
      this.targets().map((url) => this.queryRelay(url, filter, maxWait))
    );
    const byId = new Map<string, Event>();
    for (const events of perRelay) {
      for (const e of events) {
        byId.set(e.id, e);
      }
    }
    return [...byId.values()];
  }

  /**
   * One relay's stored events: until it signals end of stored events, closes,
   * `maxWait` passes, or it has sent MAX_EVENTS_PER_RELAY. Never rejects.
   */
  private queryRelay(url: string, filter: Filter, maxWait: number): Promise<Event[]> {
    return new Promise((resolve) => {
      const events: Event[] = [];
      let done = false;
      let sub: { close: () => void } | undefined;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        sub?.close();
        resolve(events);
      };
      const timer = setTimeout(finish, maxWait);
      try {
        sub = this.pool.subscribeMany([url], filter, {
          onevent: (event) => {
            if (done) {
              return;
            }
            events.push(event);
            if (events.length >= MAX_EVENTS_PER_RELAY) {
              log.warn(
                `[relays] ${url} sent ${MAX_EVENTS_PER_RELAY} events for one query; ignoring the rest`
              );
              finish();
            }
          },
          oneose: finish,
          onclose: finish,
          maxWait,
        });
      } catch {
        finish();
      }
      // finish() may have run before subscribeMany returned.
      if (done) {
        sub?.close();
      }
    });
  }

  /** Live subscription across every relay. */
  subscribe(filter: Filter, onevent: (event: Event) => void): { close: () => void } {
    return this.pool.subscribeMany(this.targets(), filter, { onevent });
  }

  /**
   * NIP-65 read ("inbox") relays a user asked to be reached on, so a claim
   * lands where the bounty creator actually listens. Best effort.
   */
  async inboxRelaysOf(pubkey: string): Promise<string[]> {
    try {
      const lists = await this.query({ kinds: [10002], authors: [pubkey], limit: 1 }, 2_500);
      const latest = lists.sort((a, b) => b.created_at - a.created_at)[0];
      if (!latest) {
        return [];
      }
      return latest.tags
        .filter((t) => t[0] === 'r' && (t[2] === undefined || t[2] === 'read'))
        .map((t) => t[1])
        .filter(isPublicRelayUrl)
        .slice(0, MAX_INBOX_RELAYS);
    } catch {
      return [];
    }
  }

  /** One key per queued event, so windows sharing globalState never drop each other's. */
  private queue(): KeyedCollection<Event> | undefined {
    return this.store && new KeyedCollection<Event>(this.store, OUTBOX_KEY, (e) => e.id);
  }

  /** Queued events, oldest first. */
  private outbox(): Event[] {
    return (this.queue()?.all() ?? []).sort((a, b) => a.created_at - b.created_at);
  }

  private async enqueue(event: Event): Promise<void> {
    const queue = this.queue();
    if (!queue) {
      return;
    }
    await queue.put(event);
    // Bounded: drop the oldest beyond the limit.
    const all = this.outbox();
    for (const old of all.slice(0, Math.max(0, all.length - OUTBOX_LIMIT))) {
      await queue.remove(old.id);
    }
  }

  /**
   * Retry queued events. Returns how many are still queued.
   *
   * Events queued while the flush runs are kept: the outbox is re-read at the
   * end and only the events that went out are removed.
   */
  async flushOutbox(): Promise<number> {
    if (!this.store) {
      return 0;
    }
    if (this.flushing) {
      return this.flushing;
    }
    this.flushing = (async () => {
      const sent = new Set<string>();
      for (const event of this.outbox()) {
        try {
          await this.publish(event);
          sent.add(event.id);
        } catch {
          /* stays queued */
        }
      }
      const queue = this.queue()!;
      for (const id of sent) {
        await queue.remove(id);
      }
      return this.outbox().length;
    })();
    try {
      return await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }

  /** Re-send already-signed events (no signer needed). Best effort, never throws. */
  async rebroadcast(events: Event[]): Promise<void> {
    await Promise.allSettled(events.map((e) => this.publish(e)));
  }

  close(): void {
    if (this.ownsPool) {
      try {
        this.pool.close([...this.usedRelays]);
      } catch {
        /* best effort */
      }
    }
  }
}
