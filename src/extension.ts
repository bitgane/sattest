import * as vscode from 'vscode';
import {
  addBountyCommand,
  addClaimTrailerCommand,
  approveClaimCommand,
  claimBountyCommand,
  removeBountyCommand,
} from './bounty/bounty.util.js';
import { BountyInfo } from './bounty/bounty.types.js';
import { BountyCodeLensProvider } from './bounty/bounty-code-lens.js';
import { initBountyStore, rankBounties } from './bounty/bounty-store.js';
import { buildTestItemIndex, findTestItemById } from './test/test-item.util.js';
import { activateTestController } from './test/test-controller.js';
import { connectNostr, refreshNostrHandleIfStale } from './api/nostr.api.js';
import { connectNostrCommand } from './bounty/commands/connect-nostr.js';
import { connectWalletCommand } from './bounty/commands/connect-wallet.js';
import { disconnectWalletCommand } from './bounty/commands/disconnect-wallet.js';
import { setAuthRefresher } from './api/user-signer.js';
import { getBountyRelays, getNostrUserPubkey, getNwcUri, getTrustedCreators } from './state.js';
import { beginSession, endSession } from './session.js';
import { SUPPORTED_LANGUAGE_IDS } from './test/language-configs.js';
import { getRepoIdentity } from './git/repo-identity.js';
import { toPubkeySet } from './api/nostr-protocol.js';
import { showInfo } from './util/notify.js';
import { channelSink, log, setLogSink } from './util/log.js';

/** Coalesce a burst of relay events into one reload. */
const LIVE_RELOAD_DEBOUNCE_MS = 1_000;

/**
 * Per-workspace answer to "look up bounties for this repository on Nostr
 * relays?". Until it is `allowed`, opening a repository sends nothing: a
 * relay query carries the repository's id, and the relays see this
 * machine's IP, so a repository that doesn't use Sattest shouldn't leak that.
 */
export const RELAY_CONSENT_KEY = 'sattest.relayLookup';
type RelayConsent = 'allowed' | 'declined';

/**
 * Resolve whether background relay traffic may start. Asks at most once per
 * workspace, and only in a git repository Sattest could actually use.
 */
async function relayLookupAllowed(context: vscode.ExtensionContext): Promise<boolean> {
  const stored = context.workspaceState?.get<RelayConsent>(RELAY_CONSENT_KEY);
  if (stored) {
    return stored === 'allowed';
  }
  const identity = await getRepoIdentity();
  if (!identity.ok) {
    return false;
  }
  const choice = await showInfo(
    'Look up Lightning bounties for this repository? Sattest will query public Nostr relays ' +
      "with this repository's anonymous id.",
    'Look up bounties',
    'Not for this repository'
  );
  if (choice === undefined) {
    return false; // dismissed: ask again next time
  }
  const answer: RelayConsent = choice === 'Look up bounties' ? 'allowed' : 'declined';
  await context.workspaceState?.update(RELAY_CONSENT_KEY, answer);
  return answer === 'allowed';
}

export async function activate(context: vscode.ExtensionContext) {
  // One session per activation: it owns the extension context, the test
  // controller, the bounty store and its relay pool, and every per-session
  // cache. Ending it (on deactivate or unload) disposes all of them.
  const session = beginSession(context);
  context.subscriptions.push({ dispose: endSession });

  // Diagnostics go to Output → Sattest. Owned first, so disposed last.
  const logChannel = vscode.window.createOutputChannel('Sattest', { log: true });
  setLogSink(channelSink(logChannel));
  session.own({
    dispose: () => {
      setLogSink(undefined);
      logChannel.dispose();
    },
  });

  const bounties = new Map<string, BountyInfo>();
  const onBountiesChangedEmitter = new vscode.EventEmitter<void>();
  // Dispose the shared bounty-change emitter when the extension unloads.
  context.subscriptions.push(onBountiesChangedEmitter);
  const userNostrPubkey = await getNostrUserPubkey();

  // Bounties live on Nostr relays; there is no server. The store reads and
  // writes signed events and pays approved claims from the user's own wallet.
  const store = initBountyStore(session, {
    relays: getBountyRelays,
    globalState: context.globalState,
    getNwcUri,
  });

  // Teach the signer layer how to recover a stale signer session: reopen
  // Connect-to-Nostr so the user re-pairs, then retry. Registered once here so
  // the api modules don't need to import the command/webview layer.
  setAuthRefresher(
    async () =>
      !!(await connectNostr(context, onBountiesChangedEmitter, {
        noticeMessage: 'Your Nostr signer session expired — reconnect to continue.',
      }))
  );

  // Activate Test Controller & register tests
  const testController = activateTestController(session);

  // Self-heal a handle that an older build persisted as a hex pubkey fallback.
  // Fire-and-forget: a best-effort relay read that must never delay activation.
  void refreshNostrHandleIfStale().catch((err) =>
    log.debug('[Extension] Handle refresh skipped:', err)
  );

  // Register commands
  context.subscriptions.push(
    addBountyCommand(bounties, onBountiesChangedEmitter, context),
    removeBountyCommand(bounties, onBountiesChangedEmitter, context),
    claimBountyCommand(bounties, onBountiesChangedEmitter),
    approveClaimCommand(bounties, onBountiesChangedEmitter),
    addClaimTrailerCommand(bounties),
    connectWalletCommand(context, onBountiesChangedEmitter),
    disconnectWalletCommand()
  );

  // Create and register CodeLens provider
  const codeLensProvider = new BountyCodeLensProvider(
    bounties,
    onBountiesChangedEmitter,
    userNostrPubkey,
    (pubkey) => toPubkeySet(getTrustedCreators()).has(pubkey)
  );

  const disposable = vscode.languages.registerCodeLensProvider(
    SUPPORTED_LANGUAGE_IDS.map((lang) => ({ language: lang, scheme: 'file' })),
    codeLensProvider
  );
  // Register the provider itself too, so its internal emitter + change listener
  // are disposed on unload (see BountyCodeLensProvider.dispose).
  context.subscriptions.push(disposable, codeLensProvider);

  // Registered after the code-lens provider is built: on connect, the command
  // pushes the freshly-paired pubkey into the provider so the creator-only
  // "Approve Claim" lens starts rendering on bounties they own.
  context.subscriptions.push(
    connectNostrCommand(context, onBountiesChangedEmitter, codeLensProvider)
  );

  // Force refresh for already-open editors on activation
  vscode.window.visibleTextEditors.forEach((editor) => {
    if (SUPPORTED_LANGUAGE_IDS.includes(editor.document.languageId)) {
      codeLensProvider._onDidChangeCodeLenses.fire();
    }
  });

  // Load bounties in the background, after every command and the CodeLens
  // provider are registered, so slow relays never leave commands "not found".
  // Background loads never raise a notification: failures are logged, and
  // anything the user starts reports its own errors.
  // One load at a time. A request that arrives mid-load (a relay event, a
  // focus change) runs once more afterwards, so the last state always wins and
  // two loads never interleave their writes to `bounties`.
  let loading: Promise<void> | undefined;
  let reloadRequested = false;
  const loadBounties = async (): Promise<void> => {
    if (loading) {
      reloadRequested = true;
      return loading;
    }
    loading = (async () => {
      do {
        reloadRequested = false;
        await loadOnce();
      } while (reloadRequested);
    })();
    try {
      await loading;
    } finally {
      loading = undefined;
    }
  };
  const loadOnce = async () => {
    try {
      const loaded = await store.fetchBounties({ notifyOnError: false, throwOnError: true });
      const ranked = rankBounties(loaded, await getNostrUserPubkey(), getTrustedCreators());
      // Replace, don't merge: a bounty that was cancelled or paid elsewhere
      // must disappear here too.
      bounties.clear();
      attachTestItems(ranked, bounties);
      onBountiesChangedEmitter.fire();
    } catch (err) {
      log.error('[Extension] Failed to load bounties from relays:', err);
    }
  };
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let liveSub: { close: () => void } | undefined;
  let checkTestItemsInterval: ReturnType<typeof setInterval> | undefined;
  let stopPollingTimeout: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const startRelayWork = () => {
    if (disposed) {
      return;
    }
    void loadBounties().then(() => store.housekeeping(userNostrPubkey));

    // Live updates: a relay event for this repository triggers a (debounced)
    // reload, replacing the old polling and refetch-on-editor-switch.
    void store
      .subscribe(() => {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => void loadBounties(), LIVE_RELOAD_DEBOUNCE_MS);
      })
      .then((sub) => {
        if (disposed) {
          sub?.close();
        } else {
          liveSub = sub;
        }
      })
      .catch((err) => log.warn('[Extension] Live updates unavailable:', err));

    // Test items arrive after activation; reload once they exist so the lenses
    // can attach to them.
    checkTestItemsInterval = setInterval(() => {
      if (testController.items.size > 0) {
        clearInterval(checkTestItemsInterval);
        void loadBounties();
      }
    }, 2000);

    // Stop polling after 30 seconds max
    stopPollingTimeout = setTimeout(() => {
      clearInterval(checkTestItemsInterval);
    }, 30000);

    // Catch up after the window was in the background (a laptop asleep, a
    // dropped relay connection): reload when it regains focus.
    const focusListener = vscode.window.onDidChangeWindowState?.((state) => {
      if (state.focused) {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => void loadBounties(), LIVE_RELOAD_DEBOUNCE_MS);
      }
    });
    if (focusListener) {
      context.subscriptions.push(focusListener);
    }
  };

  // Tear timers and the subscription down on unload so nothing keeps firing.
  context.subscriptions.push({
    dispose: () => {
      disposed = true;
      clearInterval(checkTestItemsInterval);
      clearTimeout(stopPollingTimeout);
      clearTimeout(reloadTimer);
      liveSub?.close();
    },
  });

  // Nothing touches a relay until this workspace has agreed to it. When the
  // answer is already stored this resolves at once, so loading starts as
  // before; a first-time prompt never blocks activation.
  const consent = relayLookupAllowed(context);
  const stored = context.workspaceState?.get<RelayConsent>(RELAY_CONSENT_KEY);
  if (stored === 'allowed') {
    startRelayWork();
  } else {
    void consent.then((ok) => ok && startRelayWork()).catch(() => undefined);
  }
}

function attachTestItems(ranked: BountyInfo[], bounties: Map<string, BountyInfo>) {
  // `ranked` puts the most trustworthy bounty first (own, then trusted
  // creators, then newest). When a test has several bounties, keep the first,
  // so a stranger's newer bounty can't displace a maintainer's.
  const seenThisBatch = new Set<string>();
  // One walk of the test tree for the whole batch — resolving each bounty
  // separately re-walked it per bounty.
  const testItemIndex = buildTestItemIndex();
  ranked.forEach((b) => {
    if (seenThisBatch.has(b.testId)) {
      return;
    }
    seenThisBatch.add(b.testId);
    const testItem = findTestItemById(b.testId, testItemIndex);
    if (testItem) {
      b.testItem = testItem;
    }
    bounties.set(b.testId, b);
  });
}

export function deactivate() {
  endSession();
}
