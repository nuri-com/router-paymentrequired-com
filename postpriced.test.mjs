// Exact-after-answer billing tests: the REAL express app + REAL MCP server over a
// REAL @modelcontextprotocol/sdk client, against a loopback upstream "inference"
// fixture and a stub facilitator that never touches a chain.
//
// FIXTURES (everything fake is marked): locally generated throwaway keys with no
// funds, a stub facilitator that only records what it was asked to verify/settle,
// and a loopback fixture answering as the upstream provider. No Circle API call,
// no wallet service, no signing service, no real money, no settlement, no deploy.
// Counters assert WHEN the core would have verified/settled/generated.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { x402Client } from '@x402/core/client';
import { x402MCPClient } from '@x402/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';
import { ALLMODELS_MODEL_IDS, allmodelsUpstreamModelId, allmodelsPayloadOverride } from './postpriced.mjs';
import { MCP_PATH, PAID_TOOL } from './mcp.mjs';
import { MAX_AUTHORIZED_ATOMIC, TARIFF, formatAtomic } from './metering.mjs';
import { MODEL_TARIFFS, billUsageForModel } from './tariff.mjs';
import { WEAVE_CHAT_URL, createWeaveClient } from './weave-upstream.mjs';

const ENDPOINT = 'https://postpriced.invalid/v1/chat/completions';
// The two direct provider endpoints the opt-in adapters must hit (fixture only: no
// test ever reaches the network, globalThis.fetch is mocked for both URLs).
const ZAI_UPSTREAM_URL = 'https://api.z.ai/api/coding/paas/v4/chat/completions';
const ALLMODELS_UPSTREAM_URL = 'https://api.allmodels.io/oai/chat/completions';
const ZAI_DIRECT_IDS = ['glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4'];
const ZAI_FIXTURE_KEY = 'fixture-zai-coding-plan-key';
const ALLMODELS_FIXTURE_KEY = 'fixture-allmodels-catalog-key';
const DIRECT_IDS = [...ZAI_DIRECT_IDS, ...ALLMODELS_MODEL_IDS];
const NETWORK_BASE = 'eip155:8453';
const MODEL_IDS = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'];
// allmodels abliterated IDs on the CPA route; exact context windows from the probe.
const ABLITERATED_MODELS = ['glm-5.3-abliterated', 'glm-5.3-flash-abliterated', 'qwen3.8-27b-abliterated'];
const ABLITERATED_CONTEXT = { 'glm-5.3-abliterated': 1048576, 'glm-5.3-flash-abliterated': 1048576, 'qwen3.8-27b-abliterated': 262144 };
const ANSWER = 'fixture-postpriced-answer';
const TRANSACTION = 'fixture-postpriced-not-a-chain-tx';
const FIXTURE_BODY = { id: 'fixture-completion', object: 'chat.completion', model: MODEL_IDS[0], choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }] };
// Fixture reported usage: 2000 fee + 10 input + 3*20 output = 2070 atomic = 0.00207 USDC.
const BASE_USAGE = { prompt_tokens: 10, completion_tokens: 20 };
const ATOMIC = '2070';
const USDC = formatAtomic(ATOMIC);
const messages = [{ role: 'user', content: 'fixture prompt' }];
const body = model => ({ model, messages, max_tokens: 8 });

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// Fixture core: the production createApp in exact-after-answer mode with a stub
// facilitator and a loopback upstream. Nothing here reaches a chain or a wallet.
async function harness(t, opts = {}) {
  const counters = { verify: 0, settle: 0, inference: 0 };
  const state = { upstreamStatus: 200, upstreamBody: undefined, usage: BASE_USAGE, gate: null, inflight: 0, maxInflight: 0, lastUpstreamBody: null, upstreamCalls: [], minimaxCalls: [], minimaxStatus: 200, minimaxError: null, minimaxBody: undefined, weaveCalls: [], weaveUrls: [], weaveAuth: [], directCalls: [] };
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
      assert.equal(req.body.stream, false);
      state.lastUpstreamBody = req.body;
      state.upstreamCalls.push({ auth: req.get('Authorization'), body: req.body });
      if (state.gate) await state.gate;
      if (state.upstreamStatus !== 200) return res.status(state.upstreamStatus).json({ error: { code: 429, message: 'You have exhausted your capacity on this model. Reset in 00:00:59' } });
      if (state.upstreamBody !== undefined) return res.type('application/json').send(typeof state.upstreamBody === 'string' ? state.upstreamBody : JSON.stringify(state.upstreamBody));
      res.json({ ...FIXTURE_BODY, model: req.body.model, usage: state.usage });
    } finally { state.inflight--; }
  });
  const upstreamHost = await listen(upstream);
  // Fixture key for the Weave route: a locally invented string that satisfies the
  // documented charset, never a real credential.
  const weaveClient = opts.weaveClient;
  if (opts.minimaxKey || weaveClient || opts.directAdapters) {
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      // Direct provider adapters: the fixture records the URL, the auth header and the
      // outgoing body so the tests can assert the exact upstream contract.
      if (opts.directAdapters && (String(url) === ZAI_UPSTREAM_URL || String(url) === ALLMODELS_UPSTREAM_URL)) {
        const request = JSON.parse(init.body);
        state.directCalls.push({ url: String(url), auth: init.headers.Authorization, body: request });
        return Response.json({ ...FIXTURE_BODY, model: request.model, usage: state.usage });
      }
      if (String(url) === WEAVE_CHAT_URL) {
        const request = JSON.parse(init.body);
        state.weaveUrls.push(String(url));
        state.weaveAuth.push(init.headers.Authorization);
        state.weaveCalls.push(request);
        return Response.json({ ...FIXTURE_BODY, model: request.model, usage: state.usage });
      }
      if (String(url) !== 'https://api.minimax.io/v1/chat/completions') return realFetch(url, init);
      const request = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, `Bearer ${opts.minimaxKey}`);
      state.minimaxCalls.push(request);
      if (state.minimaxError) throw state.minimaxError;
      return Response.json(state.minimaxStatus === 200
        ? (state.minimaxBody !== undefined ? state.minimaxBody : { ...FIXTURE_BODY, model: request.model, usage: state.usage })
        : { error: { code: 429, message: 'fixture MiniMax quota exhausted' } }, { status: state.minimaxStatus });
    });
  }
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK_BASE }], signers: { 'eip155:*': [] } }),
    verify: async (payment, requirements) => { counters.verify++; seen.verify.push(requirements); return { isValid: true, payer: payment.payload.authorization.from }; },
    settle: async (payment, requirements) => {
      counters.settle++; seen.settle.push(requirements);
      return { success: true, payer: payment.payload.authorization.from, network: NETWORK_BASE, transaction: TRANSACTION, amount: requirements.amount };
    },
  };
  const core = await createApp({ paymentMode: 'exact-after-answer', network: NETWORK_BASE, sellerAddress: seller, endpoint: ENDPOINT, endpointAliases: opts.endpointAliases, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstreamHost.url}/v1/chat/completions`, dbPath: ':memory:', modelIds: opts.modelIds ?? MODEL_IDS, facilitator, internalBearer: opts.internalBearer, adaptiveThinkingModelIds: opts.adaptiveThinkingModelIds, thinkingConsumingModelIds: opts.thinkingConsumingModelIds, answerableModelIds: opts.answerableModelIds, abliteratedModelIds: opts.abliteratedModelIds, subscriptionModelIds: opts.subscriptionModelIds, x402ModelIds: opts.x402ModelIds, autoTierOrder: opts.autoTierOrder, fallbackOnQuota: opts.fallbackOnQuota, minimaxKey: opts.minimaxKey, weaveClient: opts.weaveClient, weaveModelIds: opts.weaveModelIds, directAdapters: opts.directAdapters, zaiKey: opts.zaiKey, allmodelsKey: opts.allmodelsKey });
  const gate = await listen(core.app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => upstreamHost.server.close(r));
    core.db.close();
  });
  const send = (payload, headers = {}) => fetch(`${gate.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  // Unsigned first call: prepares + meters the answer and returns the exact invoice 402.
  const unpaid = async (model = MODEL_IDS[0], key) => {
    const res = await send(body(model), key ? { 'Idempotency-Key': key } : {});
    const encoded = res.headers.get('PAYMENT-REQUIRED');
    return { res, quote: encoded ? decodePaymentRequiredHeader(encoded) : undefined };
  };
  // Fixture signer: the official exact client scheme signs the ACTUAL invoice amount
  // locally (throwaway unfunded key, no wallet service, no chain call).
  const sign = async (quote, signer = payer) => {
    const accepted = quote.accepts[0];
    const payload = await new ExactEvmClient(signer).createPaymentPayload(2, accepted);
    return { x402Version: 2, ...payload, accepted, resource: quote.resource };
  };
  const connect = async () => {
    const client = new Client({ name: 'postpriced-fixture-client', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gate.url}${MCP_PATH}`)));
    t.after(() => client.close());
    return client;
  };
  const count = (where, ...args) => core.db.prepare(`SELECT COUNT(*) AS n FROM ${where}${args.length ? ' WHERE state=?' : ''}`).get(...args).n;
  return { counters, state, seen, core, facilitator, payer, seller, send, unpaid, sign, connect, count, url: gate.url };
}

const header = payment => ({ 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) });

test('an empty abliterated model list disables the optional upstream without a key', async t => {
  const h = await harness(t, { abliteratedModelIds: [] });
  const { res } = await h.unpaid();
  assert.equal(res.status, 402);
  assert.equal(h.counters.inference, 1);
});

test('invalid abliterated model lists still fail startup validation', async () => {
  const base = { paymentMode: 'exact-after-answer', network: NETWORK_BASE, sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: 'http://127.0.0.1:8317/v1/chat/completions', dbPath: ':memory:', modelIds: MODEL_IDS };
  for (const abliteratedModelIds of [null, '', false, 0, {}]) {
    await assert.rejects(createApp({ ...base, abliteratedModelIds }), /modelIds must be an array/);
    await assert.rejects(createApp({ ...base, subscriptionModelIds: ['not-configured'] }), /subscriptionModelIds may only name configured models/);
  }
});

test('catalog advertises exact-after-answer billing on Base with the shared tariff', async t => {
  const h = await harness(t);
  for (const model of MODEL_IDS) h.core.health.record({ model, status: 'healthy' });
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  const payment = catalog.data[0].payment;
  assert.equal(payment.scheme, 'exact');
  assert.equal(payment.network, NETWORK_BASE);
  assert.equal(payment.billing, 'actual_tokens_exact_after_answer');
  assert.equal(payment.assetTransferMethod, 'eip3009');
  assert.equal(payment.gatewayDepositRequired, false);
  assert.equal(payment.restrictedPayer, false);
  assert.equal(payment.priceUSDC, TARIFF.request_fee);
  // The deployment-wide base tariff is still published unchanged, while each model
  // now carries its own tariff map entry (beta-3) with the same ceiling.
  assert.deepEqual(catalog.pricing, TARIFF);
  assert.equal(payment.pricing.version, 'beta-3');
  assert.equal(payment.pricing.max_authorized_usdc, TARIFF.max_authorized_usdc);
  assert.equal(payment.pricing.input_per_million, TARIFF.input_per_million, 'the base-priced model keeps its rates');
  assert.deepEqual(catalog.data.map(m => m.id), MODEL_IDS);
  const estimate = h.core.estimateQuote(MODEL_IDS[1]);
  assert.deepEqual({ model: estimate.model, max_cost_usdc: estimate.max_cost_usdc, flow: estimate.flow }, { model: MODEL_IDS[1], max_cost_usdc: '1', flow: 'prepare_answer_then_exact_invoice' });
  assert.equal((await (await fetch(`${h.url}/healthz`)).json()).mode, 'exact-after-answer');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 0 });
});

test('the catalog publishes the allmodels abliterated models with exact context, their own tariff and the unchanged base default', async t => {
  const h = await harness(t, { modelIds: [...MODEL_IDS, ...ABLITERATED_MODELS] });
  for (const model of [...MODEL_IDS, ...ABLITERATED_MODELS]) h.core.health.record({ model, status: 'healthy' });
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  assert.deepEqual(catalog.data.map(m => m.id), [...MODEL_IDS, ...ABLITERATED_MODELS], 'exact IDs, no aliases');
  for (const model of ABLITERATED_MODELS) {
    const entry = catalog.data.find(m => m.id === model);
    assert.equal(entry.context_length, ABLITERATED_CONTEXT[model], 'the provider-reported context window is surfaced verbatim');
    assert.equal(entry.payment.pricing.input_per_million, MODEL_TARIFFS[model].input_per_million);
    assert.equal(entry.payment.pricing.output_per_million, MODEL_TARIFFS[model].output_per_million);
    assert.equal(entry.payment.priceUSDC, MODEL_TARIFFS[model].request_fee, 'the published answer price is the model request fee');
    assert.equal(entry.payment.pricing.max_authorized_usdc, TARIFF.max_authorized_usdc, 'the shared ceiling is untouched');
  }
  assert.deepEqual(catalog.tariffs.filter(e => ABLITERATED_MODELS.includes(e.model)).map(e => e.model), ABLITERATED_MODELS);
  const glm = catalog.tariffs.find(e => e.model === 'glm-5.3-abliterated');
  assert.equal(glm.rates.input_atomic_per_million, '3228300');
  assert.equal(glm.rates.output_atomic_per_million, '5380500');
  assert.equal(glm.sample_10i_20o_usdc, '0.002139');
  assert.equal(catalog.data[0].payment.pricing.input_per_million, TARIFF.input_per_million, 'the base-priced model keeps the base tariff');
  assert.equal(h.core.estimateQuote('qwen3.8-27b-abliterated').pricing.input_per_million, '2.1522');
  assert.equal(h.core.estimateQuote('qwen3.8-27b-abliterated').max_cost_usdc, TARIFF.max_authorized_usdc);
  const { res, quote } = await h.unpaid('qwen3.8-27b-abliterated');
  assert.equal(res.status, 402);
  assert.equal(quote.accepts[0].amount, '2193', '10 input + 20 output at 2.1522/8.6088 per million plus the 0.002 fee');
  assert.equal(quote.accepts[0].amount, String(billUsageForModel('qwen3.8-27b-abliterated', { input_tokens: 10, output_tokens: 20 })));
  assert.equal(quote.model, 'qwen3.8-27b-abliterated');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('an unsigned first chat prepares the real answer, meters the ACTUAL usage and withholds it', async t => {
  const h = await harness(t);
  const { res, quote } = await h.unpaid();
  assert.equal(res.status, 402);
  assert.equal(h.counters.inference, 1, 'the provider really generated the answer (owned-wallet PoC cost)');
  assert.equal(h.counters.settle, 0);
  assert.equal(quote.accepts[0].amount, ATOMIC, 'the invoice is the metered usage, not a flat price');
  assert.equal(quote.accepts[0].scheme, 'exact');
  assert.equal(quote.accepts[0].network, NETWORK_BASE);
  assert.match(quote.resource.url, /^https:\/\/postpriced\.invalid\/v1\/chat\/completions\?invoice=[0-9a-f]{48}$/, 'challenge resource is a unique opaque invoice URL');
  assert.equal(quote.model, MODEL_IDS[0]);
  const raw = await res.text();
  assert.equal(raw.includes(ANSWER), false, 'no answer may leak before payment');
  const row = h.core.db.prepare('SELECT state, atomic, response FROM postpriced_invoices').get();
  assert.equal(row.state, 'quoted');
  assert.equal(row.atomic, ATOMIC);
  assert.ok(row.response.includes(ANSWER), 'the answer is retained durably for the paid retry');
});

test('the exact invoice is the metered amount, strictly below the authorization ceiling', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  assert.ok(Number(quote.accepts[0].amount) < Number(MAX_AUTHORIZED_ATOMIC), 'actual amount must be below the ceiling');
  assert.equal(USDC, '0.00207');
  assert.equal(quote.max_cost_usdc, '1');
  assert.ok(Number(USDC) < Number(TARIFF.max_authorized_usdc));
});

test('model selection quotes the chosen priced model and rejects an unpriced one before anything runs', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid(MODEL_IDS[1]);
  assert.equal(quote.model, MODEL_IDS[1]);
  assert.equal((await h.send(body('gpt-image-2'))).status, 400);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('missing or malformed provider usage is never billed', async t => {
  const h = await harness(t);
  h.state.upstreamBody = FIXTURE_BODY; // no usage reported
  const { res } = await h.unpaid();
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /no token usage/i);
  assert.equal(h.count( 'postpriced_invoices'), 0);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('usage above the authorization ceiling is refused without an invoice or a charge', async t => {
  const h = await harness(t);
  // 1M input tokens -> 1000000 atomic input = 1.00 USDC + fee, above the 1 USDC ceiling.
  h.state.usage = { prompt_tokens: 1000000, completion_tokens: 1 };
  const { res } = await h.unpaid();
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /above the 1 USDC ceiling/);
  assert.equal(h.count('postpriced_invoices'), 0);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('oversized and unsupported request bodies are accepted (no request-shape limits) and prepared', async t => {
  const h = await harness(t);
  // max_tokens above the old 512 cap is accepted; a huge message is accepted.
  assert.equal((await h.send({ ...body(MODEL_IDS[0]), max_tokens: 100000 })).status, 402);
  assert.equal((await h.send({ ...body(MODEL_IDS[0]), messages: [{ role: 'user', content: 'x'.repeat(17000) }] })).status, 402);
  // Both were generated once (402 = answer prepared, metered, awaiting payment).
  assert.equal(h.counters.inference, 2);
});

test('the paid retry settles the exact metered amount, never the ceiling, and returns the answer with the invoice', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const res = await h.send(body(MODEL_IDS[0]), header(await h.sign(quote)));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Charged-USDC'), USDC);
  assert.ok(res.headers.get('X-Request-ID'));
  const completion = await res.json();
  assert.equal(completion.choices[0].message.content, ANSWER);
  assert.equal(completion.x402.scheme, 'exact');
  assert.equal(completion.x402.amount_atomic, ATOMIC);
  assert.equal(completion.x402.amount_usdc, USDC);
  assert.notEqual(completion.x402.amount_usdc, TARIFF.max_authorized_usdc, 'the settled amount is the actual usage, not 10000');
  assert.deepEqual(completion.x402.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(completion.x402.receipt.transaction, TRANSACTION);
  assert.equal(h.seen.verify[0].amount, ATOMIC, 'the facilitator verifies the exact invoice amount');
  assert.equal(h.seen.settle[0].amount, ATOMIC);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 }, 'the answer is settled, never regenerated');
});

test('smart auto falls back from MiniMax and preserves paid recovery', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', MODEL_IDS[0]],
    autoTierOrder: ['minimax-m4', MODEL_IDS[0]],
    thinkingConsumingModelIds: ['minimax-m4'],
    minimaxKey: 'fixture-minimax-plan-key',
  });
  h.core.health.record({ model: 'minimax-m4', status: 'healthy' });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  h.state.minimaxStatus = 429;
  const key = randomUUID();
  const requestBody = { messages, max_tokens: 8 };
  const sendAuto = (headers = {}) => fetch(`${h.url}/v1/auto/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...headers },
    body: JSON.stringify(requestBody),
  });
  const unpaid = await sendAuto();
  assert.equal(unpaid.status, 402);
  const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.model, MODEL_IDS[0], 'the next healthy candidate answered after MiniMax failed');
  assert.equal(h.state.minimaxCalls.length, 1);
  assert.equal(h.counters.inference, 1, 'only the successful fallback generated on the CPA route');

  const signed = header(await h.sign(quote));
  const paid = await sendAuto(signed);
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).choices[0].message.content, ANSWER);
  const replay = await sendAuto(signed);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 }, 'settlement and replay never regenerate or reroute the answer');
  assert.equal(h.state.minimaxCalls.length, 1);
});

test('smart auto transport failures mark the concrete model down and try the next candidate', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', MODEL_IDS[0]],
    autoTierOrder: ['minimax-m4', MODEL_IDS[0]],
    thinkingConsumingModelIds: ['minimax-m4'],
    minimaxKey: 'fixture-minimax-plan-key',
  });
  h.core.health.record({ model: 'minimax-m4', status: 'healthy' });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  h.state.minimaxError = new TypeError('fixture socket closed before a response');
  const response = await fetch(`${h.url}/v1/auto/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, max_tokens: 8 }),
  });
  assert.equal(response.status, 402, 'the next healthy model answers instead of failing the request');
  assert.equal(h.core.health.get('auto'), null, 'virtual auto is never a health-probe target');
  assert.equal(h.core.health.get('minimax-m4').severity, 'down');
  assert.ok(h.core.health.servable(['minimax-m4']).length === 0);
  assert.equal(h.core.health.get(MODEL_IDS[0]).severity, 'ok');
  assert.equal(h.counters.inference, 1);
});

test('smart auto tries the next candidate when the first HTTP 200 body is not a valid answer', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', MODEL_IDS[0]],
    autoTierOrder: ['minimax-m4', MODEL_IDS[0]],
    thinkingConsumingModelIds: ['minimax-m4'],
    minimaxKey: 'fixture-minimax-plan-key',
  });
  h.core.health.record({ model: 'minimax-m4', status: 'healthy' });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  h.state.minimaxBody = {};
  const response = await fetch(`${h.url}/v1/auto/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, max_tokens: 8 }),
  });
  assert.equal(response.status, 402);
  assert.equal(h.core.health.get('minimax-m4').severity, 'down');
  assert.equal(h.core.health.get(MODEL_IDS[0]).severity, 'ok');
  assert.equal(h.core.health.get('auto'), null);
  assert.equal(h.counters.inference, 1, 'the valid fallback generated the withheld answer');
});

test('smart auto marks an invalid fallback completion against the fallback model after an earlier failure', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', MODEL_IDS[0]],
    autoTierOrder: ['minimax-m4', MODEL_IDS[0]],
    thinkingConsumingModelIds: ['minimax-m4'],
    minimaxKey: 'fixture-minimax-plan-key',
  });
  h.core.health.record({ model: 'minimax-m4', status: 'healthy' });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  h.state.minimaxStatus = 429;
  h.state.upstreamBody = {};
  const response = await fetch(`${h.url}/v1/auto/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, max_tokens: 8 }),
  });
  assert.equal(response.status, 502);
  assert.equal(h.core.health.get('auto'), null);
  assert.equal(h.core.health.servable(['minimax-m4']).length, 0);
  assert.equal(h.core.health.get(MODEL_IDS[0]).severity, 'down', 'the earlier failure does not hide the fallback failure');
  assert.equal(h.count('postpriced_invoices'), 0, 'no answer or invoice exists');
});

test('legacy smart-auto fallback invoices retain their original candidate hash for unsigned and paid recovery', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', MODEL_IDS[0]],
    autoTierOrder: ['minimax-m4', MODEL_IDS[0]],
    thinkingConsumingModelIds: ['minimax-m4'],
    minimaxKey: 'fixture-minimax-plan-key',
  });
  h.core.health.record({ model: 'minimax-m4', status: 'healthy' });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  h.state.minimaxStatus = 429;
  const key = randomUUID();
  const requestBody = { messages, max_tokens: 8 };
  const sendAuto = (headers = {}) => fetch(`${h.url}/v1/auto/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...headers },
    body: JSON.stringify(requestBody),
  });
  const unpaid = await sendAuto();
  assert.equal(unpaid.status, 402);
  const encoded = unpaid.headers.get('PAYMENT-REQUIRED');
  const quote = decodePaymentRequiredHeader(encoded);
  assert.equal(quote.model, MODEL_IDS[0]);
  const legacyHash = createHash('sha256').update(JSON.stringify({ ...requestBody, model: 'minimax-m4' })).digest('hex');
  h.core.db.prepare('UPDATE postpriced_invoices SET request_hash=?').run(legacyHash);

  const recoveredQuote = await sendAuto();
  assert.equal(recoveredQuote.status, 402);
  assert.equal(recoveredQuote.headers.get('PAYMENT-REQUIRED'), encoded, 'unsigned recovery reuses the legacy invoice');
  assert.equal(h.counters.inference, 1, 'unsigned recovery never generates another answer');
  const paid = await sendAuto(header(await h.sign(quote)));
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 });
  assert.equal(h.state.minimaxCalls.length, 1);
});

test('a tampered invoice token is refused without settlement', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const tampered = { ...quote, resource: { ...quote.resource, url: `${ENDPOINT}?invoice=${'a'.repeat(48)}` } };
  const res = await h.send(body(MODEL_IDS[0]), header(await h.sign(tampered)));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_invoice');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('a payment whose body hash does not match the invoice is refused', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const payment = await h.sign(quote);
  const other = { model: MODEL_IDS[0], messages: [{ role: 'user', content: 'different body' }], max_tokens: 8 };
  const res = await h.send(other, header(payment));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_invoice');
  assert.equal(res.headers.get('X-Charged-USDC'), null);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('a tampered amount is refused', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const payment = await h.sign(quote);
  payment.accepted.amount = '9999';
  payment.payload.authorization.value = '9999';
  const res = await h.send(body(MODEL_IDS[0]), header(payment));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_payment');
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('the same invoice and payment replay for free without a second settlement', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const signed = header(await h.sign(quote));
  assert.equal((await h.send(body(MODEL_IDS[0]), signed)).status, 200);
  const replay = await h.send(body(MODEL_IDS[0]), signed);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.equal(replay.headers.get('X-Idempotent-Replay'), 'true');
  assert.equal((await replay.json()).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 });
});

test('a private Idempotency-Key recovers the paid answer with no second payment or settlement', async t => {
  const h = await harness(t);
  const key = randomUUID();
  const { quote } = await h.unpaid(MODEL_IDS[0], key);
  assert.equal((await h.send(body(MODEL_IDS[0]), { ...header(await h.sign(quote)), 'Idempotency-Key': key })).status, 200);
  // A fresh signature (new nonce) with the same private key and body recovers for free.
  const recovered = await h.send(body(MODEL_IDS[0]), { ...header(await h.sign(quote)), 'Idempotency-Key': key });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('X-Charged-USDC'), '0');
  assert.equal((await recovered.json()).choices[0].message.content, ANSWER);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 });
});

test('a nonce cannot pay two invoices', async t => {
  const h = await harness(t);
  const first = await h.unpaid();
  const second = await h.unpaid(); // separate keyless invoice for the same body
  const payment = await h.sign(first.quote);
  assert.equal((await h.send(body(MODEL_IDS[0]), header(payment))).status, 200);
  const reused = await h.send(body(MODEL_IDS[0]), header({ ...payment, resource: second.quote.resource }));
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).error.includes('bound to another invoice'), true);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 2 });
});

test('a retried or concurrent payment settles at most once', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const signed = header(await h.sign(quote));
  const [a, b] = await Promise.all([h.send(body(MODEL_IDS[0]), signed), h.send(body(MODEL_IDS[0]), signed)]);
  assert.equal(h.counters.settle, 1, 'exactly one settlement');
  assert.equal(h.counters.inference, 1);
  assert.ok([a.status, b.status].includes(200));
  assert.ok([a.status, b.status].every(status => status < 500));
  const charged = [a, b].map(r => r.headers.get('X-Charged-USDC'));
  assert.equal(charged.filter(amount => amount === USDC).length, 1, 'only one response charges');
});

test('concurrent unsigned retries reserve their private key before generation', async t => {
  const h = await harness(t);
  let release;
  h.state.gate = new Promise(resolve => { release = resolve; });
  const key = randomUUID();
  const first = h.unpaid(MODEL_IDS[0], key);
  while (!h.counters.inference) await new Promise(resolve => setTimeout(resolve, 5));
  const second = h.unpaid(MODEL_IDS[0], key);
  await new Promise(resolve => setTimeout(resolve, 30));
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.res.status).sort(), [402, 409]);
  assert.equal(h.counters.inference, 1);
  assert.equal(h.count('postpriced_invoices'), 1);
  assert.equal((await h.unpaid(MODEL_IDS[0], key)).res.status, 402);
  assert.equal(h.counters.inference, 1);
});

test('different verified nonces cannot settle the same invoice concurrently', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const signed = await Promise.all([h.sign(quote), h.sign(quote)]);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  h.facilitator.verify = async payment => {
    h.counters.verify++;
    if (h.counters.verify === 2) release();
    await gate;
    return { isValid: true, payer: payment.payload.authorization.from };
  };
  const results = await Promise.all(signed.map(payment => h.send(body(MODEL_IDS[0]), header(payment))));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(h.counters.settle, 1);
  assert.equal(h.count('postpriced_nonces'), 1);
});

test('an invoice that expires during verification cannot settle', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  h.facilitator.verify = async payment => {
    h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
    return { isValid: true, payer: payment.payload.authorization.from };
  };
  const response = await h.send(body(MODEL_IDS[0]), header(await h.sign(quote)));
  assert.equal(response.status, 409);
  assert.equal(h.counters.settle, 0);
  assert.equal(h.count('postpriced_nonces'), 0);
});

test('outstanding quotes and in-flight generations are never capped', async t => {
  const h = await harness(t);
  for (let i = 0; i < 7; i++) await h.unpaid();
  let release;
  h.state.gate = new Promise(resolve => { release = resolve; });
  const first = h.unpaid();
  while (h.counters.inference < 8) await new Promise(resolve => setTimeout(resolve, 5));
  const second = h.unpaid();
  await new Promise(resolve => setTimeout(resolve, 30));
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.res.status).sort(), [402, 402], 'no 429 for an outstanding or in-flight quote');
  assert.equal(h.count('postpriced_invoices'), 9);
});

test('the payable challenge publishes the selected model tariff', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid(MODEL_IDS[1]);
  assert.equal(quote.pricing.input_per_million, '2');
  assert.equal(quote.pricing.output_per_million, '6');
  assert.equal(quote.pricing.request_fee, '0.003');
  assert.equal(quote.accepts[0].amount, billUsageForModel(MODEL_IDS[1], { input_tokens: 10, output_tokens: 20 }).toString());
});

test('receipt persistence cannot leave a completed invoice with an unfinished nonce', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  const signed = header(await h.sign(quote));
  h.core.db.exec("CREATE TRIGGER fail_nonce_completion BEFORE UPDATE OF state ON postpriced_nonces WHEN NEW.state='completed' BEGIN SELECT RAISE(FAIL, 'fixture write failure'); END");
  const result = await h.send(body(MODEL_IDS[0]), signed);
  assert.equal(result.status, 503);
  assert.equal(h.core.db.prepare('SELECT state FROM postpriced_invoices').get().state, 'settlement_unknown');
  assert.notEqual(h.core.db.prepare('SELECT state FROM postpriced_nonces').get().state, 'completed');
  assert.equal(h.counters.settle, 1);
  assert.equal((await h.send(body(MODEL_IDS[0]), signed)).status, 503);
  assert.equal(h.counters.settle, 1);
});

test('an unknown settlement outcome is persisted and never auto-resettled', async t => {
  const h = await harness(t);
  h.facilitator.settle = async () => { h.counters.settle++; throw new Error('fixture transport failure'); };
  const { quote } = await h.unpaid();
  const signed = header(await h.sign(quote));
  const res = await h.send(body(MODEL_IDS[0]), signed);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /unknown|reconcil/i);
  assert.equal(res.headers.get('X-Charged-USDC'), null);
  assert.equal(h.core.db.prepare('SELECT state FROM postpriced_invoices').get().state, 'settlement_unknown');
  assert.equal(h.core.db.prepare('SELECT state FROM postpriced_nonces').get().state, 'settlement_unknown');
  const retry = await h.send(body(MODEL_IDS[0]), signed);
  assert.equal(retry.status, 503);
  assert.equal(h.counters.settle, 1, 'an unknown outcome is never auto-resettled');
});

test('a settlement_pending receipt is retained as unknown and blocked from resettlement', async t => {
  const h = await harness(t);
  h.facilitator.settle = async () => { h.counters.settle++; return { success: false, errorReason: 'settlement_pending', transaction: '' }; };
  const { quote } = await h.unpaid();
  const signed = header(await h.sign(quote));
  const res = await h.send(body(MODEL_IDS[0]), signed);
  assert.equal(res.status, 503);
  assert.equal(h.core.db.prepare('SELECT state FROM postpriced_nonces').get().state, 'settlement_unknown');
  assert.equal((await h.send(body(MODEL_IDS[0]), signed)).status, 503);
  assert.equal(h.counters.settle, 1);
});

test('quote TTL expiry blocks payment and withholds the answer', async t => {
  const h = await harness(t);
  const { quote } = await h.unpaid();
  h.core.db.prepare('UPDATE postpriced_invoices SET expires_at=0').run();
  const res = await h.send(body(MODEL_IDS[0]), header(await h.sign(quote)));
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /expired/);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 1 });
});

test('outstanding unpaid quotes are not capped', async t => {
  const h = await harness(t);
  let last;
  for (let i = 0; i < 9; i++) last = await h.unpaid();
  assert.equal(last.res.status, 402, 'the ninth unpaid quote still gets its challenge, never a 429');
  assert.equal(h.count('postpriced_invoices', 'quoted'), 9);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 9 });
});

test('concurrent unsigned generations are not capped', async t => {
  const h = await harness(t);
  let release; h.state.gate = new Promise(r => { release = r; });
  const inflight = [h.unpaid(), h.unpaid(), h.unpaid()];
  for (let attempt = 0; attempt < 200 && h.state.inflight < 3; attempt++) await new Promise(r => setTimeout(r, 5));
  release();
  const results = await Promise.all(inflight);
  assert.deepEqual(results.map(r => r.res.status).sort(), [402, 402, 402], 'no concurrent request is rejected');
  assert.equal(h.state.maxInflight, 3);
  assert.deepEqual(h.counters, { verify: 0, settle: 0, inference: 3 });
});

test('MCP quote is a non-payable estimate and chat prepares the answer as a native PaymentRequired', async t => {
  const h = await harness(t);
  const client = await h.connect();
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy' });
  const estimate = (await client.callTool({ name: 'quote', arguments: {} })).structuredContent;
  assert.equal(estimate.payable, false);
  assert.equal(estimate.max_cost_usdc, '1');
  assert.equal(estimate.flow, 'prepare_answer_then_exact_invoice');
  assert.deepEqual(estimate.accepts ?? [], [], 'the estimate is not payable');
  const challenge = await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages } });
  assert.equal(challenge.isError, true);
  assert.equal(challenge.content[0].text.includes(ANSWER), false, 'no answer before payment over MCP');
  assert.match(challenge.structuredContent.resource.url, /^https:\/\/postpriced\.invalid\/mcp\?invoice=[0-9a-f]{48}$/);
  assert.equal(challenge.structuredContent.accepts[0].amount, ATOMIC);
  const accepted = challenge.structuredContent.accepts[0];
  const payment = { x402Version: 2, ...(await new ExactEvmClient(h.payer).createPaymentPayload(2, accepted)), accepted, resource: challenge.structuredContent.resource };
  const paid = await client.callTool({ name: PAID_TOOL, arguments: { model: MODEL_IDS[0], messages }, _meta: { 'x402/payment': payment } });
  assert.equal(paid.isError, undefined);
  assert.equal(paid.content[0].text, ANSWER);
  assert.equal(paid.structuredContent.choices[0].message.content, ANSWER);
  assert.equal(paid.structuredContent.x402.scheme, 'exact');
  assert.equal(paid._meta['x402/billing'].chargedUSDC, USDC);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 });
});

test('the real x402 MCP client auto-retries the native 402 and pays the exact invoice', async t => {
  const h = await harness(t);
  const mcpClient = new Client({ name: 'postpriced-auto-client', version: '0.0.0' });
  const payingClient = new x402Client().register(NETWORK_BASE, new ExactEvmClient(h.payer));
  const auto = new x402MCPClient(mcpClient, payingClient, { autoPayment: true });
  await auto.connect(new StreamableHTTPClientTransport(new URL(`${h.url}${MCP_PATH}`)));
  t.after(() => auto.close());
  const result = await auto.callTool(PAID_TOOL, { model: MODEL_IDS[0], messages, request_id: randomUUID() });
  assert.equal(result.paymentMade, true);
  assert.equal(result.content[0].text, ANSWER);
  assert.deepEqual(h.counters, { verify: 1, settle: 1, inference: 1 });
});

test('three paid turns stay inside the 0.05 USDC budget and each is below the ceiling', async t => {
  const h = await harness(t);
  let total = 0n;
  // Each model is billed with its own per-model tariff: astra 2070, luna 3140 atomic.
  const expected = { [MODEL_IDS[0]]: USDC, [MODEL_IDS[1]]: formatAtomic(billUsageForModel(MODEL_IDS[1], { input_tokens: BASE_USAGE.prompt_tokens, output_tokens: BASE_USAGE.completion_tokens })) };
  for (let turn = 0; turn < 3; turn++) {
    const model = MODEL_IDS[turn % MODEL_IDS.length];
    const key = randomUUID();
    const { quote } = await h.unpaid(model, key);
    const res = await h.send(body(model), { ...header(await h.sign(quote)), 'Idempotency-Key': key });
    assert.equal(res.status, 200);
    const charged = res.headers.get('X-Charged-USDC');
    assert.ok(BigInt(quote.accepts[0].amount) < BigInt(MAX_AUTHORIZED_ATOMIC));
    total += BigInt(quote.accepts[0].amount);
    assert.equal((await res.json()).model, model);
    assert.equal(charged, expected[model], 'the charged amount is the model own tariff');
  }
  // Turns alternate astra (2070 atomic) and luna (3140 atomic): 2070 + 3140 + 2070 = 7280.
  assert.equal(formatAtomic(total), '0.00728');
  assert.ok(Number(formatAtomic(total)) <= 0.05);
  assert.deepEqual(h.counters, { verify: 3, settle: 3, inference: 3 });
});

test('the pinned startup policy rejects a mismatched facilitator and the legacy path still rejects PayAI', async t => {
  const base = { sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', dbPath: ':memory:', modelIds: MODEL_IDS };
  await assert.rejects(createApp({ ...base, paymentMode: 'exact-after-answer', facilitatorUrl: 'https://x402.dexter.cash' }), /payment-network policy/);
  await assert.rejects(createApp({ ...base, network: 'eip155:84532', paymentMode: 'exact-after-answer' }), /payment-network policy/);
  await assert.rejects(createApp({ ...base, network: NETWORK_BASE, facilitatorUrl: 'https://facilitator.payai.network' }), /payment-network policy/, 'without the explicit mode PayAI is not reachable');
});

test('a real 429 from the upstream instantly removes the model from the servable catalog', async t => {
  const internalBearer = '0123456789abcdef0123456789abcdef'; // 32 chars, valid pattern
  const h = await harness(t, { internalBearer });
  // Explicit successful observations precede the upstream failure.
  for (const model of MODEL_IDS) h.core.health.record({ model, status: 'healthy' });
  assert.ok(h.core.health.servable(MODEL_IDS).includes(MODEL_IDS[0]), 'model starts servable');
  // A real request through the free internal endpoint hits a 429 upstream.
  h.state.upstreamStatus = 429;
  const res = await fetch(`${h.url}/v1/internal/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${internalBearer}`, 'X-No-Fallback': '1' },
    body: JSON.stringify({ model: MODEL_IDS[0], messages, max_tokens: 8, stream: false }),
  });
  assert.equal(res.status, 429, 'the upstream 429 passes through to the client');
  // Live feedback must have reclassified the model out of the servable catalog.
  assert.ok(!h.core.health.servable(MODEL_IDS).includes(MODEL_IDS[0]), '429 model is no longer servable');
  // The other model is untouched.
  assert.ok(h.core.health.servable(MODEL_IDS).includes(MODEL_IDS[1]), 'other model still servable');
});

test('adaptive-thinking models get a default output_config.effort low on the paid path, never overriding the caller', async t => {
  const h = await harness(t, { adaptiveThinkingModelIds: [MODEL_IDS[0]] });
  // An unsigned request for the adaptive model injects the default effort.
  await h.unpaid(MODEL_IDS[0]);
  assert.deepEqual(h.state.lastUpstreamBody.output_config, { effort: 'low' });
  // The non-adaptive sibling is left exactly as the caller sent it.
  await h.unpaid(MODEL_IDS[1]);
  assert.equal(h.state.lastUpstreamBody.output_config, undefined);
  // A caller-provided thinking control is never overridden.
  await h.send({ ...body(MODEL_IDS[0]), output_config: { effort: 'high' } });
  assert.deepEqual(h.state.lastUpstreamBody.output_config, { effort: 'high' });
});

test('an answerable model gets thinking disabled on the paid path so a small budget still yields content', async t => {
  const h = await harness(t, { answerableModelIds: [MODEL_IDS[0]], thinkingConsumingModelIds: [MODEL_IDS[0]] });
  await h.unpaid(MODEL_IDS[0]);
  assert.deepEqual(h.state.lastUpstreamBody.thinking, { type: 'disabled' }, 'thinking must be switched off before a small budget is spent on reasoning');
  // A caller-provided thinking control is never overridden.
  await h.send({ ...body(MODEL_IDS[0]), thinking: { type: 'adaptive' } });
  assert.deepEqual(h.state.lastUpstreamBody.thinking, { type: 'adaptive' });
  // The sibling model is untouched.
  await h.unpaid(MODEL_IDS[1]);
  assert.equal(h.state.lastUpstreamBody.thinking, undefined);
});

test('the internal free path shapes answerable models exactly like the paid path', async t => {
  const internalBearer = '0123456789abcdef0123456789abcdef';
  const h = await harness(t, { internalBearer, answerableModelIds: [MODEL_IDS[0]], thinkingConsumingModelIds: [MODEL_IDS[0]] });
  const call = payload => fetch(`${h.url}/v1/internal/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${internalBearer}` },
    body: JSON.stringify(payload),
  });
  await call({ model: MODEL_IDS[0], messages, max_tokens: 8, stream: false });
  assert.deepEqual(h.state.lastUpstreamBody.thinking, { type: 'disabled' }, 'a 1-token budget must not be spent entirely on thinking');
  await call({ model: MODEL_IDS[0], messages, max_tokens: 8, thinking: { type: 'adaptive' }, stream: false });
  assert.deepEqual(h.state.lastUpstreamBody.thinking, { type: 'adaptive' }, 'explicit caller control passes through');
  await call({ model: MODEL_IDS[1], messages, max_tokens: 8, stream: false });
  assert.equal(h.state.lastUpstreamBody.thinking, undefined, 'non-answerable sibling is untouched');
});

test('the internal free path injects the adaptive-thinking default and preserves reasoning passthrough', async t => {
  const internalBearer = '0123456789abcdef0123456789abcdef';
  const h = await harness(t, { internalBearer, adaptiveThinkingModelIds: [MODEL_IDS[0]] });
  const call = payload => fetch(`${h.url}/v1/internal/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${internalBearer}` },
    body: JSON.stringify(payload),
  });
  await call({ model: MODEL_IDS[0], messages, max_tokens: 1500, stream: false });
  assert.deepEqual(h.state.lastUpstreamBody.output_config, { effort: 'low' }, 'default effort injected without caller controls');
  await call({ model: MODEL_IDS[0], messages, max_tokens: 1500, output_config: { effort: 'high' }, stream: false });
  assert.deepEqual(h.state.lastUpstreamBody.output_config, { effort: 'high' }, 'explicit caller effort passes through unchanged');
  await call({ model: MODEL_IDS[0], messages, max_tokens: 1500, reasoning_effort: 'low', stream: false });
  assert.equal(h.state.lastUpstreamBody.output_config, undefined, 'an alternate thinking control suppresses the default');
});

test('OpenRouter parity: GET /v1/models/:id, CORS preflight, and alias host-bound non-stream invoices', async t => {
  const h = await harness(t, { endpointAliases: ['https://router.nuri.com/v1/chat/completions'] });
  h.core.health.record({ model: MODEL_IDS[0], status: 'healthy', severity: 'ok', detail: 'fixture' });
  const preflight = await fetch(`${h.url}/v1/chat/completions`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-expose-headers'), /PAYMENT-REQUIRED/);

  const single = await fetch(`${h.url}/v1/models/${encodeURIComponent(MODEL_IDS[0])}`);
  assert.equal(single.status, 200);
  const meta = await single.json();
  assert.equal(meta.id, MODEL_IDS[0]);
  assert.ok(meta.top_provider?.max_completion_tokens > 0);
  assert.ok(meta.pricing?.prompt && meta.pricing?.completion);
  assert.equal((await fetch(`${h.url}/v1/models/does-not-exist`)).status, 404);

  const aliasQuote = await new Promise((resolve, reject) => {
    const req = httpRequest(`${h.url}/v1/chat/completions`, { method: 'POST', headers: { Host: 'router.nuri.com', 'Content-Type': 'application/json' } }, res => {
      res.resume();
      resolve({ status: res.statusCode, header: res.headers['payment-required'] });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body(MODEL_IDS[0])));
  });
  assert.equal(aliasQuote.status, 402);
  assert.match(decodePaymentRequiredHeader(aliasQuote.header).resource.url, /^https:\/\/router\.nuri\.com\/v1\/chat\/completions\?invoice=[0-9a-f]{48}$/);
});

test('the catalog names how each model is paid upstream: subscription, tokens or x402', async t => {
  const ids = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna', 'subs/gpt-5.6-sol'];
  const h = await harness(t, { modelIds: ids, subscriptionModelIds: [ids[0]], x402ModelIds: [ids[1]] });
  for (const id of ids) h.core.health.record({ model: id, status: 'healthy', severity: 'ok', detail: 'fixture' });
  const read = async id => (await fetch(`${h.url}/v1/models/${encodeURIComponent(id)}`)).json();
  assert.equal((await read(ids[0])).upstream_billing, 'subscription', 'a listed model is served from a flat-rate plan');
  assert.equal((await read(ids[1])).upstream_billing, 'x402', 'the caller pays the upstream per call');
  assert.equal((await read(ids[2])).upstream_billing, 'tokens', 'every other model is paid per token upstream');
  const listed = (await (await fetch(`${h.url}/v1/models`)).json()).data;
  assert.ok(listed.length > 0 && listed.every(model => ['subscription', 'tokens', 'x402'].includes(model.upstream_billing)), 'no published entry leaves the basis open');
});

test('a model can never be both a subscription and an x402 upstream', async t => {
  await assert.rejects(() => harness(t, { subscriptionModelIds: [MODEL_IDS[0]], x402ModelIds: [MODEL_IDS[0]] }), /cannot be both/);
});

test('x402 model ids must name configured models', async t => {
  await assert.rejects(() => harness(t, { x402ModelIds: ['not/configured'] }), /x402ModelIds may only name configured models/);
});

test('an x402-class model is never free: friend key, internal bearer and auto all refuse it', async t => {
  const ids = ['auto', 'subs/gpt-6-astra', 'subs/gpt-5.6-luna'];
  const internalBearer = '0123456789abcdef0123456789abcdef';
  const h = await harness(t, { modelIds: ids, x402ModelIds: [ids[2]], internalBearer });
  for (const id of ids.slice(1)) h.core.health.record({ model: id, status: 'healthy', severity: 'ok', detail: 'fixture' });

  const created = await fetch(`${h.url}/v1/internal/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${internalBearer}` },
    body: JSON.stringify({ name: 'fixture-friend' }),
  });
  assert.equal(created.status, 201, 'the admin endpoint mints a friend key');
  const { api_key: friendKey } = await created.json();
  assert.match(friendKey, /^nuri_sk_[0-9a-f]{48}$/);

  const post = (model, headers) => fetch(`${h.url}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ ...body(model), stream: false }),
  });

  const withFriend = await post(ids[2], { Authorization: `Bearer ${friendKey}` });
  assert.equal(withFriend.status, 402, 'a friend key never reaches a caller-paid upstream');
  const friendBody = await withFriend.json();
  assert.equal(friendBody.upstream_billing, 'x402');
  assert.equal(friendBody.model, ids[2]);
  assert.equal(friendBody.error.includes('never free'), true);

  const withInternal = await post(ids[2], { Authorization: `Bearer ${internalBearer}` });
  assert.equal(withInternal.status, 402, 'the internal bearer never reaches a caller-paid upstream either');

  // The subscription model next to it stays free for the same key.
  const free = await post(ids[1], { Authorization: `Bearer ${friendKey}` });
  const freeText = await free.clone().text();
  assert.equal(free.status, 200, `a subscription model is still served free (got ${free.status}: ${freeText.slice(0, 400)})`);
  assert.equal(free.headers.get('X-Router-Auth'), 'api_key');

  // `auto` must never fall over onto the caller-paid model: with only that one
  // healthy in the pool, there is nothing free to serve.
  h.core.health.record({ model: ids[1], status: 'quota_unknown', severity: 'warn', detail: 'fixture' });
  const auto = await post('auto', { Authorization: `Bearer ${friendKey}` });
  assert.equal(auto.status, 402, 'auto refuses rather than spending on a caller-paid upstream');
  const autoBody = await auto.json();
  assert.equal(autoBody.upstream_billing, 'x402');
});

test('an x402-class model stays sellable and is never background-probed', async t => {
  const ids = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'];
  const internalBearer = '0123456789abcdef0123456789abcdef';
  const h = await harness(t, { modelIds: ids, x402ModelIds: [ids[1]], internalBearer });
  // No health observation at all: a caller-paid upstream is never probed, because a
  // probe would spend the operator's money. It must still be advertised.
  const all = (await (await fetch(`${h.url}/v1/models?all=1`)).json()).data;
  assert.ok(all.some(model => model.id === ids[1] && model.upstream_billing === 'x402'));
  const servable = (await (await fetch(`${h.url}/v1/models`)).json()).data;
  assert.ok(servable.some(model => model.id === ids[1]), 'never-probed x402 model is still listed as sellable');
  // The public test button must not be able to spend on it either.
  const tests = (await (await fetch(`${h.url}/v1/model-tests`)).json()).data;
  assert.ok(!tests.some(model => model.id === ids[1]), 'the public model tester excludes caller-paid upstreams');
  const rejected = await fetch(`${h.url}/v1/model-tests`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: ids[1] }),
  });
  assert.equal(rejected.status, 400, 'the public tester refuses an x402 model');
});

// Weave Router upstream: token-billed by the router's own tariff, routed directly to
// the Weave chat URL with the operator key from the environment.
const WEAVE_FIXTURE_KEY = 'fixture-weave-key-not-a-credential';

test('a weave model is routed to the Weave chat URL with its own key and mapped upstream id', async t => {
  const ids = [MODEL_IDS[0], 'claude-opus-5-5', 'claude-sonnet-5-5-high'];
  const internalBearer = '0123456789abcdef0123456789abcdef';
  const h = await harness(t, {
    modelIds: ids,
    internalBearer,
    weaveModelIds: ['claude-opus-5-5', 'claude-sonnet-5-5-high'],
    weaveClient: createWeaveClient({ apiKey: WEAVE_FIXTURE_KEY }),
  });
  const { res } = await h.unpaid('claude-opus-5-5');
  assert.equal(res.status, 402, 'the answer was generated upstream and metered');
  assert.equal(h.counters.inference, 0, 'the loopback CPA upstream was never called for a weave model');
  assert.deepEqual(h.state.weaveUrls, [WEAVE_CHAT_URL]);
  assert.deepEqual(h.state.weaveAuth, [`Bearer ${WEAVE_FIXTURE_KEY}`]);
  assert.equal(h.state.weaveCalls[0].model, 'claude-opus-5-5', 'a base id is sent verbatim');

  // The router-level `-high` label is not an upstream id: it must map to the base model.
  const high = await h.unpaid('claude-sonnet-5-5-high');
  assert.equal(high.res.status, 402);
  assert.equal(h.state.weaveCalls.length, 2);
  assert.equal(h.state.weaveCalls[1].model, 'claude-sonnet-5-5', '-high maps to the Weave base id');
  assert.equal(h.counters.inference, 0);

  const health = await (await fetch(`${h.url}/healthz`)).json();
  assert.deepEqual(health.weave, { enabled: true, models: 2 });
  // Weave is billed by the router's own tariff, so it is never a subscription model.
  const catalog = (await (await fetch(`${h.url}/v1/models?all=1`)).json()).data;
  assert.equal(catalog.find(model => model.id === 'claude-opus-5-5').upstream_billing, 'tokens');
  // The background prober keeps covering weave models: they are only excluded from
  // the probe set for blockrun, numes, x402 and `auto`.
  const probe = await fetch(`${h.url}/internal/health/credits?model=claude-opus-5-5`, { headers: { Authorization: `Bearer ${internalBearer}` } });
  assert.equal(probe.status, 200, 'a weave model is a background health-probe target');
});

test('startup fails closed when weave ids are configured without a client or with a foreign id', async () => {
  const base = { paymentMode: 'exact-after-answer', network: NETWORK_BASE, sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: 'http://127.0.0.1:8317/v1/chat/completions', dbPath: ':memory:', modelIds: [...MODEL_IDS, 'claude-opus-5-5'] };
  await assert.rejects(createApp({ ...base, weaveModelIds: ['claude-opus-5-5'] }), /Configured Weave models require a Weave client/);
  await assert.rejects(
    createApp({ ...base, weaveModelIds: [MODEL_IDS[0]], weaveClient: createWeaveClient({ apiKey: WEAVE_FIXTURE_KEY }) }),
    /Weave models must be Weave model ids and be included in modelIds/,
  );
});

// Direct provider adapters (deployment flag `directAdapters`, default off). The fixtures
// below never reach a network: globalThis.fetch is mocked for the two provider URLs.
//
// The expected upstream ids and provider params are transcribed from the real
// CLIProxyAPI capture (docs/CPA-UPSTREAM-MAP.md, docs/CPA-CONFIG-REDACTED.yaml), so
// they are asserted as literals and never derived from the implementation.
const ALLMODELS_UPSTREAM_EXPECTED = {
  'deepseek-v4.1-flash-abliterated': 'deepseek/deepseek-v4.1-flash-abliterated',
  'deepseek-v4.1-flash-abliterated-floor': 'deepseek/deepseek-v4.1-flash-abliterated:floor',
  'deepseek-v4.1-flash-abliterated-nitro': 'deepseek/deepseek-v4.1-flash-abliterated:nitro',
  'deepseek-v4.1-flash-ultrafast': 'deepseek/deepseek-v4.1-flash-ultrafast',
  'deepseek-v4.1-flash-ultrafast-floor': 'deepseek/deepseek-v4.1-flash-ultrafast:floor',
  'deepseek-v4.1-flash-ultrafast-nitro': 'deepseek/deepseek-v4.1-flash-ultrafast:nitro',
  'deepseek-v4.1-flash-uncensored': 'deepseek/deepseek-v4.1-flash-abliterated',
  'ergo-abliterated': 'amazon/ergo-abliterated',
  'ergo-abliterated-floor': 'amazon/ergo-abliterated:floor',
  'ergo-abliterated-nitro': 'amazon/ergo-abliterated:nitro',
  'glm-5.3-abliterated': 'z-ai/glm-5.3-abliterated',
  'glm-5.3-abliterated-floor': 'z-ai/glm-5.3-abliterated:floor',
  'glm-5.3-abliterated-nitro': 'z-ai/glm-5.3-abliterated:nitro',
  'glm-5.3-flash-abliterated': 'z-ai/glm-5.3-flash-abliterated',
  'glm-5.3-flash-abliterated-floor': 'z-ai/glm-5.3-flash-abliterated:floor',
  'glm-5.3-flash-abliterated-nitro': 'z-ai/glm-5.3-flash-abliterated:nitro',
  'glm-5.3-flash-ultrafast': 'z-ai/glm-5.3-flash-ultrafast',
  'glm-5.3-flash-ultrafast-floor': 'z-ai/glm-5.3-flash-ultrafast:floor',
  'glm-5.3-flash-ultrafast-nitro': 'z-ai/glm-5.3-flash-ultrafast:nitro',
  'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro-abliterated',
  'kimi-k3.1-pro-floor': 'moonshotai/kimi-k3.1-pro-abliterated:floor',
  'kimi-k3.1-pro-nitro': 'moonshotai/kimi-k3.1-pro-abliterated:nitro',
  'qwen3.8-27b-abliterated': 'qwen/qwen3.8-27b-abliterated',
  'qwen3.8-27b-abliterated-floor': 'qwen/qwen3.8-27b-abliterated:floor',
  'qwen3.8-27b-abliterated-nitro': 'qwen/qwen3.8-27b-abliterated:nitro',
};
// The only six ids that carry a payload override, exactly as captured.
const ALLMODELS_OVERRIDE_EXPECTED = {
  'deepseek-v4.1-flash-abliterated': { order: ['experiential', 'lyber', 'hopper', 'refuseless'], allow_fallbacks: true },
  'deepseek-v4.1-flash-uncensored': { order: ['experiential', 'lyber', 'hopper', 'refuseless'], allow_fallbacks: true },
  'glm-5.3-abliterated': { order: ['abliteration', 'experiential', 'refuseless'], allow_fallbacks: true },
  'glm-5.3-flash-abliterated': { order: ['experiential', 'refuseless'], allow_fallbacks: true },
  'qwen3.8-27b-abliterated': { order: ['audn'], allow_fallbacks: true },
  'kimi-k3.1-pro': { allow_fallbacks: true },
};
// One direct call for one id: the fixture records the exact outgoing contract.
async function directCall(t, id) {
  const h = await harness(t, { modelIds: [id], directAdapters: true, zaiKey: ZAI_FIXTURE_KEY, allmodelsKey: ALLMODELS_FIXTURE_KEY });
  const { res } = await h.unpaid(id);
  assert.equal(res.status, 402, `${id} generated and metered an answer`);
  assert.equal(h.state.directCalls.length, 1, `${id} was served directly exactly once`);
  assert.equal(h.counters.inference, 0, `${id} never rode the loopback CLIProxyAPI upstream`);
  return h.state.directCalls[0];
}

test('with directAdapters on, every Z.ai and AllModels id routes straight to its provider', async t => {
  assert.equal(ZAI_DIRECT_IDS.length, 11);
  assert.equal(ALLMODELS_MODEL_IDS.length, 25);
  assert.deepEqual([...ALLMODELS_MODEL_IDS].sort(), Object.keys(ALLMODELS_UPSTREAM_EXPECTED).sort(), 'the map and the adapter cover exactly the same 25 AllModels ids');
  const h = await harness(t, { modelIds: DIRECT_IDS, directAdapters: true, zaiKey: ZAI_FIXTURE_KEY, allmodelsKey: ALLMODELS_FIXTURE_KEY });
  for (const id of DIRECT_IDS) {
    const { res } = await h.unpaid(id);
    assert.equal(res.status, 402, `${id} generated and metered an answer`);
  }
  assert.equal(h.state.directCalls.length, 36, 'all 36 loopback ids were served directly');
  assert.equal(h.counters.inference, 0, 'the loopback CLIProxyAPI upstream was never called');
  for (const [i, id] of DIRECT_IDS.entries()) {
    const call = h.state.directCalls[i];
    if (ZAI_DIRECT_IDS.includes(id)) {
      assert.equal(call.url, ZAI_UPSTREAM_URL, `${id} hits the Z.ai Coding Plan endpoint`);
      assert.equal(call.auth, `Bearer ${ZAI_FIXTURE_KEY}`);
      assert.equal(call.body.model, id, `${id} keeps its upstream model id`);
      assert.equal(call.body.provider, undefined, 'Z.ai takes no payload override');
    } else {
      assert.equal(call.url, ALLMODELS_UPSTREAM_URL, `${id} hits the AllModels endpoint`);
      assert.equal(call.auth, `Bearer ${ALLMODELS_FIXTURE_KEY}`);
      assert.equal(call.body.model, ALLMODELS_UPSTREAM_EXPECTED[id], `${id} maps to the exact captured upstream id`);
      assert.equal(call.body.model, allmodelsUpstreamModelId(id));
      assert.equal(call.body.model.includes(':floor') || call.body.model.includes(':nitro'), /-(floor|nitro)$/.test(id), 'a dash variant becomes a colon variant');
    }
  }
  assert.deepEqual(allmodelsPayloadOverride('not-an-allmodels-id'), null);
});

// One test per override id: the exact upstream model id AND the exact provider params.
for (const [id, provider] of Object.entries(ALLMODELS_OVERRIDE_EXPECTED)) {
  test(`direct AllModels ${id} sends the exact upstream model id and the exact provider params`, async t => {
    const call = await directCall(t, id);
    assert.equal(call.url, ALLMODELS_UPSTREAM_URL);
    assert.equal(call.auth, `Bearer ${ALLMODELS_FIXTURE_KEY}`);
    assert.equal(call.body.model, ALLMODELS_UPSTREAM_EXPECTED[id]);
    assert.deepEqual(call.body.provider, provider);
    assert.deepEqual(allmodelsPayloadOverride(id), { provider });
  });
}

test('an AllModels id without a captured override sends no provider params', async t => {
  for (const id of ['ergo-abliterated', 'deepseek-v4.1-flash-abliterated-floor', 'kimi-k3.1-pro-nitro', 'glm-5.3-flash-ultrafast']) {
    const call = await directCall(t, id);
    assert.equal(call.body.model, ALLMODELS_UPSTREAM_EXPECTED[id], `${id} keeps the exact upstream id`);
    assert.equal(call.body.provider, undefined, `${id} sends no provider params`);
    assert.equal('provider' in call.body, false, `${id} has no provider key at all`);
    assert.deepEqual(allmodelsPayloadOverride(id), {});
  }
});

test('with directAdapters off, routing and payload shaping are unchanged', async t => {
  const h = await harness(t, { modelIds: DIRECT_IDS });
  for (const id of DIRECT_IDS) {
    const { res } = await h.unpaid(id);
    assert.equal(res.status, 402, `${id} still answers through the loopback upstream`);
  }
  assert.equal(h.state.directCalls.length, 0, 'no direct provider was contacted');
  assert.equal(h.counters.inference, 36, 'every id rode the loopback CLIProxyAPI upstream');
  for (const [i, id] of DIRECT_IDS.entries()) {
    const call = h.state.upstreamCalls[i];
    assert.equal(call.auth, 'Bearer unit-fixture-key');
    assert.equal(call.body.model, id, 'the router id is sent verbatim, no variant mapping');
    assert.equal(call.body.provider, undefined, 'no AllModels provider override is injected');
  }
});

test('startup fails closed when a direct model has no valid provider key', async () => {
  const base = { paymentMode: 'exact-after-answer', network: NETWORK_BASE, sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: 'http://127.0.0.1:8317/v1/chat/completions', dbPath: ':memory:', modelIds: DIRECT_IDS };
  for (const zaiKey of [undefined, '', 'short', 'has spaces in it here']) {
    await assert.rejects(createApp({ ...base, directAdapters: true, zaiKey, allmodelsKey: ALLMODELS_FIXTURE_KEY }), /Configured Z.ai Coding Plan models require a valid ZAI_API_KEY/);
  }
  for (const allmodelsKey of [undefined, '', 'short', 'has spaces in it here']) {
    await assert.rejects(createApp({ ...base, directAdapters: true, zaiKey: ZAI_FIXTURE_KEY, allmodelsKey }), /Configured AllModels models require a valid ALLMODELS_API_KEY/);
  }
  // A model set without any direct id needs no provider key, flag on or not.
  const facilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK_BASE }], signers: { 'eip155:*': [] } }) };
  const core = await createApp({ ...base, modelIds: MODEL_IDS, directAdapters: true, facilitator });
  core.db.close();
});
