import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BatchEvmScheme } from '@circle-fin/x402-batching/client';
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client';
import { randomUUID } from 'node:crypto';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { createApp, MODEL, NETWORK, NETWORK_POLICIES, AMOUNT, validateBody } from './server.mjs';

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
async function harness(t, { result = 'success', upstreamStatus = 200, dbPath = ':memory:', network = NETWORK, verificationResult = 'success', omitSettlementPayer = false, omitVerifiedPayer = false, upstreamBody, streamBody } = {}) {
  const counters = { settles: 0, inference: 0 };
  const policy = NETWORK_POLICIES[network];
  const mock = express();
  mock.use(express.json());
  mock.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key');
    assert.equal(req.get('PAYMENT-SIGNATURE'), undefined);
    if (upstreamStatus !== 200) return res.status(upstreamStatus).json({ error: 'unit fixture upstream failure' });
    if (req.body.stream) return res.type('text/event-stream').send(streamBody ?? 'data: {"choices":[{"delta":{"content":"unit-test-fixture"}}]}\n\ndata: [DONE]\n\n');
    if (upstreamBody !== undefined) return res.type('application/json').send(upstreamBody);
    res.json({ choices: [{ message: { content: 'unit-test-fixture' } }] });
  });
  const upstream = await listen(mock);
  const facilitator = {
    getSupported: async () => ({ kinds: [policy.gateway ? { ...support.kinds[0], network, extra: { ...support.kinds[0].extra, verifyingContract: policy.contract, assets: [{ ...support.kinds[0].extra.assets[0], address: policy.asset }] } } : { x402Version: 2, scheme: 'exact', network }] }),
    verify: async payment => {
      if (verificationResult === 'unknown') throw new Error('fixture verification failure');
      if (verificationResult === 'invalid') return { isValid: false, invalidReason: 'invalid_signature' };
      return { isValid: true, ...(omitVerifiedPayer ? {} : { payer: payment.payload.authorization.from }) };
    },
    settle: async payment => {
      counters.settles++;
      if (result === 'unknown') throw new Error('fixture transport failure');
      if (result === 'reject') return { success: false, errorReason: 'invalid_signature' };
      return { success: true, ...(omitSettlementPayer ? {} : { payer: payment.payload.authorization.from }), network, transaction: 'fixture-settlement-not-a-chain-tx' };
    },
  };
  const config = { sellerAddress: seller, testPayer: payer.address, endpoint, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstream.url}/v1/chat/completions`, dbPath, network, facilitatorUrl: policy.facilitatorUrl, facilitator };
  const { app, db, executePaid, getPaymentRequired, models, mcpEndpoint } = await createApp(config);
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
    const payload = await new (policy.gateway ? BatchEvmScheme : ExactEvmClient)(signer).createPaymentPayload(2, accepted);
    return { ...payload, accepted, resource: quote.resource };
  };
  return { counters, db, send, sign, config, url: gate.url, executePaid, getPaymentRequired, models, mcpEndpoint };
}
const header = payment => ({ 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) });

test('public Base quote uses standard direct EIP3009 without Gateway or payer signup', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const unpaid = await h.send();
  const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].amount, '1000');
  assert.equal(quote.accepts[0].asset.toLowerCase(), NETWORK_POLICIES['eip155:8453'].asset);
  assert.deepEqual(quote.accepts[0].extra, { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' });
  assert.equal(h.models.data[0].payment.gatewayDepositRequired, false);
  assert.equal(h.models.data[0].payment.restrictedPayer, false);
  assert.equal((await (await fetch(`${h.url}/healthz`)).json()).mode, 'mainnet-direct');
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('fresh non-allowlisted direct wallet can obtain a completion after verification', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const freshWallet = privateKeyToAccount(generatePrivateKey());
  assert.notEqual(freshWallet.address, h.config.testPayer);
  const res = await h.send(body, { ...header(await h.sign(freshWallet)), 'Idempotency-Key': randomUUID() });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, 'unit-test-fixture');
  assert.equal(h.db.prepare('SELECT nonce FROM payments').get().nonce.split(':')[2], freshWallet.address.toLowerCase());
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('public-chain payment proof alone cannot recover a private answer', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const signed = header(await h.sign());
  const key = randomUUID();
  assert.equal((await h.send(body, { ...signed, 'Idempotency-Key': key })).status, 200);
  for (const headers of [signed, { ...signed, 'Idempotency-Key': randomUUID() }]) {
    const res = await h.send(body, headers);
    assert.equal(res.status, 409);
    assert.equal((await res.text()).includes('unit-test-fixture'), false);
  }
  const recovered = await h.send(body, { ...signed, 'Idempotency-Key': key });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('X-Charged-USDC'), '0');
  const freshAuthRecovery = await h.send(body, { ...header(await h.sign()), 'Idempotency-Key': key });
  assert.equal(freshAuthRecovery.status, 200);
  assert.equal(freshAuthRecovery.headers.get('X-Charged-USDC'), '0');
  assert.equal(h.db.prepare('SELECT logical_key FROM payments').get().logical_key.includes(key), false);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('a direct payment without a private recovery key remains non-replayable', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 200);
  assert.equal((await h.send(body, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('direct recovery key shape and scheme tampering fail before generation or payment', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  assert.equal((await h.send(body, { ...header(await h.sign()), 'Idempotency-Key': 'guessable-label' })).status, 400);
  const payment = await h.sign();
  payment.accepted.extra.name = 'GatewayWalletBatched';
  assert.equal((await h.send(body, header(payment))).status, 402);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('settlement_pending or a failed receipt carrying a tx hash never permits resettlement', async t => {
  for (const failure of [{ success: false, errorReason: 'settlement_pending', transaction: '' }, { success: false, errorReason: 'unconfirmed', transaction: `0x${'11'.repeat(32)}` }]) {
    const h = await harness(t, { network: 'eip155:8453' });
    h.config.facilitator.settle = async () => { h.counters.settles++; return { ...failure, network: 'eip155:8453' }; };
    const headers = { ...header(await h.sign()), 'Idempotency-Key': randomUUID() };
    assert.equal((await h.send(body, headers)).status, 503);
    assert.equal((await h.send(body, headers)).status, 409);
    const row = h.db.prepare('SELECT state,receipt FROM payments').get();
    assert.equal(row.state, 'settlement_unknown');
    assert.equal(JSON.parse(row.receipt).errorReason, failure.errorReason);
    assert.deepEqual(h.counters, { settles: 1, inference: 1 });
  }
});
test('a facilitator-verified payer mismatch cannot execute or settle a direct request', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  h.config.facilitator.verify = async () => ({ isValid: true, payer: seller });
  assert.equal((await h.send(body, header(await h.sign()))).status, 402);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});


test('successful same-proof recovery returns identical content/receipt and charges zero', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  const first = await h.send(body, headers);
  const text = await first.text();
  h.config.facilitator.verify = async () => { throw new Error('A consumed nonce must not need re-verification'); };
  const recovered = await h.send(body, headers);
  assert.equal(recovered.status, 200);
  assert.equal(await recovered.text(), text);
  assert.equal(recovered.headers.get('PAYMENT-RESPONSE'), first.headers.get('PAYMENT-RESPONSE'));
  assert.equal(recovered.headers.get('X-Request-ID'), first.headers.get('X-Request-ID'));
  assert.equal(recovered.headers.get('X-Charged-USDC'), '0');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('a known nonce with a forged signature cannot recover a paid answer', async t => {
  const h = await harness(t);
  const signed = await h.sign();
  assert.equal((await h.send(body, header(signed))).status, 200);
  signed.payload.signature = `0x${'00'.repeat(65)}`;
  const attack = await h.send(body, header(signed));
  assert.equal(attack.status, 402);
  assert.equal((await attack.text()).includes('unit-test-fixture'), false);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('a payment cannot be reused for another prompt or output limit', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 200);
  assert.equal((await h.send({ ...body, max_tokens: 9 }, headers)).status, 409);
  assert.equal((await h.send({ ...body, messages: [{ role: 'user', content: 'different' }] }, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('Idempotency-Key prevents a second charge even with a fresh valid authorization', async t => {
  const h = await harness(t);
  const key = { 'Idempotency-Key': 'fixture-logical-request-1' };
  const first = await h.send(body, { ...header(await h.sign()), ...key });
  const replay = await h.send(body, { ...header(await h.sign()), ...key });
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), await first.text());
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM payments').get().n, 1);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('Idempotency-Key recovery still requires authenticated payer and unchanged input', async t => {
  const h = await harness(t);
  const key = { 'Idempotency-Key': 'fixture-logical-request-2' };
  assert.equal((await h.send(body, { ...header(await h.sign()), ...key })).status, 200);
  assert.equal((await h.send({ ...body, max_tokens: 10 }, { ...header(await h.sign()), ...key })).status, 409);
  h.config.facilitator.verify = async () => ({ isValid: false, invalidReason: 'invalid_signature' });
  const res = await h.send(body, { ...header(await h.sign()), ...key });
  assert.equal(res.status, 402);
  assert.equal((await res.text()).includes('unit-test-fixture'), false);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('concurrent distinct authorizations with one logical key cannot double-bill', async t => {
  const h = await harness(t);
  const key = { 'Idempotency-Key': 'fixture-logical-concurrent' };
  const payments = [await h.sign(), await h.sign()];
  const results = await Promise.all(payments.map(p => h.send(body, { ...header(p), ...key })));
  assert.ok(results.some(r => r.status === 200));
  assert.ok(results.every(r => [200, 409].includes(r.status)));
  await Promise.all(results.map(r => r.text()));
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('settlement sees the fully generated answer already persisted with an unknown marker', async t => {
  const h = await harness(t);
  const settle = h.config.facilitator.settle;
  h.config.facilitator.settle = async (...args) => {
    assert.equal(h.counters.inference, 1);
    const row = h.db.prepare('SELECT state,response FROM payments').get();
    assert.equal(row.state, 'settlement_unknown');
    assert.equal(JSON.parse(row.response).choices[0].message.content, 'unit-test-fixture');
    return settle(...args);
  };
  assert.equal((await h.send(body, header(await h.sign()))).status, 200);
});
test('malformed, empty, error and oversized upstream responses cannot be charged', async t => {
  for (const upstreamBody of ['<html>not a model</html>', '{}', '{"error":"failure"}', '{"choices":[{"message":{"content":""}}]}', 'x'.repeat(1048577)]) {
    const h = await harness(t, { upstreamBody });
    const res = await h.send(body, header(await h.sign()));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('PAYMENT-RESPONSE'), null);
    assert.deepEqual(h.counters, { settles: 0, inference: 1 });
  }
});
test('an interrupted or error SSE response cannot be charged', async t => {
  for (const streamBody of ['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', 'data: {"error":"failure"}\n\ndata: [DONE]\n\n', 'data: [DONE]\n\n']) {
    const h = await harness(t, { streamBody });
    const res = await h.send({ ...body, stream: true }, header(await h.sign()));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('PAYMENT-RESPONSE'), null);
    assert.deepEqual(h.counters, { settles: 0, inference: 1 });
  }
});
test('expired response recovery retains the payment tombstone and never recharges', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 200);
  h.db.prepare('UPDATE payments SET response_expires=?').run(Date.now() - 1);
  assert.equal((await h.send(body, headers)).status, 409);
  const row = h.db.prepare('SELECT state,response,receipt FROM payments').get();
  assert.equal(row.state, 'completed');
  assert.equal(row.response, null);
  assert.ok(row.receipt);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('malformed settlement result stays blocked rather than becoming a fresh payment attempt', async t => {
  const h = await harness(t);
  h.config.facilitator.settle = async () => { h.counters.settles++; return {}; };
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 503);
  assert.equal((await h.send(body, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('unrecoverable legacy paid rows cannot be executed or charged again', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 200);
  h.db.exec('UPDATE payments SET signature_hash=NULL, response=NULL');
  assert.equal((await h.send(body, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('HTTP and MCP resource URLs share one payment journal and one generated answer', async t => {
  const h = await harness(t);
  const signed = await h.sign();
  assert.equal((await h.send(body, header(signed))).status, 200);
  signed.resource.url = h.mcpEndpoint;
  const result = await h.executePaid({ body, paymentHeader: encodePaymentSignatureHeader(signed), resourceUrl: h.mcpEndpoint });
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Charged-USDC'], '0');
  assert.equal(JSON.parse(result.body).choices[0].message.content, 'unit-test-fixture');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});


test('invalid verified signature cannot reserve a nonce or reach settlement', async t => {
  const h = await harness(t, { verificationResult: 'invalid' });
  const p = await h.sign();
  p.payload.signature = `0x${'00'.repeat(65)}`;
  const res = await h.send(body, header(p));
  assert.equal(res.status, 402);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM payments').get().n, 0);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('verification transport failure cannot poison the nonce journal', async t => {
  const h = await harness(t, { verificationResult: 'unknown' });
  assert.equal((await h.send(body, header(await h.sign()))).status, 503);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM payments').get().n, 0);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('optional settlement payer falls back to verified payment identity', async t => {
  for (const omitVerifiedPayer of [false, true]) {
    const h = await harness(t, { omitSettlementPayer: true, omitVerifiedPayer });
    const res = await h.send(body, header(await h.sign()));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, 'unit-test-fixture');
    const receipt = JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE'), 'base64'));
    assert.equal(receipt.payer, payer.address);
  }
});
test('unsupported JSON charset returns 415 before payment handling', async t => {
  const h = await harness(t);
  assert.equal((await h.send(body, { 'Content-Type': 'application/json; charset=iso-8859-1' })).status, 415);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});
test('module imports without a CLI script argument', () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--input-type=module', '-e', 'await import("./server.mjs")'], { cwd: new URL('.', import.meta.url), stdio: 'pipe' }));
});


test('a definitively rejected payment may be retried but never execute inference twice', async t => {
  const h = await harness(t);
  let attempts = 0;
  h.config.facilitator.settle = async () => {
    h.counters.settles++;
    return ++attempts === 1 ? { success: false, errorReason: 'insufficient_balance' } : { success: true, payer: payer.address, network: NETWORK, transaction: 'fixture-retry-not-a-chain-tx' };
  };
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 402);
  assert.equal(h.counters.inference, 1);
  const firstSuccess = await h.send(body, headers);
  assert.equal(firstSuccess.status, 200);
  await firstSuccess.text();
  const replay = await h.send(body, headers);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.deepEqual(h.counters, { settles: 2, inference: 1 });
});
test('catalog does not disclose the payer allowlist', async t => {
  const h = await harness(t);
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  assert.equal(catalog.data[0].payment.restrictedTestnet, true);
  assert.equal(JSON.stringify(catalog).includes(payer.address), false);
});
test('application payment-header limit rejects oversized envelopes before verification', async t => {
  const h = await harness(t);
  const p = await h.sign();
  p.extensions = { unused: 'x'.repeat(6500) };
  assert.ok(encodePaymentSignatureHeader(p).length > 8192);
  assert.equal((await h.send(body, header(p))).status, 402);
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
});

test('mainnet quote pins Polygon USDC, mainnet contract and exact price', async t => {
  const h = await harness(t, { network: 'eip155:137' });
  const res = await h.send();
  assert.equal(res.status, 402);
  const quote = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].network, 'eip155:137');
  assert.equal(quote.accepts[0].asset, NETWORK_POLICIES['eip155:137'].asset);
  assert.equal(quote.accepts[0].extra.verifyingContract, NETWORK_POLICIES['eip155:137'].contract);
  assert.equal(quote.accepts[0].amount, '1000');
  assert.match(quote.resource.description, /mainnet/);
  assert.equal((await (await fetch(`${h.url}/healthz`)).json()).mode, 'mainnet-canary');
  const paidFixture = await h.send(body, header(await h.sign()));
  assert.equal(paidFixture.status, 200);
  await paidFixture.text();
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('testnet payment cannot cross into the mainnet canary', async t => {
  const testnet = await harness(t);
  const mainnet = await harness(t, { network: 'eip155:137' });
  assert.equal((await mainnet.send(body, header(await testnet.sign()))).status, 402);
  assert.deepEqual(mainnet.counters, { settles: 0, inference: 0 });
});
test('unknown networks and wrong facilitator environment fail at startup', async () => {
  const base = { sellerAddress: seller, testPayer: payer.address, endpoint, upstreamKey: 'unit-fixture-key', dbPath: ':memory:' };
  await assert.rejects(createApp({ ...base, network: 'eip155:1' }), /payment-network policy/);
  await assert.rejects(createApp({ ...base, network: 'eip155:137', facilitatorUrl: 'https://gateway-api-testnet.circle.com' }), /payment-network policy/);
});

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
test('definitive settlement rejection retains a generated answer without releasing it', async t => {
  const h = await harness(t, { result: 'reject' });
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_signature');
  assert.equal(h.counters.inference, 1);
  assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'payment_rejected');
});
test('accepted fixture payment forwards JSON and includes a payment receipt', async t => {
  const h = await harness(t);
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('PAYMENT-RESPONSE'));
  assert.equal((await res.json()).choices[0].message.content, 'unit-test-fixture');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('complete SSE fixture is buffered then returned with one payment receipt', async t => {
  const h = await harness(t);
  const res = await h.send({ ...body, stream: true }, header(await h.sign()));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('PAYMENT-RESPONSE'));
  assert.match(res.headers.get('Content-Type'), /^text\/event-stream/);
  assert.equal(await res.text(), 'data: {"choices":[{"delta":{"content":"unit-test-fixture"}}]}\n\ndata: [DONE]\n\n');
});
test('concurrent payment replays cannot settle or execute twice', async t => {
  const h = await harness(t);
  const headers = header(await h.sign());
  const results = await Promise.all([h.send(body, headers), h.send(body, headers)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  await Promise.all(results.map(r => r.text()));
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
test('unknown settlement outcome retains the generated answer but never re-settles', async t => {
  const h = await harness(t, { result: 'unknown' });
  const headers = header(await h.sign());
  assert.equal((await h.send(body, headers)).status, 503);
  assert.equal((await h.send(body, headers)).status, 409);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
  const row = h.db.prepare('SELECT state,response FROM payments').get();
  assert.equal(row.state, 'settlement_unknown');
  assert.match(row.response, /unit-test-fixture/);
});
test('upstream failure is never charged, including same-proof retries', async t => {
  const h = await harness(t, { upstreamStatus: 503 });
  const headers = header(await h.sign());
  const res = await h.send(body, headers);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('PAYMENT-RESPONSE'), null);
  assert.equal((await h.send(body, headers)).status, 502);
  assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'unpaid_error');
  assert.deepEqual(h.counters, { settles: 0, inference: 1 });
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
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.equal((await replay.json()).choices[0].message.content, 'unit-test-fixture');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});
