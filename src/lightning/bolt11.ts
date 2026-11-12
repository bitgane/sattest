import { decode } from 'light-bolt11-decoder';

/**
 * The few BOLT11 fields a payout needs. Decoding never verifies the invoice's
 * signature — the paying wallet does that — it only reads what the invoice
 * claims, which is exactly what the amount cross-check must compare against.
 */
export interface DecodedInvoice {
  /** Amount in millisatoshis; NaN for an amountless invoice. */
  amountMsat: number;
  paymentHash: string;
  /** Unix seconds the invoice was created. */
  timestamp: number;
  /** Seconds after `timestamp` the invoice stays payable. */
  expirySeconds: number;
  /**
   * Private-channel routes the invoice asks the payer to use, each a list of
   * hops with the fees the receiver's side sets. Empty when there are none.
   */
  routeHints: RouteHintHop[][];
}

export interface RouteHintHop {
  feeBaseMsat: number;
  feeProportionalMillionths: number;
}

/** Decode a bolt11 invoice; throws on anything that isn't one. */
export function decodeInvoice(bolt11: string): DecodedInvoice {
  const decoded = decode(bolt11.trim());
  let amountMsat = NaN;
  let paymentHash: string | undefined;
  let timestamp = 0;
  const routeHints: RouteHintHop[][] = [];
  for (const section of decoded.sections) {
    if (section.name === 'amount') {
      amountMsat = Number(section.value);
    } else if (section.name === 'payment_hash') {
      paymentHash = section.value;
    } else if (section.name === 'timestamp') {
      timestamp = section.value;
    } else if (section.name === 'route_hint') {
      const hops = section.value as {
        fee_base_msat: number;
        fee_proportional_millionths: number;
      }[];
      routeHints.push(
        hops.map((h) => ({
          feeBaseMsat: Number(h.fee_base_msat),
          feeProportionalMillionths: Number(h.fee_proportional_millionths),
        }))
      );
    }
  }
  if (!paymentHash || !/^[0-9a-f]{64}$/i.test(paymentHash)) {
    throw new Error('Invoice has no payment hash');
  }
  return {
    amountMsat,
    paymentHash: paymentHash.toLowerCase(),
    timestamp,
    expirySeconds: decoded.expiry ?? 3600,
    routeHints,
  };
}

/**
 * The most, in millisatoshis, the invoice's route hints could add in fees for
 * paying `amountMsat` (the costliest hinted route; 0 without hints). The
 * receiver writes these hints, so a claimant can make the creator's wallet pay
 * far more than the bounty unless they're bounded.
 */
export function maxRouteHintFeeMsat(invoice: DecodedInvoice, amountMsat: number): number {
  let worst = 0;
  for (const route of invoice.routeHints) {
    let fee = 0;
    for (const hop of route) {
      fee +=
        hop.feeBaseMsat + Math.ceil(((amountMsat + fee) * hop.feeProportionalMillionths) / 1e6);
    }
    worst = Math.max(worst, fee);
  }
  return worst;
}

/**
 * True when the invoice can still be paid, with a safety margin so a payment
 * isn't started moments before it would be rejected.
 */
export function invoiceIsLive(
  invoice: DecodedInvoice,
  nowSeconds = Date.now() / 1000,
  marginSeconds = 60
): boolean {
  return invoice.timestamp + invoice.expirySeconds - marginSeconds > nowSeconds;
}
