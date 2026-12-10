// Credit-probe health catalog and per-model tariff tests.
//
// The probe is exactly one loopback call with max_tokens:1 against a fixture
// upstream that answers with the structured quota signals CLIProxyAPI actually
// emits. No chain, no wallet, no x402 payment path, no journal write and no
// settlement is involved anywhere in this file; the payment tables are never
// opened by the health surface at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createApp } from './server.mjs';
import {
  HEALTH_PATH, PROBE_STATUSES, NEVER_PROBED, PROBE_COST,
  classifyProbe, readProbeError, probeModel, createCreditHealthCatalog,
  bearerTokenMatches, readBearerToken, mountCreditHealth, publicAvailability,
} from './credit-health.mjs';
import {
  MODEL_TARIFFS, PRICED_TARIFF_MODELS, TARIFF_VERSION,
  usdcToAtomic, ratesForModel, tariffForModel, billUsageForModel, modelTariffMap, usesBaseTariff,
} from './tariff.mjs';
import { MAX_AUTHORIZED_ATOMIC, TARIFF, formatAtomic } from './metering.mjs';

const UPSTREAM = 'http://127.0.0.1:8317/v1/chat/completions';
const BEARER = 'internal-fixture-bearer-token';
const RESETS_AT = 1900000000;

test('public availability sanitizes metadata and anchors relative resets to the observation', () => {
  const entry = { status: 'quota_subscription', observed_at: 1900000000000, stale: false,
    resets_in_seconds: 60, plan_type: 'private-plan', detail: 'private-key', last_upstream_error: 'private-account' };
  assert.deepEqual(publicAvailability(entry), {
    status: 'quota_subscription', checked_at: entry.observed_at, stale: false, resets_at_ms: entry.observed_at + 60000,
  });
  assert.equal(publicAvailability({ ...entry, resets_at_ms: 1000 }).resets_at_ms, 1000, 'an absolute reset takes precedence, even in the past');
  assert.equal(publicAvailability({ ...entry, resets_in_seconds: 0 }).resets_at_ms, entry.observed_at);
  for (const invalid of [null, undefined, -1, Infinity, NaN, '60', 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.equal(publicAvailability({ ...entry, resets_in_seconds: invalid }).resets_at_ms, null);
  }
  for (const invalid of [null, undefined, -1, Infinity, NaN, '1900000000000', 8.64e15 + 1]) {
    const result = publicAvailability({ ...entry, observed_at: invalid, resets_at_ms: invalid });
    assert.equal(result.checked_at, null);
    assert.equal(result.resets_at_ms, null);
    assert.equal(result.stale, true);
  }
  assert.deepEqual(publicAvailability(null), { status: 'never_probed', checked_at: null, stale: true, resets_at_ms: null });
  assert.equal(publicAvailability({ ...entry, status: 'private-error' }).status, 'never_probed');
});

test('a past reset never makes a quota-limited catalog entry healthy or servable', t => {
  let now = 1900000000000;
  t.mock.method(Date, 'now', () => now);
  const catalog = createCreditHealthCatalog();
  catalog.record({ model: 'configured-model', status: 'quota_subscription', resets_in_seconds: 1 });
  now += 2000;
  assert.deepEqual(publicAvailability(catalog.get('configured-model')), {
    status: 'quota_subscription', checked_at: now - 2000, stale: false, resets_at_ms: now - 1000,
  });
  assert.deepEqual(catalog.servable(['configured-model']), []);
  now += 300000;
  assert.equal(publicAvailability(catalog.get('configured-model')).stale, true);
  assert.deepEqual(catalog.servable(['configured-model']), []);
});

test('PROBE_COST distinguishes customer payment from upstream cost', () => {
  assert.match(PROBE_COST, /No router payment/);
  assert.match(PROBE_COST, /may consume upstream quota or credits/);
  assert.match(PROBE_COST, /max_tokens:1/);
});

// (a) The exact CGI/CLIProxyAPI subscription-quota signal.
test('classifyProbe maps the usage_limit_reached 429 to an exact reset time', () => {
  const got = classifyProbe({ httpStatus: 429, payload: { error: { type: 'usage_limit_reached', plan_type: 'pro', resets_at: RESETS_AT, resets_in_seconds: 3600 } } });
  assert.equal(got.status, PROBE_STATUSES.quota_subscription);
  assert.equal(got.severity, 'warn');
  assert.equal(got.resets_at, RESETS_AT);
  assert.equal(got.resets_in_seconds, 3600);
  assert.equal(got.plan_type, 'pro');
  assert.match(got.detail, /subscription quota reached/);
});

// (a) without an epoch is still classified, but with no invented reset time.
test('a usage_limit_reached without resets_at is classified but does not invent a reset time', () => {
  const got = classifyProbe({ httpStatus: 429, payload: { error: { type: 'usage_limit_reached', resets_at: 'not-a-number' } } });
  assert.equal(got.status, PROBE_STATUSES.quota_subscription);
  assert.equal(got.resets_at, null);
  assert.equal(got.resets_in_seconds, null);
  assert.equal(got.plan_type, null);
});

// (b) The model-cooldown signal: every credential of this model is cooling down.
test('classifyProbe maps the model_cooldown 429 to a cooldown with the last upstream error', () => {
  const got = classifyProbe({ httpStatus: 429, payload: { error: { code: 'model_cooldown', last_upstream_error: 'usage_limit_reached: plan pro' } } });
  assert.equal(got.status, PROBE_STATUSES.quota_cooldown);
  assert.equal(got.severity, 'warn');
  assert.equal(got.last_upstream_error, 'usage_limit_reached: plan pro');
  const withDelay = classifyProbe({ httpStatus: 429, payload: { error: { code: 'model_cooldown', last_upstream_error: 'Individual quota reached. Resets in 2h30m15s.' } } });
  assert.equal(withDelay.resets_in_seconds, 2 * 3600 + 30 * 60 + 15);
});

test('a bare 429 without a structured quota type is quota_unknown, never healthy', () => {
  const got = classifyProbe({ httpStatus: 429, payload: { error: { message: 'Too Many Requests' } } });
  assert.equal(got.status, PROBE_STATUSES.quota_unknown);
  assert.equal(got.severity, 'warn');
});

test('the numeric code:429 capacity-exhausted shape is quota_unknown (RPM limit), never healthy', () => {
  // Live Gemini RPM limit seen through the router: {"error":{"code":429,"message":"You have exhausted your capacity on this model. Reset ..."}}
  const got = classifyProbe({ httpStatus: 429, payload: { error: { code: 429, message: 'You have exhausted your capacity on this model. Reset in 00:00:59' } } });
  assert.equal(got.status, PROBE_STATUSES.quota_unknown);
  assert.equal(got.severity, 'warn');
  assert.ok(got.detail.includes('exhausted'));
});

test('402 and 403 are hard down states and 200 is healthy', () => {
  assert.equal(classifyProbe({ httpStatus: 402, payload: { error: { message: 'insufficient credits' } } }).status, PROBE_STATUSES.payment_required);
  assert.equal(classifyProbe({ httpStatus: 403, payload: { error: { message: 'bad key' } } }).status, PROBE_STATUSES.forbidden);
  const ok = classifyProbe({ httpStatus: 200, payload: { choices: [{ message: { content: 'probe ok' } }] } });
  assert.equal(ok.status, PROBE_STATUSES.healthy);
  assert.equal(ok.severity, 'ok');
});

test('a 2xx length-capped reasoning probe with token usage is healthy', () => {
  const verdict = classifyProbe({ httpStatus: 200, payload: { choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'Got' }, finish_reason: 'length' }], usage: { completion_tokens: 1 } } });
  assert.equal(verdict.status, 'healthy');
});

test('a 2xx max_tokens-capped CLIProxyAPI probe with token usage is healthy', () => {
  // CLIProxyAPI names the same budget cap max_tokens instead of length.
  const verdict = classifyProbe({ httpStatus: 200, payload: { choices: [{ message: { role: 'assistant', content: null }, finish_reason: 'max_tokens' }], usage: { completion_tokens: 1 } } });
  assert.equal(verdict.status, 'healthy');
});

test('a 2xx body carrying an error object is never reported healthy', () => {
  assert.equal(classifyProbe({ httpStatus: 200, payload: { error: { message: 'wrapped failure' } } }).status, PROBE_STATUSES.upstream_error);
});

test('readProbeError accepts the envelope, string and flat shapes an upstream may send', () => {
  assert.deepEqual(readProbeError({ error: { type: 'usage_limit_reached' } }), { type: 'usage_limit_reached' });
  assert.deepEqual(readProbeError({ error: 'plain message' }), { message: 'plain message' });
  assert.deepEqual(readProbeError({ type: 'error', error: { code: 'model_cooldown' } }), { code: 'model_cooldown' });
  assert.deepEqual(readProbeError({ code: 'x', type: 'error', message: 'flat' }), { code: 'x', type: 'error', message: 'flat' });
  assert.equal(readProbeError({ ok: true }), null);
});

// Loopback fixture upstream answering with every quota signal the probe must read.
async function upstreamFixture() {
  const state = { status: 200, payload: null, received: [] };
  const app = express();
  app.use(express.json({ limit: '8kb' }));
  app.post('/v1/chat/completions', (req, res) => {
    state.received.push(req.body);
    if (state.status === 200) return res.json(state.payload ?? { id: 'probe', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    res.status(state.status).json(state.payload ?? { error: { message: 'fixture quota state' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { state, server, url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, close: () => new Promise(r => server.close(r)) };
}

test('probeModel sends max_tokens:1 and reads the quota signal over loopback', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const ok = await probeModel({ model: 'subs/gpt-5.5-flash', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(ok.status, PROBE_STATUSES.healthy);
  assert.equal(upstream.state.received[0].max_tokens, 1, 'the probe can never cost a generation');
  assert.equal(upstream.state.received[0].stream, false);
  assert.ok(ok.latency_ms >= 0);

  upstream.state.status = 429;
  upstream.state.payload = { error: { type: 'usage_limit_reached', plan_type: 'pro', resets_at: RESETS_AT, resets_in_seconds: 7200 } };
  const quota = await probeModel({ model: 'subs/gpt-5.5-flash', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(quota.status, PROBE_STATUSES.quota_subscription);
  assert.equal(quota.resets_at, RESETS_AT);
  assert.equal(quota.http_status, 429);

  upstream.state.payload = { error: { code: 'model_cooldown', last_upstream_error: 'usage_limit_reached' } };
  const cooldown = await probeModel({ model: 'subs/gpt-5.5-flash', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(cooldown.status, PROBE_STATUSES.quota_cooldown);

  upstream.state.status = 402;
  upstream.state.payload = null;
  assert.equal((await probeModel({ model: 'subs/gpt-5.5-flash', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' })).status, PROBE_STATUSES.payment_required);
});

test('an adaptive-thinking model is probed with output_config.effort low and a real budget, not reasoning_effort', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const ok = await probeModel({ model: 'claude-fable-5-1', upstreamUrl: upstream.url, upstreamKey: 'fixture-key', adaptiveThinking: true });
  assert.equal(ok.status, PROBE_STATUSES.healthy);
  const sent = upstream.state.received.at(-1);
  assert.deepEqual(sent.output_config, { effort: 'low' });
  assert.equal(sent.max_tokens, 16, 'adaptive thinking needs a budget that can actually produce content');
  assert.equal(sent.reasoning_effort, undefined, 'reasoning_effort is the wrong control for adaptive thinking');
  assert.equal(sent.stream, false);
});

test('an answerable model is probed with the upstream thinking switch and a real budget', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const ok = await probeModel({ model: 'mimo-v2.6-pro', upstreamUrl: upstream.url, upstreamKey: 'fixture-key', answerable: new Set(['mimo-v2.6-pro']) });
  assert.equal(ok.status, PROBE_STATUSES.healthy);
  const sent = upstream.state.received.at(-1);
  assert.deepEqual(sent.thinking, { type: 'disabled' }, 'answerable models must have thinking switched off to emit content');
  assert.ok(sent.max_tokens >= 64, 'a budget of 1 is spent entirely on thinking by this upstream');
  assert.equal(sent.reasoning_effort, undefined, 'reasoning_effort is ignored by this upstream');
  assert.equal(sent.stream, false);
});

test('an unparsable probe body is still classified and its head is kept', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const server = upstream.server;
  server.removeAllListeners('request');
  server.on('request', (_req, res) => { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('not json at all'); });
  const got = await probeModel({ model: 'subs/gpt-5.5-flash', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(got.status, PROBE_STATUSES.upstream_error);
  assert.equal(got.unparsed_body, 'not json at all');
  assert.equal(got.payload, null);
});

test('the catalog records, expires and goes stale without ever throwing', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const catalog = createCreditHealthCatalog({ ttlMs: 60_000, staleMs: 120_000, minProbeIntervalMs: 1000 });
  const observed = await catalog.probe('subs/gpt-6-astra', { upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(observed.status, PROBE_STATUSES.healthy);
  assert.equal(observed.cost, PROBE_COST);
  assert.equal(catalog.size, 1);
  const cached = await catalog.probe('subs/gpt-6-astra', { upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(cached.probe_seq, observed.probe_seq, 'within minProbeIntervalMs the upstream is not called again');
  assert.equal(cached.deduped, true);
  assert.equal(catalog.get('never-probed-model'), null);
  const listed = catalog.snapshot(['subs/gpt-6-astra', 'never-probed-model']);
  assert.equal(listed[0].stale, false);
  assert.equal(listed[0].expired, false);
  assert.equal(listed[1].status, NEVER_PROBED);
  assert.equal(listed[1].severity, 'unknown');
  const summary = catalog.summary(['subs/gpt-6-astra', 'never-probed-model']);
  assert.equal(summary.counts.ok, 1);
  assert.equal(summary.counts.unknown, 1);
  assert.deepEqual(summary.unknown, ['never-probed-model']);
  assert.deepEqual(summary.ok, ['subs/gpt-6-astra']);
});

test('a probe failure is recorded as unreachable instead of rejecting', async t => {
  const catalog = createCreditHealthCatalog();
  const got = await catalog.probe('subs/gpt-6-astra', { upstreamUrl: 'http://127.0.0.1:1/v1/chat/completions', upstreamKey: 'k', timeoutMs: 500 });
  assert.equal(got.status, PROBE_STATUSES.unreachable);
  assert.equal(got.severity, 'down');
  assert.match(got.detail, /probe failed|timed out|refused/i);
  assert.ok(got.latency_ms >= 0);
});

test('probeAll spreads a quota state across models with bounded concurrency and never rejects', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const catalog = createCreditHealthCatalog({ minProbeIntervalMs: 0, maxConcurrentProbes: 2 });
  const models = ['subs/gpt-6-astra', 'subs/gpt-5.6-luna', 'subs/gpt-6.5-think'];
  const results = await catalog.probeAll(models, { upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.deepEqual(results.map(r => r.model), models);
  assert.equal(results.every(r => r.status === PROBE_STATUSES.healthy), true);
  assert.equal(catalog.size, 3);
  assert.deepEqual(await catalog.probeAll(null, {}), []);
});

test('bearer matching is constant-time in length and rejects mismatched or absent tokens', () => {
  assert.equal(bearerTokenMatches(BEARER, BEARER), true);
  assert.equal(bearerTokenMatches('other-fixture-bearer', BEARER), false);
  assert.equal(bearerTokenMatches(BEARER.slice(0, -1), BEARER), false);
  assert.equal(bearerTokenMatches('', BEARER), false);
  assert.equal(bearerTokenMatches(undefined, BEARER), false);
  assert.equal(bearerTokenMatches(BEARER, undefined), false);
});

test('readBearerToken parses the Authorization header and nothing else', () => {
  assert.equal(readBearerToken({ get: () => `Bearer ${BEARER}` }), BEARER);
  assert.equal(readBearerToken({ get: () => `bearer ${BEARER}` }), BEARER);
  assert.equal(readBearerToken({ get: () => BEARER }), null);
  assert.equal(readBearerToken({ get: () => 'Basic xyz' }), null);
  assert.equal(readBearerToken({ get: () => undefined }), null);
});

test('mountCreditHealth validates its inputs', async () => {
  const catalog = createCreditHealthCatalog();
  assert.throws(() => mountCreditHealth({}, { catalog, modelIds: ['a'], internalBearer: BEARER }), /express app/);
  assert.throws(() => mountCreditHealth(express(), { catalog: {}, modelIds: ['a'], internalBearer: BEARER }), /credit health catalog/);
  assert.throws(() => mountCreditHealth(express(), { catalog, modelIds: [], internalBearer: BEARER }), /priced model ids/);
  assert.throws(() => mountCreditHealth(express(), { catalog, modelIds: ['a'], internalBearer: 'short' }), /Internal bearer/);
  assert.throws(() => mountCreditHealth(express(), { catalog, modelIds: ['a'] }), /Internal bearer/);
});

test('the catalog constructor rejects an inconsistent TTL configuration', () => {
  assert.throws(() => createCreditHealthCatalog({ ttlMs: 10 }), /at least 1000ms/);
  assert.throws(() => createCreditHealthCatalog({ ttlMs: 60_000, staleMs: 1000 }), /at least ttlMs/);
  assert.throws(() => createCreditHealthCatalog({ maxConcurrentProbes: 0 }), /at least 1/);
  assert.throws(() => createCreditHealthCatalog({ minProbeIntervalMs: -1 }), /non-negative/);
});

// ---------------------------------------------------------------------------
// Integration: the real express app, the real internal endpoint, no payment path.
// ---------------------------------------------------------------------------

// null disables the internal surface; the default enables it with the fixture bearer.
const LOOPBACK_TARIFF_MODELS = [
  'subs/gpt-6-astra', 'subs/gpt-5.6-luna', 'subs/gpt-6.5-think', 'subs/gpt-5.5-flash',
  'glm-5.3-abliterated', 'glm-5.3-flash-abliterated', 'qwen3.8-27b-abliterated',
  'deepseek-v4.1-flash-abliterated', 'kimi-k3.1-pro',
];

async function harness(t, { internalBearer = BEARER } = {}) {
  const bearer = internalBearer === null ? null : internalBearer;
  const counters = { verify: 0, settle: 0, inference: 0 };
  const state = { status: 200, payload: null };
  const seller = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
  const payer = '0x' + '11'.repeat(20);
  const upstream = express();
  upstream.use(express.json({ limit: '20kb' }));
  upstream.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    if (req.body.max_tokens === 1) {
      // The credit probe: one token, the router's own key, no payer involved.
      if (state.status === 200) return res.json(state.payload ?? { choices: [{ message: { content: 'probe ok' } }] });
      return res.status(state.status).json(state.payload ?? { error: { message: 'fixture quota state' } });
    }
    res.json({ choices: [{ message: { content: 'fixture answer' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } });
  });
  const upstreamHost = await new Promise(resolve => {
    const server = upstream.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1/chat/completions` }));
  });
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], signers: { 'eip155:*': [] } }),
    verify: async payment => { counters.verify++; return { isValid: true, payer: payment.payload.authorization.from }; },
    settle: async () => { counters.settle++; return { success: true, network: 'eip155:8453', transaction: 'fixture' }; },
  };
  const core = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453', sellerAddress: seller, endpoint: 'https://probe.invalid/v1/chat/completions',
    upstreamKey: 'fixture-upstream-key', upstreamUrl: upstreamHost.url, dbPath: ':memory:', modelIds: LOOPBACK_TARIFF_MODELS, facilitator, internalBearer: bearer,
  });
  const gate = await new Promise(resolve => {
    const server = core.app.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
  t.after(async () => { await new Promise(r => gate.server.close(r)); await new Promise(r => upstreamHost.server.close(r)); core.db.close(); });
  return { core, counters, state, url: gate.url, upstream: upstreamHost };
}

test('the internal health endpoint is absent without a configured internal bearer', async t => {
  const h = await harness(t, { internalBearer: null });
  const res = await fetch(`${h.url}${HEALTH_PATH}`, { headers: { Authorization: `Bearer ${BEARER}` } });
  assert.equal(res.status, 404, 'without an internal bearer the surface must not exist');
});

test('the internal health endpoint requires the internal bearer and never returns a payment challenge', async t => {
  const h = await harness(t);
  const unauth = await fetch(`${h.url}${HEALTH_PATH}`);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('PAYMENT-REQUIRED'), null, 'the health surface is not part of the x402 payment path');
  const wrong = await fetch(`${h.url}${HEALTH_PATH}`, { headers: { Authorization: 'Bearer wrong-bearer-token' } });
  assert.equal(wrong.status, 401);
  const ok = await fetch(`${h.url}${HEALTH_PATH}`, { headers: { Authorization: `Bearer ${BEARER}` } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.surface, 'internal-bearer');
  assert.equal(body.payment_required, false);
  assert.equal(body.upstream, `127.0.0.1:${new URL(h.upstream.url).port}/v1/chat/completions`);
  assert.deepEqual(body.models.map(m => m.model), LOOPBACK_TARIFF_MODELS);
  assert.deepEqual(body.models.map(m => m.status), LOOPBACK_TARIFF_MODELS.map(() => NEVER_PROBED));
  assert.equal(body.models.every(m => m.cost === PROBE_COST), true);
  assert.equal(body.summary.counts.unknown, LOOPBACK_TARIFF_MODELS.length);
  assert.equal(h.counters.inference, 0, 'listing health never calls the upstream');
});

test('probe=1 probes the models over loopback and reports the healthy state', async t => {
  const h = await harness(t);
  const res = await fetch(`${h.url}${HEALTH_PATH}?probe=1`, { headers: { Authorization: `Bearer ${BEARER}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.probed.map(p => p.model), LOOPBACK_TARIFF_MODELS);
  assert.deepEqual(body.probed.map(p => p.status), LOOPBACK_TARIFF_MODELS.map(() => PROBE_STATUSES.healthy));
  assert.deepEqual(body.summary.counts, { ok: LOOPBACK_TARIFF_MODELS.length, warn: 0, down: 0, unknown: 0 });
  assert.equal(body.models.every(m => m.status === PROBE_STATUSES.healthy && m.expired === false), true);
  assert.equal(h.counters.inference, LOOPBACK_TARIFF_MODELS.length, 'one max_tokens:1 probe per model');
  // The probe never journaled or settled anything; the payment tables are untouched.
  assert.equal(h.counters.verify, 0);
  assert.equal(h.counters.settle, 0);
  assert.equal(h.core.db.prepare('SELECT COUNT(*) AS n FROM postpriced_invoices').get().n, 0);
  assert.equal(h.core.db.prepare('SELECT COUNT(*) AS n FROM postpriced_nonces').get().n, 0);
});

test('probe=1 reflects the exact CGI quota signals: usage_limit_reached and model_cooldown', async t => {
  const h = await harness(t, { internalBearer: BEARER });
  h.state.status = 429;
  h.state.payload = { error: { type: 'usage_limit_reached', plan_type: 'pro', resets_at: RESETS_AT, resets_in_seconds: 3600 } };
  const res = await fetch(`${h.url}${HEALTH_PATH}?probe=1`, { headers: { Authorization: `Bearer ${BEARER}` } });
  const body = await res.json();
  assert.deepEqual(body.probed.map(p => p.status), LOOPBACK_TARIFF_MODELS.map(() => PROBE_STATUSES.quota_subscription));
  assert.deepEqual(body.summary.counts, { ok: 0, warn: LOOPBACK_TARIFF_MODELS.length, down: 0, unknown: 0 });
  const first = body.models[0];
  assert.equal(first.resets_at, RESETS_AT);
  assert.equal(first.resets_at_ms, RESETS_AT * 1000);
  assert.equal(first.resets_in_seconds, 3600);
  assert.equal(first.plan_type, 'pro');
  assert.equal(first.severity, 'warn');

  h.state.payload = { error: { code: 'model_cooldown', last_upstream_error: 'usage_limit_reached: plan pro' } };
  // The previous probe is still TTL-fresh, so a plain probe=1 would be deduped.
  const cooldown = await (await fetch(`${h.url}${HEALTH_PATH}?probe=1&force=1`, { headers: { Authorization: `Bearer ${BEARER}` } })).json();
  assert.deepEqual(cooldown.probed.map(p => p.status), LOOPBACK_TARIFF_MODELS.map(() => PROBE_STATUSES.quota_cooldown));
  assert.equal(cooldown.models[0].last_upstream_error, 'usage_limit_reached: plan pro');

  h.state.status = 402;
  // The cooldown probe above is still TTL-fresh, so the 402 must be forced through.
  const down = await (await fetch(`${h.url}${HEALTH_PATH}?probe=1&force=1`, { headers: { Authorization: `Bearer ${BEARER}` } })).json();
  assert.deepEqual(down.probed.map(p => p.status), LOOPBACK_TARIFF_MODELS.map(() => PROBE_STATUSES.payment_required));
  assert.equal(down.summary.counts.down, LOOPBACK_TARIFF_MODELS.length);
});

test('probe=1 for one model probes only that model and rejects an unknown one', async t => {
  const h = await harness(t);
  const res = await fetch(`${h.url}${HEALTH_PATH}?probe=1&model=${LOOPBACK_TARIFF_MODELS[1]}`, { headers: { Authorization: `Bearer ${BEARER}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.models.map(m => m.model), [LOOPBACK_TARIFF_MODELS[1]]);
  assert.equal(h.counters.inference, 1);
  assert.equal((await fetch(`${h.url}${HEALTH_PATH}?model=unknown-model`, { headers: { Authorization: `Bearer ${BEARER}` } })).status, 404);
  assert.equal(h.counters.inference, 1);
});

test('a probe failure surfaces as unreachable, and a paid chat still works unchanged', async t => {
  const h = await harness(t);
  const core = h.core;
  const result = await core.executePaid({ body: { model: PRICED_TARIFF_MODELS[0], messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 } });
  assert.equal(result.status, 402, 'the payment path is untouched by the health surface');
  assert.ok(result.headers['PAYMENT-REQUIRED'], 'the payment challenge is still emitted');
  const unreachable = await core.health.probe('no-such-model', { upstreamUrl: 'http://127.0.0.1:1/v1/chat/completions', upstreamKey: 'k', timeoutMs: 300 });
  assert.equal(unreachable.status, PROBE_STATUSES.unreachable);
});

// ---------------------------------------------------------------------------
// Per-model tariff map.
// ---------------------------------------------------------------------------

test('usdcToAtomic is exact and rejects anything that is not a price', () => {
  assert.equal(usdcToAtomic('1'), 1_000_000n);
  assert.equal(usdcToAtomic('0.002'), 2_000n);
  assert.equal(usdcToAtomic('0.5'), 500_000n);
  assert.equal(usdcToAtomic('12'), 12_000_000n);
  assert.throws(() => usdcToAtomic('1.1234567'), /Invalid USDC rate/);
  assert.throws(() => usdcToAtomic('abc'), /Invalid USDC rate/);
  assert.throws(() => usdcToAtomic(-1), /Invalid USDC rate/);
  assert.throws(() => usdcToAtomic(''), /Invalid USDC rate/);
});

test('ratesForModel returns the base rates for an unmapped model and the mapped rates otherwise', () => {
  const base = ratesForModel('not-a-mapped-model');
  assert.equal(base.inputAtomicPerMillion, 1_000_000n);
  assert.equal(base.outputAtomicPerMillion, 3_000_000n);
  assert.equal(base.feeAtomic, 2_000n);
  const luna = ratesForModel('subs/gpt-5.6-luna');
  assert.equal(luna.inputAtomicPerMillion, 2_000_000n);
  assert.equal(luna.outputAtomicPerMillion, 6_000_000n);
  assert.equal(luna.feeAtomic, 3_000n);
  const flash = ratesForModel('subs/gpt-5.5-flash');
  assert.equal(flash.inputAtomicPerMillion, 500_000n, 'a sub-dollar rate stays exact at per-million precision');
  assert.equal(flash.outputAtomicPerMillion, 1_500_000n);
  assert.equal(flash.feeAtomic, 1_000n);
});

test('the allmodels paid-upstream models carry exact primary-provider cost + 2% margin rates', () => {
  const glm = ratesForModel('glm-5.3-abliterated');
  assert.equal(glm.inputAtomicPerMillion, 3_228_300n, '3.165 USDC/M cost + 2% margin');
  assert.equal(glm.outputAtomicPerMillion, 5_380_500n, '5.275 USDC/M cost + 2% margin');
  assert.equal(glm.feeAtomic, 2_000n, 'the request fee stays 0.002');
  const qwen = ratesForModel('qwen3.8-27b-abliterated');
  assert.equal(qwen.inputAtomicPerMillion, 2_152_200n, '2.11 USDC/M cost + 2% margin');
  assert.equal(qwen.outputAtomicPerMillion, 8_608_800n, '8.44 USDC/M cost + 2% margin');
  assert.equal(qwen.feeAtomic, 2_000n);
  const flash = ratesForModel('glm-5.3-flash-abliterated');
  assert.equal(flash.inputAtomicPerMillion, 161_415n, '0.15825 USDC/M cost + 2% margin');
  assert.equal(flash.outputAtomicPerMillion, 538_050n, '0.5275 USDC/M cost + 2% margin');
  assert.equal(flash.feeAtomic, 1_000n);
  const deepseek = ratesForModel('deepseek-v4.1-flash-abliterated');
  assert.equal(deepseek.inputAtomicPerMillion, 322_830n, '0.3165 USDC/M cost + 2% margin');
  assert.equal(deepseek.outputAtomicPerMillion, 1_291_320n, '1.266 USDC/M cost + 2% margin');
  assert.equal(deepseek.feeAtomic, 1_000n);
  const kimi = ratesForModel('kimi-k3.1-pro');
  assert.equal(kimi.inputAtomicPerMillion, 1_614_150n, '1.5825 USDC/M cost + 2% margin');
  assert.equal(kimi.outputAtomicPerMillion, 3_228_300n, '3.165 USDC/M cost + 2% margin');
  assert.equal(kimi.feeAtomic, 2_000n);
  const minimax = ratesForModel('minimax-m4');
  assert.equal(minimax.inputAtomicPerMillion, 816_000n, '0.80 USDC/M cost + 2% margin');
  assert.equal(minimax.outputAtomicPerMillion, 3_162_000n, '3.10 USDC/M cost + 2% margin');
  assert.equal(minimax.feeAtomic, 2_000n);
  assert.equal(usesBaseTariff('glm-5.3-flash-abliterated'), false);
  assert.equal(usesBaseTariff('glm-5.3-abliterated'), false);
  assert.equal(usesBaseTariff('qwen3.8-27b-abliterated'), false);
  assert.equal(usesBaseTariff('deepseek-v4.1-flash-abliterated'), false);
  assert.equal(usesBaseTariff('kimi-k3.1-pro'), false);
  assert.equal(usesBaseTariff('minimax-m4'), false);
});

test('billUsageForModel prices with the model rates and stays inside the shared ceiling', () => {
  assert.equal(billUsageForModel('subs/gpt-6-astra', { input_tokens: 10, output_tokens: 20 }), 2_070n, 'the base-tariff model bills exactly as before');
  assert.equal(formatAtomic(billUsageForModel('subs/gpt-5.6-luna', { input_tokens: 10, output_tokens: 20 })), '0.00314', '2/M input + 6/M output + 0.003 fee = 3000 + 20 + 120 atomic');
  assert.equal(billUsageForModel('subs/gpt-5.5-flash', { input_tokens: 10, output_tokens: 20 }), 1_035n, '0.5 USDC/M input + 1.5 USDC/M output truncate to atomic, never rounding up');
  assert.equal(billUsageForModel('subs/gpt-6.5-think', { input_tokens: 1000, output_tokens: 1000 }), 22_000n, '4/M input + 12/M output + 0.006 fee = 6000 + 4000 + 12000 atomic');
  assert.equal(formatAtomic(billUsageForModel('glm-5.3-abliterated', { input_tokens: 10, output_tokens: 20 })), '0.002139');
  assert.equal(formatAtomic(billUsageForModel('glm-5.3-flash-abliterated', { input_tokens: 10, output_tokens: 20 })), '0.001011');
  assert.equal(formatAtomic(billUsageForModel('qwen3.8-27b-abliterated', { input_tokens: 10, output_tokens: 20 })), '0.002193');
  assert.equal(formatAtomic(billUsageForModel('deepseek-v4.1-flash-abliterated', { input_tokens: 10, output_tokens: 20 })), '0.001028');
  assert.equal(formatAtomic(billUsageForModel('kimi-k3.1-pro', { input_tokens: 10, output_tokens: 20 })), '0.00208');
  assert.equal(formatAtomic(billUsageForModel('minimax-m4', { input_tokens: 10, output_tokens: 20 })), '0.002071', '0.816/M + 3.162/M + 0.002 fee = 2000 + 8 + 63 atomic, truncated to atomic');
  for (const model of PRICED_TARIFF_MODELS) {
    assert.ok(billUsageForModel(model, { input_tokens: 10, output_tokens: 20 }) < BigInt(MAX_AUTHORIZED_ATOMIC), 'every model stays under the shared ceiling');
  }
});

test('tariffForModel exposes the public metadata and keeps one ceiling for all models', () => {
  for (const model of PRICED_TARIFF_MODELS) {
    const tariff = tariffForModel(model);
    assert.equal(tariff.currency, 'USDC');
    assert.equal(tariff.version, TARIFF_VERSION);
    assert.equal(tariff.max_authorized_usdc, TARIFF.max_authorized_usdc);
    assert.deepEqual(Object.keys(tariff).sort(), ['currency', 'input_per_million', 'max_authorized_usdc', 'output_per_million', 'request_fee', 'version'].sort());
  }
  assert.deepEqual(tariffForModel('subs/gpt-6-astra'), { currency: 'USDC', version: TARIFF_VERSION, input_per_million: '1', output_per_million: '3', request_fee: '0.002', max_authorized_usdc: '1' });
  assert.equal(usesBaseTariff('subs/gpt-6-astra'), true);
  assert.equal(usesBaseTariff('subs/gpt-5.6-luna'), false);
  assert.equal(usesBaseTariff('k3.1-pro'), false);
  assert.equal(usesBaseTariff('glm-5.4'), false);
  assert.equal(usesBaseTariff('glm-5.3'), false);
  assert.equal(usesBaseTariff('glm-5.3-flash'), false);
  assert.equal(usesBaseTariff('unmapped-model'), true);
});

test('modelTariffMap lists one entry per model with rates and a sample bill', () => {
  const map = modelTariffMap();
  assert.deepEqual(map.map(e => e.model), PRICED_TARIFF_MODELS);
  assert.equal(map.length, Object.keys(MODEL_TARIFFS).length);
  const luna = map.find(e => e.model === 'subs/gpt-5.6-luna');
  assert.equal(luna.ceiling_atomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(luna.ceiling_usdc, '1');
  assert.equal(luna.rates.input_atomic_per_million, '2000000');
  assert.equal(luna.rates.request_fee_atomic, '3000');
  assert.equal(luna.sample_10i_20o_usdc, '0.00314');
  assert.deepEqual(modelTariffMap(['a', 'a', 'b']).map(e => e.model), ['a', 'b'], 'the map is deduplicated');
  assert.deepEqual(modelTariffMap([]), []);
});

test('the app catalog exposes the per-model tariff map alongside the shared ceiling', async t => {
  const h = await harness(t);
  await h.core.health.probeAll(LOOPBACK_TARIFF_MODELS, { upstreamUrl: h.upstream.url, upstreamKey: 'fixture-key' });
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  assert.deepEqual(catalog.tariffs.map(e => e.model), LOOPBACK_TARIFF_MODELS);
  assert.equal(catalog.tariffs.length, LOOPBACK_TARIFF_MODELS.length);
  assert.equal(catalog.data[0].payment.pricing.version, TARIFF_VERSION);
  assert.equal(catalog.data[1].payment.pricing.input_per_million, MODEL_TARIFFS[LOOPBACK_TARIFF_MODELS[1]].input_per_million);
  assert.equal(catalog.data[0].payment.priceUSDC, MODEL_TARIFFS[LOOPBACK_TARIFF_MODELS[0]].request_fee);
  assert.equal(catalog.pricing.version, TARIFF.version, 'the deployment-wide base tariff is still published');
  assert.deepEqual(catalog.tariffs.every(e => e.ceiling_usdc === TARIFF.max_authorized_usdc), true);
  const estimate = h.core.estimateQuote(LOOPBACK_TARIFF_MODELS[1]);
  assert.equal(estimate.pricing.input_per_million, MODEL_TARIFFS[LOOPBACK_TARIFF_MODELS[1]].input_per_million);
  assert.equal(estimate.max_cost_usdc, TARIFF.max_authorized_usdc);
});

test('classifyProbe marks 200 tool-call answers healthy and rejects empty or malformed tool_calls', () => {
  const validToolCall = classifyProbe({
    httpStatus: 200,
    payload: {
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Berlin"}' } }],
        },
      }],
    },
  });
  assert.equal(validToolCall.status, PROBE_STATUSES.healthy);
  assert.equal(validToolCall.severity, 'ok');

  for (const bad of [
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [] } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name: '' } }] } }] },
  ]) {
    assert.equal(classifyProbe({ httpStatus: 200, payload: bad }).severity, 'down');
  }
});

test('a route payload override reaches the probe body, and a route without one changes nothing', async t => {
  const upstream = await upstreamFixture();
  t.after(upstream.close);
  const withOverride = await probeModel({ model: 'glm-5.3-abliterated', upstreamModel: 'glm-5.3-abliterated', upstreamUrl: upstream.url, upstreamKey: 'fixture-key', payloadOverride: { provider: { order: ['abliteration', 'experiential', 'refuseless'] } } });
  assert.equal(withOverride.status, PROBE_STATUSES.healthy);
  assert.deepEqual(upstream.state.received[0].provider, { order: ['abliteration', 'experiential', 'refuseless'] });
  assert.equal(upstream.state.received[0].max_tokens, 1, 'the override never enlarges the probe budget');
  const plain = await probeModel({ model: 'glm-5.3-abliterated', upstreamUrl: upstream.url, upstreamKey: 'fixture-key' });
  assert.equal(plain.status, PROBE_STATUSES.healthy);
  assert.equal(upstream.state.received[1].provider, undefined, 'no override means no extra field');
  // The catalog forwards the route's own override, so a direct AllModels probe selects
  // the same provider as a real call.
  const catalog = createCreditHealthCatalog({ minProbeIntervalMs: 0 });
  const viaRoute = await catalog.probe('glm-5.3-abliterated', { routeForModel: () => ({ upstreamUrl: upstream.url, upstreamKey: 'fixture-key', upstreamModel: 'glm-5.3-abliterated', payload: { provider: { order: ['audn'] } } }) });
  assert.equal(viaRoute.status, PROBE_STATUSES.healthy);
  assert.deepEqual(upstream.state.received[2].provider, { order: ['audn'] });
});
