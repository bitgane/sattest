import * as vscode from 'vscode';
import { safeText, showError, showWarning } from './notify.js';

describe('safeText', () => {
  it('leaves ordinary text alone', () => {
    const text = 'Send 21 sats to:\nalice@example.com (claim 1 of 2)';
    expect(safeText(text)).toBe(text);
  });

  it.each([
    '[Retry](command:workbench.action.terminal.new)',
    '[x]( command:foo)',
    '[docs](https://evil.example)',
    '[f](file:///etc/passwd)',
  ])('breaks link syntax in %j', (text) => {
    // The same pattern VS Code uses to find links in notification messages.
    const vscodeLink =
      /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/gi;
    expect(vscodeLink.test(safeText(text))).toBe(false);
  });

  it('drops control and bidi-override characters and caps length', () => {
    expect(safeText('a\u0007b‮c​d')).toBe('abcd');
    expect(safeText('x'.repeat(5000)).length).toBeLessThanOrEqual(1501);
  });
});

describe('notification wrappers', () => {
  it('sanitize the message and a modal detail, and pass buttons through', async () => {
    await showWarning('[a](command:x)', { modal: true, detail: '[b](command:y)' }, 'OK');
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      '[a] (command:x)',
      { modal: true, detail: '[b] (command:y)' },
      'OK'
    );
    await showError('plain', 'Retry');
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('plain', 'Retry');
  });
});
