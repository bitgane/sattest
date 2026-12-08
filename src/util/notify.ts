import * as vscode from 'vscode';

/**
 * Every Sattest notification goes through here.
 *
 * VS Code renders `[label](command:…)` (and `https:` / `file:`) inside a
 * notification message as a clickable link, and opens it with commands
 * allowed. Much of what Sattest shows comes from other people: an LNURL
 * server's error text, a claimant's payout address, a wallet's refusal
 * message, a signer's error, a test name from the repository. Without this,
 * any of them could put a one-click command link in front of the user.
 *
 * Direct calls to `vscode.window.show*Message` are forbidden by the lint
 * config; use these instead.
 */

/** Longest message shown; anything longer is cut. */
const MAX_MESSAGE_LENGTH = 1_500;

/**
 * Make `text` safe to show in a notification: break markdown link syntax,
 * drop control and bidi-override characters (keeping newlines), and cap the
 * length. Ordinary text passes through unchanged.
 */
export function safeText(text: string, max = MAX_MESSAGE_LENGTH): string {
  const cleaned = String(text)
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    // `](` is what makes a link. A space between them is enough to break it.
    .replace(/\]\s*\(/g, '] (');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

type Rest<T extends string> = [...items: T[]] | [options: vscode.MessageOptions, ...items: T[]];

function sanitizeRest<T extends string>(rest: Rest<T>): Rest<T> {
  const [first, ...others] = rest;
  if (first !== undefined && typeof first === 'object') {
    const options = first as vscode.MessageOptions;
    return [
      options.detail === undefined ? options : { ...options, detail: safeText(options.detail) },
      ...(others as T[]),
    ];
  }
  return rest;
}

export function showInfo<T extends string>(
  message: string,
  ...rest: Rest<T>
): Thenable<T | undefined> {
  // eslint-disable-next-line no-restricted-syntax
  return vscode.window.showInformationMessage(safeText(message), ...(sanitizeRest(rest) as T[]));
}

export function showWarning<T extends string>(
  message: string,
  ...rest: Rest<T>
): Thenable<T | undefined> {
  // eslint-disable-next-line no-restricted-syntax
  return vscode.window.showWarningMessage(safeText(message), ...(sanitizeRest(rest) as T[]));
}

export function showError<T extends string>(
  message: string,
  ...rest: Rest<T>
): Thenable<T | undefined> {
  // eslint-disable-next-line no-restricted-syntax
  return vscode.window.showErrorMessage(safeText(message), ...(sanitizeRest(rest) as T[]));
}
