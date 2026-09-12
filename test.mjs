import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BatchEvmScheme } from '@circle-fin/x402-batching/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { createApp, MODEL, NETWORK, AMOUNT, validateBody } from './server.mjs';

// Isolated control-flow fixtures, not real settlement or inference evidence.
const payer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const endpoint = 'https://canary.invalid/v1/chat/completions';
const body = { model: MODEL, messages: [{ role: 'user', content: 'test fixture' }], max_tokens: 8 };
const support = { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x0077777d7eba4688bdef3e311b846f25870a19b9', assets: [{ symbol: 'USDC', decimals: 6, address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' }] } }] };
async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
async function harness(t, { result = 'success', upstreamStatus = 200, dbPath = ':memory:' } = {}) {
  const counters = { settles: 0, inference: 0 };
  const mock = express();
  mock.use(express.json());
  mock.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key');
    assert.equal(req.get('PAYMENT-SIGNATURE'), undefined);
    if (upstreamStatus !== 200) return res.status(upstreamStatus).json({ error: 'unit fixture upstream failure' });
    if (req.body.stream) return res.type('text/event-stream').send('data: {"fixture":true}\n\ndata: [DONE]\n\n');
    res.json({ choices: [{ message: { content: 'unit-test-fixture' } }] });
  });
  const upstream = await listen(mock);
  const facilitator = {
    getSupported: async () => support,
    settle: async () => {
      counters.settles++;
      if (result === 'unknown') throw new Error('fixture transport failure');
      if (result === 'reject') return { success: false, errorReason: 'invalid_signature' };
      return { success: true, payer: payer.address, network: NETWORK, transaction: 'fixture-settlement-not-a-chain-tx' };
    },
  };
  const config = { sellerAddress: seller, testPayer: payer.address, endpoint, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstream.url}/v1/chat/completions`, dbPath, facilitator };
  const { app, db } = await createApp(config);
  const gate = await listen(app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => upstream.server.close(r));
    db.close();
  });
  const send = (payload = body, headers = {}) => fetch(`${gate.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  const sign = async (signer = payer) => {
    const unpaid = await send();
    const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
    const accepted = quote.accepts[0];
    const payload = await new BatchEvmScheme(signer).createPaymentPayload(2, accepted);
    return { ...payload, accepted, resource: quote.resource };
  };
  return { counters, db, send, sign, config };
}
const header = payment => ({ 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) });

test('bounded text request rejects unpriced models and unsupported expensive options', () => {
  assert.equal(validateBody(body).max_tokens, 8);
  for (const invalid of [{ ...body, model: 'gpt-image-2' }, { ...body, max_tokens: 513 }, { ...body, max_tokens: -1 }, { ...body, max_tokens: 1.5 }, { ...body, n: 20 }, { ...body, tools: [] }, { ...body, stream: 'true' }, { ...body, messages: [] }, { ...body, messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }, { ...body, messages: [{ role: 'user', content: 'x'.repeat(17000) }] }]) assert.throws(() => validateBody(invalid));
});
test('unpaid and bearer-only requests return a canonical x402-v2 challenge without inference', async t => {
  const h = await harness(t);
  for (const headers of [{}, { Authorization: 'Bearer legacy-bypass-attempt' }]) {
    const res = await h.send(body, headers);
    assert.equal(res.status, 402);
    const quote = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED'));
    assert.equal(quote.resource.url, endpoint);
    assert.equal(quote.accepts.length, 1);
    assert.equal(quote.accepts[0].amount, AMOUNT);
    assert.equal(quote.accepts[0].network, NETWORK);
  }
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('validation occurs before a payment can be submitted', async t => {
  const h = await harness(t);
  assert.equal((await h.send({ ...body, max_tokens: 513 }, header(await h.sign()))).status, 400);
  assert.equal((await h.send(body, { 'PAYMENT-SIGNATURE': 'not-json' })).status, 402);
  const payment = await h.sign();
  payment.accepted.network = 'eip155:8453';
  assert.equal((await h.send(body, header(payment))).status, 402);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('unapproved testnet payer is refused before settlement', async t => {
  const h = await harness(t);
  assert.equal((await h.send(body, header(await h.sign(privateKeyToAccount(generatePrivateKey()))))).status, 403);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('facilitator rejection never executes inference', async t => {
  const h = await harness(t, { result: 'reject' });
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_signature');
  assert.equal(h.counters.inference, 0);
});
test('accepted fixture payment forwards JSON and includes a payment receipt', async t => {
  const h = await harness(t);
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('PAYMENT-RESPONSE'));
  assert.equal((await res.json()).choices[0].message.content, 'unit-test-fixture');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('SSE fixture is streamed without dropping payment headers', async t => {
  const h = await harness(t);
  const res = await h.send({ ...body, stream: true }, header(await h.sign()));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('PAYMENT-RESPONSE'));
  assert.match(res.headers.get('Content-Type'), /^text\/event-stream/);
  assert.equal(await res.text(), 'data: {"fixture":true}\n\ndata: [DONE]\n\n');
});
test('concurrent payment replays cannot settle or execute twice', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  const results = await Promise.all([h.send(body, headers), h.send(body, headers)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  await Promise.all(results.map(r => r.text()));
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('unknown settlement outcome stays non-replayable without inference', async t => {
  const h = await harness(t, { result: 'unknown' });
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 503);
  assert.equal((await h.send(body, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 0 });
});
test('paid upstream failure retains receipt and prevents automatic retry', async t => {
  const h = await harness(t, { upstreamStatus: 503 });
  const headers = header(await h.sign());
  const res = await h.send(body, headers);
  assert.equal(res.status, 502);
  assert.ok(res.headers.get('PAYMENT-RESPONSE'));
  assert.equal((await h.send(body, headers)).status, 409);
  assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'upstream_error');
});
test('payment replay protection survives a new app instance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'x402-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = await harness(t, { dbPath: join(dir, 'payments.sqlite') });
  const headers = header(await h.sign());
  const first = await h.send(body, headers);
  assert.equal(first.status, 200);
  await first.text();
  const second = await createApp(h.config);
  const gate = await listen(second.app);
  t.after(async () => { await new Promise(r => gate.server.close(r)); second.db.close(); });
  const replay = await fetch(`${gate.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal(replay.status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
