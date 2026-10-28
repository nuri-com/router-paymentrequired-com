// Fixed-price Germany tender search. The upstream result is prepared and withheld;
// one shared quote can be settled by direct-wallet x402 OR L402/MPP, never both.
import express from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAddress } from 'viem';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { decodeBolt11 } from './l402-issuer-arkade.mjs';
import { L402_BOLT11, L402_PAYMENT_HASH, formatL402Challenge, formatMppChallenge, parseL402Authorization, parseMppAuthorization, preimageHash, readPrice, satsForAtomic, withTimeout } from './l402-utils.mjs';

const BASE_NETWORK = 'eip155:8453';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

export const TENDERS_PATH = '/v1/tenders/search';
export const TENDERS_ENDPOINT = 'https://router.paymentrequired.com/v1/tenders/search';
export const TENDER_DEFAULTS = Object.freeze({ priceUSDC: '0.01', quoteTtlMs: 600000, maxOutstanding: 8 });
const RECOVERY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRICE = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/;
const NONCE_HEX = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_HEX = /^0x(?:[0-9a-fA-F]{2}){1,2048}$/;
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const bearerOf = req => {
  const raw = req.get('Authorization');
  return typeof raw === 'string' && /^Bearer [^\s]+$/.test(raw) ? raw.slice(7) : null;
};
const failure = (status, error, requestId, extra = {}) => ({ status, headers: {}, body: { error, ...(requestId ? { requestId } : {}), ...extra } });

export function normalizeTenderConfig(config = {}) {
  const merged = { ...TENDER_DEFAULTS, ...config };
  if (typeof merged.priceUSDC !== 'string' || !PRICE.test(merged.priceUSDC) || Number(merged.priceUSDC) <= 0) throw new Error('tenders.priceUSDC must be a positive decimal with at most 6 decimals');
  const [whole, fraction = ''] = merged.priceUSDC.split('.');
  const amountAtomic = (BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'))).toString();
  if (!Number.isSafeInteger(merged.quoteTtlMs) || merged.quoteTtlMs < 1000 || merged.quoteTtlMs > 600000) throw new Error('tenders.quoteTtlMs must be 1000-600000');
  if (!Number.isInteger(merged.maxOutstanding) || merged.maxOutstanding < 1 || merged.maxOutstanding > 100) throw new Error('tenders.maxOutstanding must be 1-100');
  return Object.freeze({ priceUSDC: merged.priceUSDC, amountAtomic, quoteTtlMs: merged.quoteTtlMs, maxOutstanding: merged.maxOutstanding });
}

export function validateTenderBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const allowed = ['q', 'sector', 'lifecycle', 'lifecycle_mode', 'published_days', 'sort', 'page', 'per_page'];
  const unknown = Object.keys(body).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unsupported field(s): ${unknown.join(', ')}`);
  const out = {};
  if (body.q !== undefined) {
    if (typeof body.q !== 'string' || body.q.length > 200) throw new Error('q must be a string of at most 200 characters');
    out.q = body.q;
  }
  if (body.sector !== undefined) {
    if (!Array.isArray(body.sector) || !body.sector.length || body.sector.length > 10 || body.sector.some(v => typeof v !== 'string' || !v.length || v.length > 100)) throw new Error('sector must contain 1-10 non-empty strings');
    out.sector = [...body.sector];
  }
  if (body.lifecycle !== undefined) {
    if (!Array.isArray(body.lifecycle) || !body.lifecycle.length || body.lifecycle.some(v => !['open', 'awarded', 'cancelled', 'planned'].includes(v))) throw new Error('Invalid lifecycle');
    out.lifecycle = [...body.lifecycle];
  }
  if (body.lifecycle_mode !== undefined) {
    if (!['is', 'is_not'].includes(body.lifecycle_mode)) throw new Error('Invalid lifecycle_mode');
    out.lifecycle_mode = body.lifecycle_mode;
  }
  if (body.published_days !== undefined) {
    if (![1, 7, 30, 90, 365].includes(body.published_days)) throw new Error('Invalid published_days');
    out.published_days = body.published_days;
  }
  if (body.sort !== undefined) {
    if (!['relevance', 'deadline', 'published_desc', 'added_desc'].includes(body.sort)) throw new Error('Invalid sort');
    out.sort = body.sort;
  }
  if (body.page !== undefined) {
    if (!Number.isInteger(body.page) || body.page < 1 || body.page > 1000) throw new Error('page must be an integer 1-1000');
    out.page = body.page;
  }
  if (body.per_page !== undefined) {
    if (!Number.isInteger(body.per_page) || body.per_page < 1 || body.per_page > 50) throw new Error('per_page must be an integer 1-50');
    out.per_page = body.per_page;
  }
  return out;
}

async function readCapped(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_UPSTREAM_BYTES) { await response.body?.cancel(); throw new Error('Upstream response too large'); }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPSTREAM_BYTES) { await reader.cancel(); throw new Error('Upstream response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function mountTenderSearch(app, {
  db, sellerAddress, facilitator, apiKey, ownerBearer, arkade,
  config, endpoint = TENDERS_ENDPOINT, upstreamUrl = 'https://app.selltostate.com/api/v1/search',
  fetchImpl = globalThis.fetch, issuer: injectedIssuer, priceProvider: injectedPriceProvider,
} = {}) {
  if (!app || !db || !facilitator || typeof facilitator.verify !== 'function' || typeof facilitator.settle !== 'function') throw new Error('Tender gate requires app, db and facilitator');
  if (!isAddress(sellerAddress) || typeof apiKey !== 'string' || !apiKey.length) throw new Error('Tender gate requires seller and SELLTOSTATE_API_KEY');
  const policy = normalizeTenderConfig(config);
  const resource = new URL(endpoint);
  const upstream = new URL(upstreamUrl);
  if (resource.protocol !== 'https:' || resource.pathname !== TENDERS_PATH || resource.search || resource.hash) throw new Error('Canonical HTTPS tender resource required');
  if (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(upstream.hostname))) throw new Error('Tender upstream must be HTTPS or loopback');
  const priced = await new ExactEvmScheme().parsePrice(`$${policy.priceUSDC}`, BASE_NETWORK);
  if (!sameAddress(priced.asset, BASE_USDC) || priced.amount !== policy.amountAtomic) throw new Error('Unexpected tender USDC price');
  const requirements = { scheme: 'exact', network: BASE_NETWORK, amount: priced.amount, asset: priced.asset, payTo: sellerAddress, maxTimeoutSeconds: 600, extra: { ...priced.extra, assetTransferMethod: 'eip3009' } };

  let issuer = injectedIssuer;
  let priceProvider = injectedPriceProvider;
  if (!issuer && arkade) {
    const arkadeIssuer = await import('./l402-issuer-arkade.mjs');
    issuer = await arkadeIssuer.createIssuer({ ...arkade, fetchImpl });
    priceProvider ??= arkadeIssuer.createPriceProvider({ fetchImpl });
  }
  if (issuer && (issuer.settleMode !== 'direct' && issuer.settleMode !== 'hold')) throw new Error('Lightning issuer must declare direct or hold settlement');
  if (issuer && typeof priceProvider !== 'function') throw new Error('Lightning issuer requires a BTC/USD priceProvider');

  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS tender_quotes (
      token TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, response TEXT NOT NULL,
      atomic TEXT NOT NULL, state TEXT NOT NULL, rail TEXT, receipt TEXT,
      amount_sats INTEGER, bolt11 TEXT, payment_hash TEXT, usd_per_btc TEXT,
      rate_source TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS tender_nonces (
      nonce TEXT PRIMARY KEY, token_hash TEXT NOT NULL, request_id TEXT NOT NULL,
      state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS tender_preimages (
      preimage_hash TEXT PRIMARY KEY, token_hash TEXT NOT NULL, request_id TEXT NOT NULL,
      state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS tender_expiry ON tender_quotes(state, expires_at);`);
  const sql = {
    byKey: db.prepare('SELECT * FROM tender_quotes WHERE key_hash=?'),
    byToken: db.prepare('SELECT * FROM tender_quotes WHERE token_hash=?'),
    byNonce: db.prepare('SELECT * FROM tender_nonces WHERE nonce=?'),
    byPreimage: db.prepare('SELECT * FROM tender_preimages WHERE preimage_hash=?'),
    insert: db.prepare('INSERT INTO tender_quotes(token,token_hash,request_id,request_hash,key_hash,response,atomic,state,amount_sats,bolt11,payment_hash,usd_per_btc,rate_source,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
    claimX402: db.prepare("UPDATE tender_quotes SET state='settlement_unknown',rail='x402' WHERE token=? AND state='quoted' AND expires_at>?"),
    claimL402: db.prepare("UPDATE tender_quotes SET state='completed',rail='l402',receipt=? WHERE token=? AND state='quoted' AND expires_at>?"),
    setQuote: db.prepare('UPDATE tender_quotes SET state=?,rail=?,receipt=? WHERE token=?'),
    reserveNonce: db.prepare("INSERT OR IGNORE INTO tender_nonces(nonce,token_hash,request_id,state) VALUES(?,?,?,'settlement_unknown')"),
    reclaimNonce: db.prepare("UPDATE tender_nonces SET token_hash=?,request_id=?,state='settlement_unknown',receipt=NULL WHERE nonce=? AND state='rejected'"),
    setNonce: db.prepare('UPDATE tender_nonces SET state=?,receipt=? WHERE nonce=?'),
    reservePreimage: db.prepare("INSERT OR IGNORE INTO tender_preimages(preimage_hash,token_hash,request_id,state,receipt) VALUES(?,?,?,'completed',?)"),
  };
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const success = (row, replay) => {
    const receipt = row.receipt ? JSON.parse(row.receipt) : {};
    const headers = { 'Content-Type': 'application/json', 'X-Request-ID': row.request_id, 'X-Idempotent-Replay': String(replay) };
    if (row.rail === 'x402') {
      headers['X-Charged-USDC'] = replay ? '0' : policy.priceUSDC;
      headers['PAYMENT-RESPONSE'] = encodePaymentResponseHeader(receipt);
    } else {
      headers['X-Charged-Sats'] = replay ? '0' : String(row.amount_sats);
      headers['X-L402-Receipt'] = JSON.stringify(receipt);
    }
    return { status: 200, headers, body: JSON.parse(row.response) };
  };
  const challenge = (row, error = 'payment_required') => {
    const paymentRequired = {
      x402Version: 2,
      resource: { url: `${endpoint}?invoice=${row.token}`, description: `Germany government tender search; fixed ${policy.priceUSDC} USDC or Lightning sats per prepared JSON result; direct wallet, no Gateway deposit; repeat the identical body and private Idempotency-Key`, mimeType: 'application/json' },
      accepts: [requirements],
    };
    const lightning = row.bolt11 ? { macaroon: row.token, invoice: row.bolt11, amount_sats: row.amount_sats, amount_usdc: policy.priceUSDC, usd_per_btc: row.usd_per_btc, price_source: row.rate_source, expires_at: row.expires_at } : null;
    const headers = { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired) };
    if (lightning) headers['WWW-Authenticate'] = `${formatL402Challenge({ macaroon: row.token, invoice: row.bolt11 })}, ${formatMppChallenge({ token: row.token, bolt11: row.bolt11, amountSats: row.amount_sats, realm: resource.host, expiresAt: row.expires_at })}`;
    return { status: 402, headers, body: { error, requestId: row.request_id, invoice: row.token, ...(lightning ? { lightning } : {}) } };
  };

  const fetchTenders = async body => {
    const url = new URL(upstream);
    url.searchParams.set('scope', 'tenders');
    url.searchParams.set('country', 'Germany');
    for (const [key, value] of Object.entries(body)) {
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
      else url.searchParams.set(key, String(value));
    }
    const response = await fetchImpl(url, { headers: { Accept: 'application/json', 'x-api-key': apiKey }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    const text = await readCapped(response);
    if (!response.ok) throw new Error(`Tender upstream answered ${response.status}`);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.error) throw new Error('Tender upstream returned no valid result');
    return parsed;
  };

  const prepare = async (body, requestHash, keyHash) => {
    const outstanding = db.prepare("SELECT COUNT(*) AS n FROM tender_quotes WHERE state='quoted' AND expires_at>?").get(Date.now()).n;
    if (outstanding >= policy.maxOutstanding) return failure(429, 'Too many unpaid tender quotes; nothing was charged');
    const requestId = randomUUID();
    let response;
    try { response = await fetchTenders(body); }
    catch { return failure(502, 'Tender upstream failed; nothing was charged', requestId); }
    const token = randomBytes(24).toString('hex');
    const expiresAt = Date.now() + policy.quoteTtlMs;
    let lightning = { amountSats: null, bolt11: null, paymentHash: null, usdPerBtc: null, rateSource: null };
    if (issuer) {
      try {
        const price = await withTimeout(readPrice(priceProvider), 15000);
        const amountSats = Math.max(1, satsForAtomic(policy.amountAtomic, price.usdMicro));
        const invoice = await withTimeout(issuer.createInvoice({ amountSats, memo: 'Germany tender search' }), 15000);
        if (!L402_BOLT11.test(invoice?.bolt11 ?? '')) throw new Error('Malformed Lightning invoice');
        const decoded = decodeBolt11(invoice.bolt11);
        const paymentHash = decoded.paymentHash;
        if (!L402_PAYMENT_HASH.test(paymentHash) || decoded.amountSats !== amountSats) throw new Error('Lightning invoice amount required and must match');
        if (typeof invoice?.paymentHash === 'string' && invoice.paymentHash.toLowerCase() !== paymentHash) throw new Error('Issuer payment hash disagrees with BOLT11');
        const invoiceExpiry = decoded.expiresAt;
        if (invoiceExpiry <= Date.now()) throw new Error('Expired Lightning invoice');
        lightning = { amountSats, bolt11: invoice.bolt11, paymentHash, usdPerBtc: String(price.usdPerBtc), rateSource: price.source, expiresAt: Math.min(expiresAt, invoiceExpiry) };
      } catch { /* x402 remains available when Lightning issuance degrades */ }
    }
    try {
      sql.insert.run(token, hash(token), requestId, requestHash, keyHash, JSON.stringify(response), policy.amountAtomic, 'quoted', lightning.amountSats, lightning.bolt11, lightning.paymentHash, lightning.usdPerBtc, lightning.rateSource, lightning.expiresAt ?? expiresAt);
    } catch {
      const raced = sql.byKey.get(keyHash);
      return raced ? challenge(raced) : failure(503, 'Could not persist tender quote; nothing was charged', requestId);
    }
    return challenge(sql.byToken.get(hash(token)));
  };

  const settleX402 = async (paymentHeader, row) => {
    let payment, token;
    try {
      if (typeof paymentHeader !== 'string' || paymentHeader.length > 8192) throw new Error('Oversized payment');
      payment = decodePaymentSignatureHeader(paymentHeader);
      const paid = new URL(payment.resource?.url);
      if (paid.origin !== resource.origin || paid.pathname !== TENDERS_PATH || paid.searchParams.size !== 1) throw new Error('Unknown resource');
      token = paid.searchParams.get('invoice');
      if (payment.x402Version !== 2 || token !== row.token) throw new Error('Wrong invoice');
      const accepted = payment.accepted;
      const auth = payment.payload?.authorization;
      if (!auth || !isAddress(auth.from) || !NONCE_HEX.test(auth.nonce) || !SIGNATURE_HEX.test(payment.payload?.signature ?? '')) throw new Error('Malformed payment');
      if (accepted?.scheme !== 'exact' || accepted.network !== BASE_NETWORK || accepted.amount !== row.atomic || !sameAddress(accepted.asset, BASE_USDC) || !sameAddress(accepted.payTo, sellerAddress)) throw new Error('Payment requirements mismatch');
      if (accepted.extra?.name !== 'USD Coin' || accepted.extra?.version !== '2' || accepted.extra?.assetTransferMethod !== 'eip3009' || !sameAddress(auth.to, sellerAddress) || auth.value !== row.atomic) throw new Error('Payment authorization mismatch');
    } catch { return failure(402, 'invalid_payment', row.request_id); }
    const auth = payment.payload.authorization;
    const nonce = `${BASE_NETWORK}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
    const bound = sql.byNonce.get(nonce);
    if (bound && bound.token_hash !== row.token_hash) return failure(409, 'Payment nonce belongs to another tender quote; nothing was charged', bound.request_id);
    if (bound && bound.state !== 'rejected') return failure(bound.state === 'settlement_unknown' ? 503 : 409, 'Payment nonce is already pending or used; do not pay again', bound.request_id);
    let verification;
    try { verification = await facilitator.verify(payment, requirements); }
    catch { return failure(503, 'Payment verification unavailable; no settlement submitted', row.request_id); }
    if (verification?.isValid !== true) return challenge(row, verification?.invalidReason || 'invalid_payment');
    const payer = verification.payer ?? auth.from;
    if (!sameAddress(payer, auth.from)) return failure(402, 'unexpected_verified_payer', row.request_id);
    try {
      transaction(() => {
        const claimed = sql.claimX402.run(row.token, Date.now()).changes;
        const reserved = sql.reclaimNonce.run(row.token_hash, row.request_id, nonce).changes || sql.reserveNonce.run(nonce, row.token_hash, row.request_id).changes;
        if (!claimed || !reserved) throw new Error('quote_already_claimed');
      });
    } catch { return failure(409, 'Tender quote is already settling or delivered on another rail; do not pay again', row.request_id); }
    let settlement;
    try { settlement = await facilitator.settle(payment, requirements); }
    catch { return failure(503, 'Settlement outcome unknown; result retained; do not pay again', row.request_id); }
    if (settlement?.success === false && settlement.errorReason !== 'settlement_pending' && !settlement.transaction) {
      transaction(() => {
        sql.setQuote.run('quoted', null, null, row.token);
        sql.setNonce.run('rejected', JSON.stringify(settlement), nonce);
      });
      return challenge(sql.byToken.get(row.token_hash), settlement.errorReason || 'payment_rejected');
    }
    if (settlement?.success !== true || typeof settlement.transaction !== 'string' || !settlement.transaction || (settlement.network !== undefined && settlement.network !== BASE_NETWORK) || !sameAddress(settlement.payer ?? payer, payer) || (settlement.amount !== undefined && String(settlement.amount) !== row.atomic)) {
      return failure(503, 'Settlement outcome unknown or malformed; result retained; do not pay again', row.request_id);
    }
    settlement = { ...settlement, payer: settlement.payer ?? payer, network: settlement.network ?? BASE_NETWORK };
    transaction(() => {
      sql.setQuote.run('completed', 'x402', JSON.stringify(settlement), row.token);
      sql.setNonce.run('completed', JSON.stringify(settlement), nonce);
    });
    return success(sql.byToken.get(row.token_hash), false);
  };

  const settleLightning = async (authorization, row) => {
    let parsed = parseL402Authorization(authorization);
    let mppInvoice;
    if (!parsed) {
      const mpp = parseMppAuthorization(authorization);
      if (!mpp) return failure(402, 'invalid_l402', row.request_id);
      parsed = mpp;
      mppInvoice = mpp.invoice;
    }
    if (parsed.token !== row.token || !row.bolt11 || (mppInvoice !== undefined && mppInvoice !== row.bolt11)) return failure(402, 'invalid_l402', row.request_id);
    const proofHash = preimageHash(parsed.preimage);
    if (proofHash !== row.payment_hash) return failure(402, 'invalid_preimage', row.request_id);
    if (row.state !== 'quoted' || row.expires_at <= Date.now()) return failure(409, 'Lightning invoice expired or is no longer payable; nothing was charged', row.request_id);
    if (typeof issuer?.checkInvoice === 'function') {
      let confirmed;
      try { confirmed = await issuer.checkInvoice(row.payment_hash); }
      catch { return failure(503, 'Lightning confirmation unavailable; retry later; nothing was claimed', row.request_id); }
      if (confirmed?.settled === false || confirmed?.paid === false) return failure(402, confirmed.errorReason || 'invoice_not_settled', row.request_id);
    }
    const receipt = JSON.stringify({ rail: 'l402', scheme: 'bolt11', settle_mode: issuer?.settleMode ?? 'unknown', payment_hash: row.payment_hash, amount_sats: row.amount_sats, amount_atomic: row.atomic, usd_per_btc: row.usd_per_btc, price_source: row.rate_source });
    try {
      transaction(() => {
        if (!sql.claimL402.run(receipt, row.token, Date.now()).changes || !sql.reservePreimage.run(proofHash, row.token_hash, row.request_id, receipt).changes) throw new Error('quote_already_claimed');
      });
    } catch {
      const known = sql.byPreimage.get(proofHash);
      if (known?.state === 'completed' && known.token_hash === row.token_hash) return success(sql.byToken.get(row.token_hash), true);
      return failure(409, 'Tender quote is already settling or delivered on another rail; do not pay again', row.request_id);
    }
    return success(sql.byToken.get(row.token_hash), false);
  };

  let generating = 0;
  const pendingKeys = new Set();
  const handler = async (req, res) => {
    let body;
    try { body = validateTenderBody(req.body); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    if (ownerBearer && sameSecret(bearerOf(req), ownerBearer)) {
      try { return res.status(200).json(await fetchTenders(body)); }
      catch { return res.status(502).json({ error: 'Tender upstream failed; nothing was charged' }); }
    }
    const rawKey = req.get('Idempotency-Key');
    if (!RECOVERY_KEY.test(rawKey ?? '')) return res.status(400).json({ error: 'Idempotency-Key must be a private random UUIDv4' });
    const keyHash = hash(rawKey.toLowerCase());
    const requestHash = hash(JSON.stringify(body));
    const existing = sql.byKey.get(keyHash);
    if (existing && existing.request_hash !== requestHash) return res.status(400).json({ error: 'Idempotency-Key belongs to a different request', requestId: existing.request_id });
    if (existing?.state === 'completed') return res.status(200).set(success(existing, true).headers).json(JSON.parse(existing.response));
    if (existing?.state === 'settlement_unknown') return res.status(503).json({ error: 'Settlement outcome unknown; do not pay again', requestId: existing.request_id });
    if (existing?.state === 'settling') return res.status(409).json({ error: 'Tender quote is already settling', requestId: existing.request_id });
    if (existing && existing.state === 'quoted' && existing.expires_at <= Date.now()) return res.status(409).json({ error: 'Tender quote expired; use a new Idempotency-Key', requestId: existing.request_id });
    let result;
    const authorization = req.get('Authorization') ?? '';
    const paymentHeader = req.get('PAYMENT-SIGNATURE');
    if (existing && /^(?:L402\s|Payment\s)/.test(authorization)) result = await settleLightning(authorization, existing);
    else if (existing && paymentHeader) result = await settleX402(paymentHeader, existing);
    else if (existing) result = challenge(existing);
    else {
      if (pendingKeys.has(keyHash) || generating >= 2) return res.status(429).json({ error: 'Tender request already generating or capacity reached; nothing was charged' });
      pendingKeys.add(keyHash);
      generating++;
      try { result = await prepare(body, requestHash, keyHash); }
      finally { pendingKeys.delete(keyHash); generating--; }
    }
    return res.status(result.status).set(result.headers).json(result.body);
  };

  const limits = { path: TENDERS_PATH, country: 'Germany', scope: 'tenders', price: { currency: 'USDC', amount: policy.priceUSDC, amount_atomic: policy.amountAtomic, basis: 'fixed_per_search' }, rails: ['x402 exact Base', ...(issuer ? ['L402', 'MPP Lightning'] : [])], fields: ['q', 'sector', 'lifecycle', 'lifecycle_mode', 'published_days', 'sort', 'page', 'per_page'], per_page_max: 50, quote_ttl_ms: policy.quoteTtlMs, daily_email: false };
  app.get('/v1/tenders/limits', (_req, res) => res.json(limits));
  app.post(TENDERS_PATH, express.json({ limit: '16kb', strict: true }), (req, res, next) => { handler(req, res).catch(next); });
  return { path: TENDERS_PATH, endpoint, policy, limits, lightning: !!issuer };
}
