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
import { UptoEvmScheme as UptoEvmClient } from '@x402/evm/upto/client';
import { x402UptoPermit2ProxyAddress } from '@x402/evm';
import { randomUUID } from 'node:crypto';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { createApp, MODEL, NETWORK, NETWORK_POLICIES, AMOUNT, BASE_USDC, TARIFF, MAX_AUTHORIZED_ATOMIC, validateBody } from './server.mjs';
import { RATES, billUsage, formatAtomic } from './metering.mjs';

// Isolated control-flow fixtures, not real settlement or inference evidence.
const payer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const endpoint = 'https://canary.invalid/v1/chat/completions';
const body = { model: MODEL, messages: [{ role: 'user', content: 'test fixture' }], max_tokens: 8 };
const support = { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: '0x0077777d7eba4688bdef3e311b846f25870a19b9', assets: [{ symbol: 'USDC', decimals: 6, address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' }] } }] };
// The Base upto metadata x402.dexter.cash publishes live for eip155:8453 (read-only check).
const FACILITATOR_ADDRESS = '0x402Feee072D655B85e08f1751AF9ddbCd249521f';
const BASE_MIN_ATOMIC = '1079';
// Fixture reported usage: 2000 fee + 10 input + 20 output = 2070 atomic = 0.00207 USDC.
const usage = { prompt_tokens: 10, completion_tokens: 20 };
const billable = { input_tokens: 10, output_tokens: 20 };
const EXPECTED_ATOMIC = '2070';
async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
async function harness(t, { result = 'success', upstreamStatus = 200, dbPath = ':memory:', network = NETWORK, verificationResult = 'success', omitSettlementPayer = false, omitVerifiedPayer = false, upstreamBody, streamBody, modelIds, settleAmount, publishedFacilitator = FACILITATOR_ADDRESS, minPaymentAmountAtomic = BASE_MIN_ATOMIC, signers } = {}) {
  const counters = { settles: 0, inference: 0 };
  const seen = { verify: [], settle: [] };
  const policy = NETWORK_POLICIES[network];
  const metered = !!policy.metered;
  const kind = metered
    ? { x402Version: 2, scheme: 'upto', network, extra: { facilitatorAddress: publishedFacilitator, minPaymentAmountAtomic } }
    : policy.gateway
      ? { ...support.kinds[0], network, extra: { ...support.kinds[0].extra, verifyingContract: policy.contract, assets: [{ ...support.kinds[0].extra.assets[0], address: policy.asset }] } }
      : { x402Version: 2, scheme: 'exact', network };
  const mock = express();
  mock.use(express.json());
  mock.post('/v1/chat/completions', (req, res) => {
    counters.inference++;
    assert.equal(req.get('Authorization'), 'Bearer unit-fixture-key');
    assert.equal(req.get('PAYMENT-SIGNATURE'), undefined);
    if (upstreamStatus !== 200) return res.status(upstreamStatus).json({ error: 'unit fixture upstream failure' });
    if (req.body.stream) return res.type('text/event-stream').send(streamBody ?? 'data: {"choices":[{"delta":{"content":"unit-test-fixture"}}]}\n\ndata: [DONE]\n\n');
    if (upstreamBody !== undefined) return res.type('application/json').send(typeof upstreamBody === 'string' ? upstreamBody : JSON.stringify(upstreamBody));
    res.json({ choices: [{ message: { content: 'unit-test-fixture' } }], ...(metered ? { usage } : {}) });
  });
  const upstream = await listen(mock);
  // Fixture facilitator: records the requirements each phase receives and never touches a chain.
  const authorizationOf = payment => (metered ? payment.payload.permit2Authorization : payment.payload.authorization);
  const facilitator = {
    getSupported: async () => ({ kinds: [kind], signers: signers ?? { 'eip155:*': [FACILITATOR_ADDRESS] } }),
    verify: async (payment, requirements) => {
      seen.verify.push({ payment, requirements });
      if (verificationResult === 'unknown') throw new Error('fixture verification failure');
      if (verificationResult === 'invalid') return { isValid: false, invalidReason: 'invalid_signature' };
      return { isValid: true, ...(omitVerifiedPayer ? {} : { payer: authorizationOf(payment).from }) };
    },
    settle: async (payment, requirements) => {
      counters.settles++;
      seen.settle.push({ payment, requirements });
      if (result === 'unknown') throw new Error('fixture transport failure');
      if (result === 'reject') return { success: false, errorReason: 'invalid_signature' };
      return { success: true, ...(omitSettlementPayer ? {} : { payer: authorizationOf(payment).from }), network, transaction: 'fixture-settlement-not-a-chain-tx', ...(metered ? { amount: settleAmount ?? requirements.amount } : {}) };
    },
  };
  const config = { sellerAddress: seller, testPayer: payer.address, endpoint, upstreamKey: 'unit-fixture-key', upstreamUrl: `${upstream.url}/v1/chat/completions`, dbPath, network, facilitatorUrl: policy.facilitatorUrl, facilitator, modelIds };
  const { app, db, executePaid, getPaymentRequired, models, mcpEndpoint, modelIds: priced } = await createApp(config);
  const gate = await listen(app);
  t.after(async () => {
    await new Promise(r => gate.server.close(r));
    await new Promise(r => upstream.server.close(r));
    db.close();
  });
  const send = (payload = body, headers = {}) => fetch(`${gate.url}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  const sign = async (signer = payer, model = body.model) => {
    const unpaid = await send({ ...body, model });
    const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
    const accepted = quote.accepts[0];
    const scheme = policy.gateway ? new BatchEvmScheme(signer) : metered ? new UptoEvmClient(signer) : new ExactEvmClient(signer);
    const payload = await scheme.createPaymentPayload(2, accepted);
    return { ...payload, accepted, resource: quote.resource };
  };
  return { counters, seen, db, send, sign, config, url: gate.url, executePaid, getPaymentRequired, models, mcpEndpoint, policy, metered, priced };
}
const header = payment => ({ 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) });

test('public Base quote uses the official upto Permit2 scheme without Gateway or payer signup', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const unpaid = await h.send();
  const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].scheme, 'upto');
  assert.equal(quote.accepts[0].amount, MAX_AUTHORIZED_ATOMIC, 'the signed amount is the request ceiling, not a price');
  assert.equal(quote.accepts[0].asset.toLowerCase(), BASE_USDC);
  assert.deepEqual(quote.accepts[0].extra, { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2', facilitatorAddress: FACILITATOR_ADDRESS });
  assert.equal(quote.model, MODEL);
  assert.deepEqual(quote.pricing, TARIFF);
  assert.equal(h.models.data[0].payment.gatewayDepositRequired, false);
  assert.equal(h.models.data[0].payment.restrictedPayer, false);
  assert.equal(h.models.data[0].payment.scheme, 'upto');
  assert.equal(h.models.data[0].payment.proxyAddress, x402UptoPermit2ProxyAddress);
  assert.deepEqual(h.models.pricing, TARIFF);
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
  payment.accepted.extra.assetTransferMethod = 'eip3009';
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

test('validateBody rejects only unpriced models and a missing messages array', () => {
  assert.equal(validateBody(body).max_tokens, 8);
  // Unpriced model still rejected; a missing/empty messages array still rejected.
  for (const invalid of [{ ...body, model: 'gpt-image-2' }, { ...body, messages: [] }, { ...body, messages: undefined }]) assert.throws(() => validateBody(invalid));
  // Request-shape limits are gone (1:1 OpenRouter): these are all accepted now.
  for (const accepted of [{ ...body, max_tokens: 100000 }, { ...body, n: 20 }, { ...body, tools: [] }, { ...body, temperature: 0.2 }, { ...body, top_p: 0.9 }, { ...body, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }, { ...body, messages: [{ role: 'user', content: 'x'.repeat(17000) }] }]) assert.doesNotThrow(() => validateBody(accepted));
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
test('validation (unpriced model) still occurs before a payment can be submitted', async t => {
  const h = await harness(t);
  assert.equal((await h.send({ ...body, model: 'gpt-image-2' }, header(await h.sign()))).status, 400);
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

// ---------------------------------------------------------------------------
// Base mainnet `upto`: usage-metered authorization with a signed ceiling.
// Every number below comes from the fixture usage above (10 in / 20 out tokens),
// the tariff in metering.mjs and the request the core actually forwarded.
// ---------------------------------------------------------------------------

test('usage-metered billing is exact integer arithmetic, not a rounded unit price', () => {
  assert.equal(MAX_AUTHORIZED_ATOMIC, '10000');
  assert.deepEqual(RATES, { inputAtomicPerToken: 1n, outputAtomicPerToken: 3n, feeAtomic: 2000n });
  assert.equal(formatAtomic(MAX_AUTHORIZED_ATOMIC), '0.01');
  assert.equal(formatAtomic('0'), '0');
  assert.equal(formatAtomic('2000'), '0.002');
  assert.equal(billUsage({ input_tokens: 0, output_tokens: 0 }).toString(), '2000', 'the request fee alone is charged');
  assert.equal(billUsage({ input_tokens: 1, output_tokens: 0 }).toString(), '2001');
  assert.equal(billUsage(billable).toString(), EXPECTED_ATOMIC);
  assert.equal(formatAtomic(billUsage({ input_tokens: 1234567, output_tokens: 2345678 })), '8.273601', 'large counts stay exact');
});

test('metered Base usage is billed from the reported tokens, below the signed ceiling', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const payment = await h.sign();
  assert.equal(payment.accepted.amount, MAX_AUTHORIZED_ATOMIC);
  assert.equal(payment.payload.permit2Authorization.permitted.amount, MAX_AUTHORIZED_ATOMIC, 'the payer signs the ceiling, not a price');
  const res = await h.send(body, header(payment));
  assert.equal(res.status, 200);
  // verify sees the signed ceiling; settle carries the final metered amount.
  assert.equal(h.seen.verify.length, 1);
  assert.equal(h.seen.verify[0].requirements.amount, MAX_AUTHORIZED_ATOMIC);
  assert.equal(h.seen.settle.length, 1);
  assert.equal(h.seen.settle[0].requirements.amount, EXPECTED_ATOMIC);
  assert.equal(h.seen.settle[0].requirements.amount, billUsage(billable).toString());
  assert.equal(h.seen.settle[0].payment.payload.permit2Authorization.permitted.amount, MAX_AUTHORIZED_ATOMIC, 'settlement must not rewrite the signed ceiling');
  assert.equal(h.seen.settle[0].requirements.extra.facilitatorAddress, FACILITATOR_ADDRESS);
  assert.equal(res.headers.get('X-Charged-USDC'), '0.00207');
  assert.equal(res.headers.get('X-Usage-Input-Tokens'), '10');
  assert.equal(res.headers.get('X-Usage-Output-Tokens'), '20');
  const invoice = JSON.parse(res.headers.get('X-Invoice'));
  const completion = await res.json();
  assert.deepEqual(completion.x402, invoice, 'the JSON answer carries the same invoice as the headers');
  assert.equal(invoice.scheme, 'upto');
  assert.equal(invoice.network, 'eip155:8453');
  assert.equal(invoice.currency, 'USDC');
  assert.equal(invoice.tariff_version, TARIFF.version);
  assert.deepEqual(invoice.usage, { input_tokens: 10, output_tokens: 20 });
  assert.deepEqual(invoice.rates, { input_atomic_per_token: '1', output_atomic_per_token: '3', request_fee_atomic: '2000' });
  assert.equal(invoice.amount_atomic, EXPECTED_ATOMIC);
  assert.equal(invoice.amount_usdc, '0.00207');
  assert.equal(invoice.authorized_max_atomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(invoice.authorized_max_usdc, '0.01');
  assert.equal(invoice.charged_usdc, '0.00207');
  assert.equal(invoice.replayed, false);
  assert.equal(invoice.asset.toLowerCase(), BASE_USDC);
  assert.equal(invoice.pay_to, seller);
  assert.equal(invoice.facilitator_address, FACILITATOR_ADDRESS);
  assert.deepEqual(invoice.receipt, { transaction: 'fixture-settlement-not-a-chain-tx', network: 'eip155:8453', payer: payer.address });
  assert.equal(completion.choices[0].message.content, 'unit-test-fixture');
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});

test('missing, malformed or zero-output provider usage is never billed', async t => {
  const answer = { choices: [{ message: { content: 'unit-test-fixture' } }] };
  const variants = [
    answer,                                                                              // no usage at all
    { ...answer, usage: {} },
    { ...answer, usage: { prompt_tokens: 10 } },
    { ...answer, usage: { completion_tokens: 20 } },
    { ...answer, usage: { prompt_tokens: -1, completion_tokens: 20 } },
    { ...answer, usage: { prompt_tokens: 10.5, completion_tokens: 20 } },
    { ...answer, usage: { prompt_tokens: 10, completion_tokens: null } },
    { ...answer, usage: { input_tokens: 10 } },
    { ...answer, usage: 'unit-fixture-usage' },
    { ...answer, usage: { prompt_tokens: 10, completion_tokens: 0 } },
  ];
  for (const upstreamBody of variants) {
    const h = await harness(t, { network: 'eip155:8453', upstreamBody });
    const headers = { ...header(await h.sign()), 'Idempotency-Key': randomUUID() };
    const res = await h.send(body, headers);
    assert.equal(res.status, 502, `${JSON.stringify(upstreamBody.usage)} is not billable`);
    assert.equal(res.headers.get('PAYMENT-RESPONSE'), null, 'no receipt may be issued without a settled amount');
    assert.equal(res.headers.get('X-Charged-USDC'), null);
    assert.equal(res.headers.get('X-Invoice'), null);
    assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'unpaid_error');
    assert.equal(h.db.prepare('SELECT invoice FROM payments').get().invoice, null, 'no invoice is invented');
    assert.deepEqual(h.counters, { settles: 0, inference: 1 });
    assert.equal(h.seen.settle.length, 0, 'the facilitator must never be asked to settle an unmetered answer');
    // The used authorization stays non-replayable instead of being billed later.
    assert.equal((await h.send(body, headers)).status, 502);
    assert.deepEqual(h.counters, { settles: 0, inference: 1 });
  }
});

test('reported usage above the signed request ceiling is refused instead of settled', async t => {
  const h = await harness(t, { network: 'eip155:8453', upstreamBody: { choices: [{ message: { content: 'unit-test-fixture' } }], usage: { prompt_tokens: 10, completion_tokens: 4000000 } } });
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /above the signed 0\.01 USDC request ceiling; no payment submitted/);
  assert.equal(res.headers.get('PAYMENT-RESPONSE'), null);
  assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'unpaid_error');
  assert.deepEqual(h.counters, { settles: 0, inference: 1 });
  assert.equal(h.seen.settle.length, 0);
});

test('reported usage below the facilitator minimum is refused instead of settled', async t => {
  const h = await harness(t, { network: 'eip155:8453', minPaymentAmountAtomic: '2500' });
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /below the facilitator minimum 0\.0025 USDC/);
  assert.deepEqual(h.counters, { settles: 0, inference: 1 });
});

test('an unsigned, mis-bound or tampered upto authorization is challenged before verification', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const unpaid = await h.send();
  assert.equal(unpaid.status, 402, 'an unsigned request is a plain challenge');
  const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].amount, MAX_AUTHORIZED_ATOMIC);
  assert.equal(quote.accepts[0].extra.assetTransferMethod, 'permit2');
  assert.equal(quote.accepts[0].extra.facilitatorAddress, FACILITATOR_ADDRESS);

  const tampered = [
    p => { p.payload.permit2Authorization.spender = seller; },                                  // not the published Permit2 proxy
    p => { p.payload.permit2Authorization.witness.facilitator = payer.address; },               // not the published facilitator
    p => { p.payload.permit2Authorization.witness.to = payer.address; },                        // wrong payee
    p => { p.payload.permit2Authorization.permitted.token = NETWORK_POLICIES[NETWORK].asset; }, // testnet USDC on a Base authorization
    p => { p.payload.permit2Authorization.permitted.amount = '9999'; },                         // ceiling changed after signing
    p => { p.payload.permit2Authorization.deadline = '1'; },                                    // expired window
    p => { p.payload.permit2Authorization.witness.validAfter = '99999999999'; },                // not yet valid
    p => { p.payload.permit2Authorization.nonce = '0x1234'; },                                  // not a uint256 decimal
    p => { p.payload.signature = '0xdeadbeef'; },                                               // not a 64/65 byte signature
    p => { p.accepted.amount = '9999'; },                                                       // accepted differs from the quote
    p => { p.accepted.scheme = 'exact'; },
    p => { p.accepted.asset = NETWORK_POLICIES[NETWORK].asset; },
    p => { p.accepted.extra.facilitatorAddress = seller; },
    p => { p.resource = { ...p.resource, url: `${endpoint}?x` }; },
  ];
  for (const mutate of tampered) {
    const payment = await h.sign();
    mutate(payment);
    const res = await h.send(body, header(payment));
    assert.equal(res.status, 402);
    assert.equal((await res.text()).includes('unit-test-fixture'), false);
  }
  assert.deepEqual(h.counters, { settles: 0, inference: 0 });
  assert.equal(h.seen.verify.length, 0, 'a mis-bound authorization must be rejected locally');
});

test('an unknown metered settlement outcome retains the answer without an invoice or a second charge', async t => {
  const pending = await harness(t, { network: 'eip155:8453', result: 'unknown' });
  const headers = { ...header(await pending.sign()), 'Idempotency-Key': randomUUID() };
  assert.equal((await pending.send(body, headers)).status, 503);
  const row = pending.db.prepare('SELECT state,response,invoice FROM payments').get();
  assert.equal(row.state, 'settlement_unknown');
  assert.match(row.response, /unit-test-fixture/, 'the prepared answer is retained for reconciliation');
  assert.equal(row.invoice, null, 'no invoice is issued for an unsettled answer');
  assert.equal((await pending.send(body, headers)).status, 409, 'the pending authorization is never re-settled');
  assert.deepEqual(pending.counters, { settles: 1, inference: 1 });
});

test('a definitively rejected metered settlement may be retried but never regenerates the answer', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const settle = h.config.facilitator.settle;
  let reject = true;
  h.config.facilitator.settle = async (...args) => (reject ? { success: false, errorReason: 'invalid_signature' } : settle(...args));
  const headers = { ...header(await h.sign()), 'Idempotency-Key': randomUUID() };
  const first = await h.send(body, headers);
  assert.equal(first.status, 402);
  assert.equal((await first.json()).error, 'invalid_signature');
  assert.equal(h.db.prepare('SELECT state FROM payments').get().state, 'payment_rejected');
  assert.equal(h.db.prepare('SELECT invoice FROM payments').get().invoice, null, 'a rejected settlement issues no invoice');
  assert.deepEqual(h.counters, { settles: 0, inference: 1 }, 'a rejection is not a settled payment');

  reject = false;
  const retry = await h.send(body, headers);
  assert.equal(retry.status, 200, 'an explicitly rejected payment may settle on retry');
  assert.equal(retry.headers.get('X-Charged-USDC'), '0.00207', 'the retry bills the stored answer, not a new one');
  assert.equal(JSON.parse(retry.headers.get('X-Invoice')).amount_atomic, EXPECTED_ATOMIC);
  assert.equal(h.seen.settle[0].requirements.amount, EXPECTED_ATOMIC);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 }, 'retrying settles the stored answer once, without new inference');
});

test('a cached metered result replays its invoice, charges zero and never re-runs inference', async t => {
  const h = await harness(t, { network: 'eip155:8453' });
  const paid = { ...header(await h.sign()), 'Idempotency-Key': randomUUID() };
  const first = await h.send(body, paid);
  assert.equal(first.status, 200);
  const firstInvoice = JSON.parse(first.headers.get('X-Invoice'));
  const firstText = await first.text();
  assert.equal(JSON.parse(firstText).x402.charged_usdc, '0.00207');

  const replay = await h.send(body, paid);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('X-Charged-USDC'), '0');
  assert.equal(replay.headers.get('X-Idempotent-Replay'), 'true');
  assert.equal(replay.headers.get('PAYMENT-RESPONSE'), first.headers.get('PAYMENT-RESPONSE'));
  assert.equal(replay.headers.get('X-Request-ID'), first.headers.get('X-Request-ID'));
  const replayInvoice = JSON.parse(replay.headers.get('X-Invoice'));
  assert.equal(replayInvoice.amount_atomic, firstInvoice.amount_atomic, 'the original amount stays visible');
  assert.equal(replayInvoice.amount_usdc, '0.00207');
  assert.equal(replayInvoice.charged_usdc, '0', 'a replay charges nothing');
  assert.equal(replayInvoice.replayed, true);
  assert.deepEqual(replayInvoice.usage, { input_tokens: 10, output_tokens: 20 });
  const replayBody = JSON.parse(await replay.text());
  assert.equal(replayBody.x402.charged_usdc, '0');
  assert.equal(replayBody.x402.amount_usdc, firstInvoice.amount_usdc);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});

test('a settlement amount that differs from the metered invoice is retained, never reported as paid', async t => {
  const h = await harness(t, { network: 'eip155:8453', settleAmount: MAX_AUTHORIZED_ATOMIC });
  const res = await h.send(body, header(await h.sign()));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /does not match the metered invoice/);
  assert.equal(res.headers.get('PAYMENT-RESPONSE'), null);
  const row = h.db.prepare('SELECT state,receipt,invoice FROM payments').get();
  assert.equal(row.state, 'paid_unexpected');
  assert.equal(JSON.parse(row.receipt).amount, MAX_AUTHORIZED_ATOMIC);
  assert.equal(row.invoice, null);
  assert.deepEqual(h.counters, { settles: 1, inference: 1 });
});

test('metered streaming is billed only from a reported usage record', async t => {
  const withUsage = 'data: {"choices":[{"delta":{"content":"unit-test-fixture"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\ndata: [DONE]\n\n';
  const billed = await harness(t, { network: 'eip155:8453', streamBody: withUsage });
  const first = await billed.send({ ...body, stream: true }, header(await billed.sign()));
  assert.equal(first.status, 200);
  assert.match(first.headers.get('Content-Type'), /^text\/event-stream/);
  assert.equal(await first.text(), withUsage);
  assert.equal(first.headers.get('X-Charged-USDC'), '0.00207');
  assert.equal(JSON.parse(first.headers.get('X-Invoice')).usage.output_tokens, 20);
  assert.equal(billed.seen.settle[0].requirements.amount, EXPECTED_ATOMIC);

  const silent = await harness(t, { network: 'eip155:8453' });
  const refused = await silent.send({ ...body, stream: true }, header(await silent.sign()));
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /no token usage/);
  assert.equal(refused.headers.get('PAYMENT-RESPONSE'), null);
  assert.deepEqual(silent.counters, { settles: 0, inference: 1 });
});

test('model selection: only priced models are accepted and each is metered from its own usage', async t => {
  const h = await harness(t, { network: 'eip155:8453', modelIds: ['subs/gpt-6-astra', 'subs/gpt-6-astra-mini'] });
  const catalog = await (await fetch(`${h.url}/v1/models`)).json();
  assert.deepEqual(catalog.data.map(model => model.id), ['subs/gpt-6-astra', 'subs/gpt-6-astra-mini']);
  assert.deepEqual(catalog.pricing, TARIFF);
  for (const model of catalog.data) {
    assert.equal(model.payment.scheme, 'upto');
    assert.equal(model.payment.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
    assert.equal(model.payment.billing, 'actual_reported_input_output_tokens_after_answer');
  }
  assert.equal((await h.send({ ...body, model: 'subs/unknown' })).status, 400);
  const quote = h.getPaymentRequired(endpoint, 'subs/gpt-6-astra-mini');
  assert.equal(quote.model, 'subs/gpt-6-astra-mini');
  assert.deepEqual(quote.pricing, TARIFF);
  assert.equal(quote.accepts[0].amount, MAX_AUTHORIZED_ATOMIC, 'the ceiling is model-independent in beta-1');
  assert.throws(() => h.getPaymentRequired(endpoint, 'subs/unknown'), /Unpriced model/);

  const second = { ...body, model: 'subs/gpt-6-astra-mini' };
  const paid = await h.send(second, header(await h.sign(payer, 'subs/gpt-6-astra-mini')));
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).x402.usage.output_tokens, 20);
  assert.equal(paid.headers.get('X-Charged-USDC'), '0.00207');

  // One model's payment can never buy a different model's answer.
  const forFirst = await h.sign(payer, MODEL);
  assert.equal((await h.send(body, header(forFirst))).status, 200);
  assert.equal((await h.send(second, header(forFirst))).status, 409);
  assert.deepEqual(h.counters, { settles: 2, inference: 2 });
});

test('upto startup binds the published facilitator address, signer list, ceiling and model ids', async () => {
  const base = { sellerAddress: seller, testPayer: payer.address, endpoint, upstreamKey: 'unit-fixture-key', dbPath: ':memory:', network: 'eip155:8453', facilitatorUrl: 'https://x402.dexter.cash' };
  const supported = extra => ({ getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'upto', network: 'eip155:8453', extra }], signers: { 'eip155:*': [FACILITATOR_ADDRESS] } }) });
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: seller, minPaymentAmountAtomic: BASE_MIN_ATOMIC }) }), /not a facilitator signer/);
  await assert.rejects(createApp({ ...base, facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) } }), /payment kind unavailable/);
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: FACILITATOR_ADDRESS, minPaymentAmountAtomic: '100000' }) }), /minimum exceeds the signed request ceiling/);
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: FACILITATOR_ADDRESS, minPaymentAmountAtomic: 'not-a-number' }) }), /Malformed facilitator minimum/);
  await assert.rejects(createApp({ ...base, facilitatorUrl: 'https://facilitator.payai.network' }), /payment-network policy/);
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: FACILITATOR_ADDRESS }), modelIds: [] }), /1–32 model ids/);
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: FACILITATOR_ADDRESS }), modelIds: [MODEL, MODEL] }), /Duplicate model id/);
  await assert.rejects(createApp({ ...base, facilitator: supported({ facilitatorAddress: FACILITATOR_ADDRESS }), modelIds: ['not a model'] }), /Invalid model id/);
});

test('legacy testnet and Polygon canaries stay exact fixed-price', async t => {
  assert.equal(NETWORK_POLICIES['eip155:84532'].gateway, true);
  assert.equal(NETWORK_POLICIES['eip155:137'].gateway, true);
  assert.equal(NETWORK_POLICIES['eip155:84532'].metered, undefined);
  assert.equal(NETWORK_POLICIES['eip155:137'].metered, undefined);
  assert.equal(NETWORK_POLICIES['eip155:137'].contract, '0x77777777dcc4d5a8b6e418fd04d8997ef11000ee');
  assert.equal(AMOUNT, '1000');
  const testnet = await harness(t);
  const quote = decodePaymentRequiredHeader((await testnet.send()).headers.get('PAYMENT-REQUIRED'));
  assert.equal(quote.accepts[0].scheme, 'exact');
  assert.equal(quote.accepts[0].amount, '1000');
  assert.equal(quote.pricing, undefined);
  assert.equal(quote.model, undefined);
  assert.equal(testnet.models.pricing, undefined);
  const polygon = await harness(t, { network: 'eip155:137' });
  const polygonQuote = decodePaymentRequiredHeader((await polygon.send()).headers.get('PAYMENT-REQUIRED'));
  assert.equal(polygonQuote.accepts[0].amount, '1000');
  const paidFixture = await polygon.send(body, header(await polygon.sign()));
  assert.equal(paidFixture.status, 200);
  assert.equal(paidFixture.headers.get('X-Charged-USDC'), '0.001', 'the legacy canary keeps its fixed receipt header');
  assert.equal(paidFixture.headers.get('X-Invoice'), null);
  assert.equal((await paidFixture.json()).x402, undefined);
  assert.deepEqual(polygon.counters, { settles: 1, inference: 1 });
});
