// orbs-gate.mjs
//
// Paid orbs on router.paymentrequired.com. An orb is one isolated, memoryless
// Hermes CLI sandbox; the compute runs on the separate agent box behind `orbd`
// (see orbs/README.md). This module never runs an orb itself: it sells one orb
// per payment and proxies the per-orb token routes to orbd.
//
// Rail: the SAME fixed-price Circle Gateway pattern as gateway-chat.mjs (official
// `createGatewayMiddleware(...).require(price)`). The paid work, here "orbd
// accepted the orb", happens in onAfterVerify: AFTER the facilitator verified the
// authorization and BEFORE any settlement. A failed create aborts settlement; a
// definitively rejected settlement kills the orb again. An unsigned request gets
// the 402 challenge from the middleware and never reaches orbd.
//
// Owner path: /v1/internal/orbs* is free behind INTERNAL_BEARER and forwards to
// orbd as admin with no paid caps. The owner bearer is used ONLY for the paid
// create and the owner routes; the public token routes forward the caller's own
// per-orb token and nothing else (no client header is ever passed through).
//
// Ownership: this file owns /v1/orbs*, /v1/internal/orbs* and the `orb_payments`
// table. It never writes another rail's journal.

import express from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAddress } from 'viem';
import { createGatewayMiddleware } from '@circle-fin/x402-batching/server';

export const ORBS_PATH = '/v1/orbs';
export const ORBS_INTERNAL_PATH = '/v1/internal/orbs';
export const ORBS_ENDPOINT = 'https://router.paymentrequired.com/v1/orbs';
export const ORBS_FACILITATOR = 'https://gateway-api.circle.com';
export const ORBS_DEFAULTS = Object.freeze({
  priceUSDC: '0.05',
  models: ['mimo-v2.6-flash', 'muse-spark-1.3', 'gpt-5.6-luna'],
  maxTtlS: 600,
  maxCalls: 100,
});
export const ORB_TASK_CHARS = 8000;

const ORB_ID = /^orb-[0-9a-f]{12}$/;
const ORB_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const RECOVERY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NONCE_HEX = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_HEX = /^0x[0-9a-fA-F]{130}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const PRICE = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/;
const PAYMENT_HEADER_MAX = 8192;
const ORBD_TIMEOUT_MS = 20000;

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const hash = value => createHash('sha256').update(value).digest('hex');
const nullish = value => (value === undefined ? null : value);
const failure = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const bearerOf = req => {
  const raw = req.get('Authorization');
  return typeof raw === 'string' && /^Bearer [^\s]+$/.test(raw) ? raw.slice(7) : null;
};

/** Validates and freezes the paid-orb policy from the deployment config. */
export function normalizeOrbsConfig(config = {}) {
  const merged = { ...ORBS_DEFAULTS, ...config };
  if (typeof merged.priceUSDC !== 'string' || !PRICE.test(merged.priceUSDC) || Number(merged.priceUSDC) <= 0) throw new Error('orbs.priceUSDC must be a positive decimal USDC string with at most 6 decimals');
  const atomic = (() => {
    const [whole, frac = ''] = merged.priceUSDC.split('.');
    return (BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, '0'))).toString();
  })();
  if (!Array.isArray(merged.models) || merged.models.length < 1 || merged.models.length > 64) throw new Error('orbs.models must list 1-64 model ids');
  for (const id of merged.models) if (typeof id !== 'string' || !MODEL_ID.test(id)) throw new Error('Invalid orbs model id');
  if (new Set(merged.models).size !== merged.models.length) throw new Error('Duplicate orbs model id');
  if (!Number.isInteger(merged.maxTtlS) || merged.maxTtlS < 30 || merged.maxTtlS > 600) throw new Error('orbs.maxTtlS must be 30-600');
  if (!Number.isInteger(merged.maxCalls) || merged.maxCalls < 1 || merged.maxCalls > 100) throw new Error('orbs.maxCalls must be 1-100');
  return Object.freeze({ priceUSDC: merged.priceUSDC, amountAtomic: atomic, models: Object.freeze([...merged.models]), maxTtlS: merged.maxTtlS, maxCalls: merged.maxCalls });
}

/** The ONLY accepted public create body: { task, model?, ttl_s? }. */
export function validateOrbBody(body, policy) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const unknown = Object.keys(body).filter(k => !['task', 'model', 'ttl_s'].includes(k));
  if (unknown.length) throw new Error(`Unsupported field(s): ${unknown.join(', ')}`);
  const task = typeof body.task === 'string' ? body.task.trim() : '';
  if (!task) throw new Error('task (non-empty string) is required');
  if (task.length > ORB_TASK_CHARS) throw new Error(`task longer than ${ORB_TASK_CHARS} characters`);
  const model = body.model ?? policy.models[0];
  if (!policy.models.includes(model)) throw new Error(`model must be one of ${policy.models.join(', ')}`);
  const ttl = body.ttl_s ?? policy.maxTtlS;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > policy.maxTtlS) throw new Error(`ttl_s must be an integer 30-${policy.maxTtlS}`);
  return { task, model, ttl_s: ttl };
}

/**
 * Mounts the paid and owner orb routes. Call BEFORE any app-wide JSON parser with a
 * smaller limit, so the owner route can carry admin input files.
 */
export function mountOrbs(app, {
  db,
  sellerAddress,
  orbdUrl,
  ownerBearer,
  config,
  facilitatorUrl = ORBS_FACILITATOR,
  endpoint = ORBS_ENDPOINT,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!app || typeof app.use !== 'function') throw new Error('mountOrbs requires an Express app');
  if (!db || typeof db.prepare !== 'function') throw new Error('mountOrbs requires the shared SQLite database');
  if (!isAddress(sellerAddress)) throw new Error('A valid seller address is required');
  if (typeof ownerBearer !== 'string' || ownerBearer.length < 16) throw new Error('INTERNAL_BEARER (owner bearer, 16+ chars) is required for orbs');
  const orbd = new URL(orbdUrl);
  const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(orbd.hostname);
  if (!(orbd.protocol === 'https:' || (orbd.protocol === 'http:' && loopback)) || orbd.search || orbd.hash || orbd.username || orbd.password) throw new Error('ORBD_URL must be an https origin (or http loopback for tests)');
  const orbdBase = orbd.href.replace(/\/+$/, '');
  const resource = new URL(endpoint);
  if (resource.protocol !== 'https:' || resource.pathname !== ORBS_PATH || resource.search || resource.hash) throw new Error('Canonical HTTPS orbs resource URL required');
  const policy = normalizeOrbsConfig(config);
  const facilitator = new URL(facilitatorUrl);

  db.exec(`
    CREATE TABLE IF NOT EXISTS orb_payments (
      nonce TEXT PRIMARY KEY,
      logical_key TEXT UNIQUE,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      payer TEXT,
      network TEXT,
      asset TEXT,
      state TEXT NOT NULL,
      orb TEXT,
      receipt TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const sql = {
    byNonce: db.prepare('SELECT * FROM orb_payments WHERE nonce=?'),
    byKey: db.prepare('SELECT * FROM orb_payments WHERE logical_key=?'),
    claim: db.prepare("INSERT OR IGNORE INTO orb_payments(nonce, logical_key, request_id, request_hash, payer, network, asset, state) VALUES(?,?,?,?,?,?,?,'creating')"),
    mark: db.prepare('UPDATE orb_payments SET state=?, orb=?, receipt=? WHERE nonce=?'),
  };

  // ------------------------------------------------------------------ orbd client
  const orbdCall = async (method, path, { token, body } = {}) => {
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    // orbd treats a request WITHOUT this header as loopback admin. Caddy on the agent
    // box overwrites it anyway; setting it here keeps a per-orb token a per-orb token
    // even if ORBD_URL ever points past Caddy. The owner bearer still opens admin.
    if (token !== ownerBearer) headers['X-Orb-Public'] = '1';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(orbdBase + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(ORBD_TIMEOUT_MS),
    });
    const text = await response.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text.slice(0, 300) || response.statusText }; }
    return { status: response.status, json };
  };
  const createOrb = async body => {
    const { status, json } = await orbdCall('POST', '/v1/orbs', { token: ownerBearer, body: { ...body, max_calls: policy.maxCalls } });
    if (status !== 200) throw new Error(`orbd refused the orb (HTTP ${status})`);
    if (!ORB_ID.test(json?.orb_id) || typeof json.token !== 'string' || !ORB_TOKEN.test(json.token)) throw new Error('orbd returned a malformed orb');
    if (json.model !== body.model || !(json.ttl_s <= policy.maxTtlS)) throw new Error('orbd did not apply the paid caps');
    if (json.max_calls !== undefined && json.max_calls > policy.maxCalls) throw new Error('orbd did not apply the paid call cap');
    return { orb_id: json.orb_id, token: json.token, model: json.model, ttl_s: json.ttl_s, max_calls: policy.maxCalls };
  };
  const killOrb = async orbId => {
    try { await orbdCall('DELETE', `/v1/orbs/${orbId}`, { token: ownerBearer }); } catch { /* reconciliation keeps the row */ }
  };

  // ---------------------------------------------------------------- payment gate
  const middleware = createGatewayMiddleware({
    sellerAddress,
    facilitatorUrl: facilitator.origin,
    description: `One isolated agent orb (Hermes CLI sandbox, no network, no memory). Fixed ${policy.priceUSDC} USDC per orb; up to ${policy.maxTtlS} s and ${policy.maxCalls} model steps; Circle Gateway funded wallet required; use a private UUIDv4 Idempotency-Key for free recovery of the orb id and token.`,
  });
  const requirePayment = middleware.require(`$${policy.priceUSDC}`);
  const als = new AsyncLocalStorage();
  const store = () => als.getStore();

  const persist = (ctx, state) => {
    if (ctx.nonce) sql.mark.run(state, ctx.orb ? JSON.stringify(ctx.orb) : null, nullish(ctx.receipt), ctx.nonce);
  };
  const paidBody = (orb, row, replay) => ({
    orb_id: orb.orb_id, token: orb.token, model: orb.model, ttl_s: orb.ttl_s, max_calls: orb.max_calls,
    status_url: `${ORBS_PATH}/${orb.orb_id}`, result_url: `${ORBS_PATH}/${orb.orb_id}/result`,
    x402: {
      protocol: 'x402-v2', scheme: 'exact', extra: { name: 'GatewayWalletBatched', version: '1' },
      network: row.network, asset: row.asset, payTo: sellerAddress, amount_atomic: policy.amountAtomic,
      price: policy.priceUSDC, price_basis: 'fixed_per_orb', charged_usdc: replay ? '0' : policy.priceUSDC,
      payer: row.payer, transaction: row.receipt ? JSON.parse(row.receipt).transaction ?? null : null, settled: true, replayed: !!replay,
    },
  });
  const sendPaid = (res, row, replay) => {
    const orb = JSON.parse(row.orb);
    res.status(200).set({
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-ID': row.request_id,
      'X-Charged-USDC': replay ? '0' : policy.priceUSDC, 'X-Idempotent-Replay': String(!!replay),
      ...(row.receipt ? { 'PAYMENT-RESPONSE': Buffer.from(row.receipt).toString('base64') } : {}),
    }).send(JSON.stringify(paidBody(orb, row, replay)));
  };
  const send = (res, result, requestId) => res.status(result.status).set({ 'Cache-Control': 'no-store', ...(requestId ? { 'X-Request-ID': requestId } : {}) }).json(result.body);

  middleware.onBeforeVerify(({ paymentPayload, requirements }) => {
    const ctx = store();
    if (!ctx) return undefined;
    try {
      const accepted = paymentPayload?.accepted;
      const auth = paymentPayload?.payload?.authorization;
      if (paymentPayload?.x402Version !== 2) throw new Error('Unsupported x402 version');
      if (paymentPayload?.resource?.url !== endpoint) throw new Error('Payment is bound to a different resource URL');
      if (!accepted || accepted.scheme !== 'exact' || accepted.network !== requirements.network) throw new Error('Accepted scheme/network mismatch');
      if (!sameAddress(accepted.asset, requirements.asset)) throw new Error('Accepted asset mismatch');
      if (!sameAddress(accepted.payTo, requirements.payTo) || !sameAddress(accepted.payTo, sellerAddress)) throw new Error('Accepted payTo mismatch');
      if (accepted.amount !== requirements.amount || accepted.amount !== policy.amountAtomic) throw new Error('Accepted amount mismatch');
      if (accepted.extra?.name !== requirements.extra?.name || String(accepted.extra?.version) !== String(requirements.extra?.version)) throw new Error('Accepted scheme metadata mismatch');
      if (!sameAddress(accepted.extra?.verifyingContract, requirements.extra?.verifyingContract)) throw new Error('Accepted Gateway contract mismatch');
      if (!auth || !isAddress(auth.from) || !sameAddress(auth.to, sellerAddress) || auth.value !== requirements.amount) throw new Error('Payment authorization does not match the fixed orb price');
      if (!NONCE_HEX.test(auth.nonce) || !SIGNATURE_HEX.test(paymentPayload.payload?.signature)) throw new Error('Malformed payment authorization');
      ctx.authorization = auth;
      ctx.network = requirements.network;
      ctx.asset = requirements.asset;
      return undefined;
    } catch (error) {
      ctx.fail(402, 'invalid_payment', { message: error.message });
      return { abort: true, reason: error.message };
    }
  });

  middleware.onAfterVerify(async ({ result }) => {
    const ctx = store();
    if (!ctx || ctx.override || !ctx.authorization) return undefined;
    try {
      const payer = result?.payer ?? ctx.authorization.from;
      if (!isAddress(payer) || !sameAddress(payer, ctx.authorization.from)) throw new Error('facilitator verified a different payer');
      ctx.payer = payer;
      ctx.nonce = `${ctx.network}:${payer.toLowerCase()}:${ctx.authorization.nonce.toLowerCase()}`;
      let claimed = false;
      try { claimed = Number(sql.claim.run(ctx.nonce, nullish(ctx.key), ctx.requestId, ctx.bodyHash, payer, ctx.network, ctx.asset).changes) === 1; } catch { claimed = false; }
      if (!claimed) {
        ctx.nonce = null; // never touch the row that won
        ctx.fail(409, 'authorization_already_used', { message: 'This payment authorization or Idempotency-Key was already used; no second orb and no second settlement' });
        return undefined;
      }
      // PAID WORK, still before any settlement: one orb, owner bearer, paid caps.
      ctx.orb = await createOrb(ctx.body);
      persist(ctx, 'settlement_unknown');
      ctx.ready = true;
    } catch (error) {
      ctx.ready = false;
      try { persist(ctx, 'unpaid_error'); } catch { /* never turn a journal error into a charge */ }
      ctx.fail(502, 'orb_create_failed', { message: `${error.message}; no payment submitted` });
    }
    return undefined;
  });

  middleware.onBeforeSettle(() => {
    const ctx = store();
    if (ctx?.ready && !ctx.override) return undefined;
    return { abort: true, reason: ctx?.reason ?? 'not_ready' };
  });

  middleware.onAfterSettle(async ({ result }) => {
    const ctx = store();
    if (!ctx) return undefined;
    const receipt = result && typeof result === 'object' ? result : {};
    ctx.receipt = JSON.stringify(receipt);
    try {
      if (receipt.success === true && typeof receipt.transaction === 'string' && receipt.transaction && sameAddress(receipt.payer ?? ctx.payer, ctx.payer) && (receipt.network === undefined || receipt.network === ctx.network)) {
        persist(ctx, 'completed');
        ctx.settled = true;
        return undefined;
      }
      const unknown = receipt.success !== false || receipt.errorReason === 'settlement_pending' || Boolean(receipt.transaction);
      if (unknown) {
        persist(ctx, 'settlement_unknown');
        ctx.fail(503, 'settlement_unknown', { message: 'Settlement outcome unknown; the orb is retained for reconciliation; do not pay again' });
      } else {
        // Definitively unpaid: the orb must not keep running for free.
        persist(ctx, 'payment_rejected');
        await killOrb(ctx.orb.orb_id);
        ctx.fail(402, 'payment_rejected', { message: receipt.errorReason ?? 'settlement rejected; the orb was killed' });
      }
    } catch (error) {
      ctx.fail(503, 'settlement_unknown', { message: `Receipt could not be journaled (${error.message}); do not pay again` });
    }
    return undefined;
  });

  middleware.onSettleFailure(() => {
    const ctx = store();
    if (!ctx) return undefined;
    try { persist(ctx, 'settlement_unknown'); } catch { /* keep the original error */ }
    ctx.fail(503, 'settlement_unknown', { message: 'Settlement request failed or its outcome is unknown; the orb is retained for reconciliation; do not pay again' });
    return undefined;
  });

  // Replay and conflict decisions that must happen BEFORE the payment gate.
  const preflight = (req, res, next) => {
    const paymentHeader = req.get('PAYMENT-SIGNATURE');
    let body = null, bodyError = null;
    try { body = validateOrbBody(req.body, policy); } catch (error) { bodyError = error.message; }
    const bodyHash = body ? hash(JSON.stringify(body)) : null;
    const rawKey = req.get('Idempotency-Key');
    let key = null, keyError = null;
    if (rawKey !== undefined) {
      if (!RECOVERY_KEY.test(rawKey)) keyError = 'Idempotency-Key must be a private random UUIDv4';
      else key = hash(rawKey.toLowerCase()); // only a hash of the private key is stored
    }
    if (body && !keyError) {
      const byKey = key ? sql.byKey.get(key) : undefined;
      if (byKey) {
        if (byKey.request_hash !== bodyHash) return send(res, failure(400, 'idempotency_key_reused', { message: 'This Idempotency-Key was already used for a different orb request' }), byKey.request_id);
        if (byKey.state === 'completed' && byKey.orb) return sendPaid(res, byKey, true);
        if (byKey.state === 'unpaid_error') return send(res, failure(502, 'orb_create_failed', { message: 'The previous attempt created no orb; no payment was submitted. Use a new Idempotency-Key.' }), byKey.request_id);
        return send(res, failure(409, 'request_in_flight', { message: 'This orb request is pending or needs reconciliation; do not pay again automatically' }), byKey.request_id);
      }
      if (paymentHeader !== undefined && paymentHeader.length <= PAYMENT_HEADER_MAX) {
        try {
          const payment = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
          const auth = payment?.payload?.authorization;
          if (auth?.nonce && typeof auth.from === 'string' && payment?.accepted?.network) {
            const row = sql.byNonce.get(`${payment.accepted.network}:${auth.from.toLowerCase()}:${String(auth.nonce).toLowerCase()}`);
            if (row) {
              // A payment signature is public calldata: it alone never releases an orb token.
              const error = row.state === 'completed' ? 'recovery_requires_private_key' : 'authorization_already_used';
              return send(res, failure(409, error, { message: 'This payment authorization was already used; no second orb and no second settlement' }), row.request_id);
            }
          }
        } catch { /* malformed: the payment gate rejects it */ }
      }
    }
    if (paymentHeader !== undefined) {
      if (bodyError) return send(res, failure(400, 'invalid_request', { message: bodyError }));
      if (keyError) return send(res, failure(400, 'invalid_request', { message: keyError }));
      if (paymentHeader.length > PAYMENT_HEADER_MAX) return send(res, failure(402, 'invalid_payment', { message: 'Payment header exceeds 8192 bytes' }));
    }
    req.orbBody = body;
    req.orbBodyHash = bodyHash;
    req.orbKey = key;
    next();
  };

  const guard = (req, res, next) => {
    const ctx = {
      requestId: randomUUID(), body: req.orbBody, bodyHash: req.orbBodyHash, key: req.orbKey,
      authorization: null, nonce: null, payer: null, network: null, asset: null, orb: null, receipt: null,
      ready: false, settled: false, override: null, reason: null,
    };
    ctx.fail = (status, error, extra = {}) => { ctx.reason = error; ctx.override = failure(status, error, { requestId: ctx.requestId, ...extra }); };
    const applyOverride = () => {
      if (!ctx.override || ctx.override.done) return false;
      ctx.override.done = true;
      res.removeHeader('PAYMENT-REQUIRED');
      res.removeHeader('PAYMENT-RESPONSE');
      res.statusCode = ctx.override.status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Request-ID', ctx.requestId);
      res.end(JSON.stringify(ctx.override.body));
      return true;
    };
    const end = res.end;
    res.end = function patchedEnd(chunk, encoding, callback) {
      res.end = end;
      if (applyOverride()) return res;
      if (res.statusCode === 500) {
        res.removeHeader('PAYMENT-REQUIRED');
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        return end.call(this, JSON.stringify({ error: 'payment_processing_unavailable', requestId: ctx.requestId, message: 'The payment facilitator is unavailable; no settlement was submitted' }), encoding, callback);
      }
      return end.call(this, chunk, encoding, callback);
    };
    als.run(ctx, async () => {
      const originalUrl = req.url;
      req.url = endpoint; // absolute HTTPS resource URL in the challenge, never the Host header
      try {
        await requirePayment(req, res, error => {
          if (error) return next(error);
          res.end = end;
          if (applyOverride()) return;
          if (!ctx.settled || !ctx.orb) {
            ctx.fail(503, 'settlement_unknown', { message: 'Settlement did not complete; the orb is retained for reconciliation' });
            return applyOverride();
          }
          sendPaid(res, sql.byNonce.get(ctx.nonce), false);
        });
      } finally { req.url = originalUrl; }
    });
  };

  // ------------------------------------------------------------- token proxying
  const relay = (res, { status, json }) => {
    if (status === 404 || status === 401 || status === 403) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Not found' });
    return res.status(status).set('Cache-Control', 'no-store').json(json);
  };
  const tokenRoute = (method, suffix) => async (req, res) => {
    const id = req.params.id;
    const token = bearerOf(req) ?? (typeof req.query.token === 'string' ? req.query.token : null);
    // Only the caller's own per-orb token is forwarded. The owner bearer is never
    // used on these routes, and presenting it here does not turn a caller into admin.
    if (!ORB_ID.test(id) || !token || !ORB_TOKEN.test(token) || sameSecret(token, ownerBearer)) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Not found' });
    try { return relay(res, await orbdCall(method, `/v1/orbs/${id}${suffix}`, { token })); }
    catch { return res.status(502).json({ error: 'orbd_unreachable' }); }
  };

  const owner = express.Router({ caseSensitive: true, strict: true });
  owner.use((req, res, next) => (sameSecret(bearerOf(req), ownerBearer) ? next() : res.status(401).set('Cache-Control', 'no-store').json({ error: 'Unauthorized' })));
  owner.use(express.json({ limit: '300kb', strict: true }));
  const ownerCall = (method, path, body) => async (req, res) => {
    const id = req.params.id;
    if (id !== undefined && !ORB_ID.test(id)) return res.status(404).json({ error: 'Not found' });
    try { return relay(res, await orbdCall(method, path(id), { token: ownerBearer, body: body ? req.body : undefined })); }
    catch { return res.status(502).json({ error: 'orbd_unreachable' }); }
  };
  owner.post('/', ownerCall('POST', () => '/v1/orbs', true));
  owner.get('/', ownerCall('GET', () => '/v1/orbs'));
  owner.get('/:id', ownerCall('GET', id => `/v1/orbs/${id}`));
  owner.get('/:id/result', ownerCall('GET', id => `/v1/orbs/${id}/result`));
  owner.delete('/:id', ownerCall('DELETE', id => `/v1/orbs/${id}`));

  const limits = { price: { currency: 'USDC', amount: policy.priceUSDC, amount_atomic: policy.amountAtomic, basis: 'fixed_per_orb' }, models: policy.models, default_model: policy.models[0], max_ttl_s: policy.maxTtlS, max_model_steps: policy.maxCalls, task_chars: ORB_TASK_CHARS, network: 'none', files: false, rail: 'x402 exact, Circle Gateway (GatewayWalletBatched)' };

  app.use(ORBS_INTERNAL_PATH, owner);
  app.get(`${ORBS_PATH}/limits`, (_req, res) => res.set('Cache-Control', 'no-store').json(limits));
  app.post(ORBS_PATH, express.json({ limit: '16kb', strict: true }), preflight, guard);
  app.get(`${ORBS_PATH}/:id`, tokenRoute('GET', ''));
  app.get(`${ORBS_PATH}/:id/result`, tokenRoute('GET', '/result'));
  app.delete(`${ORBS_PATH}/:id`, tokenRoute('DELETE', ''));

  return { path: ORBS_PATH, internalPath: ORBS_INTERNAL_PATH, endpoint, policy, limits };
}
