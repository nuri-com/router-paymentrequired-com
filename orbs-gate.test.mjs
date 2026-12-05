// orbs-gate.test.mjs
//
// REAL Express routing and the REAL official Circle Gateway middleware, against a
// MOCK LOOPBACK FACILITATOR and a MOCK LOOPBACK orbd. No chain, no wallet, no
// signature, no Circle API, no funds, no real orbd. Nothing here is payment evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ORBS_DEFAULTS, ORBS_ENDPOINT, ORBS_PATH, mountOrbs, normalizeOrbsConfig, validateOrbBody } from './orbs-gate.mjs';
import { createApp } from './server.mjs';

const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
const PAYER = privateKeyToAccount(generatePrivateKey()).address;
const OWNER = 'owner-fixture-bearer-0123456789';
const TX = `0x${'ab'.repeat(32)}`;
const BODY = { task: 'Reply with exactly: ORB_OK', model: 'mimo-v2.6-flash', ttl_s: 120 };
const KINDS = [8453, 137].map(id => ({
  x402Version: 2, scheme: 'exact', network: `eip155:${id}`,
  extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: `0x${('77' + id.toString(16)).padStart(40, '0')}`, assets: [{ symbol: 'USDC', decimals: 6, address: `0x${id.toString(16).padStart(40, '0')}` }] },
}));

const listen = async app => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};
const nonceHex = () => `0x${Math.floor(Math.random() * 1e15).toString(16).padStart(64, '0')}`;
const decode = header => JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
const pay = (accepted, { nonce = nonceHex(), url = ORBS_ENDPOINT, value } = {}) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: { url, mimeType: 'application/json' }, accepted,
  payload: { signature: `0x${'cd'.repeat(65)}`, authorization: { from: PAYER, to: accepted.payTo, value: value ?? accepted.amount, validAfter: '0', validBefore: '9999999999', nonce } },
})).toString('base64');

async function harness(t, options = {}) {
  const state = { verify: [], settle: [], orbd: [], healthz: [] };
  const closers = [];
  const fac = express();
  fac.use(express.json());
  fac.get('/v1/x402/supported', (_req, res) => res.json({ kinds: KINDS, signers: { 'eip155:*': [] }, extensions: [] }));
  fac.post('/v1/x402/verify', (req, res) => { state.verify.push(req.body); res.json({ isValid: true, payer: PAYER }); });
  fac.post('/v1/x402/settle', (req, res) => { state.settle.push(req.body); options.onSettle?.(); res.json(options.settleResult ?? { success: true, transaction: TX, network: req.body.paymentRequirements.network, payer: PAYER }); });
  const facHost = await listen(fac);
  closers.push(facHost.server);

  // Mock orbd: records every call with its headers; issues one token per orb.
  const orbs = new Map();
  const orbd = express();
  orbd.use(express.json());
  const admin = req => req.get('Authorization') === `Bearer ${OWNER}`;
  // healthz is recorded apart, so the per-orb call lists below stay exact.
  orbd.get('/healthz', (req, res) => {
    state.healthz.push({ auth: req.get('Authorization'), headers: req.headers });
    if (options.healthz) return options.healthz(req, res);
    if (!admin(req)) return res.json({ ok: true });
    const queued = options.queued ?? 0;
    return res.json({ ok: true, max_concurrent: 4, counts: queued ? { queued, running: 4 } : { running: 1 } });
  });
  orbd.use((req, _res, next) => { state.orbd.push({ method: req.method, path: req.path, auth: req.get('Authorization'), headers: req.headers, body: req.body }); next(); });
  orbd.post('/v1/orbs', (req, res) => {
    if (options.orbdCreateStatus) return res.status(options.orbdCreateStatus).send('fixture orbd down');
    const id = `orb-${(orbs.size + 1).toString(16).padStart(12, '0')}`;
    const token = `tok_${'x'.repeat(20)}${orbs.size}`;
    const cap = admin(req) ? Math.min(req.body.max_calls ?? 500, 500) : 40;
    orbs.set(id, { token, status: 'queued' });
    const reply = { orb_id: id, token, status: 'queued', model: req.body.model, ttl_s: req.body.ttl_s ?? 900, max_calls: cap };
    if (options.createReply) return options.createReply(req, res, reply);
    res.json(reply);
  });
  const owns = (req, id) => admin(req) || (orbs.has(id) && req.get('Authorization') === `Bearer ${orbs.get(id).token}`);
  orbd.get('/v1/orbs', (req, res) => (admin(req) ? res.json({ orbs: [...orbs.keys()] }) : res.status(404).end()));
  orbd.get('/v1/orbs/:id', (req, res) => (owns(req, req.params.id) ? res.json({ id: req.params.id, status: orbs.get(req.params.id).status }) : res.status(404).send('404')));
  orbd.get('/v1/orbs/:id/result', (req, res) => (owns(req, req.params.id) ? res.json({ orb_id: req.params.id, output: 'ORB_OK' }) : res.status(404).send('404')));
  orbd.delete('/v1/orbs/:id', (req, res) => {
    if (options.deleteStatus) return res.status(options.deleteStatus).send('fixture kill failed');
    if (!owns(req, req.params.id)) return res.status(404).send('404');
    orbs.get(req.params.id).status = 'killed';
    res.json({ orb_id: req.params.id, status: 'killed' });
  });
  const orbdHost = await listen(orbd);
  closers.push(orbdHost.server);

  const db = new DatabaseSync(':memory:');
  const app = express();
  const contract = mountOrbs(app, { db: options.wrapDb ? options.wrapDb(db) : db, sellerAddress: SELLER, orbdUrl: orbdHost.url, ownerBearer: OWNER, config: options.config, facilitatorUrl: facHost.url });
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  const gate = await listen(app);
  closers.push(gate.server);
  t.after(async () => { for (const s of closers) await new Promise(r => s.close(r)); db.close(); });
  const call = async (method, path, { body, headers = {} } = {}) => {
    const r = await fetch(gate.url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, headers: r.headers, body: json };
  };
  const challenge = async () => decode((await call('POST', ORBS_PATH, { body: BODY })).headers.get('payment-required'));
  return { state, orbs, call, challenge, contract, db };
}

test('policy defaults: 0.05 USDC, allowlisted models, 600 s, 100 steps; config validated', () => {
  const p = normalizeOrbsConfig();
  assert.equal(p.priceUSDC, '0.05');
  assert.equal(p.amountAtomic, '50000');
  assert.deepEqual([...p.models], ORBS_DEFAULTS.models);
  assert.equal(p.maxTtlS, 600);
  assert.equal(p.maxCalls, 100);
  assert.equal(p.maxQueued, 4);
  assert.throws(() => normalizeOrbsConfig({ maxQueued: 0 }), /maxQueued/);
  assert.throws(() => normalizeOrbsConfig({ maxQueued: 1.5 }), /maxQueued/);
  assert.equal(normalizeOrbsConfig({ priceUSDC: '0.123456' }).amountAtomic, '123456');
  assert.throws(() => normalizeOrbsConfig({ maxCalls: 101 }), /maxCalls/);
  assert.throws(() => normalizeOrbsConfig({ maxTtlS: 601 }), /maxTtlS/);
  assert.throws(() => normalizeOrbsConfig({ priceUSDC: '0' }), /priceUSDC/);
  assert.throws(() => normalizeOrbsConfig({ priceUSDC: '0.0000001' }), /priceUSDC/);
  assert.throws(() => validateOrbBody({ task: 'x', files: [] }, p), /Unsupported/);
  assert.throws(() => validateOrbBody({ task: 'x', max_calls: 500 }, p), /Unsupported/);
  assert.throws(() => validateOrbBody({ task: 'x', model: 'claude-opus-5' }, p), /model/);
  assert.throws(() => validateOrbBody({ task: 'x', ttl_s: 601 }, p), /ttl_s/);
  assert.throws(() => validateOrbBody({ task: 'x'.repeat(8001) }, p), /longer/);
  assert.deepEqual(validateOrbBody({ task: ' hi ' }, p), { task: 'hi', model: ORBS_DEFAULTS.models[0], ttl_s: 600 });
});

test('the deployment JSON carries the orbs price and caps, not code', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  const p = normalizeOrbsConfig(config.orbs);
  assert.equal(p.priceUSDC, '0.05');
  assert.equal(p.maxCalls, 25);
  assert.equal(p.maxTtlS, 300);
  assert.equal(p.maxQueued, 4);
  assert.deepEqual([...p.models], ['glm-5.3-flash', 'glm-4.5-air']);
  assert.equal(config.orbs.maxQueued, 4, 'maxQueued is set explicitly in the deployment JSON');
});

test('unsigned POST /v1/orbs returns the 402 challenge and makes NO call to orbd', async t => {
  const h = await harness(t);
  for (const body of [BODY, { task: 'x', model: 'not-allowed' }, {}]) {
    const r = await h.call('POST', ORBS_PATH, { body });
    assert.equal(r.status, 402);
    const ch = decode(r.headers.get('payment-required'));
    assert.equal(ch.resource.url, ORBS_ENDPOINT, 'absolute resource URL, never the Host header');
    assert.ok(ch.accepts.length === 2 && ch.accepts.every(a => a.amount === '50000' && a.payTo === SELLER && a.scheme === 'exact'));
  }
  assert.equal(h.state.orbd.length, 0, 'no compute for unpaid calls');
  assert.equal(h.state.verify.length + h.state.settle.length, 0);
});

test('paid create: one orb with the owner bearer and paid caps, then settle, then {orb_id, token}', async t => {
  const h = await harness(t);
  const accepted = (await h.challenge()).accepts[0];
  const key = crypto.randomUUID();
  const r = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted), 'Idempotency-Key': key, 'X-Orb-Public': '0', 'X-Real-IP': '1.2.3.4' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.orb_id, /^orb-[0-9a-f]{12}$/);
  assert.ok(r.body.token);
  assert.equal(r.body.max_calls, 100);
  assert.equal(r.body.x402.charged_usdc, '0.05');
  assert.equal(r.body.x402.amount_atomic, '50000');
  assert.equal(r.body.x402.transaction, TX);
  assert.equal(r.headers.get('x-charged-usdc'), '0.05');
  assert.equal(h.state.orbd.length, 1);
  const sent = h.state.orbd[0];
  assert.equal(sent.auth, `Bearer ${OWNER}`);
  assert.deepEqual(sent.body, { ...BODY, max_calls: 100 }, 'only the validated body plus the paid cap');
  assert.equal(sent.headers['x-orb-public'], undefined, 'client headers are never forwarded');
  assert.equal(sent.headers['x-real-ip'], undefined);
  assert.equal(sent.headers['payment-signature'], undefined);
  assert.equal(h.state.verify.length, 1);
  assert.equal(h.state.settle.length, 1);
  assert.equal(h.state.verify[0].paymentRequirements.amount, '50000');
  assert.ok(!JSON.stringify(r.body).includes(OWNER), 'the owner bearer never reaches the caller');
});

test('one payment creates at most one orb: key replay is free, same authorization never settles twice', async t => {
  const h = await harness(t);
  const accepted = (await h.challenge()).accepts[1];
  const key = crypto.randomUUID();
  const sig = pay(accepted);
  const first = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': sig, 'Idempotency-Key': key } });
  assert.equal(first.status, 200);
  const replay = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'Idempotency-Key': key } });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.orb_id, first.body.orb_id);
  assert.equal(replay.body.token, first.body.token);
  assert.equal(replay.body.x402.charged_usdc, '0');
  assert.equal(replay.headers.get('x-idempotent-replay'), 'true');
  const replayPaid = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': sig, 'Idempotency-Key': key } });
  assert.equal(replayPaid.body.orb_id, first.body.orb_id);
  const sigOnly = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': sig } });
  assert.equal(sigOnly.status, 409, 'a public signature alone never releases the orb token');
  assert.equal(sigOnly.body.error, 'recovery_requires_private_key');
  const otherBody = await h.call('POST', ORBS_PATH, { body: { ...BODY, task: 'different' }, headers: { 'Idempotency-Key': key } });
  assert.equal(otherBody.status, 400);
  assert.equal(h.state.orbd.filter(c => c.method === 'POST').length, 1);
  assert.equal(h.state.settle.length, 1);
  assert.equal(h.state.verify.length, 1);
});

test('orbd failure: no settlement, no charge, and the key is not silently re-used', async t => {
  const h = await harness(t, { orbdCreateStatus: 503 });
  const accepted = (await h.challenge()).accepts[0];
  const key = crypto.randomUUID();
  const r = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted), 'Idempotency-Key': key } });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'orb_create_failed');
  assert.equal(h.state.settle.length, 0);
  const again = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted), 'Idempotency-Key': key } });
  assert.equal(again.status, 502);
  assert.equal(h.state.settle.length, 0);
});

test('a definitively rejected settlement kills the orb and returns no token', async t => {
  const h = await harness(t, { settleResult: { success: false, errorReason: 'insufficient_balance' } });
  const accepted = (await h.challenge()).accepts[0];
  const r = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted) } });
  assert.equal(r.status, 402);
  assert.equal(r.body.error, 'payment_rejected');
  assert.equal(r.body.token, undefined);
  const del = h.state.orbd.find(c => c.method === 'DELETE');
  assert.ok(del, 'the unpaid orb was killed');
  assert.equal(del.auth, `Bearer ${OWNER}`);
  assert.equal([...h.orbs.values()][0].status, 'killed');
});

test('tampered payments are refused before orbd: wrong amount, wrong resource', async t => {
  const h = await harness(t);
  const accepted = (await h.challenge()).accepts[0];
  for (const sig of [pay({ ...accepted, amount: '1' }, { value: '1' }), pay(accepted, { url: 'https://router.paymentrequired.com/v1/gateway/chat/completions' })]) {
    const r = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': sig } });
    assert.equal(r.status, 402, JSON.stringify(r.body));
  }
  assert.equal(h.state.orbd.length, 0);
  assert.equal(h.state.settle.length, 0);
  const bad = await h.call('POST', ORBS_PATH, { body: { ...BODY, max_calls: 500 }, headers: { 'PAYMENT-SIGNATURE': pay(accepted) } });
  assert.equal(bad.status, 400, 'a paying caller cannot raise the paid caps');
});

test('token routes proxy with the per-orb token only; wrong or owner token is 404', async t => {
  const h = await harness(t);
  const accepted = (await h.challenge()).accepts[0];
  const { body: orb } = await h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted) } });
  const before = h.state.orbd.length;
  const auth = { Authorization: `Bearer ${orb.token}` };
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}`, { headers: auth })).status, 200);
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}/result`, { headers: auth })).body.output, 'ORB_OK');
  const proxied = h.state.orbd.slice(before);
  assert.equal(proxied.length, 2);
  assert.ok(proxied.every(c => c.auth === `Bearer ${orb.token}`), 'the owner bearer is never used for a public token route');
  assert.ok(proxied.every(c => c.headers['x-orb-public'] === undefined), 'orbd is bearer-only; no tier header is sent');
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}`, { headers: { Authorization: 'Bearer wrong-token-xxxxxxxxxxxx' } })).status, 404);
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}`)).status, 404);
  const n = h.state.orbd.length;
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}`, { headers: { Authorization: `Bearer ${OWNER}` } })).status, 404, 'the owner bearer is not an orb token');
  assert.equal(h.state.orbd.length, n, 'and it is not even forwarded');
  const m = h.state.orbd.length;
  assert.equal((await h.call('GET', `${ORBS_PATH}/../internal/orbs`, { headers: auth })).status, 401, 'an orb token never opens the owner routes');
  assert.equal(h.state.orbd.length, m);
  assert.equal((await h.call('DELETE', `${ORBS_PATH}/${orb.orb_id}`, { headers: auth })).body.status, 'killed');
});

test('owner routes: free, admin bearer forwarded, no paid caps; anyone else 401 without reaching orbd', async t => {
  const h = await harness(t);
  for (const headers of [{}, { Authorization: 'Bearer nope-nope-nope-nope' }, { Authorization: `Bearer ${OWNER}x` }]) {
    assert.equal((await h.call('POST', '/v1/internal/orbs', { body: { task: 'x' }, headers })).status, 401);
    assert.equal((await h.call('GET', '/v1/internal/orbs', { headers })).status, 401);
  }
  assert.equal(h.state.orbd.length, 0);
  const owner = { Authorization: `Bearer ${OWNER}` };
  const files = [{ path: 'a.txt', content: 'b'.repeat(100000) }];
  const r = await h.call('POST', '/v1/internal/orbs', { body: { task: 'admin', model: 'claude-opus-5', files }, headers: owner });
  assert.equal(r.status, 200);
  assert.equal(r.body.max_calls, 500, 'admin tier keeps orbd caps');
  assert.equal(h.state.orbd[0].auth, `Bearer ${OWNER}`);
  assert.equal(h.state.orbd[0].body.model, 'claude-opus-5');
  assert.equal(h.state.verify.length + h.state.settle.length, 0, 'owner path never touches payment');
  assert.equal((await h.call('GET', `/v1/internal/orbs/${r.body.orb_id}`, { headers: owner })).status, 200);
  assert.equal((await h.call('GET', `/v1/internal/orbs/${r.body.orb_id}/result`, { headers: owner })).status, 200);
  assert.deepEqual((await h.call('GET', '/v1/internal/orbs', { headers: owner })).body.orbs, [r.body.orb_id]);
  assert.equal((await h.call('DELETE', `/v1/internal/orbs/${r.body.orb_id}`, { headers: owner })).status, 200);
});

test('mount refuses a missing bearer or a plain-http remote orbd', () => {
  const app = express();
  const db = new DatabaseSync(':memory:');
  assert.throws(() => mountOrbs(app, { db, sellerAddress: SELLER, orbdUrl: 'https://orb.invalid', ownerBearer: '' }), /INTERNAL_BEARER/);
  assert.throws(() => mountOrbs(app, { db, sellerAddress: SELLER, orbdUrl: 'http://orb.invalid', ownerBearer: OWNER }), /ORBD_URL/);
  db.close();
});

test('the deployed postpriced app mounts orbs only when configured; healthz unchanged otherwise', async t => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  const facilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }), verify: async () => { throw Error('unexpected'); }, settle: async () => { throw Error('unexpected'); } };
  const base = { paymentMode: 'exact-after-answer', network: 'eip155:8453', sellerAddress: config.sellerAddress, endpoint: config.endpoint, modelIds: config.modelIds, upstreamKey: 'unfunded-fixture-key', kimiKey: 'kimi-fixture-key-0123456789', minimaxKey: 'fixture-minimax-plan-key', abliteratedKey: 'ak_fixture-key-0123456789', dbPath: ':memory:', facilitator };
  const off = await createApp(base);
  assert.equal(off.orbs, null);
  const on = await createApp({ ...base, orbs: { orbdUrl: 'http://127.0.0.1:9', ownerBearer: OWNER, config: config.orbs } });
  assert.equal(on.orbs.policy.priceUSDC, '0.05');
  const server = on.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(r => server.close(r)); on.db.close(); off.db.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const limits = await (await fetch(origin + '/v1/orbs/limits')).json();
  assert.equal(limits.max_model_steps, 25);
  assert.equal(limits.max_ttl_s, 300);
  assert.equal((await fetch(origin + '/v1/internal/orbs')).status, 401);
  // No unsigned POST here: it would ask the real Circle facilitator. The no-compute
  // 402 path is proven above against the loopback facilitator.
});

test('deployed app: orbs off answers 404; orbs on answers an unsigned POST with a 402 and ZERO orbd calls', async t => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  const facilitator = { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }), verify: async () => { throw Error('unexpected'); }, settle: async () => { throw Error('unexpected'); } };
  const base = { paymentMode: 'exact-after-answer', network: 'eip155:8453', sellerAddress: config.sellerAddress, endpoint: config.endpoint, modelIds: config.modelIds, upstreamKey: 'unfunded-fixture-key', kimiKey: 'kimi-fixture-key-0123456789', minimaxKey: 'fixture-minimax-plan-key', abliteratedKey: 'ak_fixture-key-0123456789', dbPath: ':memory:', facilitator };
  const gatewayCalls = [];
  const fac = express();
  fac.use((req, _res, next) => { gatewayCalls.push(req.path); next(); });
  fac.get('/v1/x402/supported', (_req, res) => res.json({ kinds: KINDS, signers: { 'eip155:*': [] }, extensions: [] }));
  const facHost = await listen(fac);
  const orbdCalls = [];
  const orbd = express();
  orbd.use((req, res) => { orbdCalls.push(`${req.method} ${req.path}`); res.status(500).end(); });
  const orbdHost = await listen(orbd);
  const off = await createApp(base);
  const on = await createApp({ ...base, orbs: { orbdUrl: orbdHost.url, ownerBearer: OWNER, config: config.orbs, facilitatorUrl: facHost.url } });
  const offHost = await listen(off.app);
  const onHost = await listen(on.app);
  t.after(async () => { for (const s of [facHost, orbdHost, offHost, onHost]) await new Promise(r => s.server.close(r)); on.db.close(); off.db.close(); });
  const post = origin => fetch(origin + ORBS_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(BODY) });
  assert.equal((await post(offHost.url)).status, 404, 'orbs disabled: no route');
  assert.equal((await fetch(offHost.url + '/v1/orbs/limits')).status, 404);
  const r = await post(onHost.url);
  assert.equal(r.status, 402);
  const ch = decode(r.headers.get('payment-required'));
  assert.equal(ch.resource.url, ORBS_ENDPOINT);
  assert.ok(ch.accepts.every(a => a.amount === '50000' && a.payTo === config.sellerAddress));
  assert.deepEqual(orbdCalls, [], 'an unsigned POST never reaches orbd');
  assert.ok(!gatewayCalls.some(p => p.endsWith('/verify') || p.endsWith('/settle')), 'nothing verified or settled');
  assert.equal((await (await fetch(onHost.url + '/healthz')).json()).orbs, true);
  assert.equal((await (await fetch(offHost.url + '/healthz')).json()).orbs, undefined);
});

// ------------------------------------------------------------------ review fixes

const journal = h => h.db.prepare('SELECT state, orb, receipt FROM orb_payments').all();
const paidPost = async (h, extra = {}) => {
  const accepted = (await h.challenge()).accepts[0];
  return h.call('POST', ORBS_PATH, { body: BODY, headers: { 'PAYMENT-SIGNATURE': pay(accepted), ...extra } });
};

test('P1-2 orphan orb: a 200 with a valid orb_id but a malformed token is killed with the owner bearer, nothing settles', async t => {
  const h = await harness(t, { createReply: (_req, res, reply) => res.json({ ...reply, token: 'bad token!' }) });
  const r = await paidPost(h);
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.equal(r.body.error, 'orb_create_failed');
  assert.equal(r.body.token, undefined);
  const id = [...h.orbs.keys()][0];
  const del = h.state.orbd.find(c => c.method === 'DELETE');
  assert.ok(del, 'the orphan orb was killed');
  assert.equal(del.path, `/v1/orbs/${id}`);
  assert.equal(del.auth, `Bearer ${OWNER}`);
  assert.equal(h.orbs.get(id).status, 'killed');
  assert.equal(h.state.settle.length, 0, 'no settlement submitted');
  const [row] = journal(h);
  assert.equal(row.state, 'unpaid_error');
  assert.deepEqual(JSON.parse(row.receipt), { orbd_create: 'refused_killed', orb_id: id });
});

test('P1-2 orphan orb: a 200 with the wrong model is killed, nothing settles', async t => {
  const h = await harness(t, { createReply: (_req, res, reply) => res.json({ ...reply, model: 'claude-opus-5' }) });
  const r = await paidPost(h);
  assert.equal(r.status, 502);
  const id = [...h.orbs.keys()][0];
  const del = h.state.orbd.find(c => c.method === 'DELETE');
  assert.equal(del?.path, `/v1/orbs/${id}`);
  assert.equal(del.auth, `Bearer ${OWNER}`);
  assert.equal(h.state.settle.length, 0);
});

test('P1-2 orphan orb: a create timeout or reply loss is journaled as outcome_unknown, nothing settles', async t => {
  const h = await harness(t, { createReply: (_req, res) => res.socket.destroy() });
  const r = await paidPost(h);
  assert.equal(r.status, 502);
  assert.equal(h.state.settle.length, 0);
  const [row] = journal(h);
  assert.equal(row.state, 'unpaid_error');
  assert.equal(row.orb, null);
  assert.equal(JSON.parse(row.receipt).orbd_create, 'outcome_unknown');
});

test('P1-3 a journal read that throws after settle answers 503, never a 500, and never an unhandled rejection', async t => {
  let armed = false;
  const wrapDb = db => ({
    exec: sql => db.exec(sql),
    prepare: sql => {
      const stmt = db.prepare(sql);
      if (!sql.startsWith('SELECT * FROM orb_payments WHERE nonce=')) return stmt;
      return { get: (...a) => { if (armed) throw new Error('SECRET-db-detail'); return stmt.get(...a); }, all: (...a) => stmt.all(...a), run: (...a) => stmt.run(...a) };
    },
  });
  let rejections = 0;
  const onRejection = () => { rejections += 1; };
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  const h = await harness(t, { wrapDb, onSettle: () => { armed = true; } });
  const r = await paidPost(h);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(h.state.settle.length, 1, 'the settle happened');
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.error, 'settlement_unknown');
  assert.ok(r.body.requestId);
  assert.ok(!JSON.stringify(r.body).includes('SECRET'), 'no internal detail in the reply');
  assert.equal(rejections, 0);
});

test('P2 orbs_busy: queued >= maxQueued refuses with 503 + Retry-After 120 before any create or settle', async t => {
  const h = await harness(t, { queued: 4 });
  const r = await paidPost(h);
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.equal(r.body.error, 'orbs_busy');
  assert.equal(r.headers.get('retry-after'), '120');
  assert.equal(h.state.healthz.length, 1);
  assert.equal(h.state.healthz[0].auth, `Bearer ${OWNER}`);
  assert.equal(h.state.orbd.filter(c => c.method === 'POST').length, 0, 'zero create calls');
  assert.equal(h.state.settle.length, 0, 'zero settle');
  assert.equal(journal(h)[0].state, 'unpaid_error');
});

test('P2 orbs_busy: queued 3 of 4 proceeds to a paid orb', async t => {
  const h = await harness(t, { queued: 3 });
  const r = await paidPost(h);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(h.state.settle.length, 1);
});

test('P2 orbs_busy: healthz down or without counts fails closed with 503', async t => {
  for (const healthz of [(_req, res) => res.status(500).send('down'), (_req, res) => res.json({ ok: true }), (_req, res) => res.socket.destroy()]) {
    const h = await harness(t, { healthz });
    const r = await paidPost(h);
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.error, 'orbs_busy');
    assert.equal(r.headers.get('retry-after'), '120');
    assert.equal(h.state.orbd.length, 0);
    assert.equal(h.state.settle.length, 0);
  }
});

test('P3a the per-orb token in a ?token= query is refused (404) and never forwarded', async t => {
  const h = await harness(t);
  const { body: orb } = await paidPost(h);
  const n = h.state.orbd.length;
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}?token=${orb.token}`)).status, 404);
  assert.equal((await h.call('GET', `${ORBS_PATH}/${orb.orb_id}/result?token=${orb.token}`)).status, 404);
  assert.equal(h.state.orbd.length, n);
});

test('P3b a failed kill after a rejected settlement is journaled as payment_rejected_kill_failed', async t => {
  const h = await harness(t, { settleResult: { success: false, errorReason: 'insufficient_balance' }, deleteStatus: 500 });
  const r = await paidPost(h);
  assert.equal(r.status, 402);
  assert.equal(r.body.token, undefined);
  assert.equal(journal(h)[0].state, 'payment_rejected_kill_failed');
});

test('P3c a success receipt with a different amount is not released (settlement_unknown); matching amount is', async t => {
  const bad = await harness(t, { settleResult: { success: true, transaction: TX, payer: PAYER, amount: '1' } });
  const r = await paidPost(bad);
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'settlement_unknown');
  assert.equal(r.body.token, undefined);
  assert.equal(journal(bad)[0].state, 'settlement_unknown');
  const good = await harness(t, { settleResult: { success: true, transaction: TX, payer: PAYER, amount: '50000' } });
  assert.equal((await paidPost(good)).status, 200);
});

test('P3d no X-Orb-Public header reaches orbd on any route', async t => {
  const h = await harness(t);
  const { body: orb } = await paidPost(h);
  await h.call('GET', `${ORBS_PATH}/${orb.orb_id}`, { headers: { Authorization: `Bearer ${orb.token}` } });
  await h.call('GET', '/v1/internal/orbs', { headers: { Authorization: `Bearer ${OWNER}` } });
  assert.ok(h.state.orbd.length >= 3);
  assert.ok([...h.state.orbd, ...h.state.healthz].every(c => c.headers['x-orb-public'] === undefined));
});

test('P3e an orbd reply above 1 MB is an error, never buffered: paid create 502 without settle, token route 502', async t => {
  const big = JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 10) });
  const h = await harness(t, { createReply: (_req, res) => res.type('json').send(big) });
  const r = await paidPost(h);
  assert.equal(r.status, 502);
  assert.match(r.body.message, /exceeds 1048576 bytes/);
  assert.equal(h.state.settle.length, 0);
  const owner = await harness(t, { createReply: (_req, res) => { res.type('json'); res.write(big.slice(0, 600000)); res.end(big.slice(600000)); } });
  const o = await owner.call('POST', '/v1/internal/orbs', { body: { task: 'x' }, headers: { Authorization: `Bearer ${OWNER}` } });
  assert.equal(o.status, 502, 'a streamed (chunked) oversized reply is cut off as well');
});
