import type { Event } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { MAX_EVENTS_PER_RELAY, RelayClient, type RelayPool } from './relay-client.js';

type Behavior = { events: Event[]; eose: boolean };

/** A pool whose relays each replay a scripted list of events. */
class ScriptedPool {
  closed: string[] = [];
  constructor(private readonly relays: Record<string, Behavior>) {}

  async ensureRelay(): Promise<never> {
    throw new Error('not used');
  }

  subscribeMany(
    [url]: string[],
    _filter: Filter,
    params: { onevent?: (e: Event) => void; oneose?: () => void }
  ): { close: () => void } {
    const { events, eose } = this.relays[url];
    let open = true;
    setImmediate(() => {
      for (const e of events) {
        if (!open) {
          return; // like nostr-tools: nothing is delivered after close
        }
        params.onevent?.(e);
      }
      if (open && eose) {
        params.oneose?.();
      }
    });
    return {
      close: () => {
        if (open) {
          open = false;
          this.closed.push(url);
        }
      },
    };
  }

  close(): void {}
}

const ev = (id: string): Event =>
  ({ id, pubkey: 'p', created_at: 1, kind: 37400, tags: [], content: '', sig: 's' }) as Event;

function client(relays: Record<string, Behavior>) {
  const pool = new ScriptedPool(relays);
  const rc = new RelayClient(() => Object.keys(relays), { pool: pool as unknown as RelayPool });
  return { rc, pool };
}

describe('RelayClient.query', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('merges relays and de-duplicates by event id', async () => {
    const { rc, pool } = client({
      'wss://a': { events: [ev('1'), ev('2')], eose: true },
      'wss://b': { events: [ev('2'), ev('3')], eose: true },
    });
    const ids = (await rc.query({})).map((e) => e.id).sort();
    expect(ids).toEqual(['1', '2', '3']);
    expect(pool.closed.sort()).toEqual(['wss://a', 'wss://b']);
  });

  it('cuts off a flooding relay without losing what honest relays returned', async () => {
    const flood = Array.from({ length: MAX_EVENTS_PER_RELAY + 1_000 }, (_, i) => ev(`f${i}`));
    const { rc, pool } = client({
      'wss://flood': { events: flood, eose: false },
      'wss://honest': { events: [ev('h1'), ev('h2')], eose: true },
    });
    const result = await rc.query({}, 10_000);
    const ids = new Set(result.map((e) => e.id));
    expect(ids.has('h1') && ids.has('h2')).toBe(true);
    expect(result.filter((e) => e.id.startsWith('f'))).toHaveLength(MAX_EVENTS_PER_RELAY);
    expect(pool.closed).toContain('wss://flood');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wss://flood'));
  });

  it('gives up on a relay that never finishes, keeping what it sent', async () => {
    const { rc, pool } = client({
      'wss://slow': { events: [ev('s1')], eose: false },
    });
    const result = await rc.query({}, 50);
    expect(result.map((e) => e.id)).toEqual(['s1']);
    expect(pool.closed).toEqual(['wss://slow']);
  });

  it('returns nothing, without hanging, when there are no relays', async () => {
    const { rc } = client({});
    await expect(rc.query({})).resolves.toEqual([]);
  });
});
