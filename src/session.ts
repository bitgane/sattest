import type * as vscode from 'vscode';
import type { BountyStore } from './bounty/bounty-store.js';
import { log } from './util/log.js';

/**
 * Everything Sattest holds for one activation, in one place.
 *
 * `activate` begins a session and fills it in; `deactivate` (or disposal of
 * the extension context) ends it. Ending a session disposes what it owns and
 * clears every per-session cache, so nothing from one activation (a repository
 * identity, a disposed test controller, a closed relay pool) leaks into the
 * next, and each test can start from a clean slate with `beginSession`.
 *
 * Modules still expose plain functions (`getNwcUri`, `createBounty`, …); those
 * read from the current session instead of keeping their own module-level
 * instances.
 */
export class Session {
  /** The test tree Sattest discovers into. Set by `activateTestController`. */
  testController?: vscode.TestController;
  /** Bounty reads, writes and payouts. Set by `initBountyStore`. */
  bounties?: BountyStore;
  /** Interactive re-pair routine for an expired signer session. */
  reauth?: () => Promise<boolean>;

  private readonly owned: { dispose(): unknown }[] = [];

  constructor(readonly context: vscode.ExtensionContext) {}

  /** Dispose `resource` when this session ends. */
  own<T extends { dispose(): unknown }>(resource: T): T {
    this.owned.push(resource);
    return resource;
  }

  /** @internal Called by `endSession`. */
  disposeOwned(): void {
    for (const resource of this.owned.splice(0).reverse()) {
      try {
        resource.dispose();
      } catch (err) {
        log.warn('[sattest] Failed to dispose a session resource:', err);
      }
    }
  }
}

let current: Session | undefined;
const resetHooks: (() => void)[] = [];

/** Start a new session, ending any previous one first. */
export function beginSession(context: vscode.ExtensionContext): Session {
  endSession();
  current = new Session(context);
  return current;
}

/** End the current session: dispose what it owns and clear per-session caches. Idempotent. */
export function endSession(): void {
  const ending = current;
  current = undefined;
  ending?.disposeOwned();
  for (const reset of resetHooks) {
    reset();
  }
}

/** The current session, or undefined outside an activation. */
export function currentSession(): Session | undefined {
  return current;
}

/** The current session; throws outside an activation. */
export function requireSession(): Session {
  if (!current) {
    throw new Error('Sattest is not activated');
  }
  return current;
}

/**
 * Register a module-level cache to clear when a session ends. Call at module
 * load; the hook runs on every `endSession`.
 */
export function onSessionEnd(reset: () => void): void {
  resetHooks.push(reset);
}
