// L402 issuer backed by a real Spark (buildonspark) Lightning receive wallet.
//
// This is the production receive side that `l402.mjs` expects behind its one
// injected interface (see docs/PAYMENTS.md, "Issuer interface — the swap-in
// point"):
//
//   issuer = {
//     settleMode: 'direct',
//     createInvoice({ amountSats, memo }) -> { bolt11, paymentHash, expiresAt },
//     checkInvoice?(paymentHash) -> { settled, errorReason? }   // optional
//   }
//
// `l402-issuer-stub.mjs` is the deterministic fixture; this module is the real
// thing. It talks to a Spark mainnet wallet and issues genuine BOLT11 invoices.
//
// Design rules this file holds to:
//
//   * The wallet mnemonic comes from the environment (`SPARK_WALLET_MNEMONIC`)
//     and is never logged, never returned, never written anywhere. A missing or
//     blank mnemonic is a hard startup failure (fail closed).
//   * The `paymentHash` this issuer reports is DERIVED FROM THE BOLT11 ITSELF by
//     a dependency-free bech32 reader in this file (`decodeBolt11`). The rail
//     verifies `sha256(preimage) === paymentHash`, so a hash we invented or
//     copied from a response field would turn a payment check into a no-op. If
//     the SDK's own reported hash disagrees with our decode we refuse the
//     invoice (fail closed) rather than return an unverified hash.
//   * settleMode is `direct`: Spark settles the inbound payment as it arrives;
//     nothing is held for a later claim, so the rail releases on the preimage
//     proof alone and keeps zero issuer calls in its hot path.
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Env contract (names only — no value ever appears in code, logs or docs).
// ---------------------------------------------------------------------------
export const SPARK_WALLET_MNEMONIC_ENV = 'SPARK_WALLET_MNEMONIC';
export const SPARK_MNEMONIC_MISSING =
  'SPARK_WALLET_MNEMONIC is not set: the Spark L402 issuer refuses to start without a wallet mnemonic (fail closed)';
export const SPARK_DEFAULT_NETWORK = 'MAINNET';
export const SPARK_DEFAULT_TTL_SECONDS = 600; // 10 min, matches the rail's quote TTL
export const SPARK_SETTLE_MODE = 'direct';

// ---------------------------------------------------------------------------
// Minimal, dependency-free BOLT11 reader (bech32 + tagged fields).
//
// Only two tags matter here and both are read from the invoice bytes:
//   'p' (tag code 1) — payment hash, 52 bech32 words = 32 bytes
//   'x' (tag code 6) — expiry, seconds after the timestamp
// Together with the 7-word timestamp that is everything `createInvoice` needs,
// and it is all checked against the invoice's own bech32 checksum.
// ---------------------------------------------------------------------------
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
// Wallet boundary.
//
// `createIssuer` takes an injectable `walletFactory` so the whole module can be
// exercised without a network or a wallet: the tests hand in a fake wallet, the
// service hands in nothing and gets the real SparkWallet.
// ---------------------------------------------------------------------------
async function defaultWalletFactory({ mnemonicOrSeed, network }) {
  const { SparkWallet } = await import('@buildonspark/spark-sdk');
  const { wallet } = await SparkWallet.initialize({ mnemonicOrSeed, options: { network } });
  return wallet;
}

const truthy = value => value === true || /^(1|true|yes|on)$/i.test(String(value ?? '').trim());

/**
 * Builds the Spark issuer.
 *
 * @param revision          build stamp, carried for logs/diagnostics only.
 * @param walletFactory     async ({ mnemonicOrSeed, network }) => wallet. Tests inject a fake.
 * @param mnemonic          override for the env mnemonic (tests only; never pass a real one).
 * @param network           Spark network name; defaults to MAINNET.
 * @param ttlSeconds        invoice lifetime. Must be <= the rail's quote TTL (600 s default) or
 *                          a late payer could pay an invoice the rail already expired.
 * @param withCheckInvoice  expose `checkInvoice(paymentHash)`. Off by default: see the note on
 *                          `checkInvoice` below for why a direct-settle issuer does not need it.
 */
export async function createIssuer({
  revision = 'development',
  walletFactory = defaultWalletFactory,
  mnemonic,
  network = (process.env.SPARK_NETWORK || SPARK_DEFAULT_NETWORK),
  ttlSeconds = Number(process.env.SPARK_INVOICE_TTL_SECONDS || SPARK_DEFAULT_TTL_SECONDS),
  withCheckInvoice = truthy(process.env.SPARK_CHECK_INVOICE),
} = {}) {
  const secret = mnemonic ?? process.env[SPARK_WALLET_MNEMONIC_ENV];
  if (typeof secret !== 'string' || secret.trim().length === 0) throw new Error(SPARK_MNEMONIC_MISSING);
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600 * 24 * 30) throw new Error('spark issuer: ttlSeconds must be an integer between 1 and 2592000');
  const wallet = await walletFactory({ mnemonicOrSeed: secret.trim(), network });
  if (!wallet || typeof wallet.createLightningInvoice !== 'function') throw new Error('spark issuer: the wallet cannot create Lightning invoices');

  // request id lookup for the optional status query. In-process only: the issuer
  // holds no database, so this is deliberately not presented as durable.
  const receiveRequestIdByHash = new Map();

  async function createInvoice({ amountSats, memo } = {}) {
    if (!Number.isSafeInteger(amountSats) || amountSats < 1) throw new Error('spark issuer: amountSats must be a positive integer');
    const request = await wallet.createLightningInvoice({ amountSats, memo, expirySeconds: ttlSeconds });
    const bolt11 = request?.invoice?.encodedInvoice;
    if (typeof bolt11 !== 'string' || !bolt11.length) throw new Error('spark issuer: the wallet returned no encoded invoice');
    // The invoice is the source of truth for the hash we hand to the rail.
    const decoded = decodeBolt11(bolt11);
    if (decoded.amountSats !== null && decoded.amountSats !== amountSats) {
      throw new Error(`spark issuer: the invoice is for ${decoded.amountSats} sats but ${amountSats} was requested; refusing to misreport the amount`);
    }
    const reported = typeof request?.invoice?.paymentHash === 'string' ? request.invoice.paymentHash.toLowerCase() : null;
    if (reported !== null && reported !== decoded.paymentHash) {
      throw new Error('spark issuer: the wallet-reported payment hash does not match the BOLT11 it returned; refusing to report an unverified hash');
    }
    if (typeof request?.id === 'string' && request.id.length) receiveRequestIdByHash.set(decoded.paymentHash, request.id);
    return { bolt11, paymentHash: decoded.paymentHash, expiresAt: decoded.expiresAt };
  }

  const issuer = { settleMode: SPARK_SETTLE_MODE, network, ttlSeconds, revision, createInvoice };

  // OPTIONAL status confirmation. Spark DOES expose a receive-status query —
  // `wallet.getLightningReceiveRequest(id)` (see docs/PAYMENTS.md, "Spark
  // issuer") — but it is keyed by the opaque SSP request id, not by the payment
  // hash, and this issuer keeps no durable store. A server-side gate would then
  // add a network call to every paid retry and turn into a false negative the
  // moment the SSP status lags or the process restarts — while the rail's
  // `sha256(preimage) === payment_hash` proof already establishes payment for a
  // direct-settle issuer. It is therefore OFF by default and enabled only when
  // an operator asks for it with SPARK_CHECK_INVOICE=1.
  if (withCheckInvoice) {
    const SETTLED = new Set(['LIGHTNING_PAYMENT_RECEIVED', 'TRANSFER_COMPLETED', 'PAYMENT_PREIMAGE_RECOVERED']);
    issuer.checkInvoice = async paymentHash => {
      const hash = String(paymentHash ?? '').toLowerCase();
      const id = receiveRequestIdByHash.get(hash);
      // Unknown to this process: we cannot confirm and must not claim a definite
      // "not settled" (the rail turns a throw into a retryable 503 that claims
      // nothing).
      if (!id) throw new Error('spark issuer: no receive request is known for this payment hash in this process');
      if (typeof wallet.getLightningReceiveRequest !== 'function') throw new Error('spark issuer: the wallet cannot query a receive request');
      const request = await wallet.getLightningReceiveRequest(id);
      if (!request) throw new Error('spark issuer: the receive request could not be read');
      if (SETTLED.has(request.status)) return { settled: true };
      return { settled: false, errorReason: 'invoice_not_settled' };
    };
  }

  return issuer;
}

// ---------------------------------------------------------------------------
// Price feed: real BTC/USD spot, cached, with a labelled last-known-good fallback.
//
// The rail needs `usd_per_btc` to turn a metered USDC amount into sats. A
// hard-coded rate misprices every invoice silently, so this provider reads the
// live Coinbase spot price. `source` carries the provenance AND the staleness of
// every sample, because a stale rate is a mispriced invoice.
// ---------------------------------------------------------------------------
export const SPARK_PRICE_SOURCE = 'coinbase-spot';
export const SPARK_PRICE_SOURCE_STALE = 'coinbase-spot (stale, last known good)';
export const SPARK_PRICE_URL = 'https://api.coinbase.com/v2/prices/BTC-USD/spot';
export const SPARK_PRICE_TIMEOUT_MS = 5000;
export const SPARK_PRICE_CACHE_MS = 60000;

/**
 * Builds a priceProvider. The returned function has the exact shape the rail
 * calls (`() => Promise<{ usd_per_btc, source, fetched_at }>`) and keeps one
 * module-scoped cache, so concurrent unpaid calls share one upstream request.
 *
 * @param fetchImpl   injectable fetch (tests pass a fake; there is no network in tests).
 * @param timeoutMs   per-request timeout; a timeout is a failure, never a guess.
 * @param cacheMs     how long a fresh sample is reused.
 * @param now         injectable clock (tests).
 */
export function createPriceProvider({
  fetchImpl = globalThis.fetch,
  timeoutMs = SPARK_PRICE_TIMEOUT_MS,
  cacheMs = SPARK_PRICE_CACHE_MS,
  now = Date.now,
} = {}) {
  let cache = null; // { usd_per_btc, source, fetched_at, at }
  let inFlight = null;
  let lastGood = null;

  async function fetchSpot() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`the price feed did not answer within ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(SPARK_PRICE_URL, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!response || !response.ok) throw new Error(`the price feed answered ${response?.status ?? 'nothing'}`);
      const payload = await response.json();
      const amount = Number(payload?.data?.amount);
      const currency = payload?.data?.currency;
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('the price feed returned no usable BTC/USD amount');
      if (currency !== undefined && currency !== 'USD') throw new Error(`the price feed answered in ${currency}, not USD`);
      return amount;
    } finally {
      clearTimeout(timer);
    }
  }

  return async function priceProvider() {
    const at = now();
    if (cache && at - cache.at < cacheMs) return { usd_per_btc: cache.usd_per_btc, source: cache.source, fetched_at: cache.fetched_at };
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const usdPerBtc = await fetchSpot();
          const fetchedAt = new Date(now()).toISOString();
          lastGood = { usd_per_btc: usdPerBtc, fetched_at: fetchedAt };
          cache = { usd_per_btc: usdPerBtc, source: SPARK_PRICE_SOURCE, fetched_at: fetchedAt, at: now() };
          return cache;
        } finally {
          inFlight = null;
        }
      })();
    }
    try {
      const fresh = await inFlight;
      return { usd_per_btc: fresh.usd_per_btc, source: fresh.source, fetched_at: fresh.fetched_at };
    } catch (error) {
      if (lastGood) {
        // Serve the last good rate, loudly labelled stale. It is never silent.
        cache = { usd_per_btc: lastGood.usd_per_btc, source: SPARK_PRICE_SOURCE_STALE, fetched_at: lastGood.fetched_at, at: now() };
        return { usd_per_btc: lastGood.usd_per_btc, source: SPARK_PRICE_SOURCE_STALE, fetched_at: lastGood.fetched_at };
      }
      throw error;
    }
  };
}

/** The process-wide price provider the service injects. */
export const priceProvider = createPriceProvider();

/** sha256 of raw preimage bytes, exactly as the rail checks it. Exported for tests. */
export function preimageHash(preimageHex) {
  return createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
}
