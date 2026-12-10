// Offline regressions: local HTTP fixtures only; no provider, wallet or payment calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createApp } from './server.mjs';
import { classifyProbe, createCreditHealthCatalog, probeModel } from './credit-health.mjs';
import { billUsageForModel } from './tariff.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BEARER = 'fixture-internal-health-bearer';
const PAID = 'atria-dawn-preview';
const FREE = 'fixture/model:free';
const KIMI = ['k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed'];
const KIMI_KEY = 'sk-kimi-offline-fixture';
const MINIMAX_KEY = 'fixture-minimax-plan-key';
const answer = { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('availability is fail-closed on boot, stale success, expiry and forgotten failure', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const health = createCreditHealthCatalog({ ttlMs: 1000, staleMs: 2000 });
  assert.deepEqual(health.servable([PAID]), []);
  health.record({ model: PAID, status: 'healthy' });
  assert.deepEqual(health.servable([PAID]), [PAID]);
  now = 3001;
  assert.deepEqual(health.servable([PAID]), []);
  health.record({ model: PAID, status: 'quota_unknown' });
  now = 10000;
  assert.deepEqual(health.servable([PAID]), []);
  health.forget(PAID);
  assert.deepEqual(health.servable([PAID]), []);
});

test('200 is not health evidence without a usable answer', () => {
  for (const payload of [null, {}, { choices: [] }, { choices: [{ message: { content: null, reasoning_content: 'thinking' } }] }, { choices: [{ message: { content: '  ' } }] }]) {
    assert.equal(classifyProbe({ httpStatus: 200, payload }).severity, 'down');
  }
});

test('direct and catalog probes contain header and response-body timeouts', async t => {
  const app = express();
  app.post('/headers', () => {});
  app.post('/body', (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); });
  const url = await listen(t, app);
  for (const path of ['/headers', '/body']) {
    const ctx = { upstreamUrl: url + path, upstreamKey: 'fixture', timeoutMs: 40 };
    const result = await probeModel({ model: PAID, ...ctx });
    assert.equal(result.status, 'unreachable');
    assert.equal(result.detail, 'probe timed out');
    const health = createCreditHealthCatalog();
    assert.equal((await health.probe(PAID, ctx)).status, 'unreachable');
    assert.deepEqual(health.servable([PAID]), []);
  }
});

test('late successful probe cannot overwrite a real failure recorded in flight', async t => {
  const started = deferred(), release = deferred();
  t.mock.method(globalThis, 'fetch', async () => { started.resolve(); await release.promise; return Response.json(answer); });
  const health = createCreditHealthCatalog();
  const pending = health.probe(PAID, { upstreamUrl: 'http://fixture.invalid', upstreamKey: 'fixture' });
  await started.promise;
  health.record({ model: PAID, ...classifyProbe({ httpStatus: 429, payload: { error: 'limited' } }) });
  release.resolve(); await pending;
  assert.equal(health.get(PAID).status, 'quota_unknown');
  assert.deepEqual(health.servable([PAID]), []);
});

test('capacity rejection does not cache an inflight promise forever', async t => {
  const release = deferred(); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { if (++calls === 1) await release.promise; return Response.json(answer); });
  const health = createCreditHealthCatalog({ maxConcurrentProbes: 1, minProbeIntervalMs: 0 });
  const ctx = { upstreamUrl: 'http://fixture.invalid', upstreamKey: 'fixture' };
  const pending = health.probe('one', ctx);
  assert.equal((await health.probe('two', ctx)).status, 'never_probed');
  release.resolve(); await pending;
  assert.equal((await health.probe('two', ctx)).status, 'healthy');
  assert.equal(calls, 2);
});

async function harness(t, options = {}) {
  const app = express(); app.use(express.json());
  const state = { status: 200, payload: answer, streamError: false, freeCalls: [], paidCalls: [], kimiCalls: [], minimaxCalls: [] };
  app.post('/v1/chat/completions', (req, res) => {
    state.paidCalls.push({ body: req.body, auth: req.get('Authorization') });
    if (state.streamText) return res.type('text/event-stream').send(state.streamText);
    if (state.streamError) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      setTimeout(() => res.destroy(), 20); return;
    }
    res.status(state.status).json(state.payload);
  });
  const upstream = await listen(t, app);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (String(url) === 'https://api.minimax.io/v1/chat/completions') {
      assert.equal(opts.headers.Authorization, `Bearer ${MINIMAX_KEY}`);
      assert.equal(opts.headers['PAYMENT-SIGNATURE'], undefined);
      assert.equal(opts.redirect, 'error');
      state.minimaxCalls.push(JSON.parse(opts.body));
      return Response.json(state.payload, { status: state.status });
    }
    if (String(url) === 'https://api.kimi.com/coding/v1/chat/completions') {
      assert.equal(opts.headers.Authorization, `Bearer ${KIMI_KEY}`);
      assert.equal(opts.headers['PAYMENT-SIGNATURE'], undefined);
      assert.equal(opts.redirect, 'error');
      state.kimiCalls.push(JSON.parse(opts.body));
      if (state.kimiStream) return new Response(state.kimiStream, { headers: { 'Content-Type': 'text/event-stream' } });
      return Response.json(state.payload, { status: state.status });
    }
    if (String(url) === 'https://openrouter.ai/api/v1/chat/completions') {
      state.freeCalls.push({ body: JSON.parse(opts.body), auth: opts.headers.Authorization });
      return Response.json(state.payload, { status: state.status });
    }
    return realFetch(url, opts);
  });
  const core = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: 'https://fixture.invalid/v1/chat/completions',
    upstreamUrl: upstream + '/v1/chat/completions', upstreamKey: 'fixture-cpa', dbPath: ':memory:',
    modelIds: options.modelIds ?? [PAID], kimiKey: options.kimiKey, minimaxKey: options.minimaxKey,
    thinkingConsumingModelIds: options.thinkingConsumingModelIds, expertModelIds: options.expertModelIds,
    autoTierOrder: options.autoTierOrder, fallbackOnQuota: options.fallbackOnQuota,
    internalBearer: BEARER, openrouterFreeModelIds: options.openrouterFreeModelIds ?? [FREE], openrouterKey: 'sk-or-v1-fixture',
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
      verify: () => assert.fail('no verification expected'), settle: () => assert.fail('no settlement expected') },
  });
  const url = await listen(t, core.app); t.after(() => core.db.close());
  const headers = { Authorization: `Bearer ${BEARER}`, 'Content-Type': 'application/json' };
  const catalog = async () => (await (await fetch(url + '/v1/models')).json()).data.map(m => m.id);
  const probe = async query => (await fetch(url + '/internal/health/credits?probe=1' + (query || ''), { headers })).json();
  // Strict per-model request: these tests verify passthrough and bucket
  // classification. The default (failover to the next healthy model) has its
  // own test below.
  const chat = (model, stream = false) => fetch(url + '/v1/internal/chat/completions', { method: 'POST', headers: { ...headers, 'X-No-Fallback': '1' }, body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'fixture' }] }) });
  return { core, state, url, headers, catalog, probe, chat };
}

test('Kimi Coding routes paid, token, expert, health and public tests without changing other providers', async t => {
  const h = await harness(t, { modelIds: [PAID, ...KIMI], kimiKey: KIMI_KEY, expertModelIds: ['k3.1-pro'] });
  const status = await (await fetch(h.url + '/v1/model-tests')).json();
  assert.deepEqual(status.data.map(m => m.id), [PAID, ...KIMI, FREE]);
  assert.equal(h.state.kimiCalls.length, 0, 'reading status does not perform inference');
  assert.equal((await fetch(h.url + '/v1/internal/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'k3.1-pro' }) })).status, 401);
  await h.probe();
  assert.deepEqual(await h.catalog(), [PAID, ...KIMI, FREE]);
  assert.equal(h.state.kimiCalls.length, 4);
  for (const [index, model] of KIMI.entries()) {
    const result = await h.core.executePaid({ body: { model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 64 } });
    assert.equal(result.status, 402, 'the answer remains withheld for the existing x402 flow');
    assert.ok(!JSON.stringify(result.body).includes('choices'));
    const row = h.core.db.prepare('SELECT atomic, usage FROM postpriced_invoices WHERE model=?').get(model);
    assert.equal(row.atomic, String(billUsageForModel(model, { input_tokens: 10, output_tokens: 1 })));
    assert.deepEqual(JSON.parse(row.usage), { input_tokens: 10, output_tokens: 1 });
    assert.equal(h.state.kimiCalls.at(-1).stream, false);
    assert.equal(h.state.kimiCalls.at(-1).reasoning_effort, 'low');
    const completion = await h.chat(model.toUpperCase());
    assert.equal(completion.status, 200);
    assert.equal((await completion.json()).choices[0].message.content, 'ok');
    assert.equal(h.state.kimiCalls.at(-1).model, model);
    const catalog = await (await fetch(h.url + '/v1/models')).json();
    assert.equal(catalog.data.find(m => m.id === model).context_length, [1048576, 1048576, 1048576, 262144][index]);
  }
  const expert = await h.core.askExpert({ question: 'fixture Kimi expert', tokenAccess: true });
  assert.equal(expert.status, 200);
  assert.equal(expert.body.model, 'k3.1-pro');
  assert.equal(expert.body.charged_usdc, '0');
  const mini = await fetch(h.url + '/v1/model-tests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'k3.1-pro' }) });
  assert.equal(mini.status, 200);
  assert.equal(h.state.kimiCalls.at(-1).max_tokens, 64);
  assert.equal(h.state.kimiCalls.at(-1).messages[0].content, 'Reply with exactly OK.');
  h.state.kimiStream = 'data: {"choices":[{"delta":{"reasoning_content":"private thinking"}}]}\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  const stream = await fetch(h.url + '/v1/internal/chat/completions', { method: 'POST', headers: h.headers, body: JSON.stringify({ model: 'k3.1-pro', stream: true, reasoning_effort: 'high', messages: [{ role: 'user', content: 'fixture' }] }) });
  assert.equal(await stream.text(), h.state.kimiStream, 'SSE and reasoning remain separate and unchanged');
  assert.equal(h.state.kimiCalls.at(-1).reasoning_effort, 'high', 'explicit caller controls survive');
  h.state.kimiStream = null;
  h.state.status = 429; h.state.payload = { error: { message: 'temporary quota limit' } };
  assert.equal((await h.chat('k3.1-pro')).status, 429);
  assert.ok(!(await h.catalog()).includes('k3.1-pro'));
  const waiting = (await (await fetch(h.url + '/v1/model-tests')).json()).data.find(m => m.id === 'k3.1-pro');
  assert.equal(waiting.availability.status, 'quota_unknown');
  assert.equal(waiting.availability.resets_at_ms, null, 'no invented quota reset');
  assert.equal(h.state.paidCalls.length, 1, 'only the CPA health probe used the CPA credential');
  assert.equal(h.state.freeCalls.length, 1, 'only the OpenRouter health probe used the OpenRouter credential');
});

test('the allmodels abliterated models probe, serve and hide on the shared CPA route without a GPU or Kimi key', async t => {
  const ALLMODELS = ['glm-5.3-abliterated', 'glm-5.3-flash-abliterated', 'qwen3.8-27b-abliterated'];
  const CONTEXT = { 'glm-5.3-abliterated': 1048576, 'glm-5.3-flash-abliterated': 1048576, 'qwen3.8-27b-abliterated': 262144 };
  const h = await harness(t, { modelIds: [PAID, ...ALLMODELS] });
  assert.deepEqual(await h.catalog(), [], 'fail-closed before any probe');
  await h.probe();
  assert.deepEqual(await h.catalog(), [PAID, ...ALLMODELS, FREE], 'healthy allmodels IDs become servable next to the free entry');
  assert.equal(h.state.paidCalls.filter(call => ALLMODELS.includes(call.body.model)).length, ALLMODELS.length, 'each allmodels ID was health-probed');
  for (const model of ALLMODELS) {
    const catalog = await (await fetch(h.url + '/v1/models')).json();
    const entry = catalog.data.find(m => m.id === model);
    assert.equal(entry.context_length, CONTEXT[model], 'the probe-reported context window is surfaced');
    const result = await h.core.executePaid({ body: { model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 8 } });
    assert.equal(result.status, 402, 'the answer stays withheld for the x402 flow');
    const row = h.core.db.prepare('SELECT usage FROM postpriced_invoices WHERE model=?').get(model);
    assert.deepEqual(JSON.parse(row.usage), { input_tokens: 10, output_tokens: 1 }, 'actual usage is metered per request on the CPA route');
    assert.equal(h.state.paidCalls.at(-1).body.model, model, 'the requested model is forwarded verbatim');
    assert.equal(h.state.paidCalls.at(-1).auth, 'Bearer fixture-cpa', 'the loopback CPA key is used, never a Kimi or abliteration key');
  }
  h.state.status = 429; h.state.payload = { error: { message: 'temporary quota limit' } };
  assert.equal((await h.chat('qwen3.8-27b-abliterated')).status, 429);
  assert.ok(!(await h.catalog()).includes('qwen3.8-27b-abliterated'), 'a real 429 hides only the affected model');
  assert.ok((await h.catalog()).includes('glm-5.3-abliterated'), 'the other allmodels IDs stay servable');
});

test('Kimi configuration rejects missing or malformed credentials before connecting anywhere', async () => {
  for (const kimiKey of [undefined, '', 'bad\nheader']) {
    await assert.rejects(createApp({
      paymentMode: 'exact-after-answer', network: 'eip155:8453', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
      endpoint: 'https://fixture.invalid/v1/chat/completions', upstreamUrl: 'http://127.0.0.1:8317/v1/chat/completions',
      upstreamKey: 'fixture', dbPath: ':memory:', modelIds: ['k3.1-pro'], kimiKey,
      facilitator: { getSupported: () => assert.fail('validation must happen before network access') },
    }), /KIMI_API_KEY/);
  }
});

test('foreground exact-model checks run during a background sweep and wait instead of returning unknown', async t => {
  const release = deferred();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const model = JSON.parse(opts.body).model; calls.push(model);
    if (model.startsWith('background')) await release.promise;
    return Response.json(answer);
  });
  const health = createCreditHealthCatalog({ maxConcurrentProbes: 4 });
  const ctx = { upstreamUrl: 'http://fixture.invalid', upstreamKey: 'fixture' };
  const background = health.probeAll(['background-a', 'background-b', 'background-c', 'background-d'], { ...ctx, background: true });
  const checked = await health.probeAll(['gpt-6-astra'], ctx);
  assert.equal(checked[0].status, 'healthy');
  assert.equal(health.get('gpt-6-astra').status, 'healthy');
  assert.ok(calls.includes('gpt-6-astra'));
  assert.ok(!calls.includes('background-d'), 'reserved foreground slot is not taken by the sweep');
  release.resolve(); await background;
  const one = createCreditHealthCatalog({ maxConcurrentProbes: 1 });
  const results = await one.probeAll(['first', 'second'], ctx);
  assert.deepEqual(results.map(r => r.status), ['healthy', 'healthy']);
});

test('free health uses its own route/key and catalogs filter/recover both kinds', async t => {
  const h = await harness(t);
  assert.deepEqual(await h.catalog(), []);
  const publicStatus = await (await fetch(h.url + '/v1/model-tests')).json();
  assert.deepEqual(publicStatus.data.map(model => model.id), [PAID, FREE]);
  assert.ok(publicStatus.data.every(model => model.availability.status === 'never_probed'));
  assert.equal(h.state.paidCalls.length + h.state.freeCalls.length, 0, 'status reads never probe providers');
  const probed = await h.probe();
  assert.deepEqual(probed.models.map(m => m.model), [PAID, FREE]);
  assert.deepEqual(await h.catalog(), [PAID, FREE]);
  assert.equal(h.state.freeCalls[0].auth, 'Bearer sk-or-v1-fixture');
  assert.equal(h.state.freeCalls[0].body.model, FREE);
  assert.equal(h.state.paidCalls[0].auth, 'Bearer fixture-cpa');
  assert.equal(h.state.paidCalls[0].body.model, PAID);
  h.state.status = 429; h.state.payload = { error: { message: 'temporary limit' } };
  assert.equal((await h.chat(FREE, true)).status, 429);
  assert.deepEqual(await h.catalog(), [PAID]);
  assert.equal((await h.chat(PAID)).status, 429);
  assert.deepEqual(await h.catalog(), []);
  const internal = await (await fetch(h.url + '/v1/internal/models', { headers: h.headers })).json();
  assert.deepEqual(internal.data, []);
  const waiting = await (await fetch(h.url + '/v1/model-tests')).json();
  assert.deepEqual(waiting.data.map(model => model.id), [PAID, FREE], 'unavailable models remain in the status table');
  assert.ok(waiting.data.every(model => model.availability.status === 'quota_unknown'));
  h.state.status = 200; h.state.payload = answer;
  await h.probe('&force=1');
  assert.deepEqual(await h.catalog(), [PAID, FREE]);
  assert.equal(h.core.db.prepare('SELECT count(*) n FROM postpriced_invoices').get().n, 0);
});

test('paid incomplete answers and buffered internal errors invalidate health immediately', async t => {
  const h = await harness(t); await h.probe();
  h.state.payload = { choices: [{ message: { content: null } }] };
  const result = await h.core.executePaid({ body: { model: PAID, messages: [{ role: 'user', content: 'fixture' }] } });
  assert.equal(result.status, 502);
  assert.deepEqual(await h.catalog(), [FREE]);
  await h.chat(FREE);
  assert.deepEqual(await h.catalog(), []);
});

test('upstream stream failure is handled, removes model and keeps server alive', async t => {
  const h = await harness(t); await h.probe();
  h.state.streamError = true;
  const res = await h.chat(PAID, true);
  await assert.rejects(res.text());
  assert.deepEqual(await h.catalog(), [FREE]);
  assert.equal((await fetch(h.url + '/healthz')).status, 200);
});

test('MCP model discovery permits empty availability and never leaks known-down routes', async t => {
  const h = await harness(t);
  const client = new Client({ name: 'fixture-health', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.url + '/mcp'))); t.after(() => client.close());
  assert.deepEqual((await client.callTool({ name: 'list_models' })).structuredContent.data, []);
  await h.probe();
  assert.deepEqual((await client.callTool({ name: 'list_models' })).structuredContent.data.map(m => m.id), [PAID]);
  h.core.health.record({ model: PAID, status: 'forbidden' });
  assert.deepEqual((await client.callTool({ name: 'list_models' })).structuredContent.data, []);
  const tools = await client.listTools();
  assert.ok(!JSON.stringify(tools).includes(PAID), 'no failed model enum or default in tool discovery');
  assert.equal((await client.callTool({ name: 'quote', arguments: { model: PAID } })).isError, true);
});

test('HTTP-200 SSE semantic errors and incomplete endings hide models without rewriting bytes', async t => {
  const h = await harness(t);
  for (const text of [
    'data: {"error":{"code":429,"message":"quota exhausted"}}\n\ndata: [DONE]\n\n',
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
  ]) {
    h.core.health.record({ model: PAID, status: 'healthy' });
    h.state.streamText = text;
    assert.equal(await (await h.chat(PAID, true)).text(), text);
    assert.deepEqual(await h.catalog(), []);
  }
  const text = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  h.state.streamText = text;
  assert.equal(await (await h.chat(PAID, true)).text(), text);
  assert.deepEqual(await h.catalog(), [PAID]);
});

test('probe budget: a sweep tick only re-probes due models; free tier hourly, paid every 4 min', async t => {
  let now = 10_000_000;
  t.mock.method(Date, 'now', () => now);
  const h = await harness(t);
  const { probeDue, health } = h.core;
  assert.equal(probeDue(PAID), true, 'never probed is due');
  assert.equal(probeDue(FREE), true, 'never probed free is due');
  health.record({ model: PAID, status: 'healthy' });
  health.record({ model: FREE, status: 'healthy' });
  now += 60_000;
  assert.equal(probeDue(PAID), false, 'healthy paid is not re-probed every minute');
  assert.equal(probeDue(FREE), false);
  now += 3 * 60_000;
  assert.equal(probeDue(PAID), true, 'healthy paid is re-probed after 4 minutes');
  assert.equal(probeDue(FREE), false, 'free is not re-probed within the hour');
  assert.deepEqual(health.servable([PAID]), [PAID]);
  assert.deepEqual(health.servable([FREE]), [FREE], 'free stays servable between hourly probes');
  now += 57 * 60_000;
  assert.equal(probeDue(FREE), true, 'free is re-probed after one hour');
  health.record({ model: PAID, status: 'quota_unknown' });
  now += 5 * 60_000;
  assert.equal(probeDue(PAID), false, 'failed paid backs off to 15 minutes');
  now += 10 * 60_000;
  assert.equal(probeDue(PAID), true);
  now += 20 * 60_000;
  assert.deepEqual(health.servable([FREE]), [], 'free goes stale after 75 minutes without a fresh probe');
});

test('background probe forwards answerable shaping: thinking disabled with a real budget', async t => {
  const bodies = [];
  const app = express(); app.use(express.json());
  app.post('/v1/chat/completions', (req, res) => { bodies.push(req.body); res.json(answer); });
  const url = await listen(t, app);
  const health = createCreditHealthCatalog({ minProbeIntervalMs: 0 });
  await health.probe('claude-haiku-4-5-20251001', { upstreamUrl: url + '/v1/chat/completions', upstreamKey: 'k', answerable: new Set(['claude-haiku-4-5-20251001']) });
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
  assert.equal(bodies[0].max_tokens, 64);
  assert.equal(bodies[0].reasoning_effort, undefined);
});

test('internal chat fails over by default when the requested model is exhausted; X-No-Fallback stays strict', async t => {
  const h = await harness(t, { modelIds: [PAID, 'k3.1-pro'], kimiKey: KIMI_KEY, openrouterFreeModelIds: [] });
  await h.probe();
  // A selected model can exhaust its quota while another provider is healthy.
  const harnessFetch = globalThis.fetch;
  const tried = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (!String(url).startsWith('https://api.kimi.com/coding/')) return harnessFetch(url, opts);
    tried.push(JSON.parse(opts.body).model);
    return Response.json({ error: { code: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).' } }, { status: 429 });
  });
  const failed = await fetch(h.url + '/v1/internal/chat/completions', { method: 'POST', headers: h.headers, body: JSON.stringify({ model: 'k3.1-pro', messages: [{ role: 'user', content: 'fixture' }] }) });
  assert.equal(failed.status, 200, 'an exhausted subscription no longer ends the turn');
  assert.equal(failed.headers.get('x-router-model'), PAID, 'the answer names the model that actually served it');
  assert.equal((await failed.json()).choices[0].message.content, 'ok');
  assert.deepEqual(tried, ['k3.1-pro'], 'the requested model was tried first and its 429 recorded');
  assert.equal(h.state.paidCalls.at(-1).body.model, PAID, 'the healthy model served the turn');
  assert.ok(!h.core.health.servable(['k3.1-pro']).includes('k3.1-pro'), 'the exhausted model is marked and skipped from now on');
  const strict = await h.chat('k3.1-pro');
  assert.equal(strict.status, 429, 'X-No-Fallback keeps the strict per-model answer for diagnostics');
  assert.deepEqual(tried, ['k3.1-pro', 'k3.1-pro'], 'the strict request went to the requested model only');
});

test('/v1/internal/quota and /v1/internal/health report buckets, cooldown ISO reset_at, and preserve reasoning.effort=max', async t => {
  const h = await harness(t, { modelIds: [PAID, 'k3.1-pro', 'deepseek-v4.1-flash-abliterated'], kimiKey: KIMI_KEY, openrouterFreeModelIds: [] });
  assert.equal((await fetch(h.url + '/v1/internal/quota')).status, 401);
  await h.probe();
  // Send reasoning: { effort: 'max' } and verify it is NOT downgraded to 'high' or 'low'.
  const res = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: 'k3.1-pro', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'max' }, max_tokens: 4096 }),
  });
  assert.equal(res.status, 200);
  assert.equal(h.state.kimiCalls.at(-1).reasoning_effort, 'max', 'reasoning.effort=max is preserved without downgrade');
  // Omitting reasoning_effort on normal calls defaults to 'max' on both Kimi and CPA models.
  const defKimi = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: 'k3.1-pro', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(defKimi.status, 200);
  assert.equal(h.state.kimiCalls.at(-1).reasoning_effort, 'max', 'Kimi defaults to max thinking effort');
  const defCpa = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: PAID, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(defCpa.status, 200);
  assert.equal(h.state.paidCalls.at(-1).body.reasoning_effort, 'max', 'CPA models default to max thinking effort');

  // Simulate model_cooldown with an ISO quotaResetTimeStamp on the CPA model.
  const resetIso = '2026-11-25T12:00:00.000Z';
  h.state.status = 429;
  h.state.payload = { error: { code: 'model_cooldown', last_upstream_error: `quotaResetTimeStamp: ${resetIso}` } };
  assert.equal((await h.chat(PAID)).status, 429);

  for (const path of ['/v1/internal/quota', '/v1/internal/health']) {
    const q = await (await fetch(h.url + path, { headers: h.headers })).json();
    assert.equal(q.status, 'ok');
    assert.equal(q.buckets.kimi.status, 'ok');
    assert.equal(q.buckets.kimi.remaining_pct, 100);
    assert.equal(q.buckets.allmodels.status, 'model_cooldown');
    assert.equal(q.buckets.allmodels.reset_at, resetIso);
    assert.equal(q.buckets.allmodels.remaining_pct, 50, 'one CPA model is healthy and one is cooling down');
    const paidRow = q.models.find(m => m.id === PAID);
    assert.equal(paidRow.status, 'model_cooldown');
    assert.equal(paidRow.reset_at, resetIso);
    const kimiRow = q.models.find(m => m.id === 'k3.1-pro');
    assert.equal(kimiRow.status, 'ok');
    assert.equal(kimiRow.context_length, 1048576);
    assert.equal(kimiRow.max_completion_tokens, 65536);
  }
});

test('auto virtual tier and fallbackOnQuota downgrade to highest healthy model on cooldown or 429, and classify zai bucket', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', 'glm-5.4', 'deepseek-v4.1-flash-abliterated'],
    autoTierOrder: ['minimax-m4', 'glm-5.4', 'deepseek-v4.1-flash-abliterated'],
    fallbackOnQuota: true,
    minimaxKey: MINIMAX_KEY,
    openrouterFreeModelIds: [],
  });
  await h.probe();
  // Auto picks the first configured model when all healthy.
  const first = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-router-model'), 'minimax-m4');

  // Cool down the preferred model -> auto and an explicit request move to glm-5.4.
  h.core.health.record({ model: 'minimax-m4', status: 'quota_cooldown', severity: 'warn', detail: 'cooldown', resets_in_seconds: 3600 });
  const downgraded = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(downgraded.status, 200);
  assert.equal(downgraded.headers.get('x-router-model'), 'glm-5.4');
  assert.equal(downgraded.headers.get('x-router-fallback-from'), 'minimax-m4');

  // Quota classifies glm-5.4 under zai and reports the next active auto model.
  const q = await (await fetch(h.url + '/v1/internal/quota', { headers: h.headers })).json();
  assert.equal(q.buckets.zai.status, 'ok');
  assert.equal(q.auto.active_model, 'glm-5.4');
  assert.ok(!q.models.some(m => m.id === 'auto'), 'virtual auto is not probed as a real upstream model');

  // X-No-Fallback disables downgrade for diagnostic probes (and a 200 answer heals it back).
  const strict = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: { ...h.headers, 'X-No-Fallback': '1' },
    body: JSON.stringify({ model: 'minimax-m4', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(strict.status, 200);
  assert.equal(strict.headers.get('x-router-model'), 'minimax-m4');
});

test('quota omits active auto and auto returns 503 when every candidate is unavailable', async t => {
  const h = await harness(t, {
    modelIds: ['auto', 'minimax-m4', 'glm-5.4'],
    autoTierOrder: ['minimax-m4', 'glm-5.4'],
    minimaxKey: MINIMAX_KEY,
    openrouterFreeModelIds: [],
  });
  await h.probe();
  for (const model of ['minimax-m4', 'glm-5.4']) h.core.health.record({ model, status: 'quota_cooldown', severity: 'warn', resets_in_seconds: 3600 });
  const quota = await (await fetch(h.url + '/v1/internal/quota', { headers: h.headers })).json();
  assert.equal(quota.auto, undefined, 'no concrete model is presented as active without a servable candidate');
  const response = await fetch(h.url + '/v1/internal/chat/completions', {
    method: 'POST', headers: h.headers,
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 503);
});

test('full catalog discovery is opt-in, read-only and separate from healthy discovery', async t => {
  const h = await harness(t, {
    modelIds: ['auto', PAID, 'minimax-m4'],
    autoTierOrder: ['minimax-m4', PAID],
    minimaxKey: MINIMAX_KEY,
  });
  const full = async () => (await (await fetch(h.url + '/v1/models?all=1')).json()).data.map(model => model.id);
  assert.deepEqual(await h.catalog(), [], 'ordinary discovery stays fail-closed before health evidence');
  assert.deepEqual(await full(), ['auto', PAID, 'minimax-m4'], 'Pi can retrieve every configured ID including virtual auto');
  assert.equal(h.state.paidCalls.length, 0, 'full discovery performs no CPA inference');
  assert.equal(h.state.minimaxCalls.length, 0, 'full discovery performs no MiniMax inference');
  await h.probe();
  assert.deepEqual(await h.catalog(), ['auto', PAID, 'minimax-m4', FREE]);
  assert.deepEqual(await full(), ['auto', PAID, 'minimax-m4'], 'the full view remains configured, not a health claim');
});

test('MiniMax M4 routes paid, internal, health and public tests through the M Plan key under its upstream model ID', async t => {
  const h = await harness(t, { modelIds: [PAID, 'minimax-m4'], minimaxKey: MINIMAX_KEY, thinkingConsumingModelIds: ['minimax-m4'] });
  assert.deepEqual(await h.catalog(), [], 'fail-closed before any probe');
  assert.equal((await fetch(h.url + '/v1/internal/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'minimax-m4' }) })).status, 401);
  await h.probe();
  assert.deepEqual(await h.catalog(), [PAID, 'minimax-m4', FREE]);
  assert.equal(h.state.minimaxCalls.length, 1, 'probed once through the MiniMax route');
  assert.equal(h.state.minimaxCalls[0].model, 'MiniMax-M4');
  assert.equal(h.state.minimaxCalls[0].max_tokens, 256, 'a thinking model gets a real probe budget');
  assert.equal(h.state.minimaxCalls[0].reasoning_effort, 'low');
  const result = await h.core.executePaid({ body: { model: 'minimax-m4', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 4096 } });
  assert.equal(result.status, 402, 'the answer remains withheld for the existing x402 flow');
  assert.ok(!JSON.stringify(result.body).includes('choices'));
  const row = h.core.db.prepare('SELECT atomic, usage FROM postpriced_invoices WHERE model=?').get('minimax-m4');
  assert.equal(row.atomic, String(billUsageForModel('minimax-m4', { input_tokens: 10, output_tokens: 1 })));
  assert.deepEqual(JSON.parse(row.usage), { input_tokens: 10, output_tokens: 1 });
  assert.equal(h.state.minimaxCalls.at(-1).model, 'MiniMax-M4', 'the vendor model ID is what reaches MiniMax');
  assert.equal(h.state.minimaxCalls.at(-1).reasoning_effort, 'max', 'a normal call defaults to the deepest effort');
  const completion = await h.chat('MINIMAX-M4');
  assert.equal(completion.status, 200);
  assert.equal((await completion.json()).choices[0].message.content, 'ok');
  assert.equal(h.state.minimaxCalls.at(-1).model, 'MiniMax-M4', 'router IDs stay case-insensitive');
  const entry = (await (await fetch(h.url + '/v1/models')).json()).data.find(m => m.id === 'minimax-m4');
  assert.equal(entry.context_length, 1000000);
  const mini = await fetch(h.url + '/v1/model-tests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'minimax-m4' }) });
  assert.equal(mini.status, 200);
  assert.equal(h.state.minimaxCalls.at(-1).max_tokens, 64);
  assert.equal(h.state.minimaxCalls.at(-1).reasoning_effort, 'low', 'the mini-test budget is too small for deep thinking');
  const quota = await (await fetch(h.url + '/v1/internal/quota', { headers: h.headers })).json();
  assert.equal(quota.buckets.minimax.status, 'ok');
  assert.equal(quota.buckets.minimax.total, 1);
  assert.equal(h.state.paidCalls.length, 1, 'only the CPA health probe used the CPA credential');
});

test('MiniMax configuration rejects a missing or malformed plan key before anything is called', async () => {
  for (const minimaxKey of [undefined, '', 'bad\nheader']) {
    await assert.rejects(createApp({
      paymentMode: 'exact-after-answer', network: 'eip155:8453',
      sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E', endpoint: 'https://fixture.invalid/v1/chat/completions',
      upstreamUrl: 'http://127.0.0.1:9/v1/chat/completions', upstreamKey: 'fixture-cpa', dbPath: ':memory:',
      modelIds: ['minimax-m4'], minimaxKey, internalBearer: BEARER, openrouterKey: '***',
      facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
        verify: () => assert.fail('no verification expected'), settle: () => assert.fail('no settlement expected') },
    }), /MINIMAX_API_KEY/);
  }
});
