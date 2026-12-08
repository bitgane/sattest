import * as vscode from 'vscode';
import { showInfo, showWarning } from '../../util/notify.js';
import { clearNwcUri, getNwcStatus } from '../../api/nwc.api.js';

export const disconnectWalletCommand = () =>
  vscode.commands.registerCommand('sattest.disconnectWallet', async () => {
    const status = await getNwcStatus();
    if (!status.configured) {
      showInfo('No Lightning wallet is currently connected.');
      return;
    }
    const confirm = await showWarning(
      'Disconnect your Lightning wallet? Your bounties cannot be paid out until you reconnect a wallet. Also revoke the connection in your wallet app if you no longer use it.',
      { modal: true },
      'Disconnect'
    );
    if (confirm !== 'Disconnect') {
      return;
    }
    const ok = await clearNwcUri();
    if (ok) {
      showInfo('Lightning wallet disconnected.');
    }
  });
