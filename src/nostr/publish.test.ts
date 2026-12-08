import { SimplePool } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { classifyPublishError, publishToRelays } from './publish.js';
import { PublishError, RelayClient } from './relay-client.js';
import { MemoryPool } from '../testing/memory-relay.js';
import { isPublicRelayUrl } from './relay-url.js';

const event = finalizeEvent(
  { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'test' },
  generateSecretKey()
);

describe('publishToRelays against the real nostr-tools pool', () => {
  // Pins the library behaviour this module exists for: SimplePool.publish
  // RESOLVES for a relay it can't reach. If a nostr-tools upgrade changes that,
  // the first assertion tells us; the second must hold either way.
  it('reports a closed port as unreachable, never accepted', async () => {
    const pool = new SimplePool();
    const relays = ['ws://127.0.0.1:1'];
    try {
      const [raw] = await Promise.allSettled(pool.publish(relays, event));
      expect(raw.status).toBe('fulfilled');
      expect(String((raw as PromiseFulfilledResult<string>).value)).toMatch(/connection failure/);

      const [outcome] = await publishToRelays(pool, relays, event, { connectTimeoutMs: 2000 });
      expect(outcome.outcome).toBe('unreachable');
    } finally {
      pool.close(relays);
    }
  });
});

describe('classifyPublishError', () => {
  it.each([
    [new Error('publish timed out'), 'unknown'],
    [new Error('relay connection closed'), 'unknown'],
    [new Error('blocked: not allowed'), 'rejected'],
    [new Error('invalid: bad signature'), 'rejected'],
    [new Error('duplicate: already have it'), 'accepted'],
    [Object.assign(new Error('x'), { name: 'SendingOnClosedConnection' }), 'unreachable'],
  ])('%s → %s', (err, expected) => {
    expect(classifyPublishError(err)).toBe(expected);
  });
});

describe('RelayClient.publish', () => {
  it('rejects when every relay is unreachable', async () => {
    const pool = new MemoryPool();
    pool.unreachable = true;
    const client = new RelayClient(() => ['wss://relay.test'], { pool });
    await expect(client.publish(event)).rejects.toBeInstanceOf(PublishError);
  });

  it('queues for retry when offline, and flushes once relays are back', async () => {
    const pool = new MemoryPool();
    const data = new Map<string, unknown>();
    const store = {
      get: <T>(k: string) => data.get(k) as T | undefined,
      update: async (k: string, v: unknown) => {
        if (v === undefined) {
          data.delete(k);
        } else {
          data.set(k, v);
        }
      },
      keys: () => [...data.keys()],
    };
    const client = new RelayClient(() => ['wss://relay.test'], { pool, store });
    pool.unreachable = true;
    expect(await client.publishEventually(event)).toBe(false);
    expect(await client.flushOutbox()).toBe(1);
    pool.unreachable = false;
    expect(await client.flushOutbox()).toBe(0);
    expect(pool.events.map((e) => e.id)).toContain(event.id);
    expect([...data.keys()]).toEqual([]); // sent events leave the queue
  });

  it('flushes events an earlier version queued as one array', async () => {
    const pool = new MemoryPool();
    const data = new Map<string, unknown>([['sattest.relayOutbox', [event]]]);
    const store = {
      get: <T>(k: string) => data.get(k) as T | undefined,
      update: async (k: string, v: unknown) => {
        if (v === undefined) {
          data.delete(k);
        } else {
          data.set(k, v);
        }
      },
      keys: () => [...data.keys()],
    };
    const client = new RelayClient(() => ['wss://relay.test'], { pool, store });
    expect(await client.flushOutbox()).toBe(0);
    expect(pool.events.map((e) => e.id)).toContain(event.id);
    expect([...data.keys()]).toEqual([]);
  });

  it('never names relays in its error message', async () => {
    const pool = new MemoryPool();
    pool.rejecting = true;
    const client = new RelayClient(() => ['wss://[evil](command:x).example'], { pool });
    const err = (await client.publish(event).catch((e: Error) => e)) as Error;
    expect(err.message).not.toMatch(/evil|command:/);
  });
});

describe('isPublicRelayUrl', () => {
  it.each([
    ['wss://relay.damus.io', true],
    ['wss://relay.example.com/path', true],
    ['ws://relay.example.com', false],
    ['wss://localhost', false],
    ['wss://127.0.0.1', false],
    ['wss://10.0.0.5', false],
    ['wss://[::1]', false],
    ['wss://router.local', false],
    ['wss://user:pw@relay.example.com', false],
    ['wss://relay.example.com/[x](command:y)', false],
    ['not a url', false],
  ])('%s → %s', (url, ok) => {
    expect(isPublicRelayUrl(url)).toBe(ok);
  });
});
