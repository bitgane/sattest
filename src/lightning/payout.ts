import type { BountyInfo, BountyPayout, ClaimInfo } from '../bounty/bounty.types.js';
import type { BountyEventStatus } from '../api/nostr-protocol.js';
import {
  MAX_BOUNTY_SATS,
  MIN_BOUNTY_SATS,
  RESOLUTION_CREATOR_CONFIRMED,
} from '../api/nostr-protocol.js';
import { randomUUID } from 'crypto';
import { decodeInvoice, invoiceIsLive, maxRouteHintFeeMsat } from './bolt11.js';
import type { NwcPaymentLookup } from './nwc-client.js';
import { NwcPayoutError, NwcWalletError, describeWalletRefusal } from './nwc-client.js';
import { log } from '../util/log.js';

/**
 * The payout state machine, run on the bounty creator's machine.
 *
 * There is no database to make "pay this claim" happen at most once, so the
 * guarantee is built from three pieces:
 *
 *  1. A local write-ahead journal (VS Code globalState). The journal entry —
 *     including the exact bolt11 and its payment hash — is written BEFORE the
 *     wallet is asked to pay, so a crash, a reload or a second click always
 *     finds it and reconciles instead of paying again.
 *  2. A public `approving` status, published (and accepted by at least one
 *     relay) before paying. If it can't be published, nothing is paid. Other
 *     devices of the same creator see it and refuse to pay blind.
 *  3. The payment hash as the idempotency key. An attempt whose outcome is
 *     unknown is settled by asking the same wallet about the same hash
 *     (`lookup_invoice`) — never by minting a new invoice and paying again.
 *
 * Every dependency is injected, so the whole machine is testable without
 * relays, a signer or a wallet.
 */

export const PAYOUT_JOURNAL_KEY = 'sattest.payoutJournal';

/**
 * - `locking`: journal written, `approving` status not yet confirmed on any
 *   relay. The wallet has NOT been asked to pay.
 * - `approving`: the wallet has been (or is about to be) asked to pay.
 * - `releasing`: the wallet provably did not pay; the public `open` status
 *   that releases the claim hasn't reached a relay yet.
 * - `paid`: settled; kept for a while as a record.
 */
export type JournalState = 'locking' | 'approving' | 'releasing' | 'paid';

/**
 * Identifies this extension host. Every VS Code window runs its own, and they
 * share one globalState, so a journal entry records which one wrote it.
 */
export const PROCESS_OWNER_ID = randomUUID();

/**
 * How long a `locking` entry written by another window is presumed alive. Its
 * owner may be about to publish `approving` and pay, so dropping the entry
 * early would let this window start a second payment for the same bounty.
 */
export const LOCK_LEASE_MS = 5 * 60_000;

/** Invoices valid for longer than this are refused: a held payout must be able to expire. */
export const MAX_INVOICE_EXPIRY_SECONDS = 24 * 60 * 60;

/**
 * The most an invoice's route hints may add in fees: 10 sats plus 1% of the
 * payout. Real wallets' channel providers charge well under this; a claimant
 * who writes larger hint fees is trying to make the creator pay extra.
 */
export function maxHintFeeMsat(amountMsat: number): number {
  return 10_000 + Math.floor(amountMsat / 100);
}

export interface JournalEntry {
  bountyCoordinate: string;
  bountyId: string;
  claimEventId: string;
  claimantPubkey: string;
  amountSats: number;
  bolt11: string;
  paymentHash: string;
  walletPubkey: string;
  state: JournalState;
  startedAt: number;
  preimage?: string;
  /** Extension host that wrote the entry (see PROCESS_OWNER_ID). */
  owner?: string;
  /** Unix seconds after which the invoice can no longer be paid. */
  invoiceExpiresAt?: number;
}

/** Persistent key-value store — VS Code's `globalState` satisfies it. */
export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  /** Setting `undefined` removes the key. */
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
  keys(): readonly string[];
}

/**
 * A collection kept as one key per item (`<prefix>/<id>`).
 *
 * VS Code's globalState is shared by every window, but each window works on
 * its own cached copy. Rewriting one object holding every item let a window
 * with a stale copy drop another window's item; with a key per item, windows
 * writing different items never touch the same key.
 *
 * Items stored by earlier versions under the bare `prefix` as one object or
 * array are still read, and moved to their own keys on the first write.
 */
export class KeyedCollection<T> {
  constructor(
    private readonly store: KeyValueStore,
    private readonly prefix: string,
    private readonly idOf: (item: T) => string
  ) {}

  private keyFor(id: string): string {
    return `${this.prefix}/${id}`;
  }

  private legacy(): T[] {
    const old = this.store.get<Record<string, T> | T[]>(this.prefix);
    if (!old) {
      return [];
    }
    return Array.isArray(old) ? old : Object.values(old);
  }

  all(): T[] {
    const items = new Map<string, T>();
    for (const item of this.legacy()) {
      items.set(this.idOf(item), item);
    }
    for (const key of this.store.keys()) {
      if (key.startsWith(`${this.prefix}/`)) {
        const item = this.store.get<T>(key);
        if (item !== undefined) {
          items.set(key.slice(this.prefix.length + 1), item);
        }
      }
    }
    return [...items.values()];
  }

  get(id: string): T | undefined {
    return this.store.get<T>(this.keyFor(id)) ?? this.legacy().find((i) => this.idOf(i) === id);
  }

  /**
   * The item's own key is written before anything is awaited (globalState
   * updates its in-memory copy synchronously), so a check-then-put with no
   * await between them stays atomic within this window.
   */
  async put(item: T): Promise<void> {
    const write = this.store.update(this.keyFor(this.idOf(item)), item);
    await this.migrate();
    await write;
  }

  async remove(id: string): Promise<void> {
    // Migrate first: removing before would let the legacy copy bring it back.
    await this.migrate();
    await this.store.update(this.keyFor(id), undefined);
  }

  private async migrate(): Promise<void> {
    const old = this.legacy();
    if (old.length === 0) {
      return;
    }
    for (const item of old) {
      const key = this.keyFor(this.idOf(item));
      if (this.store.get(key) === undefined) {
        await this.store.update(key, item);
      }
    }
    await this.store.update(this.prefix, undefined);
  }
}

export class PayoutJournal {
  private readonly entries: KeyedCollection<JournalEntry>;

  constructor(store: KeyValueStore) {
    // Keyed by bounty, so two windows paying different bounties never write
    // the same key.
    this.entries = new KeyedCollection(store, PAYOUT_JOURNAL_KEY, (e) => e.bountyCoordinate);
  }

  all(): Record<string, JournalEntry> {
    return Object.fromEntries(this.entries.all().map((e) => [e.bountyCoordinate, e]));
  }

  get(bountyCoordinate: string): JournalEntry | undefined {
    return this.entries.get(bountyCoordinate);
  }

  /**
   * Write `entry` only if nothing is recorded for its bounty yet. The check and
   * the in-memory write happen without an await in between, so two callers in
   * this extension host can't both succeed.
   */
  async create(entry: JournalEntry): Promise<boolean> {
    if (this.entries.get(entry.bountyCoordinate)) {
      return false;
    }
    await this.entries.put(entry);
    return true;
  }

  async put(entry: JournalEntry): Promise<void> {
    await this.entries.put(entry);
  }

  async remove(bountyCoordinate: string): Promise<void> {
    await this.entries.remove(bountyCoordinate);
  }
}

/** The wallet operations a payout needs (an `NwcClient`, or a fake). */
export interface PayoutWallet {
  readonly walletPubkey: string;
  /** The wallet service's domain, used only to explain refusals. */
  readonly walletDomain?: string;
  payInvoice(bolt11: string, expectedAmountSats: number): Promise<{ preimage: string }>;
  lookupPayment(ref: { paymentHash?: string; bolt11?: string }): Promise<NwcPaymentLookup>;
  close(): void;
}

export interface PayoutDeps {
  journal: PayoutJournal;
  /** The creator's connected wallet, or undefined when none is connected. */
  openWallet(): Promise<PayoutWallet | undefined>;
  /** Fresh copy of the bounty from relays; undefined when it can't be found. */
  refetchBounty(bounty: BountyInfo): Promise<BountyInfo | undefined>;
  /**
   * Publish a new version of the bounty. Must reject unless at least one
   * relay accepted it. Returns the updated bounty.
   */
  publishStatus(
    bounty: BountyInfo,
    status: BountyEventStatus,
    payout?: BountyPayout
  ): Promise<BountyInfo>;
  /** Like publishStatus, but a failure queues a retry instead of throwing. */
  publishStatusEventually(
    bounty: BountyInfo,
    status: BountyEventStatus,
    payout?: BountyPayout
  ): Promise<BountyInfo>;
  /** Decrypt the claim's payout address (the creator's signer). */
  decryptLnurl(claim: ClaimInfo): Promise<string>;
  /** LNURL → bolt11 for exactly `amountMsat`, amount cross-checked. */
  fetchInvoice(lnurl: string, amountMsat: number, comment: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  /** How long to wait for a competing device's `approving` to show up. */
  settleMs?: number;
  now?: () => number;
  /** This extension host's id; defaults to PROCESS_OWNER_ID. */
  ownerId?: string;
}

export type ApproveOutcome =
  | { kind: 'paid'; bounty: BountyInfo; preimage: string }
  | { kind: 'already-approved' }
  | { kind: 'in-progress'; detail: string }
  | { kind: 'outcome-unknown' }
  | { kind: 'needs-confirmation'; detail: string }
  | { kind: 'claimant-changed'; detail: string }
  | { kind: 'error'; message: string };

const SETTLE_MS = 2_000;

function nowMs(deps: PayoutDeps): number {
  return deps.now?.() ?? Date.now();
}

function ownerOf(deps: PayoutDeps): string {
  return deps.ownerId ?? PROCESS_OWNER_ID;
}

/** A `locking` entry another window may still be acting on. */
function isLiveForeignLock(deps: PayoutDeps, entry: JournalEntry): boolean {
  return (
    entry.state === 'locking' &&
    entry.owner !== undefined &&
    entry.owner !== ownerOf(deps) &&
    nowMs(deps) - entry.startedAt < LOCK_LEASE_MS
  );
}

/** True once the held invoice can no longer be paid by anyone. */
function invoiceHasExpired(deps: PayoutDeps, entry: JournalEntry): boolean {
  return entry.invoiceExpiresAt !== undefined && nowMs(deps) / 1000 > entry.invoiceExpiresAt;
}

function payoutFrom(entry: JournalEntry, extra: Partial<BountyPayout> = {}): BountyPayout {
  return {
    claimEventId: entry.claimEventId,
    claimantPubkey: entry.claimantPubkey,
    paymentHash: entry.paymentHash,
    ...extra,
  };
}

/**
 * Settle a journal entry whose payment may or may not have happened, by asking
 * the wallet that made the attempt.
 */
async function reconcile(
  deps: PayoutDeps,
  bounty: BountyInfo,
  entry: JournalEntry
): Promise<'settled' | 'released' | ApproveOutcome> {
  if (entry.state === 'paid') {
    // Paid locally, but the receipt never made it to a relay. Publish it now.
    await finalizePaid(deps, bounty, entry, entry.preimage ?? 'unknown-preimage');
    return 'settled';
  }
  if (entry.state === 'releasing') {
    // The wallet provably didn't pay; finish publishing the release.
    return (await release(deps, bounty, entry)) ? 'released' : releasePending();
  }
  if (entry.state === 'locking') {
    if (isLiveForeignLock(deps, entry)) {
      return {
        kind: 'in-progress',
        detail: 'Another VS Code window is starting a payout for this bounty right now.',
      };
    }
    // The `approving` status was never confirmed, so the wallet was never
    // asked to pay. Nothing to reconcile — just drop the stale lock.
    await deps.journal.remove(entry.bountyCoordinate);
    return 'released';
  }
  const wallet = await deps.openWallet();
  if (!wallet) {
    return {
      kind: 'in-progress',
      detail: 'Reconnect your Lightning wallet so Sattest can confirm the previous payout.',
    };
  }
  try {
    // Only the wallet that made the attempt can say what happened to it. A
    // different wallet has never seen this payment hash: its "not found" — or
    // even "failed" — is not evidence, and trusting it could pay twice.
    if (wallet.walletPubkey !== entry.walletPubkey) {
      return {
        kind: 'needs-confirmation',
        detail:
          'The wallet now connected is not the one this payout was sent from, so Sattest ' +
          'cannot confirm what happened to it.',
      };
    }
    const lookup = await wallet.lookupPayment({
      paymentHash: entry.paymentHash,
      bolt11: entry.bolt11,
    });
    if (lookup.state === 'settled') {
      await finalizePaid(deps, bounty, entry, lookup.preimage);
      return 'settled';
    }
    if (lookup.state === 'failed') {
      return (await release(deps, bounty, entry)) ? 'released' : releasePending();
    }
    if (lookup.state !== 'pending' && invoiceHasExpired(deps, entry)) {
      // The invoice can't be paid any more, and the wallet can't say whether
      // it was. Waiting longer changes nothing, so hand the call to the
      // creator rather than holding the claim forever.
      return {
        kind: 'needs-confirmation',
        detail:
          "Your wallet can't report on this payment, and its invoice has expired, so it " +
          'can no longer be paid.',
      };
    }
    return {
      kind: 'in-progress',
      detail:
        lookup.state === 'pending'
          ? 'The Lightning payment is still settling.'
          : 'Sattest could not confirm the previous payout with your wallet yet.',
    };
  } finally {
    wallet.close();
  }
}

async function finalizePaid(
  deps: PayoutDeps,
  bounty: BountyInfo,
  entry: JournalEntry,
  preimage: string,
  resolution?: string
): Promise<BountyInfo> {
  const paidAt = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  // Journal first: money has moved, so the local record must say so even if
  // publishing the receipt has to be retried later.
  await deps.journal.put({ ...entry, state: 'paid', preimage });
  return deps.publishStatusEventually(
    bounty,
    'paid',
    payoutFrom(entry, {
      preimage: preimage === 'unknown-preimage' ? undefined : preimage,
      paidAt,
      resolution,
    })
  );
}

function releasePending(): ApproveOutcome {
  return {
    kind: 'in-progress',
    detail:
      'The last payout attempt was not sent, but releasing the claim could not be published ' +
      'to any relay yet. Try again when you are back online.',
  };
}

/**
 * Release a claim whose payment provably didn't happen. The journal moves to
 * `releasing` first and is only removed once `open` reached a relay, so a
 * failed publish is retried instead of leaving a public `approving` status
 * this machine no longer has a record of. Returns whether it completed.
 */
async function release(
  deps: PayoutDeps,
  bounty: BountyInfo,
  entry: JournalEntry
): Promise<boolean> {
  if (bounty.status !== 'approving') {
    await deps.journal.remove(entry.bountyCoordinate);
    return true;
  }
  await deps.journal.put({ ...entry, state: 'releasing' });
  try {
    await deps.publishStatus(bounty, 'open');
  } catch {
    return false;
  }
  await deps.journal.remove(entry.bountyCoordinate);
  return true;
}

/**
 * Approve `claim` on `bounty` and pay it from the creator's wallet.
 * `claim` must be the exact claim the creator reviewed.
 */
export async function approveAndPay(
  deps: PayoutDeps,
  bounty: BountyInfo,
  claim: ClaimInfo,
  /** The amount the creator confirmed. Paying anything else is refused. */
  expectedAmountSats: number = bounty.amountSats
): Promise<ApproveOutcome> {
  // 1. Work from the network's current view, not a cached listing.
  let fresh: BountyInfo | undefined;
  try {
    fresh = await deps.refetchBounty(bounty);
  } catch (err) {
    return { kind: 'error', message: `Couldn't reach any relay: ${String(err)}` };
  }
  if (!fresh) {
    return { kind: 'error', message: 'This bounty could not be found on any relay.' };
  }
  if (fresh.status === 'paid') {
    return { kind: 'already-approved' };
  }
  if (fresh.status === 'cancelled') {
    return { kind: 'error', message: 'This bounty was removed and can no longer be paid out.' };
  }

  // 2. Settle any earlier attempt before doing anything new.
  const entry = deps.journal.get(fresh.coordinate);
  if (fresh.status === 'approving' || entry) {
    if (
      !entry ||
      (fresh.status === 'approving' && fresh.payout?.paymentHash !== entry.paymentHash)
    ) {
      // Another device started this payout; this machine has no record of the
      // attempt, so it can't ask any wallet about it.
      return {
        kind: 'needs-confirmation',
        detail:
          'A payout for this bounty was started on another device, so Sattest on this ' +
          'machine cannot confirm what happened to it.',
      };
    }
    const result = await reconcile(deps, fresh, entry);
    if (result === 'settled') {
      return { kind: 'already-approved' };
    }
    if (result !== 'released') {
      return result;
    }
    // Work from what the relays now say, not from an assumed `open`.
    fresh = await deps.refetchBounty(fresh).catch(() => undefined);
    if (!fresh || fresh.status !== 'open') {
      return {
        kind: 'in-progress',
        detail: 'The earlier payout attempt was released. Approve again in a moment.',
      };
    }
  }

  if (fresh.amountSats !== expectedAmountSats) {
    return {
      kind: 'claimant-changed',
      detail:
        `This bounty's amount changed to ${fresh.amountSats} sats after you reviewed it. ` +
        'Review it again before paying.',
    };
  }
  // Parsing already enforces this range; checked again here because this is
  // the last stop before money moves, whatever built the BountyInfo.
  if (
    !Number.isInteger(fresh.amountSats) ||
    fresh.amountSats < MIN_BOUNTY_SATS ||
    fresh.amountSats > MAX_BOUNTY_SATS
  ) {
    return {
      kind: 'error',
      message: `This bounty's amount is outside the ${MIN_BOUNTY_SATS}–${MAX_BOUNTY_SATS} sats Sattest pays, so nothing was paid.`,
    };
  }

  // 3. The claim must be exactly the one the creator reviewed. A newer version
  //    (say, a changed payout address) means they have to look again.
  const current = fresh.claims.find((c) => c.claimantPubkey === claim.claimantPubkey);
  if (!current || current.id !== claim.id) {
    return {
      kind: 'claimant-changed',
      detail: 'This claim changed after you reviewed it. Review the claims again before paying.',
    };
  }

  const wallet = await deps.openWallet();
  if (!wallet) {
    return { kind: 'error', message: 'Connect your Lightning wallet (NWC) to pay this bounty.' };
  }
  try {
    // 4. Resolve everything that can fail before taking the lock.
    let bolt11: string;
    let paymentHash: string;
    let lnurl: string;
    let invoiceExpiresAt: number;
    try {
      lnurl = await deps.decryptLnurl(current);
      bolt11 = await deps.fetchInvoice(lnurl, fresh.amountSats * 1000, `bounty:${fresh.id}`);
      const invoice = decodeInvoice(bolt11);
      if (invoice.expirySeconds > MAX_INVOICE_EXPIRY_SECONDS) {
        throw new Error('the invoice stays valid for more than a day, which Sattest refuses');
      }
      if (!invoiceIsLive(invoice, nowMs(deps) / 1000)) {
        throw new Error('the invoice has already expired');
      }
      const amountMsat = fresh.amountSats * 1000;
      if (maxRouteHintFeeMsat(invoice, amountMsat) > maxHintFeeMsat(amountMsat)) {
        throw new Error(
          'the invoice asks for routing fees above 10 sats + 1% of the bounty, which Sattest refuses'
        );
      }
      paymentHash = invoice.paymentHash;
      invoiceExpiresAt = invoice.timestamp + invoice.expirySeconds;
    } catch (err) {
      return {
        kind: 'error',
        message: `Couldn't get an invoice from the claimant's Lightning address: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    const newEntry: JournalEntry = {
      bountyCoordinate: fresh.coordinate,
      bountyId: fresh.id,
      claimEventId: current.id,
      claimantPubkey: current.claimantPubkey,
      amountSats: fresh.amountSats,
      bolt11,
      paymentHash,
      walletPubkey: wallet.walletPubkey,
      state: 'locking',
      startedAt: nowMs(deps),
      owner: ownerOf(deps),
      invoiceExpiresAt,
    };

    // 5. Take the lock: journal first, then the public `approving` status. If
    //    no relay accepts it, nothing is paid. Never overwrite an entry: one
    //    that appeared while the invoice was fetched belongs to a concurrent
    //    attempt (another window), which must be left alone.
    if (!(await deps.journal.create(newEntry))) {
      return {
        kind: 'in-progress',
        detail: 'Another payout for this bounty started while this one was being prepared.',
      };
    }
    // The bounty must still be exactly the open version this approval started
    // from. A newer version (another device's `approving`, or a `paid` it
    // published) would otherwise be overwritten by ours.
    const latest = await deps.refetchBounty(fresh).catch(() => undefined);
    if (
      !latest ||
      latest.status !== 'open' ||
      latest.eventId !== fresh.eventId ||
      latest.eventCreatedAt !== fresh.eventCreatedAt
    ) {
      await deps.journal.remove(newEntry.bountyCoordinate);
      return latest?.status === 'paid'
        ? { kind: 'already-approved' }
        : {
            kind: 'in-progress',
            detail: 'This bounty changed while the payout was being prepared. Nothing was paid.',
          };
    }
    let locked: BountyInfo;
    try {
      locked = await deps.publishStatus(fresh, 'approving', payoutFrom(newEntry));
    } catch (err) {
      await deps.journal.remove(newEntry.bountyCoordinate);
      return {
        kind: 'error',
        message:
          "Couldn't record the payout on any Nostr relay, so nothing was paid. " +
          `Check your connection and try again. (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    await deps.journal.put({ ...newEntry, state: 'approving' });

    // 6. Another device of this creator may have raced us. The newest version
    //    wins. Pay only when the relays positively show OUR `approving` as the
    //    newest version; anything else — another device's lock, a failed
    //    re-read — stands down before any money moves.
    await deps.sleep(deps.settleMs ?? SETTLE_MS);
    const raced = await deps.refetchBounty(locked).catch(() => undefined);
    const ours = raced?.status === 'approving' && raced.payout?.paymentHash === paymentHash;
    if (!ours) {
      const approvingEntry: JournalEntry = { ...newEntry, state: 'approving' };
      if (raced?.status === 'approving') {
        // Another device's newer lock: it owns the payout now.
        await deps.journal.remove(newEntry.bountyCoordinate);
        return {
          kind: 'in-progress',
          detail: 'Another device started paying this bounty at the same moment.',
        };
      }
      if (raced?.status === 'paid') {
        await deps.journal.remove(newEntry.bountyCoordinate);
        return { kind: 'already-approved' };
      }
      // Couldn't confirm the lock. Nothing was paid, so release it.
      const released = await release(deps, locked, approvingEntry);
      return released
        ? {
            kind: 'error',
            message:
              "Couldn't confirm the payout lock on the Nostr relays, so nothing was paid. " +
              'Try again in a moment.',
          }
        : releasePending();
    }

    // 7. Pay.
    let preimage: string;
    try {
      ({ preimage } = await wallet.payInvoice(bolt11, fresh.amountSats));
    } catch (err) {
      if (err instanceof NwcPayoutError && err.outcome === 'failed') {
        // Even if publishing the release fails here, the journal keeps it in
        // `releasing` and the next approve finishes it.
        await release(deps, locked, { ...newEntry, state: 'approving' });
        const reason =
          err.cause instanceof NwcWalletError
            ? describeWalletRefusal(err.cause.code, err.cause.walletMessage, {
                claimantAddress: lnurl,
                walletDomain: wallet.walletDomain,
              })
            : err.message;
        return {
          kind: 'error',
          message:
            `Payout failed: ${reason} Nothing was sent — the claim is still open, so you can ` +
            'approve it again once this is fixed.',
        };
      }
      // Unknown: the wallet may have paid. Keep the lock; the next approve (or
      // the activation sweep) asks the wallet what happened.
      return { kind: 'outcome-unknown' };
    }

    const paid = await finalizePaid(deps, locked, { ...newEntry, state: 'approving' }, preimage);
    return { kind: 'paid', bounty: paid, preimage };
  } finally {
    wallet.close();
  }
}

/**
 * The creator's own verdict on a payout no wallet can report on (the attempt
 * was made from a wallet that is no longer connected, or another device).
 */
export async function resolveHeldPayout(
  deps: PayoutDeps,
  bounty: BountyInfo,
  outcome: 'paid' | 'not-paid'
): Promise<boolean> {
  const fresh = (await deps.refetchBounty(bounty).catch(() => undefined)) ?? bounty;
  const entry = deps.journal.get(fresh.coordinate);
  if (outcome === 'paid') {
    const record: JournalEntry =
      entry ??
      ({
        bountyCoordinate: fresh.coordinate,
        bountyId: fresh.id,
        claimEventId: fresh.payout?.claimEventId ?? '',
        claimantPubkey: fresh.payout?.claimantPubkey ?? '',
        amountSats: fresh.amountSats,
        bolt11: '',
        paymentHash: fresh.payout?.paymentHash ?? '',
        walletPubkey: '',
        state: 'approving',
        startedAt: Date.now(),
      } satisfies JournalEntry);
    // No preimage: this is the creator's word, recorded as such.
    await deps.journal.put({ ...record, state: 'paid' });
    await deps.publishStatus(fresh, 'paid', {
      ...payoutFrom(record),
      paidAt: Math.floor((deps.now?.() ?? Date.now()) / 1000),
      resolution: RESOLUTION_CREATOR_CONFIRMED,
    });
    return true;
  }
  await deps.journal.remove(fresh.coordinate);
  await deps.publishStatus(fresh, 'open');
  return true;
}

/** How long a finished payout stays in the journal as a local record. */
const PAID_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Activation sweep: drop stale `locking` entries (nothing was paid), try to
 * settle held `approving` ones, and prune old records. Never throws.
 */
export async function sweepJournal(
  deps: PayoutDeps,
  findBounty: (coordinate: string) => Promise<BountyInfo | undefined>
): Promise<void> {
  const now = nowMs(deps);
  for (const entry of Object.values(deps.journal.all())) {
    try {
      if (entry.state === 'paid' && now - entry.startedAt > PAID_RETENTION_MS) {
        await deps.journal.remove(entry.bountyCoordinate);
        continue;
      }
      const bounty = await findBounty(entry.bountyCoordinate);
      if (!bounty) {
        continue;
      }
      if (entry.state === 'paid') {
        // Money moved; make sure the receipt reached the relays too.
        if (bounty.status !== 'paid') {
          await finalizePaid(deps, bounty, entry, entry.preimage ?? 'unknown-preimage');
        }
        continue;
      }
      await reconcile(deps, bounty, entry);
    } catch (err) {
      log.warn('[payout] sweep skipped an entry:', err);
    }
  }
}
