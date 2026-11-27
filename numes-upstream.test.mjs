import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { createApp } from './server.mjs';
import {
  NUMES_MARGIN_BPS,
  NUMES_PREFIX,
  addNumesMargin,
  createNumesClient,
  isNumesModel,
  satsCostToAtomic,
  upstreamNumesModelId,
  usdCostToAtomic,
} from './numes-upstream.mjs';

const ENDPOINT = 'https://numes-router.invalid/v1/chat/completions';
const NETWORK_BASE = 'eip155:8453';
const NUMES_MODEL = 'numes/openai/gpt-6-luna';
const INTERNAL_BEARER = 'fixture-internal-bearer-123456';

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('upstreamNumesModelId validates and strips numes/ prefix', () => {
  assert.equal(isNumesModel(NUMES_MODEL), true);
  assert.equal(isNumesModel('openai/gpt-6-luna'), false);
  assert.equal(upstreamNumesModelId(NUMES_MODEL), 'openai/gpt-6-luna');
  assert.equal(upstreamNumesModelId('anthropic/claude-opus-4-6:free'), 'anthropic/claude-opus-4-6:free');
  assert.throws(() => upstreamNumesModelId(''));
  assert.throws(() => upstreamNumesModelId('numes/invalidmodel'));
  assert.throws(() => upstreamNumesModelId('Upper/model'));
});

test('usdCostToAtomic and addNumesMargin handle decimals and scientific notation without rounding down', () => {
  assert.equal(usdCostToAtomic(0), 0n);
  assert.equal(usdCostToAtomic('0.000000'), 0n);
  assert.equal(usdCostToAtomic('0.001234'), 1234n);
  assert.equal(usdCostToAtomic('0.0012341'), 1235n);
  assert.equal(usdCostToAtomic(1e-7), 1n);
  assert.equal(usdCostToAtomic('2.5e-4'), 250n);
  assert.throws(() => usdCostToAtomic(-0.001));
  assert.throws(() => usdCostToAtomic(Number.NaN));
  assert.throws(() => usdCostToAtomic(null));

  assert.equal(addNumesMargin(0n), 0n);
  assert.equal(addNumesMargin(10000n, NUMES_MARGIN_BPS), 10200n);
  assert.equal(addNumesMargin(1000n, NUMES_MARGIN_BPS), 1020n);
  assert.equal(addNumesMargin(1n, NUMES_MARGIN_BPS), 2n);
  assert.throws(() => addNumesMargin(100n, 9999n));
});

test('satsCostToAtomic converts exact decimal sats using BTC/USD price and rounds up', () => {
  // 2.831647 sats at $100,000/BTC = 2831.647 atomic USDC -> ceil = 2832n
  assert.equal(satsCostToAtomic(2.831647, 100000_000000n), 2832n);
  assert.equal(satsCostToAtomic(0, 100000_000000n), 0n);
  assert.equal(satsCostToAtomic('10', 100000_000000n), 10000n);
  assert.throws(() => satsCostToAtomic(1, 0n));
  assert.throws(() => satsCostToAtomic(-1, 100000_000000n));
});

test('chargeFromUsage supports USD, BTC and rejects missing cost', async () => {
  const usdClient = createNumesClient({ apiKey: 'sk-fixture-numes-0123456789', currency: 'usd' });
  const usdCharge = usdClient.chargeFromUsage({ prompt_tokens: 10, completion_tokens: 20, cost: 0.01 });
  assert.equal(usdCharge.costAtomic, 10000n);
  assert.equal(usdCharge.chargeAtomic, 10200n);
  assert.throws(() => usdClient.chargeFromUsage({ prompt_tokens: 10, completion_tokens: 20 }), /cost missing/);

  const btcClient = createNumesClient({
    apiKey: 'sk-fixture-numes-0123456789',
    currency: 'btc',
    priceProvider: async () => ({ usd_per_btc: 100000, source: 'fixture-oracle' }),
  });
  await btcClient.ensureBtcPrice();
  const btcCharge = btcClient.chargeFromUsage({ prompt_tokens: 10, completion_tokens: 20, cost: 10 });
  assert.equal(btcCharge.costAtomic, 10000n);
  assert.equal(btcCharge.chargeAtomic, 10200n);
});

async function numesHarness(t, opts = {}) {
  const state = {
    chatStatus: 200,
    chatCalls: [],
    creditsCalls: 0,
    modelsCalls: 0,
    usdCost: 0.01,
    totalCredits: 25,
    totalUsage: 21,
  };
  const mockNumes = express();
  mockNumes.use(express.json());
  mockNumes.post('/api/v1/chat/completions', (req, res) => {
    state.chatCalls.push({ auth: req.get('authorization'), body: req.body });
    if (state.chatStatus !== 200) {
      return res.status(state.chatStatus).json({ error: { code: state.chatStatus, message: 'insufficient_credits' } });
    }
    if (req.body.stream) {
      res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ id: 'chunk-1', object: 'chat.completion.chunk', model: req.body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'NUMES_' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chunk-2', object: 'chat.completion.chunk', model: req.body.model, choices: [{ index: 0, delta: { content: 'SSE_OK' }, finish_reason: 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chunk-3', object: 'chat.completion.chunk', model: req.body.model, choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, cost: state.usdCost } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.json({
      id: 'numes-completion-1',
      object: 'chat.completion',
      model: req.body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'NUMES_POSTPRICED_OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 10, cost: state.usdCost },
    });
  });
  mockNumes.get('/api/v1/models', (_req, res) => {
    state.modelsCalls++;
    res.json({
      data: [
        { id: 'openai/gpt-6-luna', context_length: 200000, pricing: { prompt: '0.000001', completion: '0.000003' } },
      ],
    });
  });
  mockNumes.get('/api/v1/credits', (req, res) => {
    state.creditsCalls++;
    assert.equal(req.get('authorization'), 'Bearer mk-fixture-numes-mgmt-0123456789');
    res.json({ data: { total_credits: state.totalCredits, total_usage: state.totalUsage } });
  });
  mockNumes.get('/api/v1/key', (_req, res) => {
    res.json({ data: { label: 'sk-fix...', limit_remaining: 4 } });
  });

  const numesHost = await listen(mockNumes);
  const loopHost = await listen(express().post('/v1/chat/completions', (_req, res) => res.status(500).json({ error: 'unused loopback' })));
  const payer = privateKeyToAccount(generatePrivateKey());
  const seller = privateKeyToAccount(generatePrivateKey()).address;

  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK_BASE }], signers: { 'eip155:*': [] } }),
    verify: async (payment, requirements) => ({ isValid: true, payer: payment.payload.authorization.from, amount: requirements.amount }),
    settle: async (payment, requirements) => ({
      success: true,
      payer: payment.payload.authorization.from,
      network: NETWORK_BASE,
      transaction: 'fixture-numes-tx',
      amount: requirements.amount,
    }),
  };

  const numesClient = createNumesClient({
    apiKey: 'sk-fixture-numes-0123456789',
    managementKey: opts.managementKey === null ? undefined : 'mk-fixture-numes-mgmt-0123456789',
    baseUrl: `${numesHost.url}/api/v1`,
    lowBalanceWarn: 5,
  });

  const core = await createApp({
    paymentMode: 'exact-after-answer',
    network: NETWORK_BASE,
    sellerAddress: seller,
    endpoint: ENDPOINT,
    upstreamKey: 'unit-fixture-key',
    upstreamUrl: `${loopHost.url}/v1/chat/completions`,
    dbPath: ':memory:',
    modelIds: opts.modelIds ?? [NUMES_MODEL],
    numesClient,
    numesModelIds: opts.numesModelIds ?? [NUMES_MODEL],
    facilitator,
    internalBearer: INTERNAL_BEARER,
  });
  const gate = await listen(core.app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => numesHost.server.close(r));
    await new Promise(r => loopHost.server.close(r));
    core.db.close();
  });

  const sign = async quote => {
    const accepted = quote.accepts[0];
    const payload = await new ExactEvmClient(payer).createPaymentPayload(2, accepted);
    return { x402Version: 2, ...payload, accepted, resource: quote.resource };
  };

  return { core, state, gate, sign };
}

test('Numes post-priced flow strips prefix, preserves caller params, bills usage.cost + 2%, and settles', async t => {
  const h = await numesHarness(t);

  // /v1/models advertises unprobed Numes model immediately with upstream_cost pricing metadata
  const modelsRes = await fetch(`${h.gate.url}/v1/models`);
  assert.equal(modelsRes.status, 200);
  const catalog = await modelsRes.json();
  const entry = catalog.data.find(m => m.id === NUMES_MODEL);
  assert.ok(entry);
  assert.equal(entry.payment.billing, 'upstream_cost_plus_2_percent_exact_after_answer');
  assert.equal(entry.payment.unit, 'upstream_cost');
  assert.equal(entry.payment.pricing.pricing_model, 'upstream_cost_plus_margin');
  assert.equal(entry.payment.prepaid_streaming.realtime_sse, true);

  // Unpaid call -> generates via mock Numes without injecting reasoning_effort:max
  const reqBody = { model: NUMES_MODEL, messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 };
  const unpaid = await fetch(`${h.gate.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody),
  });
  assert.equal(unpaid.status, 402);
  assert.equal(h.state.chatCalls.length, 1);
  assert.equal(h.state.chatCalls[0].auth, 'Bearer sk-fixture-numes-0123456789');
  assert.equal(h.state.chatCalls[0].body.model, 'openai/gpt-6-luna');
  assert.equal(h.state.chatCalls[0].body.reasoning_effort, undefined);

  // Exact invoice = $0.01 (10000 atomic) + 2% = 10200 atomic ($0.0102)
  const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].amount, '10200');
  assert.equal(quote.model, NUMES_MODEL);

  // Paid retry settles 10200 atomic without calling upstream again
  const payment = await h.sign(quote);
  const paid = await fetch(quote.resource.url.replace('https://numes-router.invalid', h.gate.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) },
    body: JSON.stringify(reqBody),
  });
  assert.equal(paid.status, 200);
  assert.equal(h.state.chatCalls.length, 1);
  const json = await paid.json();
  assert.equal(json.choices[0].message.content, 'NUMES_POSTPRICED_OK');
  assert.equal(json.x402.amount_atomic, '10200');
  assert.equal(json.x402.pricing_model, 'upstream_cost_plus_margin');
});

test('Numes prepaid SSE streaming debits exact usage.cost + 2% from prepaid_accounts', async t => {
  const h = await numesHarness(t);

  // Buy $1 prepaid credit via /v1/credits
  const challengeRes = await fetch(`${h.gate.url}/v1/credits`, { method: 'POST' });
  assert.equal(challengeRes.status, 402);
  const quote = decodePaymentRequiredHeader(challengeRes.headers.get('PAYMENT-REQUIRED'));
  const payment = await h.sign(quote);
  const buyRes = await fetch(`${h.gate.url}/v1/credits`, {
    method: 'POST',
    headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) },
  });
  assert.equal(buyRes.status, 201);
  const { authorization } = await buyRes.json();

  // Stream response from Numes with cost = $0.01 -> charged = 10200, remaining = 989800
  const sseRes = await fetch(`${h.gate.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: JSON.stringify({ model: NUMES_MODEL, stream: true, messages: [{ role: 'user', content: 'stream' }] }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /NUMES_/);
  assert.match(sseText, /SSE_OK/);
  assert.match(sseText, /"charged_atomic":"10200"/);
  assert.match(sseText, /"balance_atomic":"989800"/);
  assert.equal(h.state.chatCalls.at(-1).body.model, 'openai/gpt-6-luna');
  assert.equal(h.state.chatCalls.at(-1).body.reasoning_effort, undefined);

  const balRes = await fetch(`${h.gate.url}/v1/credits`, { headers: { Authorization: authorization } });
  const bal = await balRes.json();
  assert.equal(bal.balance_atomic, '989800');
});

test('Numes 402 insufficient_credits hides model from /v1/models and charges nothing', async t => {
  const h = await numesHarness(t);
  h.state.chatStatus = 402;

  const res = await fetch(`${h.gate.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: NUMES_MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 502);

  // Immediately hidden from public /v1/models catalog
  const modelsRes = await fetch(`${h.gate.url}/v1/models`);
  const catalog = await modelsRes.json();
  assert.equal(catalog.data.some(m => m.id === NUMES_MODEL), false);

  // Subsequent call fails closed without calling Numes upstream again
  const prevCalls = h.state.chatCalls.length;
  const retry = await fetch(`${h.gate.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: NUMES_MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(retry.status, 503);
  assert.equal(h.state.chatCalls.length, prevCalls);
});

test('Internal Numes endpoints enforce INTERNAL_BEARER and report credits/models', async t => {
  const h = await numesHarness(t);

  assert.equal((await fetch(`${h.gate.url}/v1/internal/numes/credits`)).status, 401);
  assert.equal((await fetch(`${h.gate.url}/v1/internal/numes/models`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

  const creditsRes = await fetch(`${h.gate.url}/v1/internal/numes/credits`, {
    headers: { Authorization: `Bearer ${INTERNAL_BEARER}` },
  });
  assert.equal(creditsRes.status, 200);
  const credits = await creditsRes.json();
  assert.equal(credits.currency, 'usd');
  assert.equal(credits.source, 'credits');
  assert.equal(credits.available, 4);
  assert.equal(credits.low_balance, true);

  const modelsRes = await fetch(`${h.gate.url}/v1/internal/numes/models`, {
    headers: { Authorization: `Bearer ${INTERNAL_BEARER}` },
  });
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.equal(models.count, 1);
  assert.equal(models.data[0].router_id, `${NUMES_PREFIX}openai/gpt-6-luna`);
  assert.equal(models.data[0].upstream_id, 'openai/gpt-6-luna');

  // Verify /healthz publishes numes block
  const health = await (await fetch(`${h.gate.url}/healthz`)).json();
  assert.deepEqual(health.numes, { enabled: true, currency: 'usd', models: 1 });
});
