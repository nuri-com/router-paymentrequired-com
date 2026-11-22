// Arkade Nuri Lightning receive adapter. Funds land in the Nuri wallet identified
// by NURI_ARKADE_CRED_ID and NURI_ARKADE_CLIENT_PUBLIC_KEY. No Spark wallet or SDK.
import { createHash } from 'node:crypto';

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_LOOKUP = new Map([...BECH32_CHARSET].map((char, index) => [char, index]));
// BOLT11 uses bech32 (BIP-173), not bech32m: the residue must be 1.
const BECH32_CONST = 1;
const BOLT11_TAG_PAYMENT_HASH = 1;
const BOLT11_TAG_EXPIRY = 6;
const BOLT11_SIGNATURE_WORDS = 104; // 64-byte ECDSA signature = 104 five-bit words
const BOLT11_TIMESTAMP_WORDS = 7;
const BOLT11_DEFAULT_EXPIRY_SECONDS = 3600; // spec default when no 'x' tag is present
const BAT_PREFIXES = new Set(['bc', 'tb', 'bcrt', 'sb']);
const MILLISATS_PER_BTC = 100000000000n; // 1e11 msat/BTC
const MILLISATS_PER_SAT = 1000n;
const AMOUNT_DIVISORS = { m: 1000n, u: 1000000n, n: 1000000000n, p: 1000000000000n };

/** One step of the BIP-173 checksum (polymod), 32-bit. */
function bech32Polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    if (top & 1) checksum ^= 0x3b6a57b2;
    if (top & 2) checksum ^= 0x26508e6d;
    if (top & 4) checksum ^= 0x1ea119fa;
    if (top & 8) checksum ^= 0x3d4233dd;
    if (top & 16) checksum ^= 0x2a1462b3;
  }
  return checksum;
}

/** The high/low expansion of a human-readable part for the checksum. */
function bech32HrpExpand(hrp) {
  const expanded = [];
  for (const char of hrp) expanded.push(char.charCodeAt(0) >> 5);
  expanded.push(0);
  for (const char of hrp) expanded.push(char.charCodeAt(0) & 31);
  return expanded;
}

/**
 * Decodes a bech32 string, verifying its checksum. Returns `{ hrp, words }`
 * where `words` are the 5-bit values WITHOUT the checksum. Throws on any
 * malformation — an invoice we cannot fully verify is never accepted.
 */
export function bech32Decode(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 4096) throw new Error('bolt11: not a bech32 string');
  if (value !== value.toLowerCase()) throw new Error('bolt11: bech32 must be lower case');
  const separator = value.lastIndexOf('1');
  if (separator < 1 || separator + 7 > value.length) throw new Error('bolt11: malformed bech32 separator');
  const hrp = value.slice(0, separator);
  const dataPart = value.slice(separator + 1);
  const words = [];
  for (const char of dataPart) {
    const word = BECH32_LOOKUP.get(char);
    if (word === undefined) throw new Error(`bolt11: character '${char}' is not in the bech32 charset`);
    words.push(word);
  }
  if (words.length < 7) throw new Error('bolt11: bech32 payload too short');
  const checksumWords = words.slice(-6);
  if (bech32Polymod([...bech32HrpExpand(hrp), ...words]) !== BECH32_CONST) throw new Error('bolt11: bech32 checksum does not verify');
  return { hrp, words: words.slice(0, -6), checksum: checksumWords };
}

/** 5-bit words -> bytes (bech32 `fromWordsUnsafe`; trailing padding is dropped). */
function wordsToBytes(words) {
  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const word of words) {
    accumulator = (accumulator << 5) | word;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

/** 5-bit words -> big-endian integer (used for the timestamp and expiry tags). */
function wordsToIntBE(words) {
  let total = 0n;
  let place = 1n;
  for (let index = words.length - 1; index >= 0; index -= 1) {
    total += BigInt(words[index]) * place;
    place *= 32n;
  }
  return total;
}

/** Millisatoshis for a BOLT11 amount suffix ('', m, u, n, p), or null when absent. */
function humanReadableAmountToMillisats(amountPart) {
  if (!amountPart) return null;
  const match = /^(\d+)([munp]?)$/.exec(amountPart);
  if (!match) throw new Error('bolt11: malformed amount in the human-readable part');
  const value = BigInt(match[1]);
  const divisor = match[2];
  if (divisor === 'p' && value % 10n !== 0n) throw new Error('bolt11: pico-bitcoin amount must be a multiple of 10');
  const millisats = divisor ? (value * MILLISATS_PER_BTC) / AMOUNT_DIVISORS[divisor] : value * MILLISATS_PER_BTC;
  if (millisats > 2100000000000000000n) throw new Error('bolt11: amount is outside the valid range');
  return millisats;
}

/**
 * Reads a BOLT11 invoice without any dependency.
 *
 * @returns {{ network: string, amountSats: number|null, paymentHash: string,
 *             timestamp: number, expirySeconds: number, expiresAt: number }}
 *   `paymentHash` is lower-case 64 hex characters taken from the invoice's own
 *   'p' tag; `expiresAt` is epoch milliseconds (timestamp + expiry).
 */
export function decodeBolt11(invoice) {
  if (typeof invoice !== 'string') throw new Error('bolt11: invoice must be a string');
  if (!/^ln/i.test(invoice)) throw new Error('bolt11: invoice does not start with ln');
  const { hrp, words } = bech32Decode(invoice.toLowerCase());
  const networkMatch = /^ln([a-z]+?)(\d*)([munp]?)$/.exec(hrp);
  if (!networkMatch) throw new Error('bolt11: unreadable human-readable part');
  const [, network, amountDigits, divisor] = networkMatch;
  if (!BAT_PREFIXES.has(network)) throw new Error(`bolt11: unknown coin network prefix '${network}'`);
  const millisats = humanReadableAmountToMillisats(amountDigits + divisor);
  if (words.length <= BOLT11_SIGNATURE_WORDS) throw new Error('bolt11: payload shorter than a signature');
  const payload = words.slice(0, words.length - BOLT11_SIGNATURE_WORDS);
  if (payload.length < BOLT11_TIMESTAMP_WORDS) throw new Error('bolt11: missing timestamp');
  const timestamp = Number(wordsToIntBE(payload.slice(0, BOLT11_TIMESTAMP_WORDS)));
  let cursor = BOLT11_TIMESTAMP_WORDS;
  let paymentHash = null;
  let expirySeconds = null;
  while (cursor + 3 <= payload.length) {
    const tagCode = payload[cursor];
    const length = Number(wordsToIntBE(payload.slice(cursor + 1, cursor + 3)));
    const start = cursor + 3;
    if (start + length > payload.length) throw new Error('bolt11: truncated tagged field');
    const data = payload.slice(start, start + length);
    if (tagCode === BOLT11_TAG_PAYMENT_HASH) {
      const bytes = wordsToBytes(data);
      if (bytes.length !== 32) throw new Error(`bolt11: the p tag must be 32 bytes, got ${bytes.length}`);
      paymentHash = Buffer.from(bytes).toString('hex');
    } else if (tagCode === BOLT11_TAG_EXPIRY) {
      expirySeconds = Number(wordsToIntBE(data));
    }
    cursor = start + length;
  }
  if (paymentHash === null) throw new Error('bolt11: the invoice carries no p (payment hash) tag');
  const effectiveExpirySeconds = expirySeconds ?? BOLT11_DEFAULT_EXPIRY_SECONDS;
  return {
    network,
    amountSats: millisats === null ? null : Number(millisats / MILLISATS_PER_SAT),
    paymentHash,
    timestamp,
    expirySeconds: effectiveExpirySeconds,
    expiresAt: (timestamp + effectiveExpirySeconds) * 1000,
  };
}

// ---------------------------------------------------------------------------

export const NURI_LIGHTNING_ADDRESS = 'emino@nuri.com';

/**
 * Issues invoices directly from the recipient's public LNURL-pay address.
 * Payments land at emino@nuri.com; no wallet seed or private credential is used.
 */
export function createIssuer({ address = NURI_LIGHTNING_ADDRESS, fetchImpl = globalThis.fetch } = {}) {
  const match = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})$/.exec(address);
  if (!match) throw new Error('A valid Lightning address is required');
  const [, username, domain] = match;
  if (domain.toLowerCase() !== 'nuri.com') throw new Error('This deployment only pays the configured nuri.com Lightning address');
  const metadataUrl = new URL(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(username)}`);
  return {
    settleMode: 'direct', network: 'MAINNET', wallet: 'arkade-nuri', destination: address,
    async createInvoice({ amountSats }) {
      if (!Number.isSafeInteger(amountSats) || amountSats < 1) throw new Error('nuri issuer: amountSats must be a positive integer');
      const metadataResponse = await fetchImpl(metadataUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000), redirect: 'error' });
      const metadata = await metadataResponse.json().catch(() => null);
      if (!metadataResponse.ok || metadata?.tag !== 'payRequest') throw new Error('nuri issuer: LNURL metadata unavailable');
      const parsedMetadata = JSON.parse(typeof metadata.metadata === 'string' ? metadata.metadata : '[]');
      if (!parsedMetadata.some(([kind, value]) => kind === 'text/identifier' && value === address)) throw new Error('nuri issuer: Lightning address identity mismatch');
      const callback = new URL(metadata.callback);
      if (callback.protocol !== 'https:' || callback.hostname !== domain || callback.username || callback.password) throw new Error('nuri issuer: untrusted LNURL callback');
      const amountMsat = amountSats * 1000;
      if (!Number.isSafeInteger(metadata.minSendable) || !Number.isSafeInteger(metadata.maxSendable)
        || amountMsat < metadata.minSendable || amountMsat > metadata.maxSendable) {
        throw new Error(`nuri issuer: amount must be ${Math.ceil(metadata.minSendable / 1000)}–${Math.floor(metadata.maxSendable / 1000)} sats`);
      }
      callback.searchParams.set('amount', String(amountMsat));
      const invoiceResponse = await fetchImpl(callback, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000), redirect: 'error' });
      const body = await invoiceResponse.json().catch(() => null);
      if (!invoiceResponse.ok || typeof body?.pr !== 'string') throw new Error('nuri issuer: BOLT11 invoice unavailable');
      const decoded = decodeBolt11(body.pr);
      if (decoded.network !== 'bc' || decoded.amountSats !== amountSats) throw new Error('nuri issuer: invoice network or amount mismatch');
      return { bolt11: body.pr, paymentHash: decoded.paymentHash, expiresAt: decoded.expiresAt };
    },
  };
}

export const priceProvider = createPriceProvider();
export function createPriceProvider({ fetchImpl = globalThis.fetch, cacheMs = 60000, now = Date.now } = {}) {
  let cache = null, lastGood = null, inFlight = null;
  return async () => {
    const at = now();
    if (cache && at - cache.at < cacheMs) return cache.sample;
    if (!inFlight) inFlight = (async () => {
      const response = await fetchImpl('https://api.coinbase.com/v2/prices/BTC-USD/spot', { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('BTC price feed unavailable');
      const body = await response.json(), usd_per_btc = Number(body?.data?.amount);
      if (!Number.isFinite(usd_per_btc) || usd_per_btc <= 0 || (body?.data?.currency && body.data.currency !== 'USD')) throw new Error('Invalid BTC/USD price');
      lastGood = { usd_per_btc, source: 'coinbase-spot', fetched_at: new Date(now()).toISOString() };
      return lastGood;
    })().finally(() => { inFlight = null; });
    try {
      const sample = await inFlight;
      cache = { at: now(), sample };
      return sample;
    } catch (error) {
      if (!lastGood) throw error;
      const sample = { ...lastGood, source: 'coinbase-spot (stale, last known good)' };
      cache = { at: now(), sample };
      return sample;
    }
  };
}

export function preimageHash(preimageHex) {
  return createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
}
