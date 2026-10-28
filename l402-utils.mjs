// Shared L402/MPP wire helpers. Payment verification stays in the resource gate:
// sha256(raw preimage) must equal the payment hash decoded from our own BOLT11.
import { createHash } from 'node:crypto';

export const L402_BOLT11 = /^ln(?:bc|tb|bcrt|sb)[0-9a-z]{20,2047}$/i;
export const L402_PAYMENT_HASH = /^[0-9a-f]{64}$/;
export const L402_TOKEN = /^[0-9a-f]{48}$/;
export const L402_MAX_AUTHORIZATION = 8192;

const base64urlEncode = value => Buffer.from(value, 'utf8').toString('base64url');
const base64urlDecode = value => Buffer.from(value, 'base64url').toString('utf8');
export const sha256Hex = value => createHash('sha256').update(value).digest('hex');
export const preimageHash = hex => sha256Hex(Buffer.from(hex, 'hex'));

export function formatL402Challenge({ macaroon, invoice }) {
  return `L402 macaroon="${macaroon}", invoice="${invoice}"`;
}

export function mppRequestFor({ bolt11, amountSats }) {
  return base64urlEncode(JSON.stringify({ amount: amountSats, currency: 'sat', methodDetails: { invoice: bolt11 } }));
}

export function formatMppChallenge({ token, bolt11, amountSats, realm, expiresAt }) {
  return `Payment id="${token}", realm="${realm}", method="lightning", intent="charge", request="${mppRequestFor({ bolt11, amountSats })}", expires="${new Date(expiresAt).toISOString()}"`;
}

export function parseL402Authorization(value) {
  if (typeof value !== 'string' || !value.length || value.length > L402_MAX_AUTHORIZATION) return null;
  const match = /^(?:L402\s+)?([0-9a-fA-F]{48}):([0-9a-fA-F]{64})$/.exec(value.trim());
  if (!match) return null;
  return { token: match[1].toLowerCase(), preimage: match[2].toLowerCase() };
}

export function parseMppAuthorization(value) {
  if (typeof value !== 'string' || !value.startsWith('Payment ') || value.length > L402_MAX_AUTHORIZATION) return null;
  try {
    const credential = JSON.parse(base64urlDecode(value.slice(8).trim()));
    const challenge = credential?.challenge;
    const preimage = credential?.payload?.preimage;
    if (typeof challenge?.id !== 'string' || typeof challenge?.request !== 'string' || !/^[0-9a-fA-F]{64}$/.test(preimage ?? '')) return null;
    const request = JSON.parse(base64urlDecode(challenge.request));
    const invoice = request?.methodDetails?.invoice;
    if (typeof invoice !== 'string' || !L402_BOLT11.test(invoice)) return null;
    return { token: challenge.id.toLowerCase(), invoice, preimage: preimage.toLowerCase() };
  } catch { return null; }
}

export function satsForAtomic(atomic, usdMicro) {
  const value = BigInt(atomic);
  const price = BigInt(usdMicro);
  if (value <= 0n || price <= 0n) throw new Error('Positive USDC amount and BTC price required');
  return Number((value * 100000000n + price - 1n) / price);
}

export async function readPrice(priceProvider) {
  const sample = await priceProvider();
  if (typeof sample?.usd_per_btc !== 'number' || !Number.isFinite(sample.usd_per_btc) || sample.usd_per_btc <= 0) throw new Error('No usable BTC/USD price');
  const usdMicro = BigInt(Math.round(sample.usd_per_btc * 1000000));
  if (usdMicro <= 0n) throw new Error('No usable BTC/USD price');
  return { usdMicro, usdPerBtc: sample.usd_per_btc, source: sample.source || 'unnamed-price-source', fetchedAt: sample.fetched_at ?? null };
}

export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Payment issuer timed out after ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
