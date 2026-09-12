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
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp, MODEL, NETWORK, NETWORK_POLICIES, AMOUNT } from './server.mjs';
import { createMcpServer, mountMcp, MCP_PATH, TOOL_NAMES } from './mcp.mjs';

const ENDPOINT = 'https://canary.invalid/v1/chat/completions';
const ANSWER = 'fixture-upstream-answer';
const TRANSACTION = 'fixture-settlement-not-a-chain-tx';
const FIXTURE_BODY = { id: 'fixture-completion', object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }] };
const messages = [{ role: 'user', content: 'fixture prompt' }];
const support = { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x0077777d7eba4688bdef3e311b846f25870a19b9', assets: [{ symbol: 'USDC', decimals: 6, address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' }] } }] };

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// Fixture core: the production createApp with stub facilitator + loopback upstream.
async function harness(t, { mcp = true } = {}) {
  const counters = { settlement: 0, verification: 0, inference: 0 };
  const state = { upstreamStatus: 200, verification: 'ok' };
  const payer = privateKeyToAccount(generatePrivateKey()); // fixture payer, unfunded
  const otherPayer = privateKeyToAccount(generatePrivateKey()); // fixture restricted payer, unfunded
  const seller = privateKeyToAccount(generatePrivateKey()).address; // fixture seller
  const seen = { payments: [] };
  const policy = NETWORK_POLICIES[NETWORK];
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key');
    assert.equal(req.get('PAYMENT-SIGNATURE'), undefined, 'the paid request must not leak the x402 envelope upstream');
    assert.equal(req.body.stream, false, 'MCP must never request a streamed completion');
    if (state.upstreamStatus !== 200) return res.status(state.upstreamStatus).json({ error: 'fixture upstream failure' });
    res.json(FIXTURE_BODY);
  });
  const upstreamHost = await listen(upstream);
  const facilitator = {
    getSupported: async () => ({ kinds: [{ ...support.kinds[0], extra: { ...support.kinds[0].extra, verifyingContract: policy.contract, assets: [{ ...support.kinds[0].extra.assets[0], address: policy.asset }] } }] }),
    verify: async payment => {
      counters.verification++;
      seen.payments.push(payment);
      if (state.verification !== 'ok') throw new Error('fixture verification failure');
      return { isValid: true, payer: payment.payload.authorization.from };
    },
    settle: async () => {
      counters.settlement++;
      return { success: true, payer: payer.address, network: NETWORK, transaction: TRANSACTION };
    },
  };
  const core = await createApp({ sellerAddress: seller, testPayer: payer.address, endpoint: ENDPOINT, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstreamHost.url}/v1/chat/completions`, dbPath: ':memory:', network: NETWORK, facilitatorUrl: policy.facilitatorUrl, facilitator });
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '20kb', strict: true }));
  if (mcp) mountMcp(app, core);
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  const gate = await listen(app);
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
  const quote = async client => (await client.callTool({ name: 'quote', arguments: {} })).structuredContent;
  // Fixture signer: EIP-3009 payload built locally, no wallet service involved.
  const pay = async (client, signer = payer) => {
    const paymentRequired = await quote(client);
    const accepted = paymentRequired.accepts[0];
    const payload = await new BatchEvmScheme(signer).createPaymentPayload(2, accepted);
    return { x402Version: 2, ...payload, accepted, resource: paymentRequired.resource };
  };
  const chat = (client, args, payment) => client.callTool({ name: 'chat', arguments: args, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) });
  return { counters, state, seen, core, payer, otherPayer, connect, quote, pay, chat, url: gate.url };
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
  assert.deepEqual(chat.inputSchema.properties.max_tokens, { type: 'integer', minimum: 1, maximum: 512 });
  assert.equal(chat.inputSchema.properties.request_id.pattern, '^[A-Za-z0-9._-]{8,128}$');
  assert.equal(chat.inputSchema.properties.messages.maxItems, 16);
  assert.equal(chat.inputSchema.properties.messages.items.additionalProperties, false);
  assert.ok(chat.outputSchema, 'the paid tool must declare outputSchema for structuredContent');
  const quoteTool = tools.find(tool => tool.name === 'quote');
  assert.deepEqual(Object.keys(quoteTool.inputSchema.properties), [], 'the free quote takes no arguments');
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
  const args = { messages, max_tokens: 32, request_id: 'fixture-request-0001' };
  const result = await h.chat(client, args, payment);

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: ANSWER }], 'positive result text must be the model answer');
  assert.deepEqual(result.structuredContent, FIXTURE_BODY, 'structuredContent must be the buffered OpenAI body');
  assert.deepEqual(Object.keys(result._meta), ['x402/payment-response'], 'receipt metadata must be exactly the native x402 key');
  const receipt = extractPaymentResponseFromMeta(result);
  assert.deepEqual(receipt, { success: true, payer: h.payer.address, network: NETWORK, transaction: TRANSACTION });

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
    { messages: [...messages], model: MODEL },                                        // no model override
    { messages: [...messages], request_id: 'short' },                                  // Idempotency-Key shape
    { messages: [] },                                                                  // bounded 1..16
    { messages: Array.from({ length: 17 }, () => messages[0]) },
    { messages: [{ role: 'tool', content: 'x' }] },                                    // bounded roles
    { messages: [{ role: 'user', content: '' }] },                                      // non-empty content
    { messages: [...messages], max_tokens: 513 },                                       // bounded output
    { messages: [...messages], max_tokens: 1.5 },
  ];
  for (const args of rejected) {
    const result = await h.chat(client, args, payment);
    assert.equal(result.isError, true, `${JSON.stringify(args)} must be rejected`);
    assert.match(result.content[0].text, /Input validation error/);
    assert.equal(result.structuredContent, undefined, 'a rejected call must not ask for a new payment');
    assert.equal(result._meta, undefined);
  }
  assert.deepEqual(h.counters, { settlement: 0, verification: 0, inference: 0 }, 'no rejected call may reach the core');

  const overlong = await h.chat(client, { messages: [{ role: 'user', content: 'x'.repeat(9000) }, { role: 'user', content: 'x'.repeat(9000) }] }, payment);
  assert.equal(overlong.isError, true);
  assert.match(overlong.content[0].text, /the priced limit is 16384 bytes/);
  assert.equal(overlong.structuredContent, undefined);
  assert.equal(h.counters.settlement, 0, 'an oversized bounded request must not settle');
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
  assert.deepEqual(replay._meta, first._meta, 'a replay must return the original receipt');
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
  assert.deepEqual(idempotent._meta, first._meta, 'a replayed request_id must return the original receipt');
  assert.equal(h.counters.settlement, 1, 'a repeated request_id must not charge twice');
  assert.equal(h.counters.inference, 1, 'a repeated request_id must not re-run inference');

  // Different request_id with an already consumed nonce-shaped new payment does pay once more.
  const other = await h.chat(client, { messages, request_id: 'fixture-idempotent-02' }, await h.pay(client));
  assert.equal(other.content[0].text, ANSWER);
  assert.equal(h.counters.settlement, 2, 'a distinct paid request settles exactly once');
});

test('mounting is what exposes /mcp: the bare core app still 404s it', async t => {
  const h = await harness(t, { mcp: false });
  const response = await fetch(`${h.url}${MCP_PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  assert.equal(response.status, 404, 'the core app 404s /mcp until mountMcp is wired before its catch-all');
  assert.equal((await response.json()).error, 'Not found');

  const mounted = await harness(t);
  const get = await fetch(`${mounted.url}${MCP_PATH}`);
  assert.equal(get.status, 405, 'the MCP endpoint accepts POST only');
  assert.equal(get.headers.get('allow'), 'POST');
});

test('createMcpServer rejects a core without the shared paid entry point', () => {
  assert.throws(() => createMcpServer({ models: { object: 'list', data: [{ id: MODEL }] } }), /core\.executePaid/);
  assert.throws(() => createMcpServer({ executePaid: () => {}, models: { object: 'list', data: [] } }), /core\.getPaymentRequired/);
});
