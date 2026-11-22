// Real HTTP MCP and existing payment journal; all GPU/network/payment side effects are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';
import { ABL_MODEL } from './abliterated.mjs';

const OWNER = 'fixture-owner-private-token', TOKEN = 'fixture-expert-access-token';
async function harness(t) {
  const oldFetch = globalThis.fetch;
  const saved = Object.fromEntries(['ABLITERATED_CONFIG', 'ABLITERATED_VAST_KEY', 'CREDIT_PROBE_INTERVAL_MS'].map(key => [key, process.env[key]]));
  process.env.ABLITERATED_CONFIG = new URL('./abliterated.config.json', import.meta.url).pathname;
  process.env.ABLITERATED_VAST_KEY = 'fixture-vast-key'; process.env.CREDIT_PROBE_INTERVAL_MS = '0';
  let endpoints = [], groups = [];
  const state = { inference: 0, creates: 0, verify: 0, settle: 0, routeFailure: false, failSettlement: false, gate: null };
  globalThis.fetch = async (url, options = {}) => {
    const address = new URL(url);
    const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    if (address.hostname === 'console.vast.ai') {
      const path = address.pathname.replace('/api/v0', '');
      if (path === '/endptjobs/' && options.method === 'GET') return json({ results: endpoints });
      if (path === '/autojobs/' && options.method === 'GET') return json({ results: groups });
      if (path === '/endptjobs/' && options.method === 'POST') {
        state.creates++; endpoints = [{ ...JSON.parse(options.body), id: 123, api_key: 'fixture-routing-key' }];
        return json({ result: 123 });
      }
      if (path === '/autojobs/' && options.method === 'POST') { groups = [JSON.parse(options.body)]; return json({ success: true }); }
      if (path === '/endptjobs/123/' && options.method === 'DELETE') { endpoints = []; groups = []; return json({ success: true }); }
      if (path === '/instances/456/') return json({ instances: null });
      throw new Error('Unexpected fixture management call');
    }
    if (address.hostname === 'run.vast.ai') {
      if (address.pathname === '/get_endpoint_workers/') return json(endpoints.length ? [{ id: 456, status: 'model_loading' }] : []);
      if (address.pathname === '/route/') return state.routeFailure ? new Response('', { status: 503 }) : json({ url: 'https://unused-worker.invalid' });
      throw new Error('Unexpected fixture worker call');
    }
    if (address.hostname === 'openai.vast.ai') {
      state.inference++;
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'OBLITERATUS/Qwen3.8-27B-OBLITERATED');
      assert.equal(body.max_tokens, 2048); assert.equal(body.stream, false);
      if (state.gate) await state.gate;
      return json({ model: body.model, choices: [{ message: { role: 'assistant', content: 'Fixture GPU answer.' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } });
    }
    assert.equal(address.hostname, '127.0.0.1', 'External network forbidden');
    return oldFetch(url, options);
  };
  const payer = privateKeyToAccount(generatePrivateKey());
  const core = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453', dbPath: ':memory:',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: 'http://127.0.0.1:1/v1/chat/completions', upstreamKey: 'fixture-upstream', modelIds: ['fixture-model'],
    internalBearer: OWNER, expertBearer: TOKEN,
    facilitator: {
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
      verify: async payment => { state.verify++; return { isValid: true, payer: payment.payload.authorization.from }; },
      settle: async payment => { state.settle++; if (state.failSettlement) throw new Error('Fixture ambiguous settlement'); return { success: true, network: 'eip155:8453', payer: payment.payload.authorization.from, transaction: '0x' + 'a'.repeat(64) }; },
    },
  });
  const server = core.app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); core.db.close();
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  async function client(token) {
    const client = new Client({ name: 'gpu-remote-fixture', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
    return client;
  }
  async function arm() { return (await client(OWNER)).callTool({ name: 'gpu_start', arguments: { confirm_paid: true } }); }
  async function sign(required) {
    const accepted = required.accepts[0];
    return { ...await new ExactEvmScheme(payer).createPaymentPayload(2, accepted), x402Version: 2, accepted, resource: required.resource };
  }
  return { core, base, client, arm, sign, state };
}
const ask = (client, question, request_id, payment) => client.callTool({ name: 'ask_abliterated', arguments: { question, ...(request_id ? { request_id } : {}) }, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) });
async function finished(client, question, requestId) {
  for (let i = 0; i < 100; i++) {
    const result = await ask(client, question, requestId);
    if (result.structuredContent?.state !== 'running') return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Fixture did not finish');
}

test('remote discovery/status are passive; only the owner can arm or stop; invalid keys cannot fall back to paid', async t => {
  const h = await harness(t), anonymous = await h.client(), token = await h.client(TOKEN), owner = await h.client(OWNER);
  const publicNames = (await anonymous.listTools()).tools.map(tool => tool.name);
  assert(publicNames.includes('ask_abliterated')); assert(publicNames.includes('gpu_status')); assert(!publicNames.includes('gpu_start')); assert(!publicNames.includes('gpu_stop'));
  assert(!(await token.listTools()).tools.some(tool => tool.name === 'gpu_stop'));
  assert((await owner.listTools()).tools.some(tool => tool.name === 'gpu_start'));
  assert.equal((await token.callTool({ name: 'gpu_start', arguments: { confirm_paid: true } })).isError, true);
  const passive = JSON.parse((await anonymous.callTool({ name: 'gpu_status', arguments: {} })).content[0].text);
  assert.equal(passive.enabled, false); assert(!('last_failure' in passive));
  assert.equal((await ask(anonymous, 'Do not override Off.')).isError, true);
  assert.equal(h.state.creates, 0); assert.equal(h.state.inference, 0);
  await assert.rejects(h.client('invalid-key'), /Invalid access token/);
  await h.arm(); assert.equal(h.state.creates, 0, 'Arming must not rent or start the session clock');
  const models = await (await fetch(h.base + '/v1/models')).json(); assert(!models.data.some(model => model.id === ABL_MODEL));
  const direct = await fetch(h.base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: ABL_MODEL, messages: [{ role: 'user', content: 'Bypass remote admission' }] }) });
  assert.equal(direct.status, 400); assert.equal(h.state.creates, 0);
});

test('anonymous asynchronous GPU answers use the existing x402 invoice and settle once, even after Off', async t => {
  const h = await harness(t), client = await h.client(); await h.arm();
  const first = await ask(client, 'Explain the result.');
  assert.equal(first.structuredContent.state, 'running');
  const id = first.structuredContent.request_id;
  const quote = await finished(client, 'Explain the result.', id);
  assert.equal(quote.isError, true); assert.equal(quote.structuredContent.model, ABL_MODEL);
  assert(!JSON.stringify(quote).includes('Fixture GPU answer.'));
  assert.equal(h.state.inference, 1); assert.equal(h.state.settle, 0);
  const owner = await h.client(OWNER); await owner.callTool({ name: 'gpu_stop', arguments: { confirm_delete: true } });
  const payment = await h.sign(quote.structuredContent);
  const paid = await ask(client, 'Explain the result.', id, payment);
  assert.equal(paid.content[0].text, 'Fixture GPU answer.'); assert.equal(paid._meta['x402/payment-response'].success, true);
  const replay = await ask(client, 'Explain the result.', id);
  assert.equal(replay.structuredContent.charged_usdc, '0'); assert.equal(replay.structuredContent.replayed, true);
  assert.equal(h.state.inference, 1); assert.equal(h.state.creates, 1); assert.equal(h.state.verify, 1); assert.equal(h.state.settle, 1);
});

test('API-key requests are free to the caller; polling/disconnect/replay do not duplicate GPU work', async t => {
  const h = await harness(t); await h.arm(); let client = await h.client(TOKEN);
  let release; h.state.gate = new Promise(resolve => { release = resolve; });
  const first = await ask(client, 'One answer.'); const id = first.structuredContent.request_id;
  const second = await ask(client, 'Independent second question.');
  assert.equal((await ask(client, 'Exceeds concurrency limit.')).isError, true);
  assert.equal(h.core.db.prepare('SELECT count(*) AS n FROM expert_requests').get().n, 2);
  assert.equal((await ask(client, 'One answer.', id)).structuredContent.state, 'running');
  await client.close(); client = await h.client(TOKEN);
  release(); const result = await finished(client, 'One answer.', id);
  await finished(client, 'Independent second question.', second.structuredContent.request_id);
  assert.equal(result.structuredContent.charged_usdc, '0');
  assert.equal((await ask(client, 'One answer.', id)).structuredContent.replayed, true);
  assert.equal((await ask(await h.client(), 'One answer.', id)).isError, true);
  assert.equal(h.core.db.prepare('SELECT count(*) AS n FROM postpriced_invoices').get().n, 0);
  assert.equal(h.state.inference, 2); assert.equal(h.state.creates, 1); assert.equal(h.state.settle, 0); assert.equal(h.state.verify, 0);
});

test('failed starts and interrupted jobs never retry GPU work; request budget survives new clients', async t => {
  const h = await harness(t); await h.arm(); h.state.routeFailure = true;
  const client = await h.client(TOKEN);
  const first = await ask(client, 'Fail safely.'); const id = first.structuredContent.request_id;
  assert.equal((await finished(client, 'Fail safely.', id)).isError, true);
  const creates = h.state.creates;
  assert.equal((await ask(client, 'Fail safely.', id)).isError, true);
  assert.equal(h.state.creates, creates);
  h.core.db.prepare("UPDATE expert_requests SET state='running',response=NULL WHERE request_id=?").run(id);
  assert.match((await ask(await h.client(TOKEN), 'Fail safely.', id)).content[0].text, /interrupted/);
  assert.equal(h.state.creates, creates);
  await h.arm();
  for (let i = 0; i < 15; i++) h.core.db.prepare('INSERT INTO expert_requests VALUES(?,?,?,?,?,?,?,?)').run('quota-' + i, randomUUID(), 'fixture', ABL_MODEL, 'token', 'failed', '{}', Date.now());
  assert.match((await ask(client, 'Another request.')).content[0].text, /request limit/);
  assert.equal(h.state.creates, creates);
  assert.equal((await ask(client, 'Unknown poll', randomUUID())).isError, true);
  assert.equal(h.state.creates, creates);
});

test('expired or pruned invoices never regenerate GPU answers for an old request_id', async t => {
  const h = await harness(t); await h.arm(); const client = await h.client();
  for (const pruneFirst of [false, true]) {
    const first = await ask(client, 'Do not repeat expired work.'); const id = first.structuredContent.request_id;
    await finished(client, 'Do not repeat expired work.', id);
    const inference = h.state.inference;
    const lastUsed = JSON.parse(h.core.db.prepare('SELECT value FROM abliterated_state').get().value).lastUsed;
    h.core.db.prepare("UPDATE postpriced_invoices SET expires_at=0 WHERE state='quoted'").run();
    if (pruneFirst) h.core.db.prepare("DELETE FROM postpriced_invoices WHERE state='quoted'").run();
    assert.equal((await ask(client, 'Do not repeat expired work.', id)).isError, true);
    assert.equal((await ask(client, 'Do not repeat expired work.', id)).isError, true);
    assert.equal(h.state.inference, inference);
    assert.equal(JSON.parse(h.core.db.prepare('SELECT value FROM abliterated_state').get().value).lastUsed, lastUsed);
  }
});

test('ambiguous payment outcome never settles twice or restarts GPU', async t => {
  const h = await harness(t); await h.arm(); const client = await h.client();
  const first = await ask(client, 'Retain ambiguous payments.'); const id = first.structuredContent.request_id;
  const quote = await finished(client, 'Retain ambiguous payments.', id); const payment = await h.sign(quote.structuredContent);
  h.state.failSettlement = true;
  assert.equal((await ask(client, 'Retain ambiguous payments.', id, payment)).isError, true);
  assert.equal((await ask(client, 'Retain ambiguous payments.', id, payment)).isError, true);
  assert.equal(h.state.inference, 1); assert.equal(h.state.settle, 1);
});
