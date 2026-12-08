import {
  approveAndPay,
  PayoutDeps,
  PayoutJournal,
  PayoutWallet,
  resolveHeldPayout,
  sweepJournal,
  KeyValueStore,
  PAYOUT_JOURNAL_KEY,
  type JournalEntry,
} from './payout.js';
import { NwcPayoutError, NwcWalletError, type NwcPaymentLookup } from './nwc-client.js';
import type { BountyInfo, BountyPayout, ClaimInfo } from '../bounty/bounty.types.js';
import type { BountyEventStatus } from '../api/nostr-protocol.js';

// Fake invoices: "inv:<msat>:<hash>[:<expiry>[:<hintBaseMsat>:<hintPpm>]]".
jest.mock('./bolt11.js', () => ({
  decodeInvoice: (s: string) => {
    const [, msat, hash, expiry, hintBase, hintPpm] = s.split(':');
    return {
      amountMsat: Number(msat),
      paymentHash: hash,
      timestamp: Math.floor(Date.now() / 1000),
      expirySeconds: Number(expiry || 3600),
      routeHints:
        hintBase === undefined
          ? []
          : [[{ feeBaseMsat: Number(hintBase), feeProportionalMillionths: Number(hintPpm) }]],
    };
  },
  invoiceIsLive: jest.requireActual('./bolt11.js').invoiceIsLive,
  maxRouteHintFeeMsat: jest.requireActual('./bolt11.js').maxRouteHintFeeMsat,
}));

const CLAIMANT = 'c'.repeat(64);
const WALLET = 'w'.repeat(64);

function memoryStore(): KeyValueStore {
  const data = new Map<string, unknown>();
  return {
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
}

function claimInfo(id = 'claim-1'): ClaimInfo {
  return {
    id,
    bountyId: 'b-1',
    claimantPubkey: CLAIMANT,
    claimedAt: new Date(),
    status: 'pending',
    encryptedLnurl: 'enc',
    ephemeralPubkey: 'e'.repeat(64),
    publicConsent: false,
  };
}

function bountyInfo(): BountyInfo {
  return {
    id: 'b-1',
    coordinate: `37400:${'a'.repeat(64)}:b-1`,
    eventId: 'ev-1',
    eventCreatedAt: 1000,
    createdAt: new Date(),
    creatorId: 'a'.repeat(64),
    amountSats: 21,
    testId: '/t#x',
    status: 'open',
    active: true,
    claims: [claimInfo()],
  };
}

class FakeWallet implements PayoutWallet {
  walletPubkey = WALLET;
  walletDomain = 'example.com';
  payResult: 'ok' | 'failed' | 'not-found' | 'unknown' = 'ok';
  lookupResult: NwcPaymentLookup = { state: 'unknown', reason: 'n/a' };
  payCalls: string[] = [];
  async payInvoice(bolt11: string) {
    this.payCalls.push(bolt11);
    if (this.payResult === 'failed') {
      throw new NwcPayoutError('declined', 'failed');
    }
    if (this.payResult === 'not-found') {
      const cause = new NwcWalletError('OTHER', 'Payment failed: Wallet not found: ');
      throw new NwcPayoutError(cause.message, 'failed', cause);
    }
    if (this.payResult === 'unknown') {
      throw new NwcPayoutError('timeout', 'unknown');
    }
    return { preimage: 'pre-' + bolt11.split(':')[2] };
  }
  async lookupPayment() {
    return this.lookupResult;
  }
  close() {}
}

function setup() {
  let relayState: BountyInfo = bountyInfo();
  const published: Array<{ status: BountyEventStatus; payout?: BountyPayout }> = [];
  const wallet = new FakeWallet();
  let invoiceCounter = 0;
  const journal = new PayoutJournal(memoryStore());
  const deps: PayoutDeps & { relayDown: boolean; walletConnected: boolean } = {
    journal,
    relayDown: false,
    walletConnected: true,
    openWallet: async () => (deps.walletConnected ? wallet : undefined),
    refetchBounty: async () => structuredClone(relayState),
    publishStatus: async (_b, status, payout) => {
      if (deps.relayDown) {
        throw new Error('no relay accepted');
      }
      published.push({ status, payout });
      relayState = { ...relayState, status, payout, eventCreatedAt: relayState.eventCreatedAt + 1 };
      relayState.active = status === 'open' || status === 'approving';
      return structuredClone(relayState);
    },
    publishStatusEventually: async (b, status, payout) => {
      try {
        return await deps.publishStatus(b, status, payout);
      } catch {
        return b; // queued
      }
    },
    decryptLnurl: async () => 'alice@example.com',
    fetchInvoice: async (_l, msat) => `inv:${msat}:hash-${++invoiceCounter}`,
    sleep: async () => undefined,
  };
  return {
    deps,
    wallet,
    journal,
    published,
    get relay() {
      return relayState;
    },
    set relay(v: BountyInfo) {
      relayState = v;
    },
  };
}

describe('approveAndPay', () => {
  it('locks, pays and publishes a verifiable receipt', async () => {
    const t = setup();
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result).toMatchObject({ kind: 'paid', preimage: 'pre-hash-1' });
    expect(t.published.map((p) => p.status)).toEqual(['approving', 'paid']);
    expect(t.published[0].payout).toMatchObject({
      claimantPubkey: CLAIMANT,
      paymentHash: 'hash-1',
    });
    expect(t.published[1].payout).toMatchObject({ preimage: 'pre-hash-1', paymentHash: 'hash-1' });
    expect(t.journal.get(t.relay.coordinate)?.state).toBe('paid');
  });

  it('pays nothing when the lock cannot be published', async () => {
    const t = setup();
    t.deps.relayDown = true;
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('error');
    expect(t.wallet.payCalls).toHaveLength(0);
    expect(t.journal.get(t.relay.coordinate)).toBeUndefined();
  });

  it('releases the lock when the wallet provably did not pay', async () => {
    const t = setup();
    t.wallet.payResult = 'failed';
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result).toMatchObject({ kind: 'error' });
    expect(t.relay.status).toBe('open');
    expect(t.journal.get(t.relay.coordinate)).toBeUndefined();
  });

  it('explains a wallet refusal, says nothing was sent, and keeps the claim payable', async () => {
    const t = setup();
    t.wallet.payResult = 'not-found';
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('error');
    const message = (result as { message: string }).message;
    expect(message).toContain('"Payment failed: Wallet not found"');
    expect(message).toContain('alice@example.com');
    expect(message).toContain('same service as your wallet (example.com)');
    expect(message).toContain('Nothing was sent');
    expect(t.relay.status).toBe('open');
    expect(t.journal.get(t.relay.coordinate)).toBeUndefined();
  });

  it('keeps the hold when the outcome is unknown, then settles it without paying twice', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('outcome-unknown');
    expect(t.relay.status).toBe('approving');
    expect(t.journal.get(t.relay.coordinate)?.state).toBe('approving');

    // Still unknown → stays held, no second payment.
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('in-progress');
    expect(t.wallet.payCalls).toHaveLength(1);

    // The wallet now confirms it paid → finalized, still one payment.
    t.wallet.lookupResult = { state: 'settled', preimage: 'pre-hash-1' };
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('already-approved');
    expect(t.relay.status).toBe('paid');
    expect(t.relay.payout?.preimage).toBe('pre-hash-1');
    expect(t.wallet.payCalls).toHaveLength(1);
  });

  it('retries after the wallet confirms the held attempt failed', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    t.wallet.lookupResult = { state: 'failed' };
    t.wallet.payResult = 'ok';
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('paid');
    expect(t.wallet.payCalls).toEqual(['inv:21000:hash-1', 'inv:21000:hash-2']);
  });

  it('asks the creator when a different wallet is connected now', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    t.wallet.walletPubkey = 'x'.repeat(64);
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe(
      'needs-confirmation'
    );
  });

  it('asks the creator when another device holds the payout', async () => {
    const t = setup();
    t.relay = {
      ...t.relay,
      status: 'approving',
      payout: { claimantPubkey: CLAIMANT, paymentHash: 'other-device' },
    };
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe(
      'needs-confirmation'
    );
    expect(t.wallet.payCalls).toHaveLength(0);
  });

  it('refuses a claim that changed after review', async () => {
    const t = setup();
    t.relay = { ...t.relay, claims: [claimInfo('claim-2')] };
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo('claim-1'))).kind).toBe(
      'claimant-changed'
    );
  });

  it('reports a bounty that is already paid', async () => {
    const t = setup();
    t.relay = { ...t.relay, status: 'paid' };
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('already-approved');
  });

  it('stands down when another device won the race', async () => {
    const t = setup();
    const realPublish = t.deps.publishStatus;
    t.deps.publishStatus = async (b, status, payout) => {
      const out = await realPublish(b, status, payout);
      if (status === 'approving') {
        // Another device published a newer approving version.
        t.relay = { ...t.relay, payout: { ...t.relay.payout, paymentHash: 'device-b' } };
      }
      return out;
    };
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('in-progress');
    expect(t.wallet.payCalls).toHaveLength(0);
  });
});

describe('approveAndPay under concurrency', () => {
  /** Deps whose relay and wallet calls take real (short) time, like the network. */
  function slowSetup(journal = new PayoutJournal(memoryStore())) {
    const t = setup();
    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const deps: PayoutDeps = {
      ...t.deps,
      journal,
      refetchBounty: async (b) => {
        await wait(3);
        return t.deps.refetchBounty(b);
      },
      publishStatus: async (b, s, p) => {
        await wait(15);
        return t.deps.publishStatus(b, s, p);
      },
      decryptLnurl: async () => {
        await wait(15);
        return 'alice@example.com';
      },
      sleep: wait,
      settleMs: 20,
    };
    const realPay = t.wallet.payInvoice.bind(t.wallet);
    t.wallet.payInvoice = async (bolt11: string) => {
      await wait(30);
      return realPay(bolt11);
    };
    return { ...t, deps };
  }

  it.each([0, 1, 10, 35, 60])(
    'pays once when two windows approve %i ms apart (shared journal)',
    async (gap) => {
      const a = slowSetup();
      // A second window: same relays, wallet and journal store, its own owner id.
      const b = { ...a.deps, ownerId: 'other-window' };
      const first = approveAndPay(a.deps, bountyInfo(), claimInfo());
      await new Promise((r) => setTimeout(r, gap));
      const second = approveAndPay(b, bountyInfo(), claimInfo());
      const outcomes = (await Promise.all([first, second])).map((o) => o.kind);
      expect(a.wallet.payCalls).toHaveLength(1);
      expect(outcomes).toContain('paid');
    }
  );

  it('pays once when two devices (separate journals) approve at once', async () => {
    const a = slowSetup();
    const other = { ...a.deps, journal: new PayoutJournal(memoryStore()), ownerId: 'device-b' };
    await Promise.all([
      approveAndPay(a.deps, bountyInfo(), claimInfo()),
      approveAndPay(other, bountyInfo(), claimInfo()),
    ]);
    expect(a.wallet.payCalls.length).toBeLessThanOrEqual(1);
  });

  it('does not pay when the lock cannot be confirmed afterwards', async () => {
    const t = setup();
    let reads = 0;
    const realRefetch = t.deps.refetchBounty;
    t.deps.refetchBounty = async (b) => {
      reads++;
      if (reads >= 3) {
        throw new Error('relays unreachable');
      }
      return realRefetch(b);
    };
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('error');
    expect(t.wallet.payCalls).toHaveLength(0);
    expect(t.relay.status).toBe('open');
  });

  it('refuses when the amount changed after the creator confirmed it', async () => {
    const t = setup();
    t.relay = { ...t.relay, amountSats: 50_000 };
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo(), 21);
    expect(result.kind).toBe('claimant-changed');
    expect(t.wallet.payCalls).toHaveLength(0);
  });

  it.each([0, 50_001, 1.5])(
    'refuses a bounty amount outside the payable range (%p sats)',
    async (amountSats) => {
      const t = setup();
      // Bypasses event parsing, which would normally reject these amounts.
      t.relay = { ...t.relay, amountSats };
      const result = await approveAndPay(t.deps, bountyInfo(), claimInfo(), amountSats);
      expect(result).toMatchObject({ kind: 'error', message: expect.stringMatching(/outside/) });
      expect(t.wallet.payCalls).toHaveLength(0);
      expect(t.relay.status).toBe('open');
    }
  );

  it('refuses an invoice that stays valid for more than a day', async () => {
    const t = setup();
    t.deps.fetchInvoice = async (_l, msat) => `inv:${msat}:hash-long:${2 * 24 * 3600}`;
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('error');
    expect(t.wallet.payCalls).toHaveLength(0);
  });

  it('refuses an invoice whose route hints charge more than 10 sats + 1%', async () => {
    const t = setup();
    // 21-sat bounty: the cap is 10 sats + 1% ≈ 10.2 sats. A 20-sat base fee is over it.
    t.deps.fetchInvoice = async (_l, msat) => `inv:${msat}:hash-greedy:3600:20000:0`;
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result).toMatchObject({ kind: 'error', message: expect.stringMatching(/routing fees/) });
    expect(t.wallet.payCalls).toHaveLength(0);
  });

  it('pays an invoice with ordinary route-hint fees', async () => {
    const t = setup();
    // 1 sat base + 0.1%, typical of a wallet's channel provider.
    t.deps.fetchInvoice = async (_l, msat) => `inv:${msat}:hash-lsp:3600:1000:1000`;
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('paid');
    expect(t.wallet.payCalls).toHaveLength(1);
  });
});

describe('PayoutJournal across windows', () => {
  /**
   * VS Code's globalState as windows see it: one shared backend written key by
   * key, and per-window caches that only catch up later.
   */
  function sharedBackend() {
    const backend = new Map<string, unknown>();
    const window = (): KeyValueStore => {
      const cache = new Map(backend); // a snapshot, possibly stale
      return {
        get: <T>(k: string) => cache.get(k) as T | undefined,
        update: async (k: string, v: unknown) => {
          for (const m of [cache, backend]) {
            if (v === undefined) {
              m.delete(k);
            } else {
              m.set(k, v);
            }
          }
        },
        keys: () => [...cache.keys()],
      };
    };
    return { backend, window };
  }

  const entry = (coordinate: string): JournalEntry => ({
    bountyCoordinate: coordinate,
    bountyId: coordinate,
    claimEventId: 'claim',
    claimantPubkey: CLAIMANT,
    amountSats: 21,
    bolt11: 'inv:21000:h',
    paymentHash: 'h',
    walletPubkey: WALLET,
    state: 'approving',
    startedAt: Date.now(),
  });

  it("keeps both windows' entries when each wrote from a stale copy", async () => {
    const shared = sharedBackend();
    const a = new PayoutJournal(shared.window());
    const b = new PayoutJournal(shared.window());
    expect(await a.create(entry('bounty-x'))).toBe(true);
    expect(await b.create(entry('bounty-y'))).toBe(true);

    const fresh = new PayoutJournal(shared.window());
    expect(Object.keys(fresh.all()).sort()).toEqual(['bounty-x', 'bounty-y']);
  });

  it('reads entries stored by earlier versions and moves them on the next write', async () => {
    const shared = sharedBackend();
    shared.backend.set(PAYOUT_JOURNAL_KEY, { 'bounty-old': entry('bounty-old') });
    const journal = new PayoutJournal(shared.window());
    expect(journal.get('bounty-old')).toBeDefined();

    await journal.put(entry('bounty-new'));
    expect(shared.backend.has(PAYOUT_JOURNAL_KEY)).toBe(false);
    expect(Object.keys(new PayoutJournal(shared.window()).all()).sort()).toEqual([
      'bounty-new',
      'bounty-old',
    ]);

    // Removing a migrated entry doesn't resurrect it.
    await journal.remove('bounty-old');
    expect(new PayoutJournal(shared.window()).get('bounty-old')).toBeUndefined();
  });

  it('still refuses to overwrite an entry in the same window', async () => {
    const journal = new PayoutJournal(sharedBackend().window());
    expect(await journal.create(entry('bounty-x'))).toBe(true);
    expect(await journal.create(entry('bounty-x'))).toBe(false);
  });
});

describe('maxRouteHintFeeMsat', () => {
  const { maxRouteHintFeeMsat } = jest.requireActual('./bolt11.js');
  const invoice = (routeHints: unknown) => ({ routeHints }) as never;

  it('is zero without hints', () => {
    expect(maxRouteHintFeeMsat(invoice([]), 1_000_000)).toBe(0);
  });

  it('sums hops along a route and takes the costliest route', () => {
    const cheap = [{ feeBaseMsat: 1000, feeProportionalMillionths: 0 }];
    const twoHops = [
      { feeBaseMsat: 1000, feeProportionalMillionths: 1000 },
      { feeBaseMsat: 2000, feeProportionalMillionths: 0 },
    ];
    // 1,000,000 msat: hop 1 = 1000 + 1000, hop 2 = 2000 → 4000.
    expect(maxRouteHintFeeMsat(invoice([cheap, twoHops]), 1_000_000)).toBe(4000);
  });
});

describe('held payouts', () => {
  it('hands the decision to the creator once the held invoice has expired', async () => {
    const t = setup();
    let clock = Date.now();
    t.deps.now = () => clock;
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('in-progress');
    clock += 2 * 3600 * 1000;
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result).toMatchObject({ kind: 'needs-confirmation' });
    expect((result as { detail: string }).detail).toMatch(/expired/);
    expect(t.wallet.payCalls).toHaveLength(1);
  });

  it('keeps a failed release in the journal and finishes it later', async () => {
    const t = setup();
    t.wallet.payResult = 'failed';
    const realPublish = t.deps.publishStatus;
    t.deps.publishStatus = async (b, s, p) => {
      if (s === 'open') {
        throw new Error('offline');
      }
      return realPublish(b, s, p);
    };
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(t.journal.get(t.relay.coordinate)?.state).toBe('releasing');
    expect(t.relay.status).toBe('approving');

    t.deps.publishStatus = realPublish;
    t.wallet.payResult = 'ok';
    const result = await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(result.kind).toBe('paid');
    expect(t.wallet.payCalls).toHaveLength(2);
  });

  it("leaves another window's fresh lock alone", async () => {
    const t = setup();
    await t.journal.put({
      bountyCoordinate: t.relay.coordinate,
      bountyId: 'b-1',
      claimEventId: 'claim-1',
      claimantPubkey: CLAIMANT,
      amountSats: 21,
      bolt11: 'inv:21000:h',
      paymentHash: 'h',
      walletPubkey: WALLET,
      state: 'locking',
      startedAt: Date.now(),
      owner: 'another-window',
    });
    expect((await approveAndPay(t.deps, bountyInfo(), claimInfo())).kind).toBe('in-progress');
    expect(t.wallet.payCalls).toHaveLength(0);
  });
});

describe('resolveHeldPayout', () => {
  it('records a creator-confirmed payment without a preimage', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    await resolveHeldPayout(t.deps, t.relay, 'paid');
    expect(t.relay.status).toBe('paid');
    expect(t.relay.payout).toMatchObject({
      resolution: 'creator-confirmed',
      paymentHash: 'hash-1',
    });
    expect(t.relay.payout?.preimage).toBeUndefined();
  });

  it('unlocks a payment the creator says did not happen', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    await resolveHeldPayout(t.deps, t.relay, 'not-paid');
    expect(t.relay.status).toBe('open');
    expect(t.journal.get(t.relay.coordinate)).toBeUndefined();
  });
});

describe('sweepJournal', () => {
  it('republishes a paid receipt that never reached a relay', async () => {
    const t = setup();
    const realEventually = t.deps.publishStatusEventually;
    t.deps.publishStatusEventually = async (b) => b; // receipt queued, not sent
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    expect(t.journal.get(t.relay.coordinate)?.state).toBe('paid');
    expect(t.relay.status).toBe('approving');

    t.deps.publishStatusEventually = realEventually;
    await sweepJournal(t.deps, async () => structuredClone(t.relay));
    expect(t.relay.status).toBe('paid');
    expect(t.wallet.payCalls).toHaveLength(1);
  });

  it('settles a held payout the wallet now reports as paid', async () => {
    const t = setup();
    t.wallet.payResult = 'unknown';
    await approveAndPay(t.deps, bountyInfo(), claimInfo());
    t.wallet.lookupResult = { state: 'settled', preimage: 'pre-hash-1' };
    await sweepJournal(t.deps, async () => structuredClone(t.relay));
    expect(t.relay.status).toBe('paid');
  });

  it('drops a lock that never reached a relay', async () => {
    const t = setup();
    await t.journal.put({
      bountyCoordinate: t.relay.coordinate,
      bountyId: 'b-1',
      claimEventId: 'claim-1',
      claimantPubkey: CLAIMANT,
      amountSats: 21,
      bolt11: 'inv:21000:h',
      paymentHash: 'h',
      walletPubkey: WALLET,
      state: 'locking',
      startedAt: 0,
    });
    await sweepJournal(t.deps, async () => structuredClone(t.relay));
    expect(t.journal.get(t.relay.coordinate)).toBeUndefined();
    expect(t.wallet.payCalls).toHaveLength(0);
  });
});
