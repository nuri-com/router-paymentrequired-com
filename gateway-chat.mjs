// gateway-chat.mjs
//
// A second, independent paid surface on the SAME Express app and the SAME SQLite
// handle as the existing router: a FIXED-price, MULTI-NETWORK Circle Gateway LLM
// route. It is built on the OFFICIAL Circle middleware
// (`createGatewayMiddleware(...).require('$0.01')`) rather than a hand-rolled
// 402 / verify / settle path, so Gateway funds, the authorization validity window
// and the settlement semantics are exactly what Circle publishes.
//
// Why this is not a thin wrapper around the SDK:
//   * The SDK's hooks SWALLOW exceptions (`warnHookFailure`) and only support
//     `abort` from beforeVerify / beforeSettle. This module therefore never throws
//     out of a hook: it records the failure on a per-request context, returns an
//     explicit `{ abort: true, reason }`, and refuses to settle unless
//     `ctx.ready && !ctx.error`. A swallowed afterVerify error can never charge.
//   * Per-request state is bound with a native AsyncLocalStorage instance, because
//     the SDK hands its hooks only `{ paymentPayload, requirements, result }`.
//   * The paid answer is produced in `onAfterVerify`: AFTER the facilitator
//     verified the authorization, BEFORE any settlement side effect. A failed or
//     empty upstream answer aborts settlement, so nobody pays for nothing.
//   * `require()` derives `resource.url` from `req.url`. The wrapper temporarily
//     assigns the canonical absolute HTTPS endpoint to `req.url` and restores it,
//     so the 402 challenge carries a stable absolute resource URL and never
//     depends on an untrusted Host header.
//
// Scope / ownership: this file owns `GATEWAY_PATH` and the `gateway_chat*` tables
// only. It never writes the router's existing `payments` journal and never changes
// the direct-wallet metered path.

import express from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { isAddress } from 'viem';
import { BatchFacilitatorClient, createGatewayMiddleware } from '@circle-fin/x402-batching/server';

export const GATEWAY_PATH = '/v1/gateway/chat/completions';
export const GATEWAY_ENDPOINT = 'https://router.paymentrequired.com/v1/gateway/chat/completions';
export const GATEWAY_FACILITATOR = 'https://gateway-api.circle.com';
export const GATEWAY_PRICE = '$0.01';
export const GATEWAY_PRICE_USDC = '0.010000';
export const GATEWAY_AMOUNT_ATOMIC = '10000';
export const GATEWAY_MODELS = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'];
export const GATEWAY_MAX_TOKENS = Object.freeze({ min: 1, max: 128, default: 64 });
export const GATEWAY_UPSTREAM_PATH = '/v1/chat/completions';

const RECOVERY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NONCE_HEX = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_HEX = /^0x[0-9a-fA-F]{130}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const PAYMENT_HEADER_MAX = 8192;
const ANSWER_MAX_BYTES = 1048576;
const ANSWER_TTL_MS = 24 * 60 * 60 * 1000;
const PROVIDER_CONCURRENCY = 2;
const PROVIDER_QUEUE = 8;

const sameAddress = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const nullish = (value) => (value === undefined ? null : value);

const failure = (status, error, extra = {}) => ({
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: { error, ...extra },
});

const normalizeModels = (modelIds) => {
  const list = modelIds === undefined ? GATEWAY_MODELS : modelIds;
  if (!Array.isArray(list) || list.length < 1 || list.length > 256) throw new Error('modelIds must be an array of 1-256 model ids');
  for (const id of list) if (typeof id !== 'string' || !MODEL_ID.test(id)) throw new Error('Invalid model id');
  if (new Set(list).size !== list.length) throw new Error('Duplicate model id');
  return [...list];
};

const readPaymentHeader = (raw) => {
  if (typeof raw !== 'string' || !raw.length) throw new Error('Payment header required');
  if (raw.length > PAYMENT_HEADER_MAX) throw new Error('Payment header exceeds 8192 bytes');
  const text = Buffer.from(raw, 'base64').toString('utf8');
  if (Buffer.byteLength(text) > 16384) throw new Error('Payment header decodes to more than 16384 bytes');
  const payment = JSON.parse(text);
  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) throw new Error('Payment header must decode to a JSON object');
  return payment;
};

/**
 * Mounts the fixed-price Gateway route on an existing Express app.
 *
 * @param {import('express').Express} app
 * @param {object} config
 * @param {import('node:sqlite').DatabaseSync} config.db   shared router database
 * @param {string} config.sellerAddress                    checksummed Gateway seller
 * @param {string} config.upstreamKey                      private upstream bearer key
 * @param {string} config.upstreamUrl                      loopback inference endpoint
 * @param {string[]} [config.modelIds]                     priced model ids
 * @param {(body: unknown, modelIds: string[]) => object} config.validateBody  shared validator
 * @param {string} [config.facilitatorUrl]                 defaults to Circle Gateway mainnet
 * @param {string} [config.endpoint]                       canonical absolute HTTPS resource URL
 * @returns {object} an OpenAPI/documentation contract descriptor
 */
export function mountGatewayChat(app, {
  db,
  sellerAddress,
  upstreamKey,
  upstreamUrl = `http://127.0.0.1:4001${GATEWAY_UPSTREAM_PATH}`,
  modelIds,
  validateBody,
  facilitatorUrl = GATEWAY_FACILITATOR,
  endpoint = GATEWAY_ENDPOINT,
} = {}) {
  if (!app || typeof app.use !== 'function') throw new Error('mountGatewayChat requires an Express app');
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') throw new Error('mountGatewayChat requires the shared SQLite database');
  if (!isAddress(sellerAddress)) throw new Error('A valid seller address is required');
  if (typeof upstreamKey !== 'string' || !upstreamKey.length) throw new Error('A private upstream key is required');
  if (typeof validateBody !== 'function') throw new Error('The shared request validator is required');
  const pricedModels = normalizeModels(modelIds);

  const resource = new URL(endpoint);
  if (resource.protocol !== 'https:' || resource.pathname !== GATEWAY_PATH || resource.search || resource.hash || resource.username || resource.password) {
    throw new Error('Canonical HTTPS Gateway resource URL required');
  }
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== 'http:' || upstream.pathname !== GATEWAY_UPSTREAM_PATH) throw new Error('Upstream must be an HTTP inference endpoint');
  if (!['127.0.0.1', '::1', 'localhost'].includes(upstream.hostname)) throw new Error('Upstream must be loopback');
  const facilitator = new URL(facilitatorUrl);
  if (!['http:', 'https:'].includes(facilitator.protocol)) throw new Error('Facilitator URL must be HTTP(S)');

  // ---------------------------------------------------------------------------
  // Isolated journal. The router's `payments` table is never written here.
  //   gateway_chat        -> one row per PRIVATE idempotency key (paid recovery)
  //   gateway_chat_nonces -> one row per on-chain authorization (double-charge guard)
  // Rows are never deleted: a full, pending or malformed receipt must stay
  // available for reconciliation after a crash, a restart, or an unknown settle.
  // ---------------------------------------------------------------------------
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_chat (
      logical_key TEXT PRIMARY KEY,
      nonce TEXT,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      payer TEXT,
      network TEXT,
      asset TEXT,
      state TEXT NOT NULL,
      response TEXT,
      response_expires INTEGER,
      receipt TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS gateway_chat_nonces (
      nonce TEXT PRIMARY KEY,
      logical_key TEXT,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      payer TEXT,
      network TEXT,
      asset TEXT,
      state TEXT NOT NULL,
      response TEXT,
      response_expires INTEGER,
      receipt TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS gateway_chat_nonces_logical_key ON gateway_chat_nonces(logical_key) WHERE logical_key IS NOT NULL;
  `);

  const sql = {
    byKey: db.prepare('SELECT * FROM gateway_chat WHERE logical_key=?'),
    byNonce: db.prepare('SELECT * FROM gateway_chat_nonces WHERE nonce=?'),
    claimKey: db.prepare("INSERT OR IGNORE INTO gateway_chat(logical_key, nonce, request_id, request_hash, payer, network, asset, state) VALUES(?,?,?,?,?,?,?,'generating')"),
    claimNonce: db.prepare("INSERT OR IGNORE INTO gateway_chat_nonces(nonce, logical_key, request_id, request_hash, payer, network, asset, state) VALUES(?,?,?,?,?,?,?,'generating')"),
    rearmNonce: db.prepare("UPDATE gateway_chat_nonces SET state='generating' WHERE nonce=? AND state='payment_rejected'"),
    markKey: db.prepare('UPDATE gateway_chat SET state=?, response=?, response_expires=?, receipt=?, nonce=?, payer=?, network=?, asset=? WHERE logical_key=?'),
    markNonce: db.prepare('UPDATE gateway_chat_nonces SET state=?, response=?, response_expires=?, receipt=?, logical_key=?, payer=?, network=?, asset=? WHERE nonce=?'),
  };
  const hash = (value) => createHash('sha256').update(value).digest('hex');

  // One middleware instance, reused: it caches the published network list. `networks`
  // is intentionally omitted from the config so EVERY network Circle publishes for
  // Gateway-batched USDC is accepted, with no hand-copied chain-id list to drift.
  const middleware = createGatewayMiddleware({
    sellerAddress,
    facilitatorUrl: facilitator.origin,
    description:
      `Multi-network LLM over Circle Gateway. Fixed ${GATEWAY_PRICE_USDC} USDC per completed response; ` +
      `Circle Gateway funded wallet required; up to ${GATEWAY_MAX_TOKENS.max} output tokens; non-streaming JSON; ` +
      'use a private UUIDv4 Idempotency-Key for free recovery of a paid answer.',
  });
  const requirePayment = middleware.require(GATEWAY_PRICE);

  // ---------------------------------------------------------------------------
  // Bounded provider fan-out: at most two concurrent upstream calls, and NO
  // alternative/paid fallback provider when the configured one fails.
  // ---------------------------------------------------------------------------
  const provider = { active: 0, waiters: [] };
  const acquireProvider = () => {
    if (provider.active < PROVIDER_CONCURRENCY) {
      provider.active += 1;
      return Promise.resolve();
    }
    if (provider.waiters.length >= PROVIDER_QUEUE) return Promise.reject(new Error('provider capacity reached'));
    return new Promise((resolve) => provider.waiters.push(resolve));
  };
  const releaseProvider = () => {
    const next = provider.waiters.shift();
    if (next) return next();
    provider.active -= 1;
  };

  const callUpstream = async (body) => {
    await acquireProvider();
    try {
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` },
        body: JSON.stringify({ ...body, stream: false }),
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
      const text = await response.text();
      if (Buffer.byteLength(text) > ANSWER_MAX_BYTES) throw new Error('oversized upstream response');
      if (!response.ok) throw new Error('upstream rejected the request');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('upstream returned invalid JSON');
      }
      if (parsed?.error) throw new Error('upstream returned an error');
      if (!Array.isArray(parsed?.choices) || parsed.choices.length !== 1) throw new Error('upstream returned no single completion');
      if (typeof parsed.choices[0]?.message?.content !== 'string' || !parsed.choices[0].message.content.length) {
        throw new Error('upstream returned an empty answer');
      }
      return { raw: text, completion: parsed };
    } finally {
      releaseProvider();
    }
  };

  // ---------------------------------------------------------------------------
  // Per-request context, read by the hooks out of AsyncLocalStorage.
  // ---------------------------------------------------------------------------
  const als = new AsyncLocalStorage();
  const store = () => als.getStore();

  const contextFor = (paymentHeader) => {
    const ctx = {
      requestId: randomUUID(),
      paymentHeader,
      payment: null,
      body: null,
      bodyHash: null,
      idempotencyKey: null,
      logicalKey: null,
      nonce: null,
      payer: null,
      network: null,
      asset: null,
      requirement: null,
      authorization: null,
      raw: null,
      completion: null,
      receipt: null,
      transaction: null,
      ready: false,
      settled: false,
      replay: false,
      override: null,
      reason: null,
    };
    ctx.fail = (status, error, extra = {}) => {
      ctx.reason = error;
      ctx.override = failure(status, error, { requestId: ctx.requestId, ...extra });
      return ctx.override;
    };
    return ctx;
  };

  const writeRows = (ctx, state) => {
    const response = ctx.raw;
    const expires = response ? Date.now() + ANSWER_TTL_MS : null;
    if (ctx.logicalKey) sql.markKey.run(state, nullish(response), nullish(expires), nullish(ctx.receipt), nullish(ctx.nonce), nullish(ctx.payer), nullish(ctx.network), nullish(ctx.asset), ctx.logicalKey);
    if (ctx.nonce) sql.markNonce.run(state, nullish(response), nullish(expires), nullish(ctx.receipt), nullish(ctx.logicalKey), nullish(ctx.payer), nullish(ctx.network), nullish(ctx.asset), ctx.nonce);
  };

  const answerOf = (ctx, storedRaw, replay) => ({
    ...(storedRaw ? JSON.parse(storedRaw) : ctx.completion),
    x402: {
      protocol: 'x402-v2',
      scheme: 'exact',
      extra: { name: 'GatewayWalletBatched', version: '1' },
      network: ctx.network,
      asset: ctx.asset,
      payTo: sellerAddress,
      amount_atomic: GATEWAY_AMOUNT_ATOMIC,
      price: GATEWAY_PRICE_USDC,
      price_usd: '0.01',
      price_basis: 'fixed_per_completed_response',
      facilitator: facilitator.origin,
      charged_usdc: replay ? '0' : '0.01',
      payer: ctx.payer,
      transaction: ctx.transaction ?? null,
      settled: true,
      replayed: !!replay,
    },
  });

  const restoreReceipt = (ctx, row) => {
    ctx.receipt = row.receipt;
    ctx.transaction = row.receipt ? JSON.parse(row.receipt).transaction : null;
  };

  const sendAnswer = (res, ctx, storedRaw, replay) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Request-ID', ctx.requestId);
    res.setHeader('X-Gateway-Price-USDC', GATEWAY_PRICE_USDC);
    res.setHeader('X-Gateway-Amount-Atomic', GATEWAY_AMOUNT_ATOMIC);
    res.setHeader('X-Charged-USDC', replay ? '0' : '0.01');
    res.setHeader('X-Idempotent-Replay', String(!!replay));
    if (ctx.receipt) res.setHeader('PAYMENT-RESPONSE', Buffer.from(ctx.receipt).toString('base64'));
    if (ctx.idempotencyKey) res.setHeader('X-Idempotency-Key', ctx.idempotencyKey);
    res.end(JSON.stringify(answerOf(ctx, storedRaw, replay)));
  };

  const send = (res, result, requestId) => {
    const headers = { ...result.headers };
    if (requestId) headers['X-Request-ID'] = requestId;
    res.status(result.status).set(headers).send(result.body);
  };

  // ---------------------------------------------------------------------------
  // Hooks — exception-safe by construction (a throw here would be swallowed and
  // the SDK would carry on towards settlement).
  // ---------------------------------------------------------------------------
  middleware.onBeforeVerify(({ paymentPayload, requirements }) => {
    const ctx = store();
    if (!ctx) return undefined;
    try {
      const payment = paymentPayload;
      const accepted = payment?.accepted;
      const authorization = payment?.payload?.authorization;
      if (payment?.x402Version !== 2) throw new Error('Unsupported x402 version');
      if (payment?.resource?.url !== endpoint) throw new Error('Payment is bound to a different resource URL');
      if (!accepted) throw new Error('Payment has no accepted requirements');
      // The SERVER-OWNED requirements are authoritative: a client cannot widen the
      // asset, the price, the seller or the Gateway verifying contract by editing
      // the `accepted` block it echoes back.
      if (accepted.scheme !== 'exact' || accepted.network !== requirements.network) throw new Error('Accepted scheme/network mismatch');
      if (!sameAddress(accepted.asset, requirements.asset)) throw new Error('Accepted asset mismatch');
      if (!sameAddress(accepted.payTo, requirements.payTo) || !sameAddress(accepted.payTo, sellerAddress)) throw new Error('Accepted payTo mismatch');
      if (accepted.amount !== requirements.amount || accepted.amount !== GATEWAY_AMOUNT_ATOMIC) throw new Error('Accepted amount mismatch');
      if (accepted.extra?.name !== requirements.extra?.name || String(accepted.extra?.version) !== String(requirements.extra?.version)) throw new Error('Accepted scheme metadata mismatch');
      if (!sameAddress(accepted.extra?.verifyingContract, requirements.extra?.verifyingContract)) throw new Error('Accepted Gateway contract mismatch');
      if (!authorization || !isAddress(authorization.from)) throw new Error('Malformed payment authorization');
      if (!sameAddress(authorization.to, sellerAddress)) throw new Error('Payment is addressed to a different seller');
      if (authorization.value !== requirements.amount) throw new Error('Payment value does not match the fixed price');
      if (!NONCE_HEX.test(authorization.nonce)) throw new Error('Malformed payment nonce');
      if (!SIGNATURE_HEX.test(payment.payload?.signature)) throw new Error('Malformed payment signature');
      ctx.payment = payment;
      ctx.requirement = requirements;
      ctx.network = requirements.network;
      ctx.asset = requirements.asset;
      ctx.authorization = authorization;
      return undefined;
    } catch (error) {
      ctx.ready = false;
      ctx.fail(402, 'invalid_payment', { message: error.message });
      return { abort: true, reason: error.message };
    }
  });

  middleware.onAfterVerify(async ({ result }) => {
    const ctx = store();
    if (!ctx) return undefined;
    try {
      if (!ctx.requirement || !ctx.authorization) throw new Error('verified without a bound requirement');
      const claimedFrom = ctx.authorization.from;
      const verifiedPayer = result?.payer ?? claimedFrom;
      if (!isAddress(verifiedPayer) || !sameAddress(verifiedPayer, claimedFrom)) throw new Error('facilitator verified a different payer');
      ctx.payer = verifiedPayer;
      ctx.nonce = `${ctx.network}:${verifiedPayer.toLowerCase()}:${ctx.authorization.nonce.toLowerCase()}`;

      // Atomically claim the on-chain authorization. A lost race means this exact
      // nonce was already handled: never settle it a second time.
      const claimed = (() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const inserted = Number(sql.claimNonce.run(ctx.nonce, nullish(ctx.logicalKey), ctx.requestId, ctx.bodyHash, ctx.payer, ctx.network, ctx.asset).changes) === 1;
          if (inserted && ctx.logicalKey && !sql.claimKey.run(ctx.logicalKey, ctx.nonce, ctx.requestId, ctx.bodyHash, ctx.payer, ctx.network, ctx.asset).changes) {
            db.exec('ROLLBACK');
            return 'key_conflict';
          }
          db.exec('COMMIT');
          return inserted ? 'new' : 'existing';
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      })();
      if (claimed === 'key_conflict') {
        ctx.fail(409, 'request_in_flight', { message: 'An identical request is already in flight for this Idempotency-Key; do not pay again' });
        return undefined;
      }
      if (claimed === 'existing') {
        const row = sql.byNonce.get(ctx.nonce);
        // A previously REJECTED settlement reused its already-generated answer: it
        // is settled again, never regenerated and never billed twice.
        if (row?.state === 'payment_rejected' && row.response && row.response_expires > Date.now()) {
          if (Number(sql.rearmNonce.run(ctx.nonce).changes) === 1) {
            ctx.raw = row.response;
            ctx.completion = JSON.parse(row.response);
            ctx.ready = true;
            return undefined;
          }
        }
        if (row?.state === 'completed' && row.response && row.response_expires > Date.now() && ctx.logicalKey && row.logical_key === ctx.logicalKey) {
          // Free recovery of a paid answer. The PRIVATE key is the bearer proof;
          // an on-chain payment signature is public calldata and is not sufficient.
          ctx.replay = true;
          ctx.network = row.network ?? ctx.network;
          ctx.asset = row.asset ?? ctx.asset;
          ctx.payer = row.payer ?? ctx.payer;
          restoreReceipt(ctx, row);
          ctx.override = { status: 200, storedRaw: row.response, done: false };
          ctx.ready = false;
          return { abort: true, reason: 'replayed_paid_answer' };
        }
        ctx.ready = false;
        ctx.fail(409, 'authorization_already_used', { message: 'This payment authorization was already handled; no second settlement was submitted' });
        return { abort: true, reason: 'authorization_already_used' };
      }

      // PAID WORK, still before any settlement side effect.
      const answer = await callUpstream(ctx.body);
      ctx.raw = answer.raw;
      ctx.completion = answer.completion;
      ctx.ready = true;
      // Retain the answer BEFORE the external settlement call.
      writeRows(ctx, 'settlement_unknown');
      return undefined;
    } catch (error) {
      ctx.ready = false;
      ctx.raw = null;
      try {
        writeRows(ctx, 'unpaid_error');
      } catch { /* journal failure must not turn into a charge */ }
      ctx.fail(502, 'upstream_failed', { message: `${error.message}; no payment submitted` });
      return { abort: true, reason: error.message };
    }
  });

  // Refuse to touch the facilitator unless the paid work actually succeeded. This
  // is what makes a swallowed afterVerify error harmless: it cannot charge.
  middleware.onBeforeSettle(() => {
    const ctx = store();
    if (!ctx) return { abort: true, reason: 'missing_request_context' };
    if (ctx.ready && !ctx.override) {
      try { writeRows(ctx, 'settlement_unknown'); return undefined; }
      catch { ctx.fail(503, 'settlement_unknown', { message: 'Pre-settlement state could not be persisted; no settlement submitted' }); }
    }
    return { abort: true, reason: ctx.reason ?? 'not_ready' };
  });

  middleware.onAfterSettle(({ result }) => {
    const ctx = store();
    if (!ctx) return undefined;
    try {
      const receipt = result && typeof result === 'object' ? result : {};
      ctx.receipt = JSON.stringify(receipt);
      const payer = receipt.payer ?? ctx.payer;
      if (receipt.success !== true) {
        const unknown = receipt.success !== false || receipt.errorReason === 'settlement_pending' || Boolean(receipt.transaction);
        // The generated answer is kept in both cases: a definitive rejection may be
        // re-settled later, and it must never be regenerated or billed twice.
        writeRows(ctx, unknown ? 'settlement_unknown' : 'payment_rejected');
        if (unknown) {
          ctx.fail(503, 'settlement_unknown', { message: 'Settlement outcome unknown; the paid answer and the full receipt are retained for reconciliation; do not pay again' });
        }
        return undefined;
      }
      if (typeof receipt.transaction !== 'string' || !receipt.transaction || !sameAddress(payer, ctx.payer) || (receipt.network !== undefined && receipt.network !== ctx.network) || (receipt.amount !== undefined && receipt.amount !== GATEWAY_AMOUNT_ATOMIC)) {
        // Malformed receipt: keep everything, release nothing.
        writeRows(ctx, 'settlement_unknown');
        ctx.fail(503, 'settlement_unknown', { message: 'Malformed settlement receipt; the paid answer and the full receipt are retained for reconciliation; do not pay again' });
        return undefined;
      }
      ctx.payer = payer;
      ctx.transaction = receipt.transaction;
      ctx.settled = true;
      writeRows(ctx, 'completed');
      return undefined;
    } catch (error) {
      ctx.settled = false;
      ctx.fail(503, 'settlement_unknown', { message: `Receipt could not be journaled (${error.message}); the answer is retained for reconciliation; do not pay again` });
      return undefined;
    }
  });

  middleware.onSettleFailure(() => {
    const ctx = store();
    if (!ctx) return undefined;
    try {
      writeRows(ctx, 'settlement_unknown');
    } catch { /* keep the original error */ }
    ctx.fail(503, 'settlement_unknown', { message: 'Settlement request failed or its outcome is unknown; the answer and receipt are retained for reconciliation; do not pay again' });
    return undefined; // never fabricate a settlement
  });

  // ---------------------------------------------------------------------------
  // Preflight: body caps, the private recovery key, and the replay/conflict
  // decisions that must happen BEFORE the payment gate is consulted.
  // ---------------------------------------------------------------------------
  const preflight = (req, res, next) => {
    const paymentHeader = req.get('PAYMENT-SIGNATURE');
    let body = null;
    let bodyError = null;
    let bodyHash = null;
    try {
      body = validateBody(req.body, pricedModels);
      if (!Number.isInteger(body.max_tokens) || body.max_tokens < GATEWAY_MAX_TOKENS.min || body.max_tokens > GATEWAY_MAX_TOKENS.max) {
        throw new Error(`max_tokens must be ${GATEWAY_MAX_TOKENS.min}-${GATEWAY_MAX_TOKENS.max}`);
      }
      if (body.stream) throw new Error('Streaming is not supported on this route; set stream to false');
      bodyHash = hash(JSON.stringify(body));
    } catch (error) {
      bodyError = error.message;
    }

    const rawKey = req.get('Idempotency-Key');
    let idempotencyKey = null;
    let keyError = null;
    if (rawKey !== undefined) {
      if (typeof rawKey !== 'string' || !RECOVERY_KEY.test(rawKey)) keyError = 'Idempotency-Key must be a private random UUIDv4';
      else idempotencyKey = rawKey.toLowerCase();
    }

    let payment = null;
    if (paymentHeader !== undefined) {
      try {
        payment = readPaymentHeader(paymentHeader);
      } catch {
        payment = null; // the payment gate rejects the malformed envelope
      }
    }

    if (!bodyError && !keyError) {
      if (idempotencyKey) {
        const row = sql.byKey.get(idempotencyKey);
        if (row) {
          if (row.request_hash !== bodyHash) {
            return send(res, failure(400, 'idempotency_key_reused', { message: 'This Idempotency-Key was already used for a different request body' }), row.request_id);
          }
          if (row.state === 'completed' && row.response && row.response_expires > Date.now()) {
            const ctx = contextFor(paymentHeader);
            ctx.requestId = row.request_id;
            ctx.idempotencyKey = idempotencyKey;
            ctx.network = row.network;
            ctx.asset = row.asset;
            ctx.payer = row.payer;
            restoreReceipt(ctx, row);
            return sendAnswer(res, ctx, row.response, true);
          }
          if (row.state === 'unpaid_error') {
            return send(res, failure(502, 'upstream_failed', { message: 'The previous upstream attempt produced no answer; no payment was submitted' }), row.request_id);
          }
          return send(res, failure(409, 'request_in_flight', { message: 'This request is pending or needs reconciliation; do not pay again automatically' }), row.request_id);
        }
      }
      const authorization = payment?.payload?.authorization;
      const accepted = payment?.accepted;
      if (authorization?.nonce && typeof authorization.from === 'string' && accepted?.network) {
        const nonce = `${accepted.network}:${String(authorization.from).toLowerCase()}:${String(authorization.nonce).toLowerCase()}`;
        const row = sql.byNonce.get(nonce);
        if (row) {
          if (row.state === 'payment_rejected' && (row.request_hash !== bodyHash || (row.logical_key && row.logical_key !== idempotencyKey))) {
            return send(res, failure(400, 'idempotency_key_reused', { message: 'This authorization is bound to the original request and private key' }), row.request_id);
          }
          if (row.state === 'completed' && row.response && row.response_expires > Date.now()) {
            if (idempotencyKey && row.logical_key === idempotencyKey) {
              const ctx = contextFor(paymentHeader);
              ctx.requestId = row.request_id;
              ctx.idempotencyKey = idempotencyKey;
              ctx.network = row.network;
              ctx.asset = row.asset;
              ctx.payer = row.payer;
              restoreReceipt(ctx, row);
              return sendAnswer(res, ctx, row.response, true);
            }
            // A payment signature is public calldata: it alone never releases a
            // paid answer. Only the original private key does.
            return send(res, failure(409, 'recovery_requires_private_key', { message: 'Recovery of this paid answer requires the original private UUIDv4 Idempotency-Key' }), row.request_id);
          }
          if (row.state === 'unpaid_error') {
            return send(res, failure(502, 'upstream_failed', { message: 'The previous attempt produced no answer; no payment was submitted' }), row.request_id);
          }
          if (row.state !== 'payment_rejected') {
            return send(res, failure(409, 'request_in_flight', { message: 'This payment authorization is pending or needs reconciliation; do not pay again automatically' }), row.request_id);
          }
        }
      }
    }

    if (paymentHeader !== undefined) {
      // Paying with an invalid request is refused before any inference or settlement.
      if (bodyError) return send(res, failure(400, 'invalid_request', { message: bodyError }));
      if (keyError) return send(res, failure(400, 'invalid_request', { message: keyError }));
    }

    // No payment header: the payment gate answers 402 with the multi-network
    // challenge and NO inference and NO settlement.
    req.gatewayBody = body;
    req.gatewayBodyHash = bodyHash;
    req.gatewayIdempotencyKey = idempotencyKey;
    next();
  };

  // ---------------------------------------------------------------------------
  // Payment gate wrapper.
  // ---------------------------------------------------------------------------
  const guard = (req, res, next) => {
    const ctx = contextFor(req.get('PAYMENT-SIGNATURE'));
    ctx.body = req.gatewayBody;
    ctx.bodyHash = req.gatewayBodyHash;
    ctx.idempotencyKey = req.gatewayIdempotencyKey;
    ctx.logicalKey = ctx.idempotencyKey;

    // Replaces the SDK's response with this module's decision. Always used through
    // the patched `res.end` so that BOTH the failure branches (which write their own
    // 402) and the success branch (which hands over to `next()`) are covered.
    const applyOverride = () => {
      const override = ctx.override;
      if (!override || override.done) return false;
      override.done = true;
      res.removeHeader('PAYMENT-REQUIRED');
      res.removeHeader('PAYMENT-RESPONSE');
      if (override.status === 200 && override.storedRaw) {
        sendAnswer(res, ctx, override.storedRaw, true);
        return true;
      }
      res.statusCode = override.status;
      for (const [name, value] of Object.entries(override.headers ?? {})) res.setHeader(name, value);
      res.end(JSON.stringify(override.body));
      return true;
    };

    const exec = res.end;
    res.end = function end(chunk, encoding, callback) {
      if (applyOverride()) return;
      // The SDK's outer catch turns a facilitator failure into a bare 500. Our state
      // is known here (nothing was settled), so answer 503 and never a new challenge.
      if (res.statusCode === 500) {
        res.removeHeader('PAYMENT-REQUIRED');
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Request-ID', ctx.requestId);
        return exec.call(this, JSON.stringify({ error: 'payment_processing_unavailable', requestId: ctx.requestId, message: 'The payment facilitator is unavailable; no settlement was submitted' }), encoding, callback);
      }
      return exec.call(this, chunk, encoding, callback);
    };

    als.run(ctx, async () => {
      const originalUrl = req.url;
      req.url = endpoint; // absolute HTTPS resource URL, never the request's Host
      try {
        await requirePayment(req, res, (error) => {
          if (error) return next(error);
          if (applyOverride()) return; // the response was already replaced
          if (!ctx.settled || !ctx.raw) {
            ctx.fail(503, 'settlement_unknown', { message: 'Settlement did not complete; the answer is retained for reconciliation' });
            return applyOverride();
          }
          sendAnswer(res, ctx, ctx.raw, false);
        });
      } catch (error) {
        if (res.writableEnded === false) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('X-Request-ID', ctx.requestId);
          res.end(JSON.stringify({ error: 'payment_processing_unavailable', requestId: ctx.requestId, message: `${error.message}; no settlement was submitted` }));
        }
      } finally {
        req.url = originalUrl;
      }
    });
  };

  app.use(GATEWAY_PATH, express.json({ limit: '20kb', strict: true }));
  app.post(GATEWAY_PATH, preflight, guard);

  const facilitatorClient = new BatchFacilitatorClient({ url: facilitator.origin });
  return {
    path: GATEWAY_PATH,
    method: 'POST',
    endpoint,
    price: GATEWAY_PRICE,
    priceUSDC: GATEWAY_PRICE_USDC,
    amountAtomic: GATEWAY_AMOUNT_ATOMIC,
    facilitatorUrl: facilitator.origin,
    sellerAddress,
    models: pricedModels,
    maxTokens: { ...GATEWAY_MAX_TOKENS },
    limits: {
      requestBytes: 16384,
      maxTokens: GATEWAY_MAX_TOKENS.max,
      messages: 16,
      streaming: false,
      answerBytes: ANSWER_MAX_BYTES,
      providerConcurrency: PROVIDER_CONCURRENCY,
    },
    headers: {
      success: ['Content-Type', 'PAYMENT-RESPONSE', 'X-Request-ID', 'X-Gateway-Price-USDC', 'X-Gateway-Amount-Atomic', 'X-Charged-USDC', 'X-Idempotent-Replay', 'X-Idempotency-Key'],
      challenge: ['PAYMENT-REQUIRED', 'Content-Type'],
      error: ['X-Request-ID', 'Content-Type'],
    },
    statuses: [200, 400, 402, 409, 502, 503],
    /**
     * Every `error` value this route can return, with its status code. The
     * human-readable ones are produced verbatim by the official Circle middleware
     * and are kept unmodified so clients see exactly what Circle returns.
     */
    errors: {
      'invalid_request': 400,
      'idempotency_key_reused': 400,
      'Missing accepted requirements in payment': 400,
      'Network <network> not accepted': 400,
      'invalid_payment': 402,
      'Payment verification failed': 402,
      'Payment settlement failed': 402,
      'authorization_already_used': 409,
      'request_in_flight': 409,
      'recovery_requires_private_key': 409,
      'upstream_failed': 502,
      'settlement_unknown': 503,
      'payment_processing_unavailable': 503,
    },
    requestFields: { model: pricedModels, messages: '1-16 text messages (role/content)', max_tokens: `${GATEWAY_MAX_TOKENS.min}-${GATEWAY_MAX_TOKENS.max} (default ${GATEWAY_MAX_TOKENS.default})`, stream: 'must be false' },
    answerFields: {
      completion: 'the provider JSON verbatim, including its original usage record',
      'x402.price': `always ${GATEWAY_PRICE_USDC} (fixed per completed response)`,
      'x402.amount_atomic': GATEWAY_AMOUNT_ATOMIC,
      'x402.charged_usdc': '0.01 on the paid turn, 0 on a private-key recovery',
      'x402.network': 'the accepted network of the settled authorization',
      'x402.transaction': 'the Gateway settlement transaction',
    },
    paymentHeader: { name: 'PAYMENT-SIGNATURE', encoding: 'base64 JSON x402 v2 PaymentPayload', maxBytes: 8192 },
    challengeHeader: { name: 'PAYMENT-REQUIRED', encoding: 'base64 JSON x402 v2 PaymentRequired', body: '{}' },
    settlementHeader: { name: 'PAYMENT-RESPONSE', encoding: 'base64 JSON settlement receipt' },
    recoveryHeader: { name: 'Idempotency-Key', format: 'private random UUIDv4', releasedBy: 'X-Idempotency-Key' },
    /** Networks Circle currently publishes for Gateway-batched USDC. */
    supportedNetworks: async () => {
      const supported = await facilitatorClient.getSupported();
      return supported.kinds
        .filter((kind) => kind.extra?.verifyingContract)
        .map((kind) => ({
          network: kind.network,
          asset: kind.extra.assets?.find((asset) => asset.symbol === 'USDC')?.address ?? null,
          verifyingContract: kind.extra.verifyingContract,
          scheme: kind.scheme,
          extra: { name: kind.extra.name, version: kind.extra.version },
        }));
    },
  };
}
