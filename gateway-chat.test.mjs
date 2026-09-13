// gateway-chat.test.mjs
//
// REAL Express routing and the REAL official Circle Gateway middleware
// (`createGatewayMiddleware` from @circle-fin/x402-batching 3.4.0), driven against
// a MOCK LOOPBACK FACILITATOR and a MOCK LOOPBACK UPSTREAM.
//
// What is real here: the Express request/response cycle, the official middleware
// (its 402 challenge construction, requirement building from `getSupported()`, the
// verify/settle lifecycle and hook ordering), the SQLite journal, the fixed price,
// and every status/header decision this module makes.
//
// What is NOT real: no chain, no wallet, no signature, no Circle API, no funds.
// The facilitator fixture records the exact verify/settle bodies the official
// middleware sent and answers with canned results. Nothing here is payment
// evidence and no test signs or spends anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { DatabaseSync } from 'node:sqlite';
import {
  GATEWAY_AMOUNT_ATOMIC,
  GATEWAY_ENDPOINT,
  GATEWAY_FACILITATOR,
  GATEWAY_MAX_TOKENS,
  GATEWAY_MODELS,
  GATEWAY_PATH,
  GATEWAY_PRICE_USDC,
  mountGatewayChat,
} from './gateway-chat.mjs';
import { validateBody } from './server.mjs';

const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
const PAYER = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_PAYER = privateKeyToAccount(generatePrivateKey()).address;
const TX = `0x${'ab'.repeat(32)}`;
const UPSTREAM_KEY = 'gateway-unit-fixture-key';
const BODY = { model: GATEWAY_MODELS[0], messages: [{ role: 'user', content: 'gateway fixture' }] };

// The eleven mainnet networks Circle currently publishes for Gateway-batched USDC.
const PUBLISHED = [1, 8453, 43114, 42161, 10, 137, 130, 146, 480, 1329, 999];
const usdcFor = (id) => `0x${id.toString(16).padStart(40, '0')}`;
const verifyingFor = (id) => `0x${('77' + id.toString(16)).padStart(40, '0')}`;
const KINDS = PUBLISHED.map((id) => ({
  x402Version: 2,
  scheme: 'exact',
  network: `eip155:${id}`,
  extra: {
    name: 'GatewayWalletBatched',
    version: '1',
    verifyingContract: verifyingFor(id),
    assets: [{ symbol: 'USDC', decimals: 6, address: usdcFor(id) }],
  },
}));

const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};

const uuid = () => crypto.randomUUID();
const nonceHex = () => `0x${Math.floor(Math.random() * 1e15).toString(16).padStart(64, '0')}`;

const call = async (base, body, headers = {}) => {
  const response = await fetch(`${base}${GATEWAY_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: response.headers, body: parsed, raw: text };
};

const decodeChallenge = (response) => {
  const header = response.headers.get('payment-required');
  assert.ok(header, 'a 402 must carry a PAYMENT-REQUIRED header');
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
};

const encodePayment = (payment) => Buffer.from(JSON.stringify(payment)).toString('base64');

const buildPayment = ({ accepted, payer = PAYER, nonce = nonceHex(), url = GATEWAY_ENDPOINT, patch = {} }) => {
  const payment = {
    x402Version: 2,
    resource: { url, description: 'Multi-network LLM over Circle Gateway', mimeType: 'application/json' },
    accepted,
    payload: {
      signature: `0x${'cd'.repeat(65)}`,
      authorization: {
        from: payer,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: '0',
        validBefore: '9999999999',
        nonce,
      },
    },
  };
  if (patch.accepted) payment.accepted = { ...accepted, ...patch.accepted };
  if (patch.authorization) payment.payload.authorization = { ...payment.payload.authorization, ...patch.authorization };
  if (patch.resource) payment.resource = { ...payment.resource, ...patch.resource };
  if (patch.top) Object.assign(payment, patch.top);
  return encodePayment(payment);
};

/**
 * Mock loopback facilitator + mock loopback upstream + the mounted route.
 * `options` lets each test steer the canned facilitator answers.
 */
async function harness(t, options = {}) {
  const state = {
    supported: 0,
    verify: [],
    settle: [],
    upstream: 0,
    active: 0,
    maxActive: 0,
    upstreamBodies: [],
  };
  const closers = [];

  const facilitator = express();
  facilitator.use(express.json({ limit: '256kb' }));
  facilitator.get('/v1/x402/supported', (_req, res) => {
    state.supported += 1;
    if (options.supportedStatus && options.supportedStatus !== 200) return res.status(options.supportedStatus).json({ error: 'fixture facilitator down' });
    res.json({ kinds: options.kinds ?? KINDS, signers: { 'eip155:*': [] }, extensions: [] });
  });
  facilitator.post('/v1/x402/verify', (req, res) => {
    state.verify.push(req.body);
    const result = options.verifyResult ?? { isValid: true, payer: PAYER };
    res.json(result);
  });
  facilitator.post('/v1/x402/settle', (req, res) => {
    state.settle.push(req.body);
    const results = options.settleResults;
    const result = results
      ? results[Math.min(state.settle.length - 1, results.length - 1)]
      : options.settleResult ?? { success: true, transaction: TX, network: req.body?.paymentRequirements?.network, payer: PAYER };
    res.json(result);
  });
  const fac = await listen(facilitator);
  closers.push(fac.server);

  const upstreamApp = express();
  upstreamApp.use(express.json({ limit: '64kb' }));
  upstreamApp.post('/v1/chat/completions', async (req, res) => {
    state.upstream += 1;
    state.upstreamBodies.push(req.body);
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      assert.equal(req.get('Authorization'), `Bearer ${UPSTREAM_KEY}`, 'upstream must receive the private key');
      if (options.upstreamDelay) await new Promise((resolve) => setTimeout(resolve, options.upstreamDelay));
      if (options.upstreamStatus && options.upstreamStatus !== 200) return res.status(options.upstreamStatus).json({ error: 'fixture upstream failure' });
      if (options.upstreamRaw !== undefined) return res.type('application/json').send(options.upstreamRaw);
      res.json({
        id: 'chatcmpl-gateway-fixture',
        object: 'chat.completion',
        model: req.body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'gateway unit fixture answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      });
    } finally {
      state.active -= 1;
    }
  });
  const upstream = await listen(upstreamApp);
  closers.push(upstream.server);

  const dbPath = options.dbPath ?? ':memory:';
  const db = new DatabaseSync(dbPath);
  const app = express();
  app.disable('x-powered-by');
  const contract = mountGatewayChat(app, {
    db,
    sellerAddress: SELLER,
    upstreamKey: UPSTREAM_KEY,
    upstreamUrl: `${upstream.url}/v1/chat/completions`,
    modelIds: options.modelIds,
    validateBody,
    facilitatorUrl: fac.url,
    endpoint: GATEWAY_ENDPOINT,
  });
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  const gate = await listen(app);
  closers.push(gate.server);

  t.after(async () => {
    for (const server of closers) await new Promise((resolve) => server.close(resolve));
    try {
      db.close();
    } catch { /* already closed */ }
    if (options.cleanup) options.cleanup();
  });

  return { base: gate.url, db, state, contract };
}

const requirementFor = (challenge, network) => {
  const accepted = challenge.accepts.find((entry) => entry.network === network);
  assert.ok(accepted, `challenge must include ${network}`);
  return accepted;
};

test('exports the fixed-price multi-network Gateway contract', async (t) => {
  const { contract, state } = await harness(t);
  assert.equal(GATEWAY_PATH, '/v1/gateway/chat/completions');
  assert.equal(GATEWAY_ENDPOINT, 'https://router.paymentrequired.com/v1/gateway/chat/completions');
  assert.equal(GATEWAY_FACILITATOR, 'https://gateway-api.circle.com');
  assert.equal(GATEWAY_PRICE_USDC, '0.010000');
  assert.equal(GATEWAY_AMOUNT_ATOMIC, '10000');
  assert.deepEqual(GATEWAY_MODELS, ['subs/gpt-6-astra', 'subs/gpt-5.6-luna']);
  assert.deepEqual(GATEWAY_MAX_TOKENS, { min: 1, max: 128, default: 64 });
  assert.equal(contract.path, GATEWAY_PATH);
  assert.equal(contract.endpoint, GATEWAY_ENDPOINT);
  assert.equal(contract.price, '$0.01');
  assert.equal(contract.priceUSDC, '0.010000');
  assert.equal(contract.amountAtomic, '10000');
  assert.deepEqual(contract.models, GATEWAY_MODELS);
  assert.equal(contract.maxTokens.max, 128);
  assert.equal(contract.limits.providerConcurrency, 2);
  assert.ok(contract.headers.success.includes('PAYMENT-RESPONSE'));
  assert.ok(contract.headers.challenge.includes('PAYMENT-REQUIRED'));
  // Live discovery through the official client, against the loopback fixture.
  const networks = await contract.supportedNetworks();
  assert.equal(networks.length, PUBLISHED.length);
  assert.deepEqual(networks.map((entry) => entry.network).sort(), PUBLISHED.map((id) => `eip155:${id}`).sort());
  assert.ok(networks.every((entry) => entry.asset && entry.verifyingContract && entry.extra.name === 'GatewayWalletBatched'));
  assert.ok(state.supported >= 1);
});

test('mounts with defaults and rejects a bad configuration', () => {
  const db = new DatabaseSync(':memory:');
  const app = express();
  const bad = (config, pattern) => assert.throws(() => mountGatewayChat(app, { db, sellerAddress: SELLER, upstreamKey: UPSTREAM_KEY, validateBody, ...config }), pattern);
  bad({ sellerAddress: 'not-an-address' }, /seller address/);
  bad({ upstreamKey: '' }, /upstream key/);
  bad({ validateBody: undefined }, /request validator/);
  bad({ upstreamUrl: 'http://example.com/v1/chat/completions' }, /loopback/);
  bad({ endpoint: 'http://router.paymentrequired.com/v1/gateway/chat/completions' }, /HTTPS/);
  bad({ modelIds: [] }, /modelIds/);
  bad({ facilitatorUrl: 'ftp://gateway-api.circle.com' }, /HTTP/);
  assert.throws(() => mountGatewayChat(undefined, { db }), /Express app/);
  db.close();
});

test('unsigned request returns the multi-network 402 challenge with no inference and no settlement', async (t) => {
  const { base, state } = await harness(t);
  const response = await call(base, BODY);
  assert.equal(response.status, 402);
  assert.equal(response.raw, '{}');
  const challenge = decodeChallenge(response);
  assert.equal(challenge.x402Version, 2);
  assert.equal(challenge.resource.url, GATEWAY_ENDPOINT, 'resource URL is absolute HTTPS, never derived from Host');
  assert.equal(challenge.resource.mimeType, 'application/json');
  assert.equal(challenge.accepts.length, PUBLISHED.length, 'every published Gateway network is offered');
  for (const accepted of challenge.accepts) {
    assert.equal(accepted.scheme, 'exact');
    assert.equal(accepted.amount, '10000');
    assert.equal(accepted.payTo, SELLER);
    assert.match(accepted.network, /^eip155:\d+$/);
    assert.match(accepted.asset, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(accepted.extra.name, 'GatewayWalletBatched');
    assert.equal(accepted.extra.version, '1');
    assert.match(accepted.extra.verifyingContract, /^0x[0-9a-fA-F]{40}$/);
    assert.ok(accepted.maxTimeoutSeconds >= 604800, 'Gateway requires >= 7 days validity');
  }
  assert.deepEqual([...new Set(challenge.accepts.map((entry) => entry.network))].sort(), PUBLISHED.map((id) => `eip155:${id}`).sort());
  assert.equal(state.upstream, 0, 'a challenge must never run inference');
  assert.equal(state.verify.length, 0);
  assert.equal(state.settle.length, 0);
});

test('unsigned request with an invalid body still gets the 402 challenge and runs no inference', async (t) => {
  const { base, state } = await harness(t);
  const response = await call(base, { model: 'not-priced', messages: [] });
  assert.equal(response.status, 402);
  decodeChallenge(response);
  assert.equal(state.upstream, 0);
  assert.equal(state.settle.length, 0);
});

test('paid request: fixed 10000 atomic USDC, multi-network verify + settle actually invoked', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const network = 'eip155:137';
  const accepted = requirementFor(challenge, network);
  const key = uuid();
  const response = await call(base, BODY, {
    'PAYMENT-SIGNATURE': buildPayment({ accepted }),
    'Idempotency-Key': key,
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-charged-usdc'), '0.01');
  assert.equal(response.headers.get('x-gateway-price-usdc'), '0.010000');
  assert.equal(response.headers.get('x-gateway-amount-atomic'), '10000');
  assert.equal(response.headers.get('x-idempotent-replay'), 'false');
  assert.equal(response.headers.get('x-idempotency-key'), key);
  assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const settleHeader = JSON.parse(Buffer.from(response.headers.get('payment-response'), 'base64').toString('utf8'));
  assert.equal(settleHeader.success, true);
  assert.equal(settleHeader.transaction, TX);
  assert.equal(settleHeader.network, network);

  // The provider's own JSON is passed through, including the ORIGINAL usage record.
  assert.equal(response.body.id, 'chatcmpl-gateway-fixture');
  assert.equal(response.body.choices[0].message.content, 'gateway unit fixture answer');
  assert.deepEqual(response.body.usage, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
  // The invoice is FIXED price, not a claim about the tokens actually used.
  assert.equal(response.body.x402.price, '0.010000');
  assert.equal(response.body.x402.amount_atomic, '10000');
  assert.equal(response.body.x402.charged_usdc, '0.01');
  assert.equal(response.body.x402.network, network);
  assert.equal(response.body.x402.asset, accepted.asset);
  assert.equal(response.body.x402.payTo, SELLER);
  assert.equal(response.body.x402.transaction, TX);
  assert.equal(response.body.x402.settled, true);
  assert.equal(response.body.x402.price_basis, 'fixed_per_completed_response');

  // The OFFICIAL middleware really spoke to the facilitator, for the chosen network.
  assert.equal(state.supported, 1);
  assert.equal(state.verify.length, 1);
  assert.equal(state.settle.length, 1);
  assert.equal(state.verify[0].paymentRequirements.network, network);
  assert.equal(state.verify[0].paymentRequirements.amount, '10000');
  assert.equal(state.verify[0].paymentRequirements.payTo, SELLER);
  assert.equal(state.verify[0].paymentRequirements.extra.name, 'GatewayWalletBatched');
  assert.deepEqual(state.settle[0].paymentRequirements, state.verify[0].paymentRequirements);
  assert.equal(state.upstream, 1);
  assert.equal(state.upstreamBodies[0].stream, false, 'the upstream is always asked for non-stream JSON');
});

test('a paid answer is released free of charge to the private Idempotency-Key', async (t) => {
  const { base, state, db } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:8453');
  const key = uuid();
  const first = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': key });
  assert.equal(first.status, 200);
  assert.equal(state.settle.length, 1);
  assert.equal(state.upstream, 1);

  // Same private key and same body, no payment header at all: cached, zero charge.
  const replay = await call(base, BODY, { 'Idempotency-Key': key });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('x-charged-usdc'), '0');
  assert.equal(replay.headers.get('x-idempotent-replay'), 'true');
  assert.equal(replay.body.x402.charged_usdc, '0');
  assert.equal(replay.body.x402.replayed, true);
  assert.equal(replay.body.choices[0].message.content, first.body.choices[0].message.content);
  assert.equal(replay.headers.get('x-request-id'), first.headers.get('x-request-id'));
  assert.equal(state.settle.length, 1, 'a replay must never settle again');
  assert.equal(state.upstream, 1, 'a replay must never call the provider again');

  // Same private key, different body: refused.
  const conflict = await call(base, { ...BODY, max_tokens: 32 }, { 'Idempotency-Key': key });
  assert.equal(conflict.status, 400);
  assert.equal(conflict.body.error, 'idempotency_key_reused');

  const stored = db.prepare('SELECT * FROM gateway_chat WHERE logical_key=?').get(key);
  assert.equal(stored.state, 'completed');
  assert.ok(stored.receipt && stored.response && stored.response_expires > Date.now());
  assert.equal(JSON.parse(stored.receipt).transaction, TX);
});

test('an on-chain payment signature alone never releases a paid answer', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:42161');
  const nonce = nonceHex();
  const key = uuid();
  const paid = await call(base, BODY, {
    'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }),
    'Idempotency-Key': key,
  });
  assert.equal(paid.status, 200);

  // Retry with the SAME public signature and no private key.
  const retry = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }) });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error, 'recovery_requires_private_key');
  assert.equal(state.settle.length, 1, 'no second charge');
  assert.equal(state.upstream, 1, 'no second inference');
  assert.equal(retry.headers.get('x-charged-usdc'), null);

  // Retry with a fresh payment for an already-settled authorization: still refused.
  const replays = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }) });
  assert.equal(replays.status, 409);
  assert.equal(state.settle.length, 1);
});

test('rejects forged payment envelopes before verification and settlement', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:10');

  const forged = [
    { name: 'wrong amount', patch: { accepted: { amount: '1000' } } },
    { name: 'wrong seller', patch: { accepted: { payTo: OTHER_PAYER } } },
    { name: 'wrong asset', patch: { accepted: { asset: usdcFor(9999) } } },
    { name: 'wrong gateway contract', patch: { accepted: { extra: { ...accepted.extra, verifyingContract: verifyingFor(9999) } } } },
    { name: 'wrong authorization value', patch: { authorization: { value: '1000' } } },
    { name: 'wrong recipient', patch: { authorization: { to: OTHER_PAYER } } },
    { name: 'wrong resource url', patch: { resource: { url: 'https://evil.invalid/v1/gateway/chat/completions' } } },
    { name: 'malformed nonce', patch: { authorization: { nonce: '0xdeadbeef' } } },
    { name: 'schema downgrade', patch: { top: { x402Version: 1 } } },
  ];
  for (const { name, patch } of forged) {
    const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, patch }) });
    assert.equal(response.status, 402, `${name} must be refused with 402`);
    assert.equal(response.body.error, 'invalid_payment', `${name} must report invalid_payment`);
    assert.equal(response.headers.get('payment-required'), null, `${name} must not be answered with a fresh challenge body`);
  }
  assert.equal(state.verify.length, 0, 'an invalid envelope never reaches the facilitator');
  assert.equal(state.settle.length, 0);
  assert.equal(state.upstream, 0);

  // A network that Circle does not publish for Gateway is refused outright.
  const unpublished = await call(base, BODY, {
    'PAYMENT-SIGNATURE': buildPayment({ accepted: { ...accepted, network: 'eip155:5042' } }),
  });
  assert.equal(unpublished.status, 400);
  assert.equal(state.verify.length, 0);
  assert.equal(state.upstream, 0);
});

test('refuses an invalid request before inference, and caps max_tokens at 128', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const bad = [
    { model: 'subs/not-priced', messages: [{ role: 'user', content: 'x' }] },
    { model: GATEWAY_MODELS[0], messages: [{ role: 'user', content: 'x' }], max_tokens: 129 },
    { model: GATEWAY_MODELS[0], messages: [{ role: 'user', content: 'x' }], max_tokens: 0 },
    { model: GATEWAY_MODELS[0], messages: [] },
    { model: GATEWAY_MODELS[0], messages: [{ role: 'user', content: 'x' }], stream: true },
    { model: GATEWAY_MODELS[0], messages: [{ role: 'user', content: 'x' }], tools: [] },
  ];
  for (const body of bad) {
    const response = await call(base, body, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
    assert.equal(response.status, 400, `${JSON.stringify(body)} must be 400`);
    assert.equal(response.body.error, 'invalid_request');
  }
  assert.equal(state.upstream, 0, 'invalid requests never reach the provider');
  assert.equal(state.verify.length, 0, 'invalid requests are refused before verification');
  assert.equal(state.settle.length, 0);

  // max_tokens defaults to 64 and is clamped by the shared validator plus this route's cap.
  const ok = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
  assert.equal(ok.status, 200);
  assert.equal(state.upstreamBodies[0].max_tokens, 64);
});

test('a malformed Idempotency-Key is refused while the request may still pay', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': 'not-a-uuid' });
  assert.equal(response.status, 400);
  assert.equal(state.settle.length, 0);
  assert.equal(state.upstream, 0);
});

test('a facilitator verification failure is a 402 with the official reason, and costs nothing', async (t) => {
  const { base, state, db } = await harness(t, { verifyResult: { isValid: false, invalidReason: 'insufficient_balance' } });
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
  assert.equal(response.status, 402);
  // The official middleware's own wording is preserved unchanged.
  assert.equal(response.body.error, 'Payment verification failed');
  assert.equal(response.body.reason, 'insufficient_balance');
  assert.equal(state.verify.length, 1);
  assert.equal(state.settle.length, 0);
  assert.equal(state.upstream, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_chat_nonces').get().n, 0, 'no journal state for an unverified envelope');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_chat').get().n, 0);
});

test('an additional payment for an already-settled authorization is never charged twice', async (t) => {
  const { base, state } = await harness(t);
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:130');
  const nonce = nonceHex();
  const key = uuid();
  const paid = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }), 'Idempotency-Key': key });
  assert.equal(paid.status, 200);
  assert.equal(state.settle.length, 1);

  // Same authorization again under a DIFFERENT private key.
  const second = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }), 'Idempotency-Key': uuid() });
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'recovery_requires_private_key');
  assert.equal(state.settle.length, 1, 'one authorization is settled at most once');
  assert.equal(state.upstream, 1);
});

test('a failed or empty upstream answer aborts settlement: the buyer is never charged', async (t) => {
  for (const options of [{ upstreamStatus: 500 }, { upstreamRaw: '{"choices":[]}' }, { upstreamRaw: '{"error":"rate limited"}' }, { upstreamRaw: 'not json' }]) {
    const { base, state, db } = await harness(t, options);
    const challenge = decodeChallenge(await call(base, BODY));
    const accepted = requirementFor(challenge, 'eip155:43114');
    const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
    assert.equal(response.status, 502, `${JSON.stringify(options)} must be 502`);
    assert.equal(response.body.error, 'upstream_failed');
    assert.equal(state.verify.length, 1, 'the authorization was verified first');
    assert.equal(state.settle.length, 0, 'nothing is settled when the answer failed');
    assert.equal(state.upstream, 1);
    const row = db.prepare("SELECT * FROM gateway_chat_nonces WHERE state='unpaid_error'").get();
    assert.ok(row, 'the failed attempt is journaled as unpaid_error');
    assert.equal(row.response, null);
    db.close();
  }
});

test('an unknown settlement keeps the full receipt and releases no answer', async (t) => {
  const { base, state, db } = await harness(t, {
    settleResult: { success: false, errorReason: 'settlement_pending', transaction: TX, network: 'eip155:137', payer: PAYER },
  });
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const key = uuid();
  const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': key });
  assert.equal(response.status, 503);
  assert.equal(response.body.error, 'settlement_unknown');
  assert.equal(response.headers.get('payment-required'), null, 'an unknown settlement must not prompt another payment');
  assert.equal(response.headers.get('payment-response'), null);
  assert.equal(state.settle.length, 1, 'exactly one settle attempt, never a second');
  assert.equal(response.raw.includes('gateway unit fixture answer'), false, 'the paid answer stays retained, not released');

  const row = db.prepare('SELECT * FROM gateway_chat WHERE logical_key=?').get(key);
  assert.equal(row.state, 'settlement_unknown');
  assert.ok(row.response, 'the answer is retained for reconciliation');
  assert.equal(JSON.parse(row.receipt).errorReason, 'settlement_pending');
  assert.equal(JSON.parse(row.receipt).transaction, TX);

  // A retry with the same private key must not charge again.
  const retry = await call(base, BODY, { 'Idempotency-Key': key });
  assert.equal(retry.status, 409);
  assert.equal(state.settle.length, 1);
  assert.equal(state.upstream, 1);
});

test('a malformed settlement receipt is retained as unknown and releases nothing', async (t) => {
  const { base, db } = await harness(t, { settleResult: { success: true, network: 'eip155:137', payer: PAYER } });
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const key = uuid();
  const response = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': key });
  assert.equal(response.status, 503);
  assert.equal(response.body.error, 'settlement_unknown');
  const row = db.prepare('SELECT * FROM gateway_chat WHERE logical_key=?').get(key);
  assert.equal(row.state, 'settlement_unknown');
  assert.ok(row.receipt, 'the malformed receipt is kept verbatim');
  assert.ok(row.response, 'the answer is kept for reconciliation');
});

test('a definitive settlement rejection leaves the answer settleable, not regenerated', async (t) => {
  const { base, state, db } = await harness(t, {
    settleResults: [
      { success: false, errorReason: 'insufficient_funds', network: 'eip155:137', payer: PAYER },
      { success: true, transaction: TX, network: 'eip155:137', payer: PAYER },
    ],
  });
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const nonce = nonceHex();
  const first = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }) });
  assert.equal(first.status, 402);
  assert.equal(state.upstream, 1);
  const row = db.prepare('SELECT * FROM gateway_chat_nonces WHERE state=?').get('payment_rejected');
  assert.ok(row, 'a definitive rejection is journaled');
  assert.ok(row.response, 'the generated answer is kept so it is never regenerated');

  // A retry with the same authorization re-settles the SAME answer, and charges once.
  const retry = await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce }) });
  assert.equal(retry.status, 200);
  assert.equal(state.upstream, 1, 'the answer is reused, never regenerated');
  assert.equal(state.settle.length, 2);
  assert.equal(retry.headers.get('x-charged-usdc'), '0.01');
  assert.equal(retry.body.x402.transaction, TX);
  assert.equal(retry.body.choices[0].message.content, 'gateway unit fixture answer');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM gateway_chat_nonces WHERE state='completed'").get().n, 1);
});

test('a facilitator outage is reported as 503, never as a bare 500 or a false challenge', async (t) => {
  const { base, db } = await harness(t, { supportedStatus: 503 });
  const response = await call(base, BODY);
  assert.equal(response.status, 503);
  assert.equal(response.body.error, 'payment_processing_unavailable');
  assert.equal(response.headers.get('payment-required'), null);
  assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_chat').get().n, 0, 'a 402-less failure creates no journal state');
});

test('concurrent requests with one private key settle exactly once', async (t) => {
  const { base, state, db } = await harness(t, { upstreamDelay: 30 });
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:137');
  const key = uuid();
  const [a, b] = await Promise.all([
    call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce: nonceHex() }), 'Idempotency-Key': key }),
    call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted, nonce: nonceHex() }), 'Idempotency-Key': key }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], `one request must win and one must be refused (got ${statuses})`);
  assert.equal(state.settle.length, 1, 'only one settlement for a single Idempotency-Key');
  assert.equal(state.upstream, 1, 'only one inference for a single Idempotency-Key');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_chat').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gateway_chat_nonces').get().n, 1, 'lost logical-key race leaves no orphan nonce');
});

test('provider fan-out is capped at two concurrent upstream calls', async (t) => {
  const { base, state } = await harness(t, { upstreamDelay: 40 });
  const challenge = decodeChallenge(await call(base, BODY));
  const requests = [137, 10, 42161, 8453, 43114].map((id) =>
    call(base, BODY, {
      'PAYMENT-SIGNATURE': buildPayment({ accepted: requirementFor(challenge, `eip155:${id}`) }),
      'Idempotency-Key': uuid(),
    }));
  const responses = await Promise.all(requests);
  assert.ok(responses.every((response) => response.status === 200), responses.map((response) => response.status).join(','));
  assert.equal(state.upstream, 5);
  assert.equal(state.settle.length, 5);
  assert.ok(state.maxActive <= 2, `at most 2 concurrent upstream calls, saw ${state.maxActive}`);
});

test('the paid answer survives a process restart through the journal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-chat-'));
  const dbPath = join(dir, 'payments.sqlite');
  const first = await harness(t, { dbPath });
  const challenge = decodeChallenge(await call(first.base, BODY));
  const accepted = requirementFor(challenge, 'eip155:480');
  const body = { ...BODY, max_tokens: 16 };
  const fresh = await call(first.base, body, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
  assert.equal(fresh.status, 200);
  const key = fresh.headers.get('x-idempotency-key');
  // Second app instance over the SAME database file.
  const second = await harness(t, { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) });
  const replay = await call(second.base, body, { 'Idempotency-Key': key });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('x-charged-usdc'), '0');
  assert.equal(replay.headers.get('x-idempotent-replay'), 'true');
  assert.equal(replay.body.choices[0].message.content, fresh.body.choices[0].message.content);
  assert.equal(second.state.settle.length, 0, 'a restart must not re-charge');
  assert.equal(second.state.upstream, 0);
});


test('cached Gateway recovery retains the exact original payment receipt', async t => {
  const {base,state}=await harness(t);
  const accepted=requirementFor(decodeChallenge(await call(base,BODY)), 'eip155:137');
  const key=uuid();
  const paid=await call(base,BODY,{'PAYMENT-SIGNATURE':buildPayment({accepted}),'Idempotency-Key':key});
  const replay=await call(base,BODY,{'Idempotency-Key':key});
  assert.equal(replay.body.x402.transaction,paid.body.x402.transaction);
  assert.equal(replay.headers.get('payment-response'),paid.headers.get('payment-response'));
  assert.equal(replay.headers.get('x-charged-usdc'),'0');
  assert.equal(state.settle.length,1);
});
test('empty settlement result stays unknown, never a definitive rejection', async t => {
  const {base,state,db}=await harness(t,{settleResult:{}});
  const accepted=requirementFor(decodeChallenge(await call(base,BODY)),'eip155:137');
  const headers={'PAYMENT-SIGNATURE':buildPayment({accepted})};
  assert.equal((await call(base,BODY,headers)).status,503);
  assert.equal(db.prepare('SELECT state FROM gateway_chat_nonces').get().state,'settlement_unknown');
  assert.equal((await call(base,BODY,headers)).status,409);
  assert.equal(state.settle.length,1);
});
test('receipt payer, network and amount mismatches never release an answer', async t => {
  for(const change of [{payer:OTHER_PAYER},{network:'eip155:8453'},{amount:'9999'}]){
    const {base,db}=await harness(t,{settleResult:{success:true,transaction:TX,payer:PAYER,network:'eip155:137',...change}});
    const accepted=requirementFor(decodeChallenge(await call(base,BODY)),'eip155:137');
    const r=await call(base,BODY,{'PAYMENT-SIGNATURE':buildPayment({accepted})});
    assert.equal(r.status,503);
    assert.equal(db.prepare('SELECT state FROM gateway_chat_nonces').get().state,'settlement_unknown');
  }
});
test('rejected authorization cannot be rebound to a different request body', async t => {
  const {base,state}=await harness(t,{settleResults:[{success:false,errorReason:'insufficient_funds'},{success:true,transaction:TX,network:'eip155:137',payer:PAYER}]});
  const accepted=requirementFor(decodeChallenge(await call(base,BODY)),'eip155:137');
  const headers={'PAYMENT-SIGNATURE':buildPayment({accepted})};
  assert.equal((await call(base,BODY,headers)).status,402);
  const r=await call(base,{...BODY,messages:[{role:'user',content:'different'}]},headers);
  assert.equal(r.status,400);assert.equal(state.settle.length,1);
});

test('the route leaves the router\'s existing journal untouched', async (t) => {
  const { base, db } = await harness(t);
  db.exec('CREATE TABLE IF NOT EXISTS payments (nonce TEXT PRIMARY KEY, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL)');
  const before = db.prepare('SELECT COUNT(*) AS n FROM payments').get().n;
  const challenge = decodeChallenge(await call(base, BODY));
  const accepted = requirementFor(challenge, 'eip155:999');
  await call(base, BODY, { 'PAYMENT-SIGNATURE': buildPayment({ accepted }), 'Idempotency-Key': uuid() });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments').get().n, before, 'the gateway route never writes the direct-wallet journal');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'gateway_chat%'").all().length >= 2);
});
