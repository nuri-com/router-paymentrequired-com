// L402 (Lightning) rail for the router: exact-after-answer billing paid in sats.
//
// The semantics mirror the proven direct-wallet x402 rail in `postpriced.mjs`
// exactly. One call, one answer, one charge:
//
//   1. An unpaid call generates the real answer against the private loopback
//      upstream, reads the ACTUAL reported token usage, meters it with the shared
//      tariff (`metering.mjs`) and converts that USDC amount to sats through the
//      injected `priceProvider`.
//   2. A BOLT11 invoice is issued for exactly that amount and the response is a
//      HTTP 402 carrying, next to the x402 `PAYMENT-REQUIRED` challenge,
//      `WWW-Authenticate: L402 macaroon="<token>", invoice="<bolt11>"`.
//      The answer is withheld.
//   3. The payer pays the invoice with any Lightning wallet, learns the preimage
//      and repeats the identical call with `Authorization: L402 <token>:<preimage>`.
//   4. Possession of the preimage IS the payment proof: sha256(preimage) must equal
//      the payment_hash of the invoice we issued, and the token must select an open
//      quote in the shared journal. No node RPC, no polling, nothing signed by us.
//
// State is durable SQLite in the same journal database as the x402 rail, under its
// own table names (`l402_invoices`, `l402_preimages`) so no previous payment row is
// touched. The states are the same ones the x402 rail uses: quoted / settling /
// completed / settlement_unknown.
//
// This module owns no keys, no node connection and no money: `issuer` is one
// injected async interface (see `docs/PAYMENTS.md`, "Rail C"). `l402-issuer-stub.mjs`
// is the deterministic fixture used by the tests; the real receive side (our Arkade
// wallet) drops into the same interface with no changes here.
import { createHash, randomBytes } from 'node:crypto';
import { TARIFF, formatAtomic } from './metering.mjs';

export const L402_PROTOCOL = 'L402';
export const L402_SCHEME = 'bolt11';
export const L402_INVOICE_TOKEN = /^[0-9a-f]{48}$/;
export const L402_PAYMENT_HASH = /^[0-9a-f]{64}$/;
// A BOLT11 string is long but bounded; anything outside this is not an invoice.
export const L402_BOLT11 = /^ln(?:bc|tb|bcrt|sb)[0-9a-z]{20,2047}$/i;
export const L402_MAX_AUTHORIZATION = 4096;
export const L402_PRICING_NOTE = 'USDC tariff converted to sats at call time by the injected priceProvider';

// ---------------------------------------------------------------------------
// USDC -> sats conversion.
//
// The USDC amount is metered first and is never re-derived here; only the
// conversion is this module's job. It is integer BigInt arithmetic and rounds
// UP, so the invoice can never fall below the metered value through rounding.
// The price comes from the injected `priceProvider` — a plain async function, so
// the PoC constant, a cached HTTP oracle and a signed price feed all have the
// same shape to the rail.
//
//   priceProvider(): Promise<{ usd_per_btc: number, source: string, fetched_at: string|null }>
//
//   sats = ceil( atomic * 1e8 / round(usd_per_btc * 1e6) )
// ---------------------------------------------------------------------------

// PoC-ONLY static rate. REPLACE BEFORE ANY REAL DEPLOYMENT: this is a hard-coded
// constant, not a market price, and a stale constant silently misprices every
// invoice in one direction or the other. It exists so the state machine can be
// tested offline with zero network calls. `source` is carried into every invoice
// and receipt precisely so a mispriced invoice stays identifiable afterwards.
export const POC_USD_PER_BTC = 100000;
export const POC_RATE_SOURCE = 'static-poc-constant-not-a-market-price';

/** The PoC priceProvider: one constant, no network, clearly labelled. */
export async function pocPriceProvider() {
  return { usd_per_btc: POC_USD_PER_BTC, source: POC_RATE_SOURCE, fetched_at: null };
}

const SATS_PER_BTC = 100000000n;
const MICRO = 1000000n; // usd_per_btc is carried as integer micro-USD

/** Reads and validates one price sample; a malformed price is a failure, never a guess. */
export async function readPrice(priceProvider) {
  const sample = await priceProvider();
  const usdPerBtc = sample?.usd_per_btc;
  if (typeof usdPerBtc !== 'number' || !Number.isFinite(usdPerBtc) || usdPerBtc <= 0) throw new Error('priceProvider returned no usable usd_per_btc');
  const usdMicro = BigInt(Math.round(usdPerBtc * Number(MICRO)));
  if (usdMicro <= 0n) throw new Error('priceProvider returned an unusable BTC price');
  const source = typeof sample.source === 'string' && sample.source.length ? sample.source : 'unnamed-price-source';
  return { usd_per_btc: usdPerBtc, usd_micro: usdMicro, source, fetched_at: sample.fetched_at ?? null };
}

/** Exact sats for an atomic-USDC amount at a given integer micro-USD BTC price, rounded UP. */
export function satsForAtomic(atomic, usdMicro) {
  const value = BigInt(atomic);
  const price = BigInt(usdMicro);
  if (value <= 0n) throw new Error('atomic amount must be positive');
  if (price <= 0n) throw new Error('BTC price must be positive');
  return Number((value * SATS_PER_BTC + price - 1n) / price); // ceil
}

const sha256Hex = value => createHash('sha256').update(value).digest('hex');
const hash = value => sha256Hex(typeof value === 'string' ? Buffer.from(value, 'utf8') : value);
const preimageOf = hex => sha256Hex(Buffer.from(hex, 'hex'));

/**
 * Bounds an outbound call (issuer, price feed). A hung issuer must never stall an
 * unpaid call that already holds one of the two generation slots, so a timeout is
 * treated exactly like an unavailable issuer: the response degrades to the x402
 * challenge. The abandoned promise is left to settle on its own.
 */
function withTimeout(promise, ms, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/** `WWW-Authenticate: L402 macaroon="<token>", invoice="<bolt11>"` */
export function formatL402Challenge({ macaroon, invoice }) {
  return `${L402_PROTOCOL} macaroon="${macaroon}", invoice="${invoice}"`;
}

// ---------------------------------------------------------------------------
// MPP interop (IETF draft-httpauth-payment-00, scheme `Payment`).
//
// MPP clients (e.g. claw-cash `cash pay`) only understand the `Payment` scheme,
// so the 402 carries BOTH challenges in one header: our native L402 form and
//   Payment id="<token>", realm="<host>", method="lightning", intent="charge",
//          request="<base64url JSON>", expires="<RFC3339>"
// The invoice lives inside the base64url `request` JSON at methodDetails.invoice.
// The retry is `Authorization: Payment <base64url(JCS({challenge, payload:{preimage}}))>`.
// Verification reuses sha256(preimage) === payment_hash and requires an exact echo
// of every issued challenge field: id, realm, method, intent, request, and expiry.
// ---------------------------------------------------------------------------
const base64urlEncode = value => Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const base64urlDecode = value => Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** The MPP `request` parameter for one of our invoices (base64url, no padding). */
export function mppRequestFor({ bolt11, amountSats }) {
  return base64urlEncode(JSON.stringify({ amount: String(amountSats), currency: 'BTC', methodDetails: { invoice: bolt11 } }));
}

/** `Payment id=…, realm=…, method="lightning", intent="charge", request=…, expires=…` */
export function formatMppChallenge({ token, bolt11, amountSats, realm, expiresAt }) {
  return `Payment id="${token}", realm="${realm}", method="lightning", intent="charge", request="${mppRequestFor({ bolt11, amountSats })}", expires="${new Date(expiresAt).toISOString()}"`;
}

/**
 * Parses `Authorization: Payment <base64url credential>`. Returns the token,
 * the echoed invoice and the preimage; the caller MUST bind invoice to the row's
 * own BOLT11 before trusting the token. Anything malformed is not an MPP proof.
 */
export function parseMppAuthorization(value) {
  if (typeof value !== 'string' || !value.startsWith('Payment ') || value.length > 2 * L402_MAX_AUTHORIZATION) return null;
  try {
    const credential = JSON.parse(base64urlDecode(value.slice('Payment '.length).trim()));
    const challenge = credential?.challenge;
    const preimage = credential?.payload?.preimage;
    if (typeof challenge?.id !== 'string' || typeof challenge?.request !== 'string') return null;
    if (!/^[0-9a-f]{64}$/.test(preimage ?? '')) return null;
    const request = JSON.parse(base64urlDecode(challenge.request));
    const invoice = request?.methodDetails?.invoice;
    if (typeof invoice !== 'string' || !L402_BOLT11.test(invoice)) return null;
    return { token: challenge.id.toLowerCase(), invoice, preimage, challenge };
  } catch { return null; }
}

/** Parses the challenge back out (used by tests and by any first-party client). */
export function parseL402Challenge(header) {
  if (typeof header !== 'string') return null;
  const macaroon = /macaroon="([^"]+)"/.exec(header)?.[1];
  const invoice = /invoice="([^"]+)"/.exec(header)?.[1];
  if (!L402_INVOICE_TOKEN.test(macaroon ?? '') || !L402_BOLT11.test(invoice ?? '')) return null;
  return { macaroon, invoice };
}

/**
 * Parses `Authorization: L402 <token>:<preimage>`. The bare `<token>:<preimage>`
 * form (no scheme prefix) is accepted too, because that is what several L402
 * clients put into an MCP `_meta` value.
 */
export function parseL402Authorization(value) {
  if (typeof value !== 'string' || !value.length || value.length > L402_MAX_AUTHORIZATION) return null;
  const match = /^(?:L402\s+)?([0-9a-fA-F]{48}):([0-9a-fA-F]{64})$/.exec(value.trim());
  if (!match) return null;
  return { token: match[1].toLowerCase(), preimage: match[2].toLowerCase() };
}

/** Attaches the L402 invoice to a buffered JSON answer (the x402 `withInvoice` idea). */
function withL402Invoice(raw, invoice) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    return JSON.stringify({ ...parsed, l402: invoice });
  } catch { return raw; }
}

/**
 * Builds the L402 rail over an existing journal database.
 *
 * @param db          the SAME `node:sqlite` DatabaseSync the x402 rail uses.
 * @param issuer      `{ settleMode: 'hold'|'direct', createInvoice, checkInvoice? }`.
 * @param priceProvider async () => { usd_per_btc, source, fetched_at }.
 * @param minSats     smallest invoice this deployment will issue (default 1). Raise
 *                    it to match a Lightning corridor minimum; the honest note is
 *                    that the metered amount can then sit below the invoice amount.
 * @param invoiceTtlMs how long a quote stays payable (shared with the x402 rail).
 */
export function createL402Rail({ db, issuer, priceProvider, minSats = 1, invoiceTtlMs, issuerTimeoutMs = 15000, endpoint, mcpEndpoint, modelIds = [], revision = 'development' }) {
  if (!db || typeof db.prepare !== 'function') throw new Error('createL402Rail requires the shared journal database');
  if (!issuer || typeof issuer.createInvoice !== 'function') throw new Error('createL402Rail requires an issuer with createInvoice()');
  if (issuer.settleMode !== 'hold' && issuer.settleMode !== 'direct') throw new Error("The issuer must declare settleMode 'hold' or 'direct'");
  if (typeof priceProvider !== 'function') throw new Error('createL402Rail requires a priceProvider function');
  if (!Number.isSafeInteger(minSats) || minSats < 1) throw new Error('minSats must be a positive integer');
  if (!Number.isSafeInteger(invoiceTtlMs) || invoiceTtlMs < 1) throw new Error('invoiceTtlMs must be a positive integer');
  if (!Number.isSafeInteger(issuerTimeoutMs) || issuerTimeoutMs < 1) throw new Error('issuerTimeoutMs must be a positive integer');
  if (typeof revision !== 'string') throw new Error('revision must be a string');
  // The MPP realm is the public host of the paid endpoint.
  let realm = 'localhost';
  try { realm = new URL(endpoint).host; } catch { /* standalone fixture use */ }

  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS l402_invoices (token TEXT PRIMARY KEY, token_hash TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, key_hash TEXT, answer_token_hash TEXT NOT NULL, model TEXT NOT NULL, resource_url TEXT NOT NULL, response TEXT NOT NULL, usage TEXT NOT NULL, atomic TEXT NOT NULL, amount_sats INTEGER NOT NULL, bolt11 TEXT NOT NULL, payment_hash TEXT NOT NULL, usd_per_btc TEXT NOT NULL, rate_source TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS l402_preimages (preimage TEXT PRIMARY KEY, invoice_hash TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX IF NOT EXISTS l402_key ON l402_invoices(key_hash, request_hash) WHERE key_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS l402_expiry ON l402_invoices(state, expires_at);
    CREATE INDEX IF NOT EXISTS l402_answer ON l402_invoices(answer_token_hash)`);

  const byToken = db.prepare('SELECT * FROM l402_invoices WHERE token_hash=?');
  const byPreimage = db.prepare('SELECT * FROM l402_preimages WHERE preimage=?');
  const byAnswer = db.prepare('SELECT * FROM l402_invoices WHERE answer_token_hash=? ORDER BY created_at DESC, rowid DESC');
  const insertInvoice = db.prepare('INSERT INTO l402_invoices(token,token_hash,request_id,request_hash,key_hash,answer_token_hash,model,resource_url,response,usage,atomic,amount_sats,bolt11,payment_hash,usd_per_btc,rate_source,state,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const reservePreimage = db.prepare("INSERT OR IGNORE INTO l402_preimages(preimage,invoice_hash,request_id,state) VALUES(?,?,?,'settling')");
  const setInvoice = db.prepare('UPDATE l402_invoices SET state=?, receipt=? WHERE token=?');
  const setPreimage = db.prepare('UPDATE l402_preimages SET state=?, receipt=? WHERE preimage=?');
  // The uncertain marker, written after the quote is claimed and before anything
  // that could outlive this process (same meaning as in the x402 rail).
  const claimInvoice = db.prepare("UPDATE l402_invoices SET state='settlement_unknown' WHERE token=? AND state='quoted' AND expires_at>?");
  const pruneQuoted = db.prepare("DELETE FROM l402_invoices WHERE state='quoted' AND expires_at<?");
  // Cross-rail "one answer, one charge": the withheld answer of an unpaid call is
  // also journalled by the x402 rail, and this rail only ever reads/marks that row
  // while it is still `quoted`, so a completed x402 sale can never be clobbered.
  let answerState = null, retireAnswer = null;
  try {
    answerState = db.prepare('SELECT state FROM postpriced_invoices WHERE token_hash=?');
    retireAnswer = db.prepare("UPDATE postpriced_invoices SET state='rejected', receipt=? WHERE token_hash=? AND state='quoted'");
  } catch {
    // Standalone use without the x402 journal: no cross-rail guard is possible.
  }

  const failure = (status, error, requestId) => ({ status, headers: {}, body: { error, ...(requestId ? { requestId } : {}) } });
  const invoiceOf = (row, replay) => ({
    protocol: L402_PROTOCOL, scheme: L402_SCHEME, unit: 'sats',
    tariff_version: TARIFF.version,
    usage: JSON.parse(row.usage),
    amount_atomic: row.atomic, amount_usdc: formatAtomic(row.atomic),
    amount_sats: row.amount_sats, charged_sats: replay ? '0' : String(row.amount_sats), replayed: !!replay,
    usd_per_btc: row.usd_per_btc, price_source: row.rate_source, pricing_note: L402_PRICING_NOTE,
    bolt11: row.bolt11, payment_hash: row.payment_hash, resource_url: row.resource_url,
    settle_mode: issuer.settleMode,
    receipt: row.receipt ? JSON.parse(row.receipt) : null,
  });
  const success = (row, replay, mppChallengeId) => {
    const l402 = invoiceOf(row, replay);
    const storedReceipt = row.receipt ? JSON.parse(row.receipt) : null;
    const mppReceipt = mppChallengeId === undefined ? null : base64urlEncode(JSON.stringify({
      method: 'lightning', challengeId: mppChallengeId, reference: row.payment_hash,
      status: 'success', timestamp: storedReceipt?.settled_at ?? new Date().toISOString(),
    }));
    return { status: 200, headers: {
      'Content-Type': 'application/json', 'X-Request-ID': row.request_id,
      'X-Charged-Sats': l402.charged_sats, 'X-Idempotent-Replay': String(replay),
      'X-L402-Invoice': JSON.stringify(l402),
      'X-Usage-Input-Tokens': String(l402.usage.input_tokens), 'X-Usage-Output-Tokens': String(l402.usage.output_tokens),
      ...(mppReceipt ? { 'Payment-Receipt': mppReceipt, 'Cache-Control': 'private' } : {}),
    }, body: withL402Invoice(row.response, l402) };
  };
  const quoteBody = row => ({
    protocol: L402_PROTOCOL, scheme: L402_SCHEME, unit: 'sats',
    macaroon: row.token, invoice: row.bolt11, payment_hash: row.payment_hash,
    amount_sats: row.amount_sats, amount_usdc: formatAtomic(row.atomic), amount_atomic: row.atomic,
    usd_per_btc: row.usd_per_btc, price_source: row.rate_source, pricing_note: L402_PRICING_NOTE,
    settle_mode: issuer.settleMode, expires_at: row.expires_at, resource_url: row.resource_url,
    retry: `repeat the identical request with \`Authorization: L402 ${row.token}:<preimage>\``,
  });
  const challengeOf = row => {
    const mpp = { scheme: 'Payment', method: 'lightning', id: row.token, realm, request: mppRequestFor({ bolt11: row.bolt11, amountSats: row.amount_sats }), expires: new Date(row.expires_at).toISOString() };
    // One header, both schemes: native L402 first, MPP `Payment` second. MPP
    // clients split on the `Payment` boundary and ignore the rest.
    return { header: `${formatL402Challenge({ macaroon: row.token, invoice: row.bolt11 })}, ${formatMppChallenge({ token: row.token, bolt11: row.bolt11, amountSats: row.amount_sats, realm, expiresAt: row.expires_at })}`, body: { ...quoteBody(row), mpp } };
  };

  /**
   * Issues the L402 invoice for an answer the x402 rail just generated and
   * withheld. Returns `null` — never throws — when the issuer or the price feed is
   * unavailable, so the caller keeps its valid x402 challenge instead of failing a
   * request whose answer already exists.
   */
  async function issueFor({ base, model, atomic, usage, completion, requestId, requestHash, keyHash, x402Token }) {
    let price, amountSats;
    try {
      price = await withTimeout(readPrice(priceProvider), issuerTimeoutMs, 'the price feed');
      amountSats = Math.max(satsForAtomic(atomic, price.usd_micro), minSats);
    } catch { return null; }
    let invoice;
    try {
      invoice = await withTimeout(issuer.createInvoice({ amountSats, memo: `router.paymentrequired.com llm ${model}` }), issuerTimeoutMs, 'the invoice issuer');
    } catch { return null; }
    const bolt11 = invoice?.bolt11;
    const paymentHash = typeof invoice?.paymentHash === 'string' ? invoice.paymentHash.toLowerCase() : '';
    if (!L402_BOLT11.test(bolt11 ?? '') || !L402_PAYMENT_HASH.test(paymentHash)) return null;
    const expiresAt = Math.min(Number.isSafeInteger(invoice.expiresAt) ? invoice.expiresAt : Date.now() + invoiceTtlMs, Date.now() + invoiceTtlMs);
    if (expiresAt <= Date.now()) return null;
    const token = randomBytes(24).toString('hex');
    pruneQuoted.run(Date.now());
    try {
      insertInvoice.run(token, hash(token), requestId, requestHash, keyHash ?? null, hash(x402Token), model, `${base}?invoice=${token}`, JSON.stringify(completion), JSON.stringify(usage), String(atomic), amountSats, bolt11, paymentHash, String(price.usd_per_btc), price.source, 'quoted', expiresAt);
    } catch { return null; }
    return challengeOf(byToken.get(hash(token)));
  }

  /** The still-payable challenge for an answer already quoted (idempotent replay). */
  function challengeFor(x402Token) {
    const row = byAnswer.get(hash(x402Token));
    if (!row || row.state !== 'quoted' || row.expires_at <= Date.now()) return null;
    return challengeOf(row);
  }

  /**
   * Paid retry: `Authorization: L402 <token>:<preimage>`. The preimage is checked
   * against the payment_hash of the invoice we issued, the quote is claimed
   * atomically (expiry rechecked) and the withheld answer is released. A second
   * presentation of the same proof is a zero-charge replay; an invoice whose
   * outcome is unknown is never re-settled automatically.
   */
  async function settlePaid(authorization, requestHash, keyHash) {
    // Accept the native form (`L402 <token>:<preimage>` or bare) and the MPP form
    // (`Payment <base64url credential>`). The MPP credential echoes the challenge;
    // its invoice is bound to the row's own BOLT11 after the row loads.
    let token, preimage, mppInvoice, mppChallenge;
    const parsed = parseL402Authorization(authorization);
    if (parsed) ({ token, preimage } = parsed);
    else {
      const mpp = parseMppAuthorization(authorization);
      if (!mpp) return failure(402, 'invalid_l402');
      ({ token, preimage } = mpp);
      mppInvoice = mpp.invoice;
      mppChallenge = mpp.challenge;
    }
    const tokenHash = hash(token);
    const row = byToken.get(tokenHash);
    // The token is a private capability: it only ever pays the body it was quoted for.
    if (!row || row.request_hash !== requestHash) return failure(402, 'invalid_l402');
    if (mppInvoice !== undefined) {
      const expected = { id: row.token, realm, method: 'lightning', intent: 'charge', request: mppRequestFor({ bolt11: row.bolt11, amountSats: row.amount_sats }), expires: new Date(row.expires_at).toISOString() };
      const fields = Object.keys(expected);
      if (Object.keys(mppChallenge).length !== fields.length || fields.some(key => mppChallenge[key] !== expected[key]) || mppInvoice !== row.bolt11) return failure(402, 'invalid_l402');
    }
    const proven = preimageOf(preimage);
    if (proven !== row.payment_hash) return failure(402, 'invalid_preimage', row.request_id);
    const known = byPreimage.get(preimage);
    if (row.state === 'completed' && row.receipt) {
      if ((keyHash && row.key_hash === keyHash) || (known?.state === 'completed' && known.invoice_hash === tokenHash)) return success(row, true, mppChallenge ? token : undefined);
      return failure(409, 'Invoice already paid; supply its private Idempotency-Key or the original preimage to recover the answer', row.request_id);
    }
    if (row.state === 'settlement_unknown') return failure(503, 'Settlement outcome unknown for this invoice; do not pay again', row.request_id);
    if (row.state === 'rejected') return failure(402, row.receipt ? (JSON.parse(row.receipt).errorReason ?? 'payment_rejected') : 'payment_rejected', row.request_id);
    if (row.state !== 'quoted' || row.expires_at < Date.now()) return failure(409, 'Invoice expired or is no longer payable; nothing was charged', row.request_id);
    // Cross-rail "one answer, one charge" is enforced atomically below: the twin's
    // state is read and the twin is retired inside the SAME transaction as the claim.
    // A cheap pre-check keeps the common already-sold case out of the write lock;
    // the authoritative recheck happens under BEGIN IMMEDIATE.
    const twinBefore = answerState?.get(row.answer_token_hash)?.state;
    if (twinBefore === 'completed') return failure(409, 'This answer was already delivered over the x402 rail for this invoice; nothing was charged', row.request_id);
    if (twinBefore === 'settlement_unknown') return failure(503, 'The x402 rail has an uncertain settlement for this answer; do not pay again', row.request_id);
    if (twinBefore === 'settling') return failure(409, 'A settlement for this answer is already pending on the x402 rail; do not pay again', row.request_id);
    // Optional, and deliberately unused by the PoC stub: an issuer that holds
    // rather than settles can expose `checkInvoice(paymentHash)`. It runs BEFORE
    // the claim so a down issuer is a retryable 503 with nothing claimed, and a
    // definite "not settled" leaves the quote payable for a later retry.
    if (typeof issuer.checkInvoice === 'function') {
      let confirmed;
      try { confirmed = await issuer.checkInvoice(row.payment_hash); }
      catch { return failure(503, 'Settlement confirmation unavailable; retry later; nothing was claimed', row.request_id); }
      if (confirmed?.settled === false || confirmed?.paid === false) return failure(402, confirmed.errorReason ?? 'invoice_not_settled', row.request_id);
    }
    const receipt = JSON.stringify({
      rail: L402_PROTOCOL, scheme: L402_SCHEME, settle_mode: issuer.settleMode,
      payment_hash: row.payment_hash, amount_sats: row.amount_sats, amount_atomic: row.atomic,
      usd_per_btc: row.usd_per_btc, price_source: row.rate_source, preimage_hash: proven,
      settled_at: new Date().toISOString(),
    });
    // One transaction: claim the quote, reserve the preimage, recheck + retire the
    // x402 twin, and mark both journal rows completed. Any violation rolls
    // everything back — there is no window in which both rails can sell the answer.
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!claimInvoice.run(token, Date.now()).changes || !reservePreimage.run(preimage, tokenHash, row.request_id).changes) {
        db.exec('ROLLBACK');
        const raced = byPreimage.get(preimage);
        if (raced?.state === 'completed' && raced.invoice_hash === tokenHash) return success(byToken.get(tokenHash), true, mppChallenge ? token : undefined);
        return failure(409, 'Invoice expired or a settlement is already pending; do not pay again', row.request_id);
      }
      const twinNow = answerState?.get(row.answer_token_hash)?.state;
      if (twinNow && twinNow !== 'quoted') {
        db.exec('ROLLBACK');
        if (twinNow === 'completed') return failure(409, 'This answer was already delivered over the x402 rail for this invoice; nothing was charged', row.request_id);
        if (twinNow === 'settlement_unknown') return failure(503, 'The x402 rail has an uncertain settlement for this answer; do not pay again', row.request_id);
        return failure(409, 'A settlement for this answer is already pending on the x402 rail; do not pay again', row.request_id);
      }
      if (twinNow === 'quoted' && !retireAnswer.run(JSON.stringify({ errorReason: 'answer_already_delivered_via_l402' }), row.answer_token_hash).changes) {
        db.exec('ROLLBACK');
        return failure(409, 'The answer changed state while settling; do not pay again', row.request_id);
      }
      setInvoice.run('completed', receipt, token); // receipt saved BEFORE the answer is released
      setPreimage.run('completed', receipt, preimage);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return success(byToken.get(tokenHash), false, mppChallenge ? token : undefined);
  }

  function recoverFor(x402Token, keyHash) {
    if (!keyHash) return null;
    const row = byAnswer.get(hash(x402Token));
    return row?.state === 'completed' && row.key_hash === keyHash ? success(row, true) : null;
  }

  return {
    protocol: L402_PROTOCOL,
    settleMode: issuer.settleMode,
    minSats,
    invoiceTtlMs,
    pricing: L402_PRICING_NOTE,
    modelIds: [...modelIds],
    revision,
    issueFor,
    challengeFor,
    settlePaid,
    recoverFor,
    invoiceOf,
    count: state => (state ? db.prepare('SELECT COUNT(*) AS n FROM l402_invoices WHERE state=?').get(state) : db.prepare('SELECT COUNT(*) AS n FROM l402_invoices').get()).n,
  };
}
