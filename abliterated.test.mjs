import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ABL_MODEL, createAbliterated } from './abliterated.mjs';
import { createApp } from './server.mjs';
import { once } from 'node:events';
import { Writable } from 'node:stream';

function setup() {
  const db = new DatabaseSync(':memory:');
  const config = { endpointName: 'test-abliterated', idleSeconds: 1260, workergroup: { template_hash: 'test' } };
  let clock = 1000, endpoints = [], groups = [], workers = [], failures = false;
  const calls = [];
  const api = async (path, method = 'GET', body) => {
    calls.push([path, method, body]);
    if (failures) throw new Error('provider unavailable');
    if (path === '/endptjobs/' && method === 'GET') return { results: endpoints };
    if (path === '/endptjobs/' && method === 'POST') { endpoints = [{ id: 123, api_key: 'fixture-routing-key', ...body }]; return { success: true, result: 123 }; }
    if (path === '/autojobs/' && method === 'GET') return { results: groups };
    if (path === '/autojobs/' && method === 'POST') { groups = [body]; return { success: true }; }
    if (path === '/get_endpoint_workers/') return workers;
    if (method === 'DELETE' && path === '/endptjobs/123/') { endpoints = []; groups = []; workers = []; return { success: true }; }
    if (path === '/instances/456/?owner=me') return { instances: null };
    throw new Error(`unexpected call: ${method} ${path}`);
  };
  const options = { db, config, api, now: () => clock };
  return { db, options, calls, controller: createAbliterated(options), advance: seconds => { clock += seconds * 1000; }, workers: value => { workers = value; }, failures: value => { failures = value; } };
}

test('passive status does not provision; manual off persists and blocks requests', async () => {
  const s = setup();
  assert.equal(s.controller.status().enabled, false);
  assert.equal(s.calls.length, 0);
  await s.controller.tick();
  assert.equal(s.controller.status().zero_resources_verified, true);
  let status, result;
  const res = { status(code) { status = code; return this; }, json(body) { result = body; } };
  await s.controller.complete({ body: { messages: [{}] } }, res, 'not-a-real-key');
  assert.equal(status, 409);
  assert.match(result.error.message, /off/);
  assert.equal(s.calls.filter(call => call[1] === 'POST').length, 0);
  await s.controller.start();
  await s.controller.stop();
  assert.equal(createAbliterated(s.options).status().enabled, false);
  s.db.close();
});

test('concurrent starts create one endpoint/group with zero floors and a one-worker ceiling', async () => {
  const s = setup();
  await Promise.all([s.controller.start(), s.controller.start()]);
  const creates = s.calls.filter(([path, method]) => path === '/endptjobs/' && method === 'POST');
  assert.equal(creates.length, 1);
  assert.deepEqual([creates[0][2].min_load, creates[0][2].min_cold_load, creates[0][2].cold_workers, creates[0][2].max_workers], [0, 0, 0, 1]);
  assert.equal(s.calls.filter(([path, method]) => path === '/autojobs/' && method === 'POST').length, 1);
  s.db.close();
});

test('21-minute idle cleanup deletes instead of stopping and keeps auto mode armed', async () => {
  const s = setup();
  await s.controller.start();
  s.advance(1259); await s.controller.tick();
  assert.equal(s.controller.status().endpoint_id, 123);
  s.workers([{ id: 456 }]);
  s.advance(1); await s.controller.tick();
  assert.equal(s.controller.status().state, 'armed');
  assert.equal(s.controller.status().zero_resources_verified, true);
  assert(s.calls.some(([path, method]) => path === '/endptjobs/123/' && method === 'DELETE'));
  assert(s.calls.some(([path]) => path === '/instances/456/?owner=me'));
  assert(!s.calls.some(([, method]) => method === 'PUT'));
  s.db.close();
});

test('streaming uses the verified proxy path and active requests prevent idle deletion', async () => {
  const s = setup();
  await s.controller.start();
  const originalFetch = globalThis.fetch;
  let release, reached;
  const started = new Promise(resolve => { reached = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  globalThis.fetch = async url => {
    if (url === 'https://run.vast.ai/route/') return new Response(JSON.stringify({ url: 'https://unused-worker.invalid' }));
    assert.equal(url, 'https://openai.vast.ai/test-abliterated/chat/completions');
    reached(); await hold;
    return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const chunks = [];
  const res = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
  res.status = () => res; res.set = () => res; res.flushHeaders = () => { res.headersSent = true; };
  try {
    const request = s.controller.complete({ body: { messages: [{}], stream: true } }, res, 'fixture');
    await started;
    s.advance(1000); await s.controller.tick();
    assert.equal(s.controller.status().active_requests, 1);
    assert.equal(s.controller.status().endpoint_id, 123);
    release(); await request;
    assert.equal(Buffer.concat(chunks).toString(), 'data: [DONE]\n\n');
    assert.equal(s.controller.status().active_requests, 0);
    s.advance(1259); await s.controller.tick();
    assert.equal(s.controller.status().endpoint_id, 123);
  } finally { release(); globalThis.fetch = originalFetch; s.db.close(); }
});

test('failed destruction never reports off; manual off survives restart and cleanup retries', async () => {
  const s = setup();
  await s.controller.start();
  s.failures(true);
  await assert.rejects(s.controller.stop(), /provider unavailable/);
  assert.equal(s.controller.status().enabled, false);
  assert.equal(s.controller.status().zero_resources_verified, false);
  const restarted = createAbliterated(s.options);
  assert.equal(restarted.status().state, 'cleanup_pending');
  s.failures(false);
  await restarted.tick();
  assert.equal(restarted.status().state, 'off');
  assert.equal(restarted.status().zero_resources_verified, true);
  s.db.close();
});

test('router authentication, public discovery and probes cannot start the GPU', async () => {
  const oldFetch = globalThis.fetch;
  const oldConfig = process.env.ABLITERATED_CONFIG, oldKey = process.env.ABLITERATED_VAST_KEY;
  process.env.ABLITERATED_CONFIG = new URL('./abliterated.config.json', import.meta.url).pathname;
  process.env.ABLITERATED_VAST_KEY = 'fixture-not-a-credential';
  const remoteCalls = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://console.vast.ai')) {
      remoteCalls.push([String(url), options.method]);
      assert.equal(options.method, 'GET');
      return new Response(JSON.stringify({ results: [] }));
    }
    assert(String(url).startsWith('http://127.0.0.1:'));
    return oldFetch(url, options);
  };
  let core, server;
  try {
    const bearer = 'fixture-internal-bearer-only';
    core = await createApp({ sellerAddress: '0x1111111111111111111111111111111111111111', endpoint: 'https://fixture.invalid/v1/chat/completions', upstreamKey: 'fixture', upstreamUrl: 'http://127.0.0.1:1/v1/chat/completions', dbPath: ':memory:', modelIds: ['fixture-model'], network: 'eip155:8453', paymentMode: 'exact-after-answer', internalBearer: bearer, facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) } });
    server = core.app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const body = JSON.stringify({ model: ABL_MODEL, messages: [{ role: 'user', content: 'fixture' }] });
    for (const path of ['/internal/abliterated/start', '/v1/internal/chat/completions']) {
      const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(response.status, 401);
    }
    assert.equal((await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 400);
    assert.equal((await fetch(base + '/v1/model-tests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: ABL_MODEL }) })).status, 400);
    assert.equal((await fetch(base + '/internal/health/credits?probe=1&model=' + encodeURIComponent(ABL_MODEL), { headers: { Authorization: `Bearer ${bearer}` } })).status, 404);
    const internalCatalog = async () => (await fetch(base + '/v1/internal/models', { headers: { Authorization: `Bearer ${bearer}` } })).json();
    const offCatalog = await internalCatalog();
    assert(!offCatalog.data.some(row => row.id === ABL_MODEL), 'manual Off hides the on-demand model');
    const stopped = await fetch(base + '/v1/internal/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` }, body });
    assert.equal(stopped.status, 409);
    core.gpuStart();
    const onCatalog = await internalCatalog();
    assert(onCatalog.data.some(row => row.id === ABL_MODEL && row.on_demand === true), 'manual enable advertises on-demand metadata');
    const publicCatalog = await (await fetch(base + '/v1/models')).json();
    assert(!publicCatalog.data.some(row => row.id === ABL_MODEL), 'manual enable never enters the public catalog');
    assert(remoteCalls.every(([, method]) => method === 'GET'));
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    core?.db.close(); globalThis.fetch = oldFetch;
    if (oldConfig === undefined) delete process.env.ABLITERATED_CONFIG; else process.env.ABLITERATED_CONFIG = oldConfig;
    if (oldKey === undefined) delete process.env.ABLITERATED_VAST_KEY; else process.env.ABLITERATED_VAST_KEY = oldKey;
  }
});

test('progress reads are passive, preserve the idle deadline and do not invent percentages', async () => {
  const s = setup();
  await s.controller.start();
  const observed = createAbliterated({ ...s.options, api: async (...args) => args[0] === '/instances/456/?owner=me' ? { instances: { status_msg: 'Downloading image 37.5%' } } : s.options.api(...args) });
  const lastUsed = observed.status().last_used;
  const creations = s.calls.filter(([, method]) => method === 'POST').length;
  assert.equal((await observed.progress()).progress.percent, null);
  s.workers([{ id: 456, status: 'loading' }]);
  assert.deepEqual((await observed.progress()).progress, { phase: 'loading_image', percent: 37.5, scope: 'image_download' });
  s.advance(1259);
  assert.equal((await observed.progress()).idle_remaining_seconds, 1);
  assert.equal(observed.status().last_used, lastUsed);
  assert.equal(s.calls.filter(([path, method]) => method === 'POST' && path !== '/get_endpoint_workers/').length, creations);
  s.workers([]); s.advance(1); await observed.tick();
  assert.equal(observed.status().zero_resources_verified, true);
  s.db.close();
});

test('request failure survives cleanup errors, verified Off and process restart without logging prompts', async t => {
  const s = setup();
  t.after(() => s.db.close());
  const logs = [];
  const oldKey = process.env.ABLITERATED_VAST_KEY;
  process.env.ABLITERATED_VAST_KEY = 'fixture-sensitive-vast-key';
  t.after(() => { if (oldKey === undefined) delete process.env.ABLITERATED_VAST_KEY; else process.env.ABLITERATED_VAST_KEY = oldKey; });
  t.mock.method(console, 'error', line => logs.push(JSON.parse(line)));
  await s.controller.start();
  t.mock.method(globalThis, 'fetch', async () => {
    s.failures(true); // Cleanup also fails, but must not replace the request diagnosis.
    throw new Error('Vast routing failed (503); fixture-sensitive-vast-key');
  });
  const res = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  res.status = () => res;
  res.json = body => { res.end(JSON.stringify(body)); return res; };
  await s.controller.complete({ body: { messages: [{ role: 'user', content: 'private-prompt-must-not-be-logged' }] } }, res, 'fixture');
  const failure = { at: 1000, phase: 'inference', message: 'Vast routing failed (503); [redacted]', endpoint_id: 123 };
  assert.deepEqual(s.controller.status().last_failure, failure);
  assert.equal(s.controller.status().error, 'provider unavailable');
  s.failures(false);
  await s.controller.tick();
  const restarted = createAbliterated(s.options);
  assert.equal(restarted.status().state, 'off');
  assert.equal(restarted.status().zero_resources_verified, true);
  assert.equal(restarted.status().error, null);
  assert.deepEqual(restarted.status().last_failure, failure);
  assert.deepEqual(logs.map(row => row.phase), ['inference', 'cleanup']);
  assert(logs.every(row => row.event === 'abliterated_failure'));
  assert(!JSON.stringify(logs).includes('private-prompt-must-not-be-logged'));
  assert(!JSON.stringify(logs).includes('fixture-sensitive-vast-key'));
  assert(!s.db.prepare('SELECT value FROM abliterated_state').get().value.includes('fixture-sensitive-vast-key'));
});

test('arming is passive and the rolling session budget survives restart', async () => {
  const s = setup();
  await s.controller.tick();
  await s.controller.arm();
  assert.equal(s.controller.status().state, 'armed');
  assert.equal(s.controller.status().session_deadline, null);
  assert.equal(s.calls.filter(([, method]) => method === 'POST').length, 0);
  for (let i = 0; i < 2; i++) { await s.controller.start(); await s.controller.stop(); }
  const restarted = createAbliterated(s.options);
  await assert.rejects(restarted.start(), /session limit/);
  assert.equal(s.calls.filter(([path, method]) => path === '/endptjobs/' && method === 'POST').length, 2);
  await restarted.tick();
  s.advance(86401);
  await restarted.start();
  assert.equal(restarted.status().sessions_started_last_24h, 1);
  await restarted.stop(); s.db.close();
});

test('the hard session deadline aborts active generation and requires owner re-enablement', async t => {
  const s = setup();
  t.after(() => s.db.close());
  await s.controller.start();
  const deadline = s.controller.status().session_deadline;
  let reached;
  const started = new Promise(resolve => { reached = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://run.vast.ai/route/') return new Response(JSON.stringify({ url: 'https://unused-worker.invalid' }));
    reached();
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Fixture generation aborted')), { once: true }));
  });
  const result = assert.rejects(s.controller.generate({ messages: [{ role: 'user', content: 'fixture' }] }, 'fixture'), /aborted/);
  await started;
  s.advance(2699); await s.controller.tick(); await s.controller.arm();
  assert.equal(s.controller.status().session_deadline, deadline);
  assert.equal(s.controller.status().active_requests, 1);
  s.advance(1); await s.controller.tick(); await result;
  assert.equal(s.controller.status().enabled, false);
  assert.equal(s.controller.status().zero_resources_verified, true);
  await assert.rejects(s.controller.generate({ messages: [{}] }, 'fixture'), /off/);
});

test('Stop racing startup cannot re-enable or strand an endpoint', async () => {
  const s = setup();
  const started = s.controller.start();
  const stopped = s.controller.stop();
  await assert.rejects(started, /off/);
  await stopped;
  assert.equal(s.controller.status().state, 'off');
  assert.equal(s.controller.status().enabled, false);
  s.db.close();
});
