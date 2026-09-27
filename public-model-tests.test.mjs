import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createCreditHealthCatalog } from './credit-health.mjs';
import { mountPublicModelTests } from './public-model-tests.mjs';

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('GET lists every configured model with sanitized resets and performs no tests or writes', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const health = createCreditHealthCatalog();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  health.record({ model: 'relative', status: 'quota_subscription', resets_in_seconds: 90, plan_type: 'private-plan', detail: 'private-key' });
  health.record({ model: 'past', status: 'quota_cooldown', resets_at: Math.floor(now / 1000) - 60, last_upstream_error: 'private-account' });
  health.record({ model: 'funding', status: 'payment_required' });
  health.record({ model: 'available', status: 'healthy' });
  const models = { data: ['relative', 'past', 'funding', 'available', 'unknown'].map(id => ({ id })) };
  const displayModels = { data: [...models.data, { id: 'configured-free:free', free: true }] };
  const app = express();
  mountPublicModelTests(app, { db, models, displayModels, health, routeForModel: () => assert.fail('GET must not contact a provider') });
  const url = await listen(t, app);
  for (let i = 0; i < 2; i++) {
    const result = await fetch(url + '/v1/model-tests');
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(result.headers.get('PAYMENT-REQUIRED'), null);
    const body = await result.json();
    assert.deepEqual(body.data.map(model => model.id), displayModels.data.map(model => model.id));
    assert.doesNotMatch(JSON.stringify(body), /private|plan_type|last_upstream_error|detail/);
    assert.equal(body.data[0].availability.resets_at_ms, now + 90000);
    assert.equal(body.data[1].availability.status, 'quota_cooldown');
    assert.ok(body.data[1].availability.resets_at_ms < now);
    assert.equal(body.data[2].availability.resets_at_ms, null);
    assert.deepEqual(body.data[4].availability, { status: 'never_probed', checked_at: null, stale: true, resets_at_ms: null });
  }
  const denied = await fetch(url + '/v1/model-tests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'configured-free:free' }),
  });
  assert.equal(denied.status, 400, 'displaying extra models does not expand the public test allowlist');
  assert.equal(db.prepare('SELECT count(*) AS count FROM public_model_tests').get().count, 0);
});

test('public checks enforce fixed prompts, safe output, deduplication and a durable rolling budget', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const health = createCreditHealthCatalog();
  const models = { data: Array.from({ length: 25 }, (_, n) => ({ id: `model-${n}` })) };
  let calls = 0, status = 200, payload = { choices: [{ message: { content: 'OK' } }] }, release;
  const upstream = express(); upstream.use(express.json());
  upstream.post('/v1/chat/completions', async (req, res) => {
    calls++;
    assert.equal(req.get('Authorization'), 'Bearer private-provider-key');
    assert.deepEqual(req.body.messages, [{ role: 'user', content: 'Reply with exactly OK.' }]);
    assert.equal(req.body.max_tokens, 64);
    if (release) await release;
    res.status(status).json(payload);
  });
  const target = await listen(t, upstream);
  const mount = () => {
    const app = express();
    mountPublicModelTests(app, { db, models, health, routeForModel: () => ({ upstreamUrl: target + '/v1/chat/completions', upstreamKey: 'private-provider-key' }), adaptiveThinking: new Set(), answerable: new Set(), origin: 'https://router.paymentrequired.com' });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: 'Request rejected' }));
    return app;
  };
  let url = await listen(t, mount());
  const send = (body, headers = {}) => fetch(url + '/v1/model-tests', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await (await fetch(url + '/v1/model-tests')).json()).data.length, 25);
  assert.equal(calls, 0);
  for (const body of [{ model: 'unknown' }, { model: 'model-0', messages: [] }, [], null]) assert.equal((await send(body)).status, 400);
  assert.equal((await send({ model: 'model-0' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await send({ model: 'model-0', junk: 'x'.repeat(2000) })).status, 413);
  assert.equal(calls, 0);

  let finish;
  release = new Promise(resolve => { finish = resolve; });
  const first = send({ model: 'model-0' });
  while (!calls) await new Promise(resolve => setTimeout(resolve, 1));
  const duplicate = send({ model: 'model-0' });
  const second = send({ model: 'model-1' });
  while (calls < 2) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await send({ model: 'model-2' })).status, 429);
  finish(); release = null;
  assert.equal((await (await first).json()).answered, true);
  assert.equal((await (await duplicate).json()).cached, true);
  await second;
  assert.equal(calls, 2);
  assert.equal((await (await send({ model: 'model-0' })).json()).cached, true);
  assert.equal(calls, 2);

  payload = { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { completion_tokens: 64 } };
  const empty = await (await send({ model: 'model-2' })).json();
  assert.equal(empty.status, 'no_answer'); assert.equal(empty.answered, false);
  assert.equal(health.get('model-2'), null);
  status = 429; payload = { error: { type: 'usage_limit_reached', message: 'private-provider-key', plan_type: 'private-plan', resets_at: 9999999999 } };
  const quota = await (await send({ model: 'model-3' })).json();
  assert.equal(quota.status, 'quota_subscription');
  assert.doesNotMatch(JSON.stringify(quota), /private|resets_at/);
  assert.equal(health.get('model-3').status, 'quota_subscription');
  status = 200; payload = { choices: [{ message: { content: 'OK' } }] };
  for (let n = 4; n < 20; n++) assert.equal((await send({ model: `model-${n}` })).status, 200);
  assert.equal(calls, 20);
  url = await listen(t, mount()); // A fresh handler cannot reset the journaled budget.
  const denied = await send({ model: 'model-20' });
  assert.equal(denied.status, 429); assert.ok(Number(denied.headers.get('Retry-After')) > 0);
  assert.equal((await denied.json()).error, 'test_budget_exhausted');
  assert.equal((await (await send({ model: 'model-0' })).json()).cached, true);
  assert.equal(calls, 20);
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 3_600_001);
  assert.equal((await send({ model: 'model-20' })).status, 200);
  assert.equal(calls, 21);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name), ['public_model_tests']);
});
