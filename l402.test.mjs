// L402 (Lightning) rail tests: the REAL express app + REAL MCP server over a REAL
// @modelcontextprotocol/sdk client, against a loopback upstream "inference" fixture,
// a stub x402 facilitator that never touches a chain, and the deterministic
// `l402-issuer-stub.mjs`.
//
// FIXTURES (everything fake is marked): locally generated throwaway x402 keys with
// no funds, a stub facilitator that only records what it was asked to verify/settle,
// a loopback fixture answering as the upstream provider, and a stub invoice issuer
// that mints fake BOLT11 strings with genuinely matching sha256 preimages. No
// Lightning node, no network, no wallet service, no real money, no settlement, no
// deploy. Counters assert WHEN the core would have generated/verified/settled.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';
import { MCP_PATH, PAID_TOOL } from './mcp.mjs';
import { formatAtomic } from './metering.mjs';
import { createStubIssuer } from './l402-issuer-stub.mjs';
import { POC_RATE_SOURCE, POC_USD_PER_BTC, parseL402Challenge, pocPriceProvider, satsForAtomic } from './l402.mjs';

const ENDPOINT = 'https://l402.invalid/v1/chat/completions';
const NETWORK_BASE = 'eip155:8453';
const MODEL_IDS = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'];
const ANSWER = 'fixture-l402-answer';
const TRANSACTION = 'fixture-l402-not-a-chain-tx';
const FIXTURE_BODY = { id: 'fixture-completion', object: 'chat.completion', model: MODEL_IDS[0], choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }] };
// Fixture reported usage: 2000 fee + 10 input + 3*20 output = 2070 atomic = 0.00207 USDC.
// At the labelled PoC rate (100,000 USD/BTC) that is ceil(2070 * 1e8 / 1e11) = 3 sats.
const BASE_USAGE = { prompt_tokens: 10, completion_tokens: 20 };
const ATOMIC = '2070';
const USDC = formatAtomic(ATOMIC);
const SATS = 3;
const messages = [{ role: 'user', content: 'fixture prompt' }];
const body = model => ({ model, messages, max_tokens: 8 });

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// Fixture core: the production createApp in exact-after-answer mode with a stub
// facilitator, a loopback upstream and the stub Lightning issuer. Nothing here
// reaches a chain, a wallet, a node or the network.
async function harness(t, options = {}) {
  const counters = { verify: 0, settle: 0, inference: 0 };
  const state = { upstreamStatus: 200, upstreamBody: undefined, usage: BASE_USAGE, gate: null, inflight: 0, maxInflight: 0 };
  const seen = { verify: [], settle: [] };
  const payer = privateKeyToAccount(generatePrivateKey()); // fixture payer, unfunded
  const seller = privateKeyToAccount(generatePrivateKey()).address; // fixture seller
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/chat/completions', async (req, res) => {
    counters.inference++;
    state.inflight++; state.maxInflight = Math.max(state.maxInflight, state.inflight);
    try {
      assert.equal(req.get('PAYMENT-SIGNATURE'), undefined, 'the x402 envelope must never leak upstream');
      assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key', 'the client Authorization is replaced by the router own upstream credential');
      assert.equal(req.body.stream, false);
      if (state.gate) await state.gate;
      if (state.upstreamStatus !== 200) return res.status(state.upstreamStatus).json({ error: 'fixture upstream failure' });
      if (state.upstreamBody !== undefined) return res.type('application/json').send(typeof state.upstreamBody === 'string' ? state.upstreamBody : JSON.stringify(state.upstreamBody));
      res.json({ ...FIXTURE_BODY, model: req.body.model, usage: state.usage });
    } finally { state.inflight--; }
  });
  const upstreamHost = await listen(upstream);
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK_BASE }], signers: { 'eip155:*': [] } }),
    verify: async (payment, requirements) => { counters.verify++; seen.verify.push(requirements); return { isValid: true, payer: payment.payload.authorization.from }; },
    settle: async (payment, requirements) => {
      counters.settle++; seen.settle.push(requirements);
      return { success: true, payer: payment.payload.authorization.from, network: NETWORK_BASE, transaction: TRANSACTION, amount: requirements.amount };
    },
  };
  const issuer = options.issuer ?? createStubIssuer({ seed: 'l402-unit', withCheckInvoice: options.withCheckInvoice, failOnCreate: options.failOnCreate });
  const l402 = options.disabled ? undefined : { issuer, priceProvider: options.priceProvider ?? pocPriceProvider, minSats: options.minSats, issuerTimeoutMs: options.issuerTimeoutMs };
  const config = { paymentMode: 'exact-after-answer', network: NETWORK_BASE, sellerAddress: seller, endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstreamHost.url}/v1/chat/completions`, dbPath: options.dbPath ?? ':memory:', modelIds: MODEL_IDS, facilitator, l402 };
  const core = await createApp(config);
  const gate = await listen(core.app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => upstreamHost.server.close(r));
    core.db.close();
  });
  const send = (payload, headers = {}) => fetch(`${gate.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  // Unsigned first call: prepares + meters the answer and returns the 402 carrying
  // the explicitly selected rail challenge.
  const unpaid = async (model = MODEL_IDS[0], key, paymentRail = options.disabled ? 'x402' : 'l402') => {
    const res = await send(body(model), { 'Payment-Rail': paymentRail, ...(key ? { 'Idempotency-Key': key } : {}) });
    const encoded = res.headers.get('PAYMENT-REQUIRED');
    const www = res.headers.get('WWW-Authenticate');
    const decoded = encoded ? decodePaymentRequiredHeader(encoded) : undefined;
    const challenge = www ? parseL402Challenge(www) : undefined;
    let payload;
    try { payload = await res.clone().json(); } catch { payload = undefined; }
    return { res, quote: decoded, challenge, www, l402: payload?.l402, error: payload?.error };
  };
  // Fixture x402 signer: the official exact client scheme signs the ACTUAL invoice
  // amount locally (throwaway unfunded key, no wallet service, no chain call).
  const sign = async (quote, signer = payer) => {
    const accepted = quote.accepts[0];
    const payload = await new ExactEvmClient(signer).createPaymentPayload(2, accepted);
    return { x402Version: 2, ...payload, accepted, resource: quote.resource };
  };
  // Fixture Lightning wallet: pays the stub invoice and learns the preimage.
  const payL402 = challenge => issuer.pay(challenge.invoice);
  const connect = async () => {
    const client = new Client({ name: 'l402-fixture-client', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gate.url}${MCP_PATH}`)));
    t.after(() => client.close());
    return client;
  };
  const count = (where, ...args) => core.db.prepare(`SELECT COUNT(*) AS n FROM ${where}${args.length ? ' WHERE state=?' : ''}`).get(...args).n;
  const row = (where, column) => core.db.prepare(`SELECT ${column} FROM ${where}`).get()[column];
  return { counters, state, seen, core, config, facilitator, issuer, payer, seller, send, unpaid, sign, payL402, connect, count, row, url: gate.url, rail: core.l402 };
}

const authorization = (challenge, preimage) => `L402 ${challenge.macaroon}:${preimage}`;

// Reproduce an already issued dual-rail quote without exposing that unsafe flow
// through the public API for new requests.
async function legacyDual(h, key) {
  const { quote } = await h.unpaid(MODEL_IDS[0], key, 'x402');
  const token = new URL(quote.resource.url).searchParams.get('invoice');
  h.core.db.prepare("UPDATE postpriced_invoices SET payment_rail='legacy' WHERE token=?").run(token);
  const row = h.core.db.prepare('SELECT * FROM postpriced_invoices WHERE token=?').get(token);
  const issued = await h.rail.issueFor({ base: ENDPOINT, model: row.model, atomic: row.atomic, usage: JSON.parse(row.usage), completion: JSON.parse(row.response), requestId: row.request_id, requestHash: row.request_hash, keyHash: row.key_hash, x402Token: row.token });
  return { quote, challenge: parseL402Challenge(issued.header) };
}

// MPP (draft-httpauth-payment-00) interop fixtures, mirroring claw-cash's client:
// JCS-canonical JSON (keys sorted recursively), base64url without padding.
const canon = value => Array.isArray(value) ? value.map(canon) : (value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canon(value[k])])) : value);
const b64urlEncode = value => Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = value => Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const mppSegment = www => String(www).split(/(?=\bPayment\s)/i).find(s => s.startsWith('Payment'));
const mppParams = segment => Object.fromEntries([...String(segment).matchAll(/(\w[\w-]*)=(?:"([^"\\]*)"|([^\s,]+))/g)].map(m => [m[1], m[2] ?? m[3]]));
const mppCredential = (params, preimage, requestOverride) => {
  const challenge = { id: params.id, realm: params.realm, method: params.method, intent: params.intent, request: requestOverride ?? params.request, expires: params.expires };
  return 'Payment ' + b64urlEncode(JSON.stringify(canon({ challenge, payload: { preimage } })));
};

test('the catalog and health endpoint advertise the L402 rail as in rollout', async t => {
  const h = await harness(t);
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  const payment = catalog.data[0].payment;
  assert.equal(payment.l402.protocol, 'L402');
  assert.equal(payment.l402.scheme, 'bolt11');
  assert.equal(payment.l402.unit, 'sats');
  assert.equal(payment.l402.settleMode, 'hold');
  assert.equal(payment.l402.inRollout, true);
  assert.equal(payment.l402.minSats, 1);
  assert.match(payment.l402.challenge, /^WWW-Authenticate: L402 macaroon="<token>", invoice="<bolt11>"$/);
  assert.match(payment.l402.authorization, /^Authorization: L402 <token>:<preimage>$/);
  // The x402 fields of the same catalog entry are untouched by the second rail.
  assert.equal(payment.scheme, 'exact');
  assert.equal(payment.billing, 'actual_tokens_exact_after_answer');
  const health = await (await fetch(`${h.url}/healthz`)).json();
  assert.deepEqual(health.rails, ['x402', 'l402']);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 0 });
});

test('raw USDC->sats conversion is exact integer ceil arithmetic with a labelled source', () => {
  assert.equal(satsForAtomic(ATOMIC, BigInt(POC_USD_PER_BTC) * 1000000n), SATS, 'ceil(2.07) = 3 sats');
  assert.equal(satsForAtomic('1000', BigInt(POC_USD_PER_BTC) * 1000000n), 1, 'any positive metered amount is at least 1 sat');
  assert.equal(satsForAtomic('1000000', BigInt(POC_USD_PER_BTC) * 1000000n), 1000, '1 USDC = 1000 sats at the PoC rate');
  assert.throws(() => satsForAtomic('0', 1n), /positive/);
  assert.throws(() => satsForAtomic('1', 0n), /positive/);
  assert.equal(POC_RATE_SOURCE.includes('not-a-market-price'), true, 'the PoC constant says out loud what it is');
});

test('an explicit Lightning selection carries only its challenge, with the metered usage priced in sats', async t => {
  const h = await harness(t);
  const { res, quote, challenge, www, l402 } = await h.unpaid();
  assert.equal(res.status, 402);
  assert.equal(h.counters.inference, 1, 'the provider really generated the answer (owned-wallet PoC cost)');
  assert.equal(h.counters.settle, 0);
  assert.equal(res.headers.get('PAYMENT-REQUIRED'), null);
  assert.equal(quote, undefined);
  // L402 half, for the identical answer (the header then carries the MPP segment).
  assert.match(www, /^L402 macaroon="[0-9a-f]{48}", invoice="lnbcrt3n1p[0-9a-z]+", Payment id="/);
  assert.match(challenge.macaroon, /^[0-9a-f]{48}$/);
  assert.match(challenge.invoice, /^lnbcrt3n1p[0-9a-z]+$/);
  assert.equal(l402.amount_sats, SATS, 'the invoice is the metered usage converted at the labelled rate, not a flat price');
  assert.equal(l402.amount_usdc, USDC);
  assert.equal(l402.usd_per_btc, String(POC_USD_PER_BTC));
  assert.equal(l402.price_source, POC_RATE_SOURCE);
  assert.equal(l402.settle_mode, 'hold');
  assert.match(l402.payment_hash, /^[0-9a-f]{64}$/);
  const raw = await res.text();
  assert.equal(raw.includes(ANSWER), false, 'no answer may leak before payment on either rail');
  const stored = h.core.db.prepare('SELECT state, atomic, amount_sats, response FROM l402_invoices').get();
  assert.equal(stored.state, 'quoted');
  assert.equal(stored.atomic, ATOMIC);
  assert.equal(stored.amount_sats, SATS);
  assert.ok(stored.response.includes(ANSWER), 'the answer is retained durably for the paid retry');
  // Both rails journal the same answer, so a paid answer can be delivered once.
  assert.equal(h.row('l402_invoices', 'answer_token_hash'), h.core.db.prepare('SELECT token_hash FROM postpriced_invoices').get().token_hash);
});

test('a different injected price changes the invoice and is carried into the receipt', async t => {
  const h = await harness(t, { priceProvider: async () => ({ usd_per_btc: 50000, source: 'fixture-half-price', fetched_at: '2026-01-01T00:00:00Z' }) });
  const { challenge, l402 } = await h.unpaid();
  // ceil(2070 * 1e8 / 5e10) = ceil(4.14) = 5
  assert.equal(l402.amount_sats, 5);
  assert.equal(l402.price_source, 'fixture-half-price');
  const { preimage } = h.payL402(challenge);
  const paid = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(paid.status, 200);
  const invoice = (await paid.json()).l402;
  assert.equal(invoice.amount_sats, 5);
  assert.equal(invoice.receipt.usd_per_btc, '50000');
  assert.equal(invoice.receipt.price_source, 'fixture-half-price');
  assert.equal(invoice.receipt.settle_mode, 'hold');
});

test('the paid retry releases the withheld answer and the same proof replays for zero sats', async t => {
  const h = await harness(t);
  const { challenge } = await h.unpaid();
  const { preimage, paymentHash } = h.payL402(challenge);
  assert.equal(paymentHash.length, 64);
  const res = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Charged-Sats'), String(SATS));
  assert.ok(res.headers.get('X-Request-ID'));
  const completion = await res.json();
  assert.equal(completion.choices[0].message.content, ANSWER);
  assert.equal(completion.l402.protocol, 'L402');
  assert.equal(completion.l402.amount_sats, SATS);
  assert.equal(completion.l402.charged_sats, String(SATS));
  assert.deepEqual(completion.l402.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(completion.l402.receipt.payment_hash, paymentHash);
  assert.equal(h.row('l402_invoices', 'state'), 'completed');
  assert.equal(h.row('l402_preimages', 'state'), 'completed');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 }, 'the answer is released, never regenerated');
  // Same proof again: cached, zero sats, no second invoice.
  const replay = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-Sats'), '0');
  assert.equal(replay.headers.get('X-Idempotent-Replay'), 'true');
  assert.equal((await replay.json()).choices[0].message.content, ANSWER);
  assert.equal(h.count('l402_invoices'), 1);
  assert.equal(h.count('l402_preimages'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('a wrong preimage is refused and the answer stays withheld', async t => {
  const h = await harness(t);
  const { res, challenge } = await h.unpaid();
  assert.equal(res.status, 402);
  const forged = h.issuer.freshPreimage();
  const bad = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, forged) });
  assert.equal(bad.status, 402);
  assert.equal((await bad.json()).error, 'invalid_preimage');
  // A preimage that is the right shape but for a different answer.
  const other = await h.unpaid();
  const wrong = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(other.challenge, forged) });
  assert.equal(wrong.status, 402);
  assert.equal(h.row('l402_invoices', 'state'), 'quoted');
  assert.equal(h.count('l402_preimages'), 0, 'a refused proof reserves nothing');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 2 });
});

test('a preimage from a different invoice, an unknown macaroon and a malformed header are all refused', async t => {
  const h = await harness(t);
  const first = await h.unpaid();
  const second = await h.unpaid();
  const secondProof = h.payL402(second.challenge);
  const crossed = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(first.challenge, secondProof.preimage) });
  assert.equal(crossed.status, 402, 'a preimage only ever pays the invoice it belongs to');
  const unknown = await h.send(body(MODEL_IDS[0]), { Authorization: `L402 ${'a'.repeat(48)}:${secondProof.preimage}` });
  assert.equal(unknown.status, 402);
  assert.equal((await unknown.json()).error, 'invalid_l402');
  const malformed = await h.send(body(MODEL_IDS[0]), { Authorization: 'L402 not-a-token:not-a-preimage' });
  assert.equal(malformed.status, 402);
  assert.equal((await malformed.json()).error, 'invalid_l402');
  assert.equal(h.count('l402_invoices', 'completed'), 0);
  assert.equal(h.count('l402_preimages'), 0, 'no rejected attempt reserves a preimage');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 2 });
});

test('a paid invoice remains recoverable after its quote expires', async t => {
  const h = await harness(t);
  const { challenge } = await h.unpaid();
  const { preimage } = h.payL402(challenge);
  h.core.db.prepare('UPDATE l402_invoices SET expires_at=0').run();
  const res = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, ANSWER);
  assert.equal(res.headers.get('X-Charged-Sats'), String(SATS));
  assert.equal(h.count('l402_invoices', 'completed'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('identical preimages racing for one invoice release it exactly once', async t => {
  const h = await harness(t);
  const { challenge } = await h.unpaid();
  const { preimage } = h.payL402(challenge);
  const auth = { Authorization: authorization(challenge, preimage) };
  const [a, b] = await Promise.all([h.send(body(MODEL_IDS[0]), auth), h.send(body(MODEL_IDS[0]), auth)]);
  assert.ok([a.status, b.status].includes(200));
  assert.ok([a.status, b.status].every(status => status < 500));
  const charged = [a, b].map(r => r.headers.get('X-Charged-Sats'));
  assert.equal(charged.filter(sats => sats === String(SATS)).length, 1, 'only one response charges sats');
  assert.equal(h.count('l402_invoices', 'completed'), 1);
  assert.equal(h.count('l402_preimages', 'completed'), 1);
  assert.equal(h.count('l402_invoices'), 1, 'no second invoice is ever minted for a race');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('an unavailable settlement confirmation is a retryable 503 and claims nothing', async t => {
  const h = await harness(t, { withCheckInvoice: true });
  const { challenge } = await h.unpaid();
  const { preimage } = h.payL402(challenge);
  h.issuer.checkThrows = true; // the issuer cannot confirm right now
  const auth = { Authorization: authorization(challenge, preimage) };
  const res = await h.send(body(MODEL_IDS[0]), auth);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /unavailable|retry/i);
  assert.equal(res.headers.get('X-Charged-Sats'), null);
  assert.equal(h.row('l402_invoices', 'state'), 'quoted', 'nothing is claimed while the issuer cannot confirm');
  assert.equal(h.count('l402_preimages'), 0, 'no preimage is reserved');
  h.issuer.checkThrows = false;
  const retry = await h.send(body(MODEL_IDS[0]), auth);
  assert.equal(retry.status, 200, 'a later retry completes the very same proof');
  assert.equal(retry.headers.get('X-Charged-Sats'), String(SATS));
  assert.equal(h.count('l402_invoices', 'completed'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('an issuer that reports the invoice unsettled refuses without releasing, and the quote stays payable', async t => {
  const h = await harness(t, { withCheckInvoice: true });
  const { res, challenge } = await h.unpaid();
  assert.equal(res.status, 402);
  const { preimage } = h.issuer.look(challenge.invoice); // the client has the preimage, the node says unsettled
  const rejected = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(rejected.status, 402);
  assert.equal((await rejected.json()).error, 'invoice_not_settled');
  assert.equal(h.row('l402_invoices', 'state'), 'quoted', 'the quote stays payable for a later retry');
  assert.equal(h.count('l402_preimages'), 0, 'nothing is claimed');
  assert.equal(h.count('l402_invoices', 'completed'), 0);
  const paid = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, h.payL402(challenge).preimage) });
  assert.equal(paid.status, 200, 'once actually settled, the same quote releases');
  assert.equal(h.count('l402_invoices', 'completed'), 1);
});

test('cross-rail: an x402 settlement_unknown twin blocks L402 with 503 and claims nothing', async t => {
  const h = await harness(t);
  const { challenge } = await h.unpaid();
  const { preimage } = h.payL402(challenge);
  h.core.db.prepare("UPDATE postpriced_invoices SET state='settlement_unknown'").run();
  const res = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /x402|uncertain/i);
  assert.equal(res.headers.get('X-Charged-Sats'), null);
  assert.equal(h.row('l402_invoices', 'state'), 'quoted', 'the L402 quote is not claimed while the twin is uncertain');
  assert.equal(h.count('l402_preimages'), 0, 'no preimage is reserved');
  assert.equal(h.count('l402_invoices', 'completed'), 0);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('cross-rail: an x402 settling twin blocks L402 with 409 and claims nothing', async t => {
  const h = await harness(t);
  const { challenge } = await h.unpaid();
  const { preimage } = h.payL402(challenge);
  h.core.db.prepare("UPDATE postpriced_invoices SET state='settling'").run();
  const res = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /x402|pending/i);
  assert.equal(res.headers.get('X-Charged-Sats'), null);
  assert.equal(h.row('l402_invoices', 'state'), 'quoted');
  assert.equal(h.count('l402_preimages'), 0);
  assert.equal(h.count('l402_invoices', 'completed'), 0);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('the 402 carries an MPP Payment challenge next to L402, bound to the same invoice', async t => {
  const h = await harness(t);
  const { challenge, www } = await h.unpaid();
  const segment = mppSegment(www);
  assert.ok(segment, 'an MPP Payment challenge rides in the same WWW-Authenticate header');
  const params = mppParams(segment);
  assert.equal(params.id, challenge.macaroon, 'the MPP id is our macaroon');
  assert.equal(params.realm, 'l402.invalid');
  assert.equal(params.method, 'lightning');
  assert.equal(params.intent, 'charge');
  assert.ok(params.expires, 'expires is present');
  const request = JSON.parse(b64urlDecode(params.request));
  assert.equal(request.methodDetails.invoice, challenge.invoice, 'the MPP request carries the same BOLT11');
  assert.equal(request.currency, 'sat');
  assert.equal(request.amount, SATS);
});

test('an MPP Payment client pays the challenge and replays for free (cash pay interop)', async t => {
  const h = await harness(t);
  const { challenge, www } = await h.unpaid();
  const params = mppParams(mppSegment(www));
  const { preimage } = h.payL402(challenge);
  const paid = await h.send(body(MODEL_IDS[0]), { Authorization: mppCredential(params, preimage) });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('X-Charged-Sats'), String(SATS));
  const replay = await h.send(body(MODEL_IDS[0]), { Authorization: mppCredential(params, preimage) });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-Sats'), '0', 'same credential replays at zero charge');
  assert.equal(h.count('l402_invoices', 'completed'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('an MPP credential echoing a foreign invoice is refused, and malformed MPP is invalid', async t => {
  const h = await harness(t);
  const { challenge, www } = await h.unpaid();
  const params = mppParams(mppSegment(www));
  const { preimage } = h.payL402(challenge);
  const foreign = b64urlEncode(JSON.stringify({ amount: SATS, currency: 'sat', methodDetails: { invoice: 'lnbcrt9n1pstubforeignxxxxxxxxxxxxxxxxxxxxxxxxx' } }));
  const res = await h.send(body(MODEL_IDS[0]), { Authorization: mppCredential(params, preimage, foreign) });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_l402', 'the echoed invoice must equal the row BOLT11');
  const malformed = await h.send(body(MODEL_IDS[0]), { Authorization: 'Payment !!!not-base64!!!' });
  assert.equal(malformed.status, 402);
  assert.equal((await malformed.json()).error, 'invalid_l402');
  assert.equal(h.count('l402_invoices', 'completed'), 0);
  assert.equal(h.count('l402_preimages'), 0, 'nothing is reserved by refused proofs');
});

test('a private Idempotency-Key re-issues the SAME invoice while unpaid and recovers the paid answer for free', async t => {
  const h = await harness(t);
  const key = randomUUID();
  const first = await h.unpaid(MODEL_IDS[0], key);
  const again = await h.unpaid(MODEL_IDS[0], key);
  assert.equal(again.res.status, 402);
  assert.equal(again.challenge.macaroon, first.challenge.macaroon, 'the key returns the same macaroon, not a new invoice');
  assert.equal(again.challenge.invoice, first.challenge.invoice, 'and the same BOLT11');
  assert.equal(again.l402.amount_atomic, ATOMIC);
  assert.equal(again.quote, undefined);
  assert.equal(h.counters.inference, 1, 'no second unpaid generation');
  assert.equal(h.count('l402_invoices'), 1);
  const { preimage } = h.payL402(first.challenge);
  const paid = await h.send(body(MODEL_IDS[0]), { 'Idempotency-Key': key, Authorization: authorization(first.challenge, preimage) });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('X-Charged-Sats'), String(SATS));
  const recovered = await h.send(body(MODEL_IDS[0]), { 'Idempotency-Key': key, Authorization: authorization(first.challenge, preimage) });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('X-Charged-Sats'), '0');
  assert.equal((await recovered.json()).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('cross-rail: the Idempotency-Key recovers an L402-paid answer at zero charge (live-found regression)', async t => {
  const h = await harness(t);
  const key = randomUUID();
  const first = await h.unpaid(MODEL_IDS[0], key);
  const { preimage } = h.payL402(first.challenge);
  const paid = await h.send(body(MODEL_IDS[0]), { 'Idempotency-Key': key, Authorization: authorization(first.challenge, preimage) });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('X-Charged-Sats'), String(SATS));
  // Replaying with only the private key (no payment header at all) must return
  // the answer for free — the twin row is 'rejected' with the delivered marker.
  const recovered = await h.send(body(MODEL_IDS[0]), { 'Idempotency-Key': key });
  assert.equal(recovered.status, 200, 'the paid answer is recoverable by its private key');
  assert.equal(recovered.headers.get('X-Charged-Sats'), '0');
  assert.equal(recovered.headers.get('PAYMENT-RESPONSE'), null, 'Lightning recovery must not fabricate an x402 receipt');
  const completion = await recovered.json();
  assert.equal(completion.choices[0].message.content, ANSWER);
  assert.equal(completion.l402.replayed, true);
  assert.equal(completion.l402.receipt.payment_hash, first.l402.payment_hash);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('a legacy definitive x402 rejection does not strand a paid Lightning proof', async t => {
  const h = await harness(t);
  const first = await legacyDual(h);
  const receipt = JSON.stringify({ success: false, errorReason: 'insufficient_funds' });
  h.core.db.prepare("UPDATE postpriced_invoices SET state='rejected',receipt=?").run(receipt);
  const { preimage, paymentHash } = h.payL402(first.challenge);
  const recovered = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(first.challenge, preimage) });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).l402.receipt.payment_hash, paymentHash);
  assert.equal(h.core.db.prepare('SELECT receipt FROM postpriced_invoices').get().receipt, receipt);
  assert.equal(h.counters.settle, 0);
});

test('new quotes select one rail before issuance, and x402 cannot settle a Lightning answer', async t => {
  const h = await harness(t);
  const x402 = await h.unpaid(MODEL_IDS[0], undefined, 'x402');
  assert.equal(x402.www, null);
  assert.equal(h.issuer.calls.length, 0);
  const lightning = await h.unpaid();
  assert.equal(lightning.quote, undefined);
  assert.equal(h.issuer.calls.length, 1);
  const row = h.core.db.prepare("SELECT token FROM postpriced_invoices WHERE payment_rail='l402'").get();
  // Even a client constructing its own x402 envelope cannot bypass the rail.
  const forgedQuote = { ...x402.quote, resource: { url: `${ENDPOINT}?invoice=${row.token}` } };
  const signed = encodePaymentSignatureHeader(await h.sign(forgedQuote));
  const blocked = await h.send(body(MODEL_IDS[0]), { 'PAYMENT-SIGNATURE': signed });
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /Lightning/);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 2 });
  const { preimage } = h.payL402(lightning.challenge);
  assert.equal((await h.send(body(MODEL_IDS[0]), { Authorization: authorization(lightning.challenge, preimage) })).status, 200);
  const after = await h.send(body(MODEL_IDS[0]), { 'PAYMENT-SIGNATURE': signed });
  assert.equal(after.status, 402);
  assert.equal((await after.json()).error, 'answer_already_delivered_via_l402');
  assert.equal((await h.send(body(MODEL_IDS[0]), { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(await h.sign(x402.quote)) })).status, 200);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 2 });
});

test('a non-L402 Authorization is ignored, but a malformed L402 one is answered as a rejected payment', async t => {
  const h = await harness(t);
  const stray = await h.send(body(MODEL_IDS[0]), { Authorization: 'Bearer not-an-l402-proof' });
  assert.equal(stray.status, 402);
  assert.ok(stray.headers.get('PAYMENT-REQUIRED'), 'a stray Authorization still gets the ordinary challenge');
  assert.equal(stray.headers.get('WWW-Authenticate'), null);
  assert.equal(h.counters.inference, 1, 'and it is treated as an unpaid call, not a payment attempt');
  const malformed = await h.send(body(MODEL_IDS[0]), { Authorization: 'L402 ' });
  assert.equal(malformed.status, 402);
  assert.equal((await malformed.json()).error, 'invalid_l402');
  assert.equal(malformed.headers.get('PAYMENT-REQUIRED'), null, 'a rejected proof asks for no new payment');
  assert.equal(h.counters.inference, 1, 'and never causes another unpaid generation');
});

for (const hung of [false, true]) test(`${hung ? 'a hung' : 'an unavailable'} issuer fails closed without a second invoice or generation`, async t => {
  const issuer = createStubIssuer({ seed: 'issuance-failure', failOnCreate: !hung });
  let calls = 0;
  const createInvoice = issuer.createInvoice;
  issuer.createInvoice = (...args) => { calls++; return hung ? new Promise(() => {}) : createInvoice(...args); };
  const h = await harness(t, { issuer, issuerTimeoutMs: 25 });
  const key = randomUUID();
  const started = Date.now();
  const { res, www } = await h.unpaid(MODEL_IDS[0], key);
  assert.equal(res.status, 503);
  assert.equal(www, null);
  assert.equal(res.headers.get('PAYMENT-REQUIRED'), null);
  assert.ok(Date.now() - started < 5000);
  assert.equal(h.count('l402_invoices'), 0);
  h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
  assert.equal((await h.unpaid(MODEL_IDS[0], key)).res.status, 503);
  assert.equal((await h.unpaid(MODEL_IDS[0], key, 'x402')).res.status, 409);
  assert.equal(calls, 1);
  assert.equal(h.count('postpriced_invoices'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('a deployment with no issuer at all serves exactly the x402 rail it served before', async t => {
  const h = await harness(t, { disabled: true });
  const { res, quote, www } = await h.unpaid();
  assert.equal(res.status, 402);
  assert.equal(www, null);
  assert.ok(res.headers.get('PAYMENT-REQUIRED'));
  assert.deepEqual((await (await fetch(`${h.url}/healthz`)).json()).rails, ['x402']);
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  assert.equal(catalog.data[0].payment.l402, undefined);
  const attempted = await h.send(body(MODEL_IDS[0]), { Authorization: `L402 ${'a'.repeat(48)}:${'b'.repeat(64)}` });
  assert.equal(attempted.status, 400);
  assert.match((await attempted.json()).error, /not enabled/);
  const paid = await h.send(body(MODEL_IDS[0]), { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(await h.sign(quote)) });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('X-Charged-USDC'), USDC);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 }, 'the refused L402 attempt generated nothing');
});

test('an issuer declaring settleMode "direct" is carried through the challenge and the receipt', async t => {
  const h = await harness(t, { issuer: createStubIssuer({ seed: 'l402-direct', settleMode: 'direct' }) });
  const { challenge, l402 } = await h.unpaid();
  assert.equal(l402.settle_mode, 'direct');
  assert.equal((await (await fetch(`${h.url}/v1/models`)).json()).data[0].payment.l402.settleMode, 'direct');
  const { preimage } = h.payL402(challenge);
  const paid = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(challenge, preimage) });
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).l402.receipt.settle_mode, 'direct');
});

test('the unpaid-exposure caps of the x402 rail bound the L402 rail too', async t => {
  const h = await harness(t);
  let last;
  for (let i = 0; i < 9; i++) last = await h.unpaid();
  assert.equal(last.res.status, 429);
  assert.equal(h.count('postpriced_invoices', 'quoted'), 8);
  assert.equal(h.count('l402_invoices', 'quoted'), 8, 'one Lightning invoice per outstanding withheld answer');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 8 });
});

test('concurrent unsigned generations are capped at two for both rails', async t => {
  const h = await harness(t);
  let release; h.state.gate = new Promise(r => { release = r; });
  const inflight = [h.unpaid(), h.unpaid(), h.unpaid()];
  await new Promise(r => setTimeout(r, 50)); // let the server admit two and cap the third
  release();
  const results = await Promise.all(inflight);
  assert.deepEqual(results.map(r => r.res.status).sort(), [402, 402, 429]);
  assert.equal(h.state.maxInflight, 2);
  assert.equal(h.count('l402_invoices', 'quoted'), 2);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 2 });
});

test('MCP: explicit Lightning selection returns one payable rail and pays that invoice', async t => {
  const h = await harness(t);
  const client = await h.connect();
  const args = { model: MODEL_IDS[0], messages, payment_rail: 'l402', request_id: randomUUID() };
  const quoted = await client.callTool({ name: PAID_TOOL, arguments: args });
  assert.equal(quoted.isError, true);
  assert.equal(quoted.structuredContent.accepts, undefined);
  const lightning = quoted.structuredContent.l402;
  assert.ok(lightning.invoice);
  const { preimage } = h.issuer.pay(lightning.invoice);
  const paid = await client.callTool({ name: PAID_TOOL, arguments: args, _meta: { 'l402/authorization': `${lightning.macaroon}:${preimage}` } });
  assert.equal(paid.structuredContent.choices[0].message.content, ANSWER);
  const recovered = await client.callTool({ name: PAID_TOOL, arguments: args });
  assert.equal(recovered.structuredContent.l402.replayed, true);
  assert.equal(recovered._meta['l402/billing'].chargedSats, '0');
  assert.equal(recovered._meta['x402/billing'], undefined);
  assert.equal(h.counters.settle, 0);
  assert.equal(h.counters.inference, 1);
});

test('MCP: a core-selected Lightning invoice pays through _meta["l402/authorization"]', async t => {
  const h = await harness(t);
  const client = await h.connect();
  const challenge = await h.core.executePaid({ body: { model: MODEL_IDS[0], messages }, resourceUrl: h.core.mcpEndpoint, paymentRail: 'l402' });
  assert.equal(challenge.status, 402);
  assert.equal(JSON.stringify(challenge.body).includes(ANSWER), false);
  assert.equal(challenge.headers['PAYMENT-REQUIRED'], undefined);
  assert.match(challenge.body.l402.resource_url, /^https:\/\/l402\.invalid\/mcp\?invoice=[0-9a-f]{48}$/);
  const l402 = challenge.body.l402;
  assert.match(l402.macaroon, /^[0-9a-f]{48}$/);
  assert.match(l402.invoice, /^lnbcrt3n1p[0-9a-z]+$/);
  assert.equal(l402.amount_sats, SATS);
  const { preimage } = h.issuer.pay(l402.invoice);
  // The bare `<macaroon>:<preimage>` form is accepted in _meta and normalized.
  const paid = await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages }, _meta: { 'l402/authorization': `${l402.macaroon}:${preimage}` } });
  assert.equal(paid.isError, undefined);
  assert.equal(paid.content[0].text, ANSWER);
  assert.equal(paid.structuredContent.choices[0].message.content, ANSWER);
  assert.equal(paid.structuredContent.l402.charged_sats, String(SATS));
  assert.equal(paid._meta['l402/billing'].chargedSats, String(SATS));
  assert.ok(paid._meta['l402/billing'].requestId);
  assert.equal(paid._meta['x402/billing'], undefined, 'a Lightning charge is never labelled as an x402 charge');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('MCP: the paid replay over Lightning reports zero sats charged', async t => {
  const h = await harness(t);
  const client = await h.connect();
  const challenge = await h.core.executePaid({ body: { model: MODEL_IDS[0], messages }, resourceUrl: h.core.mcpEndpoint, paymentRail: 'l402' });
  const l402 = challenge.body.l402;
  const { preimage } = h.issuer.pay(l402.invoice);
  const meta = { 'l402/authorization': `L402 ${l402.macaroon}:${preimage}` };
  assert.equal((await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages }, _meta: meta })).isError, undefined);
  const replay = await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages }, _meta: meta });
  assert.equal(replay.content[0].text, ANSWER);
  assert.equal(replay._meta['l402/billing'].chargedSats, '0');
  assert.equal(h.count('l402_invoices'), 1);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('MCP: a rejected Lightning proof is an informative error that requests no new payment', async t => {
  const h = await harness(t);
  const client = await h.connect();
  const challenge = await h.core.executePaid({ body: { model: MODEL_IDS[0], messages }, resourceUrl: h.core.mcpEndpoint, paymentRail: 'l402' });
  const l402 = challenge.body.l402;
  const wrong = await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages }, _meta: { 'l402/authorization': `${l402.macaroon}:${h.issuer.freshPreimage()}` } });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /invalid_preimage/);
  assert.equal(wrong.structuredContent?.l402, undefined, 'a rejection offers no fresh challenge');
  assert.equal(h.count('l402_invoices'), 1);
  assert.equal(h.counters.inference, 1);
});

for (const paid of [false, true]) test(`legacy dual invoice blocks x402 ${paid ? 'after external Lightning payment' : 'while Lightning is still payable'}`, async t => {
  const h = await harness(t, { issuer: createStubIssuer({ seed: 'legacy-direct', settleMode: 'direct' }) });
  const key = randomUUID();
  const first = await legacyDual(h, key);
  const proof = paid ? h.payL402(first.challenge) : null;
  const response = await h.send(body(MODEL_IDS[0]), { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(await h.sign(first.quote)) });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Lightning/);
  assert.equal(h.counters.verify, 0);
  assert.equal(h.counters.settle, 0);
  assert.equal((await h.unpaid(MODEL_IDS[0], key, 'x402')).res.status, 409);
  const reissued = await h.unpaid(MODEL_IDS[0], key);
  assert.equal(reissued.res.status, 402);
  assert.equal(reissued.quote, undefined, 'legacy retries no longer expose a second payable rail');
  assert.equal(reissued.challenge.invoice, first.challenge.invoice);
  const { preimage } = proof ?? h.payL402(first.challenge);
  const recovered = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(first.challenge, preimage) });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('expired Lightning invoices retain recovery without permanently exhausting quote capacity', async t => {
  const h = await harness(t, { issuer: createStubIssuer({ seed: 'late-direct', settleMode: 'direct' }) });
  const key = randomUUID();
  const first = await legacyDual(h, key);
  const { preimage } = h.payL402(first.challenge);
  h.core.db.prepare('UPDATE l402_invoices SET expires_at=0').run();
  h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
  assert.equal((await h.unpaid(MODEL_IDS[0], key)).res.status, 503, 'expiry must not regenerate this answer');
  for (let i = 0; i < 8; i++) assert.equal((await h.unpaid()).res.status, 402);
  assert.equal((await h.unpaid()).res.status, 429, 'eight active quotes still bound generation');
  assert.equal(h.count('l402_invoices'), 9);
  assert.equal(h.count('postpriced_invoices'), 9);
  h.core.db.prepare('UPDATE l402_invoices SET expires_at=0').run();
  h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
  assert.equal((await h.unpaid()).res.status, 402, 'abandoned invoices must not disable the service permanently');
  const wrong = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(first.challenge, h.issuer.freshPreimage()) });
  assert.equal(wrong.status, 402);
  assert.equal((await wrong.json()).error, 'invalid_preimage');
  const auth = { Authorization: authorization(first.challenge, preimage) };
  const recovered = await h.send(body(MODEL_IDS[0]), auth);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).choices[0].message.content, ANSWER);
  const replay = await h.send(body(MODEL_IDS[0]), auth);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-Sats'), '0');
  assert.equal((await h.unpaid()).res.status, 402, 'proof recovery does not block fresh issuance');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 11 });
});

for (const paymentRail of ['x402', 'l402']) test(`same-key concurrent ${paymentRail} requests reserve one generation and cannot switch rails`, async t => {
  const h = await harness(t);
  const key = randomUUID();
  let release;
  h.state.gate = new Promise(resolve => { release = resolve; });
  const request = { body: body(MODEL_IDS[0]), idempotencyKey: key, paymentRail };
  const pending = [h.core.executePaid(request), h.core.executePaid(request)];
  const conflict = await h.core.executePaid({ ...request, paymentRail: paymentRail === 'x402' ? 'l402' : 'x402' });
  assert.equal(conflict.status, 409);
  release();
  const [first, second] = await Promise.all(pending);
  assert.equal(first.status, 402);
  assert.deepEqual(first, second);
  assert.equal(h.count('postpriced_invoices'), 1);
  assert.equal(h.count('l402_invoices'), paymentRail === 'l402' ? 1 : 0);
  assert.equal(h.issuer.calls.length, paymentRail === 'l402' ? 1 : 0);
  const again = await h.core.executePaid({ body: body(MODEL_IDS[0]), idempotencyKey: key });
  assert.deepEqual(again, first, 'omitting the rail on a retry uses the durable binding');
  assert.equal((await h.core.executePaid({ ...request, paymentRail: paymentRail === 'x402' ? 'l402' : 'x402' })).status, 409);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('legacy SQLite migration preserves invoices and blocks x402 even when Lightning issuance is disabled', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'l402-migration-'));
  const h = await harness(t, { dbPath: join(directory, 'fixture.sqlite'), issuer: createStubIssuer({ seed: 'restart-direct', settleMode: 'direct' }) });
  const first = await legacyDual(h);
  const { preimage } = h.payL402(first.challenge);
  // Restore the exact old schema on this disposable fixture before reopening it.
  h.core.db.exec('ALTER TABLE postpriced_invoices DROP COLUMN payment_rail');
  h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
  h.core.db.prepare('UPDATE l402_invoices SET expires_at=0').run();
  const answerBefore = h.core.db.prepare('SELECT * FROM postpriced_invoices').get();
  const invoiceBefore = h.core.db.prepare('SELECT * FROM l402_invoices').get();
  const disabled = await createApp({ ...h.config, l402: undefined });
  const recoveredCore = await createApp(h.config);
  t.after(() => { disabled.db.close(); recoveredCore.db.close(); rmSync(directory, { recursive: true, force: true }); });
  const { payment_rail, ...answerAfter } = disabled.db.prepare('SELECT * FROM postpriced_invoices').get();
  assert.equal(payment_rail, 'legacy');
  assert.deepEqual(answerAfter, { ...answerBefore });
  assert.deepEqual(disabled.db.prepare('SELECT * FROM l402_invoices').get(), invoiceBefore);
  const blocked = await disabled.executePaid({ body: body(MODEL_IDS[0]), paymentHeader: encodePaymentSignatureHeader(await h.sign(first.quote)) });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /Lightning/);
  assert.equal((await disabled.executePaid({ body: body(MODEL_IDS[0]) })).status, 402);
  assert.equal(disabled.db.prepare('SELECT COUNT(*) AS n FROM postpriced_invoices').get().n, 2, 'new x402 issuance preserves the expired legacy answer');
  const recovered = await recoveredCore.executePaid({ body: body(MODEL_IDS[0]), l402Header: authorization(first.challenge, preimage) });
  assert.equal(recovered.status, 200);
  assert.equal(JSON.parse(recovered.body).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 2 });
});

test('already paid legacy Lightning proofs recover without overwriting an existing x402 receipt', async t => {
  const h = await harness(t, { issuer: createStubIssuer({ seed: 'old-double-paid', settleMode: 'direct' }) });
  const first = await legacyDual(h);
  const { preimage } = h.payL402(first.challenge);
  // A historical dual-rail sale may have settled both before this repair.
  const receipt = JSON.stringify({ success: true, transaction: TRANSACTION, network: NETWORK_BASE });
  h.core.db.prepare("UPDATE postpriced_invoices SET state='completed', receipt=?").run(receipt);
  h.core.db.prepare('UPDATE l402_invoices SET expires_at=0').run();
  const recovered = await h.send(body(MODEL_IDS[0]), { Authorization: authorization(first.challenge, preimage) });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).choices[0].message.content, ANSWER);
  assert.equal(h.row('postpriced_invoices', 'receipt'), receipt);
  assert.equal(h.count('l402_invoices', 'completed'), 1);
  assert.equal(h.counters.settle, 0);
});
