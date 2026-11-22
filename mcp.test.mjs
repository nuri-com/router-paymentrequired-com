// MCP interface tests: the REAL @modelcontextprotocol/sdk Client + StreamableHTTPClientTransport
// against a REAL McpServer over local HTTP, sharing the REAL core.executePaid().
//
// FIXTURES (everything fake is marked): locally generated throwaway keys with no
// funds, a stub facilitator that never touches a chain, and a loopback upstream
// "inference" server. No Circle API call, no signing service, no real money, no
// settlement of any kind: counters assert WHEN the core would have settled.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BatchEvmScheme } from '@circle-fin/x402-batching/client';
import { extractPaymentResponseFromMeta } from '@x402/mcp';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UptoEvmScheme as UptoEvmClient } from '@x402/evm/upto/client';
import { createApp, MODEL, NETWORK, NETWORK_POLICIES, AMOUNT, MAX_AUTHORIZED_ATOMIC, TARIFF, BASE_USDC } from './server.mjs';
import { createMcpServer, MCP_PATH, TOOL_NAMES } from './mcp.mjs';

const ENDPOINT = 'https://canary.invalid/v1/chat/completions';
const ANSWER = 'fixture-upstream-answer';
const TRANSACTION = 'fixture-settlement-not-a-chain-tx';
const FIXTURE_BODY = { id: 'fixture-completion', object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }] };
const messages = [{ role: 'user', content: 'fixture prompt' }];
// The Base upto metadata x402.dexter.cash publishes live for eip155:8453 (read-only check).
const FACILITATOR_ADDRESS = '0x402Feee072D655B85e08f1751AF9ddbCd249521f';
// Fixture reported usage: 2000 fee + 10 input + 20 output = 2070 atomic = 0.00207 USDC.
const BASE_USAGE = { prompt_tokens: 10, completion_tokens: 20 };
const BASE_CHARGE_ATOMIC = '2070';
const support = { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x0077777d7eba4688bdef3e311b846f25870a19b9', assets: [{ symbol: 'USDC', decimals: 6, address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' }] } }] };

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// Fixture core: the production createApp with stub facilitator + loopback upstream.
async function harness(t, { network = NETWORK, modelIds } = {}) {
  const counters = { settlement: 0, verification: 0, inference: 0 };
  const state = { upstreamStatus: 200, verification: 'ok' };
  const payer = privateKeyToAccount(generatePrivateKey()); // fixture payer, unfunded
  const otherPayer = privateKeyToAccount(generatePrivateKey()); // fixture restricted payer, unfunded
  const seller = privateKeyToAccount(generatePrivateKey()).address; // fixture seller
  const seen = { payments: [], verify: [], settle: [] };
  const policy = NETWORK_POLICIES[network];
  const metered = !!policy.metered;
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key');
    assert.equal(req.get('PAYMENT-SIGNATURE'), undefined, 'the paid request must not leak the x402 envelope upstream');
    assert.equal(req.body.stream, false, 'MCP must never request a streamed completion');
    if (state.upstreamStatus !== 200) return res.status(state.upstreamStatus).json({ error: 'fixture upstream failure' });
    res.json({ ...FIXTURE_BODY, ...(state.upstreamBody === undefined ? (metered ? { usage: BASE_USAGE } : {}) : state.upstreamBody) });
  });
  const upstreamHost = await listen(upstream);
  const kind = metered
    ? { x402Version: 2, scheme: 'upto', network, extra: { facilitatorAddress: FACILITATOR_ADDRESS, minPaymentAmountAtomic: '1079' } }
    : { ...support.kinds[0], extra: { ...support.kinds[0].extra, verifyingContract: policy.contract, assets: [{ ...support.kinds[0].extra.assets[0], address: policy.asset }] } };
  const authorizationOf = payment => (metered ? payment.payload.permit2Authorization : payment.payload.authorization);
  const facilitator = {
    getSupported: async () => ({ kinds: [kind], signers: { 'eip155:*': [FACILITATOR_ADDRESS] } }),
    verify: async (payment, requirements) => {
      counters.verification++;
      seen.payments.push(payment);
      seen.verify.push(requirements);
      if (state.verification !== 'ok') throw new Error('fixture verification failure');
      return { isValid: true, payer: authorizationOf(payment).from };
    },
    settle: async (payment, requirements) => {
      counters.settlement++;
      seen.settle.push(requirements);
      return { success: true, payer: payer.address, network, transaction: TRANSACTION, ...(metered ? { amount: requirements.amount } : {}) };
    },
  };
  const core = await createApp({ sellerAddress: seller, testPayer: payer.address, endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstreamHost.url}/v1/chat/completions`, dbPath: ':memory:', network, facilitatorUrl: policy.facilitatorUrl, facilitator, modelIds });
  // The core app itself mounts the paid MCP endpoint before its 404 catch-all.
  const gate = await listen(core.app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => upstreamHost.server.close(r));
    core.db.close();
  });
  // A real MCP client over the real streamable HTTP transport; keeps its own transport handle.
  const connect = async () => {
    const client = new Client({ name: 'fixture-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${gate.url}${MCP_PATH}`));
    await client.connect(transport);
    t.after(() => client.close());
    return { client, transport };
  };
  const quote = async (client, model) => (await client.callTool({ name: 'quote', arguments: model ? { model } : {} })).structuredContent;
  // Fixture signer: the official client scheme builds the payload locally (throwaway
  // unfunded key, no wallet service, no chain call, no facilitator round trip).
  const pay = async (client, signer = payer, model) => {
    const paymentRequired = await quote(client, model);
    const accepted = paymentRequired.accepts[0];
    const payload = await (metered ? new UptoEvmClient(signer) : new BatchEvmScheme(signer)).createPaymentPayload(2, accepted);
    return { x402Version: 2, ...payload, accepted, resource: paymentRequired.resource };
  };
  const chat = (client, args, payment) => client.callTool({ name: 'chat', arguments: args, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) });
  return { counters, state, seen, core, payer, otherPayer, connect, quote, pay, chat, url: gate.url, metered, policy };
}

test('free surfaces: initialize, tools/list, list_models and quote settle nothing', async t => {
  const h = await harness(t);
  const { client, transport } = await h.connect();

  assert.deepEqual({ name: client.getServerVersion().name, version: client.getServerVersion().version }, { name: 'llm-x402-router', version: '0.1.0' });
  assert.equal(transport.sessionId, undefined, 'stateless mode must not hand out an MCP session id');

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), TOOL_NAMES);
  const chat = tools.find(tool => tool.name === 'chat');
  assert.equal(chat.inputSchema.additionalProperties, false, 'chat arguments must be strict');
  assert.deepEqual(chat.inputSchema.required, ['messages']);
  assert.deepEqual(chat.inputSchema.properties.max_tokens, { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  assert.equal(chat.inputSchema.properties.request_id.pattern, '^[A-Za-z0-9._-]{8,128}$');
  assert.equal(chat.inputSchema.properties.messages.maxItems, undefined, 'no message cap (1:1 OpenRouter)');
  assert.equal(chat.inputSchema.properties.messages.items.additionalProperties, false);
  assert.ok(chat.outputSchema, 'the paid tool must declare outputSchema for structuredContent');
  const quoteTool = tools.find(tool => tool.name === 'quote');
  assert.deepEqual(Object.keys(quoteTool.inputSchema.properties), ['model'], 'the free quote takes only an optional model');
  assert.equal(chat.outputSchema.type, 'object', 'the paid tool declares an object outputSchema for its structuredContent');

  const models = await client.callTool({ name: 'list_models', arguments: {} });
  assert.deepEqual(models.structuredContent, h.core.models);
  assert.equal(models.isError, undefined);
  assert.equal(JSON.parse(models.content[0].text).data[0].id, MODEL);

  const quote = await h.quote(client);
  assert.deepEqual(quote, h.core.getPaymentRequired(h.core.mcpEndpoint));
  assert.deepEqual(quote.accepts[0].amount, AMOUNT);
  assert.equal(quote.resource.url, h.core.mcpEndpoint);

  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 }, 'free tools must not touch payments or inference');
});

test('chat without a payment returns the native PaymentRequired challenge and settles nothing', async t => {
  const h = await harness(t);
  const { client } = await h.connect();
  const challenge = await h.chat(client, { messages });

  assert.equal(challenge.isError, true);
  assert.deepEqual(Object.keys(challenge.structuredContent).sort(), ['accepts', 'resource', 'x402Version']);
  assert.deepEqual(challenge.structuredContent, h.core.getPaymentRequired(h.core.mcpEndpoint));
  assert.equal(challenge.structuredContent.x402Version, 2);
  assert.equal(challenge.structuredContent.accepts[0].payTo, h.core.requirements.payTo);
  assert.equal(challenge.structuredContent.accepts[0].amount, AMOUNT);
  assert.deepEqual(challenge.content, [{ type: 'text', text: JSON.stringify(challenge.structuredContent) }]);
  assert.equal(challenge._meta, undefined, 'an unpaid challenge must not carry a receipt');
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 });

  // A structurally unusable payment is not a payment: same challenge, no settlement.
  const malformed = await h.chat(client, { messages }, { x402Version: 2 });
  assert.equal(malformed.isError, true);
  assert.deepEqual(malformed.structuredContent, challenge.structuredContent);
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 });
});

test('paid chat returns the model answer, the completion as structuredContent and the exact receipt', async t => {
  const h = await harness(t);
  const { client } = await h.connect();
  const payment = await h.pay(client);
  const args = { model: MODEL, messages, max_tokens: 32, request_id: 'fixture-request-0001' };
  const result = await h.chat(client, args, payment);

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: ANSWER }], 'positive result text must be the model answer');
  assert.deepEqual(result.structuredContent, FIXTURE_BODY, 'structuredContent must be the buffered OpenAI body');
  assert.deepEqual(Object.keys(result._meta), ['x402/payment-response', 'x402/billing'], 'receipt and billing metadata only');
  const receipt = extractPaymentResponseFromMeta(result);
  assert.deepEqual(receipt, { success: true, payer: h.payer.address, network: NETWORK, transaction: TRANSACTION });
  assert.equal(result._meta['x402/billing'].chargedUSDC, '0.001', 'billing mirrors the X-Charged-USDC of this settlement');
  assert.match(result._meta['x402/billing'].requestId, /^[0-9a-f-]{36}$/);

  const seen = h.seen.payments.at(-1);
  assert.deepEqual(seen, payment, 'the signed payment must reach the shared core verbatim');
  assert.equal(seen.resource.url, h.core.mcpEndpoint, 'the payment must be bound to the shared MCP resource URL');
  assert.equal(seen.accepted.amount, AMOUNT);
  assert.equal(seen.payload.signature, payment.payload.signature, 'the signed authorization must reach the core signature-intact');
  assert.equal(seen.payload.authorization.nonce, payment.payload.authorization.nonce);
  assert.deepEqual(h.counters, { settlement: 1, verification: 1, inference: 1 });
});

test('invalid arguments are rejected before any settlement, even with a valid payment attached', async t => {
  const h = await harness(t);
  const { client } = await h.connect();
  const payment = await h.pay(client);
  const rejected = [
    { messages: [...messages], stream: true },                                        // no streaming, ever
    { messages: [...messages], model: 'unpriced/model' },                              // only priced models
    { messages: [...messages], request_id: 'short' },                                  // Idempotency-Key shape
    { messages: [] },                                                                  // at least one message
    { messages: [{ role: 'tool', content: 'x' }] },                                    // bounded roles
    { messages: [{ role: 'user', content: '' }] },                                      // non-empty content
    { messages: [...messages], max_tokens: 1.5 },                                       // integer output
  ];
  for (const args of rejected) {
    const result = await h.chat(client, args, payment);
    assert.equal(result.isError, true, `${JSON.stringify(args)} must be rejected`);
    assert.match(result.content[0].text, /Input validation error/);
    assert.equal(result.structuredContent, undefined, 'a rejected call must not ask for a new payment');
    assert.equal(result._meta, undefined);
  }
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 }, 'no rejected call may reach the core');
});

test('restricted payer and upstream failure are informative isError results with no new payment', async t => {
  const h = await harness(t);
  const { client } = await h.connect();

  const restricted = await h.chat(client, { messages }, await h.pay(client, h.otherPayer));
  assert.equal(restricted.isError, true);
  assert.match(restricted.content[0].text, /restricted to its configured payer/);
  assert.equal(restricted.structuredContent, undefined, 'a non-payment failure must not ask for a payment');
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 });

  h.state.upstreamStatus = 500;
  const failed = await h.chat(client, { messages }, await h.pay(client));
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /Upstream failed .*no payment submitted/);
  assert.match(failed.content[0].text, /HTTP 502, request_id /);
  assert.equal(failed.structuredContent, undefined);
  assert.equal(failed._meta, undefined);
  assert.deepEqual(h.counters, { settlement: 0, verification: 1, inference: 1 }, 'a failed generation must not settle');
});

test('a payment signed for the HTTP endpoint is refused as a native challenge, not settled', async t => {
  const h = await harness(t);
  const { client } = await h.connect();
  const payment = await h.pay(client);
  // Bound to the wrong resource: the shared core rejects the envelope outright.
  const result = await h.chat(client, { messages }, { ...payment, resource: { ...payment.resource, url: `${h.core.mcpEndpoint}?wrong` } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.x402Version, 2);
  assert.equal(result.structuredContent.accepts[0].amount, AMOUNT);
  assert.deepEqual(result.structuredContent.resource, h.core.getPaymentRequired(h.core.mcpEndpoint).resource);
  assert.equal(result._meta, undefined);
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 }, 'a mis-bound payment must never reach verification or settlement');
});

test('successive and interleaved stateless calls work without a session', async t => {
  const h = await harness(t);
  const first = await h.connect();
  const second = await h.connect();
  assert.equal(first.transport.sessionId, undefined);
  assert.equal(second.transport.sessionId, undefined);

  const order = [];
  order.push((await first.client.callTool({ name: 'list_models', arguments: {} })).structuredContent.object);
  order.push((await second.client.callTool({ name: 'quote', arguments: {} })).structuredContent.x402Version);
  order.push((await first.client.callTool({ name: 'list_models', arguments: {} })).structuredContent.object);
  const payment = await h.pay(second.client);
  order.push((await first.client.callTool({ name: 'chat', arguments: { messages }, _meta: { 'x402/payment': payment } })).content[0].text);
  order.push((await second.client.callTool({ name: 'chat', arguments: { messages } })).isError);
  assert.deepEqual(order, ['list', 2, 'list', ANSWER, true]);
  assert.equal(h.counters.settlement, 1);
  assert.equal(h.counters.inference, 1);
});

test('reusing the same request_id or the same signed payment never settles twice', async t => {
  const h = await harness(t);
  const { client } = await h.connect();
  const args = { messages, request_id: 'fixture-idempotent-01' };
  const payment = await h.pay(client);
  const first = await h.chat(client, args, payment);
  assert.equal(first.content[0].text, ANSWER);
  assert.equal(h.counters.settlement, 1);

  // Same signed payment replayed: the core's own replay path, no new verification.
  const replay = await h.chat(client, args, payment);
  assert.equal(replay.content[0].text, ANSWER);
  assert.deepEqual(replay._meta['x402/payment-response'], first._meta['x402/payment-response'], 'a replay must return the original receipt');
  assert.equal(replay._meta['x402/billing'].chargedUSDC, '0', 'a replay reports no new charge');
  assert.equal(replay._meta['x402/billing'].requestId, first._meta['x402/billing'].requestId);
  assert.equal(h.counters.settlement, 1, 'replaying one signed payment must not settle again');
  assert.equal(h.counters.verification, 1);

  // The consumed payment under a DIFFERENT request_id is a conflict, not a new charge.
  const conflicted = await h.chat(client, { messages, request_id: 'fixture-idempotent-09' }, payment);
  assert.equal(conflicted.isError, true);
  assert.match(conflicted.content[0].text, /belongs to a different request/);
  assert.equal(conflicted.structuredContent, undefined, 'a conflict must not ask for a new payment');
  assert.equal(h.counters.settlement, 1);
  assert.equal(h.counters.verification, 1);

  // Same request_id, freshly signed payment (new nonce): idempotency key must win.
  const resigned = await h.pay(client);
  assert.notEqual(resigned.payload.authorization.nonce, payment.payload.authorization.nonce);
  const idempotent = await h.chat(client, args, resigned);
  assert.equal(idempotent.content[0].text, ANSWER);
  assert.deepEqual(idempotent.structuredContent, FIXTURE_BODY);
  assert.deepEqual(idempotent._meta['x402/payment-response'], first._meta['x402/payment-response'], 'a replayed request_id must return the original receipt');
  assert.equal(idempotent._meta['x402/billing'].chargedUSDC, '0');
  assert.equal(idempotent._meta['x402/billing'].requestId, first._meta['x402/billing'].requestId);
  assert.equal(h.counters.settlement, 1, 'a repeated request_id must not charge twice');
  assert.equal(h.counters.inference, 1, 'a repeated request_id must not re-run inference');

  // Different request_id with an already consumed nonce-shaped new payment does pay once more.
  const other = await h.chat(client, { messages, request_id: 'fixture-idempotent-02' }, await h.pay(client));
  assert.equal(other.content[0].text, ANSWER);
  assert.equal(h.counters.settlement, 2, 'a distinct paid request settles exactly once');
});

test('the core app mounts the paid MCP endpoint before its own 404 catch-all', async t => {
  const h = await harness(t);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const response = await fetch(`${h.url}${MCP_PATH}`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0.0.0' } } }) });
  assert.equal(response.status, 200, 'the shared core serves MCP without a separate mount step');
  assert.equal((await response.json()).result.serverInfo.name, 'llm-x402-router');

  const get = await fetch(`${h.url}${MCP_PATH}`);
  assert.equal(get.status, 405, 'the MCP endpoint accepts POST only');
  assert.equal(get.headers.get('allow'), 'POST');
  const unknown = await fetch(`${h.url}/mcp/unknown`);
  assert.equal(unknown.status, 404, 'the catch-all still owns every other path');
  assert.equal((await unknown.json()).error, 'Not found');
});

test('createMcpServer rejects a core without the shared paid entry point', () => {
  assert.throws(() => createMcpServer({ models: { object: 'list', data: [{ id: MODEL }] } }), /core\.executePaid/);
  assert.throws(() => createMcpServer({ executePaid: () => {}, models: { object: 'list', data: [] } }), /core\.getPaymentRequired/);
});

// ---------------------------------------------------------------------------
// Base mainnet `upto` over MCP: selectable model, metered charge, invoice.
// ---------------------------------------------------------------------------
test('MCP quote and chat are model-selectable and metered on Base upto', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'] });
  const { client } = await h.connect();

  const models = await client.callTool({ name: 'list_models', arguments: {} });
  assert.deepEqual(models.structuredContent.data.map(model => model.id), ['subs/gpt-6-astra', 'subs/gpt-5.6-luna']);
  assert.deepEqual(models.structuredContent.pricing, TARIFF);
  assert.equal(models.structuredContent.data[0].payment.scheme, 'upto');

  const quote = await h.quote(client, 'subs/gpt-5.6-luna');
  assert.equal(quote.model, 'subs/gpt-5.6-luna', 'the quote is bound to the selected model');
  assert.deepEqual(quote.pricing, TARIFF);
  assert.equal(quote.accepts[0].scheme, 'upto');
  assert.equal(quote.accepts[0].amount, MAX_AUTHORIZED_ATOMIC, 'the cap is unchanged: the signed ceiling is not a price');
  assert.equal(quote.accepts[0].asset.toLowerCase(), BASE_USDC);
  assert.equal(quote.accepts[0].extra.facilitatorAddress, FACILITATOR_ADDRESS);

  const payment = await h.pay(client, h.payer, 'subs/gpt-5.6-luna');
  assert.equal(payment.payload.permit2Authorization.permitted.amount, MAX_AUTHORIZED_ATOMIC);
  const result = await h.chat(client, { model: 'subs/gpt-5.6-luna', messages }, payment);
  assert.deepEqual(h.seen.verify[0].amount, MAX_AUTHORIZED_ATOMIC, 'the facilitator verifies the signed ceiling');
  assert.deepEqual(h.seen.settle[0].amount, BASE_CHARGE_ATOMIC, 'settlement forwards only the metered amount');
  assert.equal(h.seen.payments.at(-1).payload.permit2Authorization.permitted.amount, MAX_AUTHORIZED_ATOMIC);

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: ANSWER }]);
  const invoice = result.structuredContent.x402;
  assert.equal(invoice.amount_atomic, BASE_CHARGE_ATOMIC);
  assert.equal(invoice.amount_usdc, '0.00207');
  assert.deepEqual(invoice.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(invoice.authorized_max_atomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(invoice.charged_usdc, '0.00207');
  assert.equal(invoice.replayed, false);
  assert.deepEqual(result._meta['x402/billing'].chargedUSDC, '0.00207');
  assert.match(result._meta['x402/billing'].requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(h.counters, { settlement: 1, verification: 1, inference: 1 }, 'one metered answer settles exactly once');
});

test('an unpriced model is rejected by the MCP schema before any payment or settlement', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: ['subs/gpt-6-astra', 'subs/gpt-5.6-luna'] });
  const { client } = await h.connect();
  const payment = await h.pay(client, h.payer, MODEL);

  const unpaid = await h.chat(client, { model: 'subs/not-priced', messages }, payment);
  assert.equal(unpaid.isError, true);
  assert.match(unpaid.content[0].text, /Input validation error/);
  assert.equal(unpaid.structuredContent, undefined, 'a rejected model must not ask for a payment');
  assert.equal(unpaid._meta, undefined);
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 });
});

test('MCP replay of a metered answer charges zero and keeps the original invoice', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: [MODEL] });
  const { client } = await h.connect();
  const args = { messages, request_id: randomUUID() };
  const payment = await h.pay(client, h.payer, MODEL);
  const first = await h.chat(client, args, payment);
  assert.equal(first.structuredContent.x402.charged_usdc, '0.00207');
  assert.equal(first._meta['x402/billing'].chargedUSDC, '0.00207');

  const replay = await h.chat(client, args, payment);
  assert.equal(replay.isError, undefined);
  assert.equal(replay.structuredContent.x402.amount_atomic, BASE_CHARGE_ATOMIC, 'the itemised invoice is unchanged');
  assert.deepEqual(replay.structuredContent.x402.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(replay.structuredContent.x402.charged_usdc, '0', 'a replay charges nothing');
  assert.equal(replay.structuredContent.x402.replayed, true);
  assert.equal(replay._meta['x402/billing'].chargedUSDC, '0', 'billing metadata reports the zero charge');
  assert.equal(replay._meta['x402/billing'].requestId, first._meta['x402/billing'].requestId);
  assert.deepEqual(replay._meta['x402/payment-response'], first._meta['x402/payment-response']);
  assert.deepEqual(h.counters, { settlement: 1, verification: 1, inference: 1 }, 'no second charge and no second answer');
});

test('MCP reports an unmetered answer as an informative error with no new payment', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: [MODEL] });
  const { client } = await h.connect();
  const payment = await h.pay(client, h.payer, MODEL);
  h.state.upstreamBody = { choices: [{ message: { role: 'assistant', content: ANSWER } }] }; // no usage reported

  const result = await h.chat(client, { messages }, payment);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no token usage .*No new payment is requested/);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result._meta, undefined);
  assert.deepEqual(h.counters, { settlement: 0, verification: 1, inference: 1 }, 'an unmetered answer is never charged');
});

test('MCP accepts trailing slash /mcp/ and forwards thinking/reasoning controls', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: [MODEL] });
  const res = await fetch(`${h.url}/mcp/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(res.status, 200);
  const tools = (await res.json()).result.tools;
  const chatTool = tools.find(tool => tool.name === 'chat');
  assert.ok(chatTool.inputSchema.properties.reasoning_effort);
  assert.ok(chatTool.inputSchema.properties.reasoning);
  assert.ok(chatTool.inputSchema.properties.thinking);
  assert.ok(chatTool.inputSchema.properties.max_completion_tokens);
});
