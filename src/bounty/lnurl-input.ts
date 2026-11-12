import * as vscode from 'vscode';
import { getLnurlLimits } from './bounty-store.js';
import { parsePayoutAddress } from '../lightning/lnurl-pay.js';


/** Pause in typing before an address's limits are looked up. */
const LIMITS_LOOKUP_DEBOUNCE_MS = 400;

export interface PromptForLnurlOptions {
  /**
   * When set, the input box also checks (while open) that this many sats fits
   * the destination wallet's LNURL min/max sendable bounds, keeping the box
   * open with a message if it doesn't. Omit to do format-only validation
   * (e.g. the refund prompt).
   */
  amountSats?: number;
}

/**
 * Prompt the user for an LNURL or Lightning address. Accepts either a raw
 * `lnurl...` string or an `alice@domain.tld` LN-address. Returns `undefined`
 * if the user dismisses the prompt.
 *
 * When `opts.amountSats` is provided, the validation also resolves the LNURL's
 * sendable bounds and blocks (keeping the box open) when the amount is below
 * the wallet's minimum or above its maximum receivable amount. The resolution
 * is cached per value so VS Code's per-keystroke validation doesn't spam the
 * payout address's server, and it fails open: if the bounds can't be resolved,
 * the box accepts — the creator's payout re-checks the amount against the
 * invoice before any money moves.
 */
export async function promptForLnurl(
  title: string,
  prompt: string,
  opts: PromptForLnurlOptions = {}
): Promise<string | undefined> {
  const { amountSats } = opts;
  // Cache resolved limits per trimmed value. `undefined` = not yet fetched;
  // `null` = fetched but unresolved (fail open).
  const limitsCache = new Map<string, { minSendable: number; maxSendable: number } | null>();
  let latestValue: string | undefined;

  const raw = await vscode.window.showInputBox({
    title,
    prompt,
    validateInput: async (v) => {
      let value: string;
      // 1. Format gate (synchronous — no network for malformed/partial input).
      try {
        value = parsePayoutAddress(v);
      } catch {
        return 'LNURL is not a valid format. Must start with lnurl... or formatted like guppie@primal.net';
      }
      if (amountSats === undefined) {
        return null;
      }

      // 2. Range check against the destination wallet's sendable bounds —
      //    once typing pauses. Each keystroke of "alice@getalby.com" is a
      //    valid-looking address on its own ("…@getalby.co"), and querying
      //    each would contact servers the user never meant to name.
      latestValue = value;
      let limits = limitsCache.get(value);
      if (limits === undefined) {
        await new Promise((r) => setTimeout(r, LIMITS_LOOKUP_DEBOUNCE_MS));
        if (latestValue !== value) {
          return null; // superseded by a newer keystroke; VS Code shows that one's result
        }
      }
      if (limits === undefined) {
        limits = await getLnurlLimits(value);
        limitsCache.set(value, limits);
      }
      if (!limits) {
        return null; // couldn't resolve — fail open; the payout re-checks the amount
      }

      const amountMsat = amountSats * 1000;
      if (amountMsat < limits.minSendable) {
        const minSats = Math.ceil(limits.minSendable / 1000);
        return `This LNURL has a minimum sendable amount of ${minSats} sats, higher than the ${amountSats} sat bounty. Please enter another LNURL.`;
      }
      if (amountMsat > limits.maxSendable) {
        const maxSats = Math.floor(limits.maxSendable / 1000);
        return `This LNURL only accepts up to ${maxSats} sats, less than the ${amountSats} sat bounty. Please enter another LNURL.`;
      }
      return null;
    },
  });
  if (!raw?.trim()) {
    return undefined;
  }
  return parsePayoutAddress(raw);
}
