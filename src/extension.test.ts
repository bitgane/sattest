import * as vscode from 'vscode';
import { activate, deactivate } from './extension.js';
import { currentSession } from './session.js';
import { connectNostr } from './api/nostr.api.js';
import { activateTestController } from './test/test-controller.js';
import { findTestItemById } from './test/test-item.util.js';

// The relay-backed store activate() builds. Created inside the mock factory
// (jest hoists it above every import) and read back through the module.
const mockStore = () => require('./bounty/bounty-store').__mockStore;

jest.mock('./bounty/bounty-store', () => {
  const __mockStore = {
    fetchBounties: jest.fn().mockResolvedValue([]),
    subscribe: jest.fn().mockResolvedValue({ close: jest.fn() }),
    housekeeping: jest.fn().mockResolvedValue(undefined),
  };
  return {
    __mockStore,
    initBountyStore: jest.fn(() => __mockStore),
    // Identity: these tests feed bounties already in the order they expect.
    rankBounties: jest.fn((list: unknown[]) => list),
  };
});

jest.mock('./git/repo-identity', () => ({
  getRepoIdentity: jest.fn().mockResolvedValue({ ok: false, reason: 'not-git' }),
}));

jest.mock('./api/nostr.api', () => ({
  connectNostr: jest.fn().mockResolvedValue(undefined),
  // Fire-and-forget self-heal kicked off during activate().
  refreshNostrHandleIfStale: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./api/nwc.api', () => ({
  setNwcUri: jest.fn().mockResolvedValue('ok'),
  clearNwcUri: jest.fn().mockResolvedValue(true),
  getNwcStatus: jest.fn().mockResolvedValue({ configured: false }),
}));

jest.mock('./api/user-signer', () => ({
  setAuthRefresher: jest.fn(),
}));

jest.mock('./state', () => ({
  getNostrUserPubkey: jest.fn().mockResolvedValue(undefined),
  getBountyRelays: jest.fn().mockReturnValue(['wss://relay.test']),
  getNwcUri: jest.fn().mockResolvedValue(undefined),
  getTrustedCreators: jest.fn().mockReturnValue([]),
}));

// The controller activateTestController() hands back, read the same way.
const mockController = () => require('./test/test-controller').__mockController;

jest.mock('./test/test-controller', () => {
  const items = new Map();
  const __mockController = {
    items: {
      _items: items,
      get size() {
        return items.size;
      },
      forEach: jest.fn(),
      replace: jest.fn(),
      add: jest.fn(),
    },
  };
  return {
    __mockController,
    activateTestController: jest.fn(() => __mockController),
  };
});

jest.mock('./test/test-item.util', () => ({
  buildTestItemIndex: jest.fn(() => new Map()),
  findTestItemById: jest.fn().mockReturnValue({
    id: 'test-1',
    label: 'test',
    children: [],
  }),
  workspaceRoot: jest.fn().mockReturnValue('/mock/workspace'),
}));

/** Every context handed out below, so each test's activation can be torn down after it. */
const createdContexts: vscode.ExtensionContext[] = [];

afterEach(() => {
  // Dispose what activate() registered, as VS Code does on deactivation. Its
  // startup poll (a 2s interval, stopped after 30s) would otherwise outlive the
  // test and hold Jest open for half a minute.
  for (const context of createdContexts.splice(0)) {
    for (const subscription of context.subscriptions) {
      (subscription as vscode.Disposable | undefined)?.dispose?.();
    }
  }
});

function createMockContext(): vscode.ExtensionContext {
  const context = {
    globalState: {
      get: jest.fn().mockReturnValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      keys: jest.fn().mockReturnValue([]),
      setKeysForSync: jest.fn(),
    },
    // Relay lookups are already allowed for this workspace; the consent
    // prompt has its own tests below.
    workspaceState: {
      get: jest.fn((key: string) => (key === 'sattest.relayLookup' ? 'allowed' : undefined)),
      update: jest.fn().mockResolvedValue(undefined),
      keys: jest.fn().mockReturnValue([]),
    },
    secrets: {
      get: jest.fn().mockResolvedValue(undefined),
      store: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    },
    subscriptions: [],
    extensionPath: '',
    asAbsolutePath: jest.fn((path: string) => path),
    storagePath: '',
    globalStoragePath: '',
    logPath: '',
  } as unknown as vscode.ExtensionContext;
  createdContexts.push(context);
  return context;
}

/**
 * Bounties load in the background after activate() resolves — let that load
 * (and anything else queued during activation) run to completion.
 */
const backgroundWork = () => new Promise((resolve) => setImmediate(resolve));

describe('relay lookup consent', () => {
  const { getRepoIdentity } = require('./git/repo-identity');

  function contextWithConsent(value: string | undefined) {
    const context = createMockContext();
    const stored = new Map<string, unknown>(value ? [['sattest.relayLookup', value]] : []);
    (context as unknown as { workspaceState: unknown }).workspaceState = {
      get: jest.fn((k: string) => stored.get(k)),
      update: jest.fn(async (k: string, v: unknown) => void stored.set(k, v)),
      keys: jest.fn(() => [...stored.keys()]),
    };
    return { context, stored };
  }

  beforeEach(() => {
    mockStore().fetchBounties.mockClear();
    mockStore().subscribe.mockClear();
    (vscode.window.showInformationMessage as jest.Mock).mockReset();
  });

  it('sends nothing, and asks nothing, outside a usable git repository', async () => {
    getRepoIdentity.mockResolvedValueOnce({ ok: false, reason: 'not-git' });
    const { context } = contextWithConsent(undefined);
    await activate(context);
    await backgroundWork();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(mockStore().fetchBounties).not.toHaveBeenCalled();
    expect(mockStore().subscribe).not.toHaveBeenCalled();
  });

  it('asks once, and remembers a "no" without contacting any relay', async () => {
    getRepoIdentity.mockResolvedValueOnce({ ok: true, repoId: 'r', rootSha: 'x' });
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValueOnce(
      'Not for this repository'
    );
    const { context, stored } = contextWithConsent(undefined);
    await activate(context);
    await backgroundWork();
    await backgroundWork();
    expect(stored.get('sattest.relayLookup')).toBe('declined');
    expect(mockStore().fetchBounties).not.toHaveBeenCalled();
    expect(mockStore().subscribe).not.toHaveBeenCalled();
  });

  it('starts loading once the user agrees', async () => {
    getRepoIdentity.mockResolvedValueOnce({ ok: true, repoId: 'r', rootSha: 'x' });
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValueOnce('Look up bounties');
    const { context, stored } = contextWithConsent(undefined);
    await activate(context);
    await backgroundWork();
    await backgroundWork();
    expect(stored.get('sattest.relayLookup')).toBe('allowed');
    expect(mockStore().fetchBounties).toHaveBeenCalled();
  });

  it('does not ask again after a "no"', async () => {
    const { context } = contextWithConsent('declined');
    await activate(context);
    await backgroundWork();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(mockStore().fetchBounties).not.toHaveBeenCalled();
  });
});

describe('extension', () => {
  describe('activate', () => {
    it('begins a session for the context', async () => {
      const context = createMockContext();
      await activate(context);
      expect(currentSession()?.context).toBe(context);
    });

    it('activates the test controller in that session', async () => {
      const context = createMockContext();
      await activate(context);
      expect(activateTestController).toHaveBeenCalledWith(currentSession());
    });

    it('fetches bounties on startup, as background work', async () => {
      const context = createMockContext();
      await activate(context);
      await backgroundWork();
      expect(mockStore().fetchBounties).toHaveBeenCalledWith(
        // A failed background load is logged, never a notification.
        expect.objectContaining({ notifyOnError: false })
      );
    });

    it('registers commands and CodeLens without waiting for the first bounty fetch', async () => {
      // A relay query that never answers. Activation used to await this fetch
      // before registering anything, so commands reported "not found".
      mockStore().fetchBounties.mockReturnValueOnce(new Promise(() => {}));
      const registered: string[] = [];
      (vscode.commands.registerCommand as jest.Mock).mockImplementation((id: string) => {
        registered.push(id);
        return { dispose: jest.fn() };
      });

      await activate(createMockContext());

      expect(registered).toEqual(
        expect.arrayContaining([
          'sattest.addBounty',
          'sattest.claimBounty',
          'sattest.approveClaim',
          'sattest.removeBounty',
          'sattest.connectNostr',
        ])
      );
      expect(vscode.languages.registerCodeLensProvider).toHaveBeenCalled();
    });

    it('reloads (debounced) when a live relay event arrives', async () => {
      await activate(createMockContext());
      await backgroundWork();
      const onEvent = mockStore().subscribe.mock.calls.at(-1)![0] as () => void;
      mockStore().fetchBounties.mockClear();

      // A burst of events costs one reload.
      onEvent();
      onEvent();
      onEvent();
      await new Promise((r) => setTimeout(r, 1_100));
      expect(mockStore().fetchBounties).toHaveBeenCalledTimes(1);
    });

    it('runs relay housekeeping after the first load', async () => {
      await activate(createMockContext());
      await backgroundWork();
      await backgroundWork();
      expect(mockStore().housekeeping).toHaveBeenCalled();
    });

    it('keeps the first-ranked bounty when several target one test', async () => {
      let addBountyHandler: Function | undefined;
      (vscode.commands.registerCommand as jest.Mock).mockImplementation(
        (id: string, handler: Function) => {
          if (id === 'sattest.addBounty') {
            addBountyHandler = handler;
          }
          return { dispose: jest.fn() };
        }
      );
      // The store ranks bounties (own, trusted, newest). attachTestItems must
      // be first-wins — last-write-wins used to leave the stale 999-sat bounty
      // in the map, so lenses/claim/approve acted on old data.
      mockStore().fetchBounties.mockResolvedValueOnce([
        { testId: '/t1', amountSats: 2000, active: true },
        { testId: '/t1', amountSats: 999, active: true },
      ]);

      await activate(createMockContext());
      await backgroundWork();
      expect(addBountyHandler).toBeDefined();

      // The duplicate-bounty guard reads the map attachTestItems filled — it
      // should report the newest (2000 sats) bounty.
      await addBountyHandler!({ id: '/t1', label: 't1' });
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('2000')
      );
    });

    it('registers connectNostr command that calls connectNostr', async () => {
      const context = createMockContext();
      let connectHandler: Function | undefined;

      (vscode.commands.registerCommand as jest.Mock).mockImplementation(
        (id: string, handler: Function) => {
          if (id === 'sattest.connectNostr') {
            connectHandler = handler;
          }
          return { dispose: jest.fn() };
        }
      );

      await activate(context);

      expect(connectHandler).toBeDefined();
      await connectHandler!();
      expect(connectNostr).toHaveBeenCalledWith(context, expect.anything());
    });

    it('registers an auth refresher that reconnects a stale signer session', async () => {
      const { setAuthRefresher } = require('./api/user-signer');
      (setAuthRefresher as jest.Mock).mockClear();
      (connectNostr as jest.Mock)
        .mockClear()
        .mockResolvedValue({ userPubkey: 'pk', userHandle: '@me' });

      await activate(createMockContext());

      // The API layer was handed a refresher at activation.
      expect(setAuthRefresher).toHaveBeenCalledWith(expect.any(Function));
      const refresher = (setAuthRefresher as jest.Mock).mock.calls.at(
        -1
      )![0] as () => Promise<boolean>;

      // Invoking it reconnects Nostr (with the session-expired notice) and
      // resolves truthy so authedFetch knows to retry.
      const ok = await refresher();
      expect(ok).toBe(true);
      expect(connectNostr).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ noticeMessage: expect.stringContaining('session expired') })
      );
    });

    it('refreshes the code-lens pubkey after a late Nostr connect', async () => {
      // Simulate: user connects to Nostr after activation. The cached pubkey
      // at activate() time was undefined; calling getNostrUserPubkey() again
      // after connectNostr resolves returns the freshly-paired pubkey.
      const { getNostrUserPubkey } = require('./state');
      let connected = false;
      (connectNostr as jest.Mock).mockImplementationOnce(async () => {
        connected = true;
        return { userPubkey: 'newly-paired-npub', userHandle: '@me' };
      });
      (getNostrUserPubkey as jest.Mock).mockImplementation(async () =>
        connected ? 'newly-paired-npub' : undefined
      );

      let connectHandler: Function | undefined;
      (vscode.commands.registerCommand as jest.Mock).mockImplementation(
        (id: string, handler: Function) => {
          if (id === 'sattest.connectNostr') {
            connectHandler = handler;
          }
          return { dispose: jest.fn() };
        }
      );

      // Capture the BountyCodeLensProvider instance that activate() constructs.
      const codeLensModule = require('./bounty/bounty-code-lens');
      const setSpy = jest.fn();
      const ctorSpy = jest
        .spyOn(codeLensModule, 'BountyCodeLensProvider')
        .mockImplementation(() => ({
          _onDidChangeCodeLenses: { fire: jest.fn(), event: jest.fn() },
          onDidChangeCodeLenses: jest.fn(),
          setUserNostrPubkey: setSpy,
          provideCodeLenses: jest.fn().mockReturnValue([]),
        }));

      try {
        await activate(createMockContext());
        await connectHandler!();
        expect(setSpy).toHaveBeenCalledWith('newly-paired-npub');
      } finally {
        ctorSpy.mockRestore();
      }
    });

    it('registers CodeLens provider for TypeScript and JavaScript', async () => {
      const context = createMockContext();
      await activate(context);

      expect(vscode.languages.registerCodeLensProvider).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ language: 'typescript' }),
          expect.objectContaining({ language: 'javascript' }),
        ]),
        expect.anything()
      );
    });

    it('adds disposables to subscriptions', async () => {
      const context = createMockContext();
      await activate(context);
      expect(context.subscriptions.length).toBeGreaterThan(0);
    });

    it('handles fetch bounties failure gracefully', async () => {
      mockStore().fetchBounties.mockRejectedValueOnce(new Error('Network error'));
      const context = createMockContext();
      await activate(context);
    });

    it('refreshes CodeLens for visible typescript editors', async () => {
      (vscode.window as any).visibleTextEditors = [
        { document: { languageId: 'typescript' } },
        { document: { languageId: 'python' } },
      ];

      const context = createMockContext();
      await activate(context);

      (vscode.window as any).visibleTextEditors = [];
    });

    it('sets up polling interval for test controller items', async () => {
      jest.useFakeTimers();
      try {
        const context = createMockContext();
        await activate(context);

        (mockController().items as any)._items.set('test-1', { id: 'test-1' });
        jest.advanceTimersByTime(2000);
      } finally {
        jest.useRealTimers();
      }
    });

    it('polling stops after 30 seconds', async () => {
      jest.useFakeTimers();
      try {
        const context = createMockContext();
        await activate(context);
        jest.advanceTimersByTime(31000);
      } finally {
        jest.useRealTimers();
      }
    });

    it('attaches test items from fetched bounties', async () => {
      mockStore().fetchBounties.mockResolvedValue([
        { testId: '/test-1', amountSats: 1000 },
        { testId: '/test-2', amountSats: 2000 },
      ]);

      const context = createMockContext();
      await activate(context);
      await backgroundWork();

      expect(findTestItemById).toHaveBeenCalledWith('/test-1', expect.any(Map));
      expect(findTestItemById).toHaveBeenCalledWith('/test-2', expect.any(Map));
    });

    it('handles missing test item in attachTestItems', async () => {
      (findTestItemById as jest.Mock).mockReturnValue(undefined);
      mockStore().fetchBounties.mockResolvedValue([{ testId: '/missing-test', amountSats: 1000 }]);

      const context = createMockContext();
      await activate(context);
      await backgroundWork();
    });
  });

  describe('connectWallet command', () => {
    async function captureHandler(commandId: string): Promise<Function> {
      let captured: Function | undefined;
      (vscode.commands.registerCommand as jest.Mock).mockImplementation(
        (id: string, handler: Function) => {
          if (id === commandId) {
            captured = handler;
          }
          return { dispose: jest.fn() };
        }
      );
      await activate(createMockContext());
      if (!captured) {
        throw new Error(`${commandId} not registered`);
      }
      return captured;
    }

    beforeEach(() => {
      const { setNwcUri, getNwcStatus } = require('./api/nwc.api');
      (setNwcUri as jest.Mock).mockClear().mockResolvedValue('ok');
      (getNwcStatus as jest.Mock).mockClear();
      const { connectNostr } = require('./api/nostr.api');
      (connectNostr as jest.Mock).mockClear().mockResolvedValue(undefined);
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockReset().mockResolvedValue(undefined);
      (vscode.window.showInputBox as jest.Mock).mockReset();
      (vscode.window.showQuickPick as jest.Mock | undefined)?.mockReset?.();
      (vscode.window.showInformationMessage as jest.Mock).mockClear();
      (vscode.window.showErrorMessage as jest.Mock).mockClear();
      (vscode.window.showWarningMessage as jest.Mock).mockClear();
    });

    it('errors out when Nostr is not connected', async () => {
      const handler = await captureHandler('sattest.connectWallet');
      await handler();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('Connect Nostr" first')
      );
      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).not.toHaveBeenCalled();
    });

    it('returns silently when user cancels the URI prompt', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue(undefined);

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).not.toHaveBeenCalled();
    });

    it('returns silently when user dismisses the budget-window quick-pick', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('nostr+walletconnect://abc');
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue(undefined);

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).not.toHaveBeenCalled();
    });

    it('connects with no budget when user picks "Skip"', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('  nostr+walletconnect://abc  ');
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
        label: 'Skip',
        value: undefined,
      });

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).toHaveBeenCalledWith('nostr+walletconnect://abc', undefined, undefined);
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('connected')
      );
    });

    it('connects with budget sats when user provides them', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock)
        .mockResolvedValueOnce('nostr+walletconnect://abc') // URI
        .mockResolvedValueOnce('  100000  '); // budget sats
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
        label: 'Daily',
        value: 'daily',
      });

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).toHaveBeenCalledWith('nostr+walletconnect://abc', 100000, 'daily');
    });

    it('cancels with no DB change when user dismisses the budget sats input', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock)
        .mockResolvedValueOnce('nostr+walletconnect://abc')
        .mockResolvedValueOnce(undefined); // Esc on the budget sats prompt
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
        label: 'Weekly',
        value: 'weekly',
      });

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      const { setNwcUri } = require('./api/nwc.api');
      expect(setNwcUri).not.toHaveBeenCalled();
    });

    it('skips success toast when setNwcUri returns "failed"', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('nostr+walletconnect://abc');
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
        label: 'Skip',
        value: undefined,
      });
      const { setNwcUri } = require('./api/nwc.api');
      (setNwcUri as jest.Mock).mockResolvedValueOnce('failed');

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      // setNwcUri itself surfaces the error toast — extension stays quiet.
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(
        expect.stringContaining('connected')
      );
    });

    it('on success first try: does not reopen Connect to Nostr', async () => {
      const { getNostrUserPubkey } = require('./state');
      (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('nostr+walletconnect://abc');
      (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
        label: 'Skip',
        value: undefined,
      });

      const { setNwcUri } = require('./api/nwc.api');
      (setNwcUri as jest.Mock).mockResolvedValue('ok');
      const { connectNostr } = require('./api/nostr.api');

      const handler = await captureHandler('sattest.connectWallet');
      await handler();

      expect(connectNostr).not.toHaveBeenCalled();
      expect(setNwcUri).toHaveBeenCalledTimes(1);
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('connected')
      );
    });

    describe('URI validateInput', () => {
      it('rejects strings missing the nostr+walletconnect:// scheme', async () => {
        const { getNostrUserPubkey } = require('./state');
        (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
        (vscode.window.showInputBox as jest.Mock).mockResolvedValue(undefined);

        const handler = await captureHandler('sattest.connectWallet');
        await handler();

        const opts = (vscode.window.showInputBox as jest.Mock).mock.calls[0][0];
        expect(opts.validateInput('https://example.com')).toMatch(/Expected/);
        expect(opts.validateInput('  nostr+walletconnect://x  ')).toBeNull();
      });
    });

    describe('budget sats validateInput', () => {
      it('accepts positive ints, rejects blank/zero/negative/non-numeric', async () => {
        const { getNostrUserPubkey } = require('./state');
        (getNostrUserPubkey as jest.Mock).mockResolvedValue('npub-pub');
        (vscode.window.showInputBox as jest.Mock)
          .mockResolvedValueOnce('nostr+walletconnect://abc')
          .mockResolvedValueOnce(undefined);
        (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
          label: 'Daily',
          value: 'daily',
        });

        const handler = await captureHandler('sattest.connectWallet');
        await handler();

        const opts = (vscode.window.showInputBox as jest.Mock).mock.calls[1][0];
        expect(opts.validateInput('1000')).toBeNull();
        expect(opts.validateInput('  100000  ')).toBeNull();
        // A window was chosen, so blank is no longer a valid "skip" — the
        // quick-pick's explicit Skip option is the only budget-less path.
        expect(opts.validateInput('')).toMatch(/positive/);
        expect(opts.validateInput('  ')).toMatch(/positive/);
        expect(opts.validateInput('0')).toMatch(/positive/);
        expect(opts.validateInput('-5')).toMatch(/positive/);
        expect(opts.validateInput('abc')).toMatch(/positive/);
      });
    });
  });

  describe('disconnectWallet command', () => {
    async function captureHandler(commandId: string): Promise<Function> {
      let captured: Function | undefined;
      (vscode.commands.registerCommand as jest.Mock).mockImplementation(
        (id: string, handler: Function) => {
          if (id === commandId) {
            captured = handler;
          }
          return { dispose: jest.fn() };
        }
      );
      await activate(createMockContext());
      if (!captured) {
        throw new Error(`${commandId} not registered`);
      }
      return captured;
    }

    beforeEach(() => {
      const { clearNwcUri, getNwcStatus } = require('./api/nwc.api');
      (clearNwcUri as jest.Mock).mockClear().mockResolvedValue(true);
      (getNwcStatus as jest.Mock).mockClear();
      (vscode.window.showWarningMessage as jest.Mock).mockReset();
      (vscode.window.showInformationMessage as jest.Mock).mockClear();
    });

    it('no-ops when no wallet is configured', async () => {
      const { getNwcStatus, clearNwcUri } = require('./api/nwc.api');
      (getNwcStatus as jest.Mock).mockResolvedValue({ configured: false });

      const handler = await captureHandler('sattest.disconnectWallet');
      await handler();

      expect(clearNwcUri).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('No Lightning wallet')
      );
    });

    it('aborts when user cancels the confirmation', async () => {
      const { getNwcStatus, clearNwcUri } = require('./api/nwc.api');
      (getNwcStatus as jest.Mock).mockResolvedValue({ configured: true });
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue(undefined);

      const handler = await captureHandler('sattest.disconnectWallet');
      await handler();

      expect(clearNwcUri).not.toHaveBeenCalled();
    });

    it('disconnects and toasts on success', async () => {
      const { getNwcStatus, clearNwcUri } = require('./api/nwc.api');
      (getNwcStatus as jest.Mock).mockResolvedValue({ configured: true });
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Disconnect');

      const handler = await captureHandler('sattest.disconnectWallet');
      await handler();

      expect(clearNwcUri).toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('disconnected')
      );
    });

    it('skips success toast when clearNwcUri returns false', async () => {
      const { getNwcStatus, clearNwcUri } = require('./api/nwc.api');
      (getNwcStatus as jest.Mock).mockResolvedValue({ configured: true });
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Disconnect');
      (clearNwcUri as jest.Mock).mockResolvedValueOnce(false);

      const handler = await captureHandler('sattest.disconnectWallet');
      await handler();

      expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(
        expect.stringContaining('disconnected')
      );
    });
  });

  describe('deactivate', () => {
    it('returns without error', () => {
      expect(() => deactivate()).not.toThrow();
    });

    it('ends the session', async () => {
      await activate(createMockContext());
      expect(currentSession()).toBeDefined();
      deactivate();
      expect(currentSession()).toBeUndefined();
    });
  });
});
