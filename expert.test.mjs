// Real MCP transports and payment core; loopback providers and unfunded signers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';

const TOKEN = 'fixture-scoped-expert-token';
const PRIMARY = 'fixture-expert', BACKUP = 'fixture-backup';
async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function harness(t) {
  const counters = { inference: 0, verify: 0, settle: 0 };
  const state = { failPrimary: false, unknownSettlement: false, seen: [] };
  const upstream = express(); upstream.use(express.json());
  upstream.post('/v1/chat/completions', async (req, res) => {
    counters.inference++; state.seen.push(req.body);
    assert.equal(req.get('Authorization'), 'Bearer fixture-provider-key');
    assert.equal(req.body.max_tokens, 2048);
    assert.equal(req.body.stream, false);
    if (state.gate) await state.gate;
    if (state.failPrimary && req.body.model === PRIMARY) return res.status(429).json({ error: { type: 'usage_limit_reached', resets_in_seconds: 60 } });
    res.json({ model: req.body.model, choices: [{ message: { role: 'assistant', content: 'Here is the expert solution.' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } });
  });
  const upstreamUrl = await listen(t, upstream);
  const payer = privateKeyToAccount(generatePrivateKey());
  const directory = mkdtempSync(join(tmpdir(), 'expert-fixture-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = {
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: upstreamUrl + '/v1/chat/completions', upstreamKey: 'fixture-provider-key', dbPath: join(directory, 'payments.sqlite'),
    modelIds: [PRIMARY, BACKUP], expertModelIds: [PRIMARY, BACKUP], expertBearer: TOKEN,
    facilitator: {
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
      verify: async payment => { counters.verify++; return { isValid: true, payer: payment.payload.authorization.from }; },
      settle: async payment => { counters.settle++; if (state.unknownSettlement) throw new Error('fixture lost settlement response'); return { success: true, network: 'eip155:8453', payer: payment.payload.authorization.from, transaction: '0x' + 'a'.repeat(64) /* fixture receipt, never submitted on chain */ }; },
    },
  };
  let core, url;
  async function restart() {
    core = await createApp(config);
    const instance = core; t.after(() => instance.db.close());
    url = await listen(t, core.app);
  }
  await restart();
  core.health.record({ model: PRIMARY, status: 'healthy' }); core.health.record({ model: BACKUP, status: 'healthy' });
  async function client(token) {
    const client = new Client({ name: 'tiny-fixture', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp/expert'), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
    return client;
  }
  async function sign(required) {
    const accepted = required.accepts[0];
    return { ...await new ExactEvmScheme(payer).createPaymentPayload(2, accepted), x402Version: 2, accepted, resource: required.resource };
  }
  return { get core() { return core; }, get url() { return url; }, directory, counters, state, client, sign, restart };
}
const ask = (client, args, payment) => client.callTool({ name: 'ask_expert', arguments: args, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) });

test('stdio bridge integrates with the actual expert/payment core in token and x402 modes', async t => {
  for (const mode of ['token', 'x402']) await t.test(mode, async t => {
    const h = await harness(t);
    // Route the production transport name exclusively into the local fixture.
    // Canonical invoice URLs still match the real core and the client's policy.
    const script = `import {startBridge} from ${JSON.stringify(new URL('./clients/ask-expert.mjs', import.meta.url).href)};
      const realFetch = globalThis.fetch;
      globalThis.fetch = (input, options) => { const url = new URL(input); if (url.origin !== 'https://router.paymentrequired.com') throw new Error('External requests forbidden'); return realFetch(${JSON.stringify(h.url)} + url.pathname + url.search, options); };
      await startBridge({ timeoutMs: 10000 });`;
    const client = new Client({ name: 'fixture-tiny-model', version: '1' });
    t.after(() => client.close());
    const env = { ASK_EXPERT_STATE_DIR: join(h.directory, 'client'), ...(mode === 'token'
      ? { ASK_EXPERT_TOKEN: TOKEN }
      : { ASK_EXPERT_PRIVATE_KEY: generatePrivateKey(), ASK_EXPERT_MAX_USDC: '0.01', ASK_EXPERT_TOTAL_USDC: '0.02' }) };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--input-type=module', '-e', script], env, stderr: 'pipe' }));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['ask_expert']);
    const args = { question: 'Find the simplest correct solution.' };
    const result = await ask(client, args);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.content[0].text, 'Here is the expert solution.');
    assert.deepEqual(await ask(client, args), result);
    assert.deepEqual(h.counters, { inference: 1, verify: mode === 'token' ? 0 : 1, settle: mode === 'token' ? 0 : 1 });
  });
});

test('one-tool endpoint accepts one question; scoped token never touches payment and replays safely', async t => {
  const h = await harness(t); const client = await h.client(TOKEN);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name), ['ask_expert']);
  assert.deepEqual(tools[0].inputSchema.required, ['question']);
  const args = { question: 'Check this solution.', request_id: randomUUID() };
  const result = await ask(client, args);
  assert.equal(result.content[0].text, 'Here is the expert solution.');
  assert.equal(result.structuredContent.payment_mode, 'token');
  assert.equal(result.structuredContent.charged_usdc, '0');
  assert.equal(result.structuredContent.model, PRIMARY);
  assert.equal((await ask(client, args)).structuredContent.replayed, true);
  assert.deepEqual(h.counters, { inference: 1, verify: 0, settle: 0 });
  assert.equal(h.core.db.prepare('SELECT count(*) AS n FROM postpriced_invoices').get().n, 0);
  await assert.rejects(h.client('wrong-token'), /Invalid access token/);
  assert.equal((await ask(client, { question: 'x', token: TOKEN })).isError, true);
  assert.equal((await ask(client, { question: ' ', request_id: randomUUID() })).isError, true);
  assert.equal((await ask(client, { ...args, question: 'Different question' })).isError, true);
  assert.equal(h.counters.inference, 1);
});

test('x402 expert invoice pins model across availability changes and recovers after restart without payment', async t => {
  const h = await harness(t); let client = await h.client();
  const args = { question: 'Explain this bug.', request_id: randomUUID() };
  const quote = await ask(client, args);
  assert.equal(quote.isError, true);
  assert.equal(quote.structuredContent.model, PRIMARY);
  const payment = await h.sign(quote.structuredContent);
  h.core.health.record({ model: PRIMARY, status: 'quota_subscription' });
  const paid = await ask(client, args, payment);
  assert.equal(paid.structuredContent.model, PRIMARY);
  assert.equal(paid.structuredContent.payment_mode, 'x402');
  assert.ok(Number(paid.structuredContent.charged_usdc) > 0);
  assert.equal(paid._meta['x402/payment-response'].success, true);
  await h.restart(); client = await h.client();
  const recovered = await ask(client, args);
  assert.equal(recovered.structuredContent.answer, paid.structuredContent.answer);
  assert.equal(recovered.structuredContent.charged_usdc, '0');
  assert.equal(recovered.structuredContent.replayed, true);
  assert.deepEqual(h.counters, { inference: 1, verify: 1, settle: 1 });
});

test('native wallet wrapper can repeat question-only arguments with the original payment', async t => {
  const h = await harness(t); const client = await h.client();
  const args = { question: 'Help me plan.' };
  const quote = await ask(client, args);
  assert.match(quote._meta['nuri/request-id'], /^[0-9a-f-]{36}$/);
  const paid = await ask(client, args, await h.sign(quote.structuredContent));
  assert.equal(paid.structuredContent.request_id, quote._meta['nuri/request-id']);
  assert.equal(paid.structuredContent.answer, 'Here is the expert solution.');
  assert.deepEqual(h.counters, { inference: 1, verify: 1, settle: 1 });
});

test('fresh availability selects fallback; actual unpaid failure can fall back only before invoice issuance', async t => {
  const h = await harness(t); const client = await h.client();
  h.state.failPrimary = true;
  const args = { question: 'Solve a hard problem.', request_id: randomUUID() };
  const quote = await ask(client, args);
  assert.equal(quote.structuredContent.model, BACKUP);
  assert.equal(h.counters.inference, 2);
  assert.equal(h.core.db.prepare('SELECT count(*) AS n FROM postpriced_invoices').get().n, 1);
  await ask(client, args, await h.sign(quote.structuredContent));
  assert.equal(h.counters.settle, 1);
  const other = await ask(client, { question: 'Another problem.' });
  assert.equal(other.structuredContent.model, BACKUP);
  assert.equal(h.counters.inference, 3);
});

test('unknown settlement never changes model or triggers another generation/payment', async t => {
  const h = await harness(t); const client = await h.client();
  const args = { question: 'Review the approach.', request_id: randomUUID() };
  const quote = await ask(client, args); const payment = await h.sign(quote.structuredContent);
  h.state.unknownSettlement = true;
  assert.equal((await ask(client, args, payment)).isError, true);
  h.core.health.record({ model: PRIMARY, status: 'quota_subscription' });
  assert.equal((await ask(client, args)).isError, true);
  assert.equal((await ask(client, args, payment)).isError, true);
  assert.deepEqual(h.counters, { inference: 1, verify: 1, settle: 1 });
});

test('concurrent token retries do not duplicate work and access modes cannot be switched', async t => {
  const h = await harness(t); const client = await h.client(TOKEN);
  let release; h.state.gate = new Promise(resolve => { release = resolve; });
  const args = { question: 'One question.', request_id: randomUUID() };
  const pending = ask(client, args);
  while (!h.counters.inference) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await ask(client, args)).isError, true);
  release(); await pending;
  const anonymous = await h.client();
  assert.equal((await ask(anonymous, args)).isError, true);
  assert.deepEqual(h.counters, { inference: 1, verify: 0, settle: 0 });
  h.core.health.record({ model: PRIMARY, status: 'quota_subscription' });
  h.core.health.record({ model: BACKUP, status: 'quota_cooldown' });
  const unavailable = await ask(anonymous, { question: 'New question' });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /No expert/);
  assert.equal(h.counters.inference, 1);
});

test('the default expert is the Kimi route (k3.1-pro) now that Claude is retired', async t => {
  // No expertModelIds: the built-in default must not point at a retired id. Kimi is
  // reached through the global fetch, so only that URL is stubbed here.
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ model: 'k3.1-pro', choices: [{ message: { role: 'assistant', content: 'Kimi says hi.' } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const core = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: 'http://127.0.0.1:9/v1/chat/completions', upstreamKey: 'fixture-provider-key', dbPath: ':memory:',
    modelIds: ['k3.1-pro'], kimiKey: 'kimi-fixture-key-0123456789',
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) },
  });
  t.after(() => core.db.close());
  core.health.record({ model: 'k3.1-pro', status: 'healthy' });
  const answer = await core.askExpert({ question: 'Which model answers?', tokenAccess: true });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.model, 'k3.1-pro');
  assert.deepEqual(seen, ['https://api.kimi.com/coding/v1/chat/completions']);
  // Without any configured expert the tool still exists and fails closed, not silently.
  const bare = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: 'http://127.0.0.1:9/v1/chat/completions', upstreamKey: 'fixture-provider-key', dbPath: ':memory:',
    modelIds: ['fixture-model'],
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) },
  });
  t.after(() => bare.db.close());
  const none = await bare.askExpert({ question: 'Anything?', tokenAccess: true });
  assert.equal(none.status, 503);
  assert.match(none.body.error, /No expert/);
  // An explicit list is stricter than the default: `[]` is rejected at startup, so the
  // documented empty-expert case is the default filter emptying, not an explicit list.
  await assert.rejects(() => createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: 'http://127.0.0.1:9/v1/chat/completions', upstreamKey: 'fixture-provider-key', dbPath: ':memory:',
    modelIds: ['fixture-model'], expertModelIds: [],
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) },
  }), /1–64 model ids/);
});
