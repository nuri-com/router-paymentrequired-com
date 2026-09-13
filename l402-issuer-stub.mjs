// Deterministic L402 issuer STUB — fixture only, no Lightning node, no network.
//
// It implements exactly the interface the real receive side must implement, so
// the Arkade issuer can be swapped in without touching `l402.mjs`:
//
//   issuer = {
//     settleMode: 'hold' | 'direct',
//     createInvoice({ amountSats, memo, paymentHash? })
//       -> { bolt11, paymentHash, expiresAt },
//     checkInvoice?(paymentHash) -> { settled: boolean, errorReason? }   // optional
//   }
//
// Everything here is FAKE: the "BOLT11" strings are not valid invoices, the
// preimages are derived from a fixed seed and nothing can be paid. Nothing in
// this file may ever be used outside tests.
import { createHash, randomBytes } from 'node:crypto';

const sha256Hex = value => createHash('sha256').update(value).digest('hex');

/**
 * @param seed            fixed string so a test run is reproducible.
 * @param settleMode      'hold' (default) or 'direct', carried through verbatim.
 * @param ttlMs           invoice lifetime; defaults to 10 minutes.
 * @param failOnCreate    throw from createInvoice (simulates an unreachable issuer).
 * @param withCheckInvoice expose checkInvoice (the real issuers may need it; the PoC must not).
 */
export function createStubIssuer({ seed = 'l402-stub', settleMode = 'hold', ttlMs = 10 * 60 * 1000, failOnCreate = false, withCheckInvoice = false } = {}) {
  if (settleMode !== 'hold' && settleMode !== 'direct') throw new Error("stub settleMode must be 'hold' or 'direct'");
  const invoices = new Map(); // bolt11 -> { preimage, paymentHash, amountSats, memo, expiresAt, paid }
  const byHash = new Map();   // paymentHash -> bolt11
  let counter = 0;
  const issuer = {
    settleMode,
    calls: [],
    /** Simulate a wallet paying: the node hands back the preimage. */
    pay(bolt11) {
      const invoice = invoices.get(bolt11);
      if (!invoice) throw new Error('stub issuer: unknown invoice');
      if (invoice.expiresAt <= Date.now()) throw new Error('stub issuer: expired invoice');
      invoice.paid = true;
      return { paymentHash: invoice.paymentHash, preimage: invoice.preimage };
    },
    /** Read-only view for assertions. */
    look(bolt11) { return invoices.get(bolt11); },
    async createInvoice({ amountSats, memo, paymentHash: requestedPaymentHash } = {}) {
      issuer.calls.push({ amountSats, memo, paymentHash: requestedPaymentHash });
      if (failOnCreate) throw new Error('stub issuer: unavailable');
      if (!Number.isSafeInteger(amountSats) || amountSats < 1) throw new Error('stub issuer: amountSats must be a positive integer');
      counter += 1;
      // Deterministic preimage (32 bytes, hex); the payment_hash is the real
      // sha256 of those RAW BYTES, exactly as a Lightning node derives it, so the
      // rail's preimage check is exercised against genuine hashing.
      const preimage = sha256Hex(`stub-preimage:${seed}:${counter}:${amountSats}`);
      const paymentHash = sha256Hex(Buffer.from(preimage, 'hex'));
      // The PoC issuer owns preimage generation; it cannot honour a payment_hash it
      // did not derive itself, so a mismatching caller-supplied hash is refused.
      if (requestedPaymentHash !== undefined && String(requestedPaymentHash).toLowerCase() !== paymentHash) throw new Error('stub issuer: a caller-supplied paymentHash it cannot match is unsupported');
      const bolt11 = `lnbcrt${amountSats}n1pstub${String(seed).replace(/[^0-9a-z]/gi, '')}${counter}x${paymentHash.slice(0, 32)}`;
      const expiresAt = Date.now() + ttlMs;
      const invoice = { bolt11, paymentHash, preimage, amountSats, memo: memo ?? null, expiresAt, paid: false };
      invoices.set(bolt11, invoice);
      byHash.set(paymentHash, bolt11);
      return { bolt11, paymentHash, expiresAt };
    },
    /** A fresh, unpayable preimage (for the "wrong preimage" cases). */
    freshPreimage: () => randomBytes(32).toString('hex'),
  };
  if (withCheckInvoice) {
    issuer.checkInvoice = async paymentHash => {
      if (issuer.checkThrows) throw new Error('stub issuer: confirmation unavailable');
      const bolt11 = byHash.get(paymentHash);
      const invoice = bolt11 ? invoices.get(bolt11) : undefined;
      if (!invoice) return { settled: false, errorReason: 'unknown_invoice' };
      return invoice.paid ? { settled: true } : { settled: false, errorReason: 'invoice_not_settled' };
    };
  }
  return issuer;
}
