// Fixture tests only: real Express routing and x402 codecs, loopback tender API,
// fake facilitator and genuinely checksummed BOLT11 invoices. No funds move.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mountTenderSearch, normalizeTenderConfig, validateTenderBody, TENDERS_PATH } from './tender-search.mjs';
import { mppRequestFor } from './l402-utils.mjs';
import { decodeBolt11, createIssuer as createArkadeIssuer } from './l402-issuer-arkade.mjs';

const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
const PAYER = privateKeyToAccount(generatePrivateKey()).address;
const OWNER = 'owner-fixture-bearer-0123456789';
const TX = `0x${'ab'.repeat(32)}`;
const BODY = { q: 'cybersecurity', lifecycle: ['open'], published_days: 7, per_page: 5 };
const CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const poly = values => { let c = 1; for (const x of values) { const t = c >> 25; c = ((c & 0x1ffffff) << 5) ^ x; GEN.forEach((g, i) => { if ((t >> i) & 1) c ^= g; }); } return c; };
const toWords = bytes => { const out = []; let acc = 0, bits = 0; for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); } } if (bits) out.push((acc << (5 - bits)) & 31); return out; };
const intWords = (n, len) => Array.from({ length: len }, (_, i) => Math.floor(n / 32 ** (len - 1 - i)) % 32);
function fakeBolt11(amountSats, paymentHash, expirySeconds = 600) {
  const hrp = amountSats === null ? 'lnbc' : `lnbc${amountSats * 10}n`;
  const ph = toWords(Buffer.from(paymentHash, 'hex'));
  const data = [...intWords(Math.floor(Date.now() / 1000), 7), 1, ...intWords(ph.length, 2), ...ph, 6, ...intWords(2, 2), ...intWords(expirySeconds, 2), ...Array(104).fill(0)];
  const expanded = [...[...hrp].map(c => c.charCodeAt(0) >> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];
  const mod = poly([...expanded, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  return hrp + '1' + [...data, ...Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31)].map(x => CS[x]).join('');
}
function stubIssuer() {
  const preimages = new Map();
  return {
    settleMode: 'direct', preimages, calls: [],
    async createInvoice({ amountSats }) {
      this.calls.push({ amountSats });
      const preimage = randomBytes(32).toString('hex');
      const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
      const bolt11 = fakeBolt11(amountSats, paymentHash);
      preimages.set(bolt11, preimage);
      return { bolt11, paymentHash, expiresAt: Date.now() + 600000 };
    },
  };
}
const listen = async app => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};
const decode = header => JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
const nonceHex = () => `0x${randomBytes(32).toString('hex')}`;
const pay = (accepted, url, nonce = nonceHex()) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: { url, mimeType: 'application/json' }, accepted,
  payload: { signature: `0x${'cd'.repeat(65)}`, authorization: { from: PAYER, to: accepted.payTo, value: accepted.amount, validAfter: '0', validBefore: '9999999999', nonce } },
})).toString('base64');

async function harness(t, options = {}) {
  const state = { upstream: [], verify: [], settle: [] };
  const upstreamApp = express();
  upstreamApp.get('/api/v1/search', (req, res) => {
    state.upstream.push({ query: req.query, key: req.get('x-api-key') });
    if (options.upstreamStatus) return res.status(options.upstreamStatus).json({ error: 'fixture upstream down' });
    res.json({ data: [{ id: 'de-1', title: 'Cybersecurity framework', country: 'Germany' }], meta: { total: 1 } });
  });
  const upstream = await listen(upstreamApp);
  const facilitator = {
    async verify(payment, requirements) { state.verify.push({ payment, requirements }); return options.verifyResult ?? { isValid: true, payer: PAYER }; },
    async settle(payment, requirements) {
      state.settle.push({ payment, requirements });
      if (options.settleThrow) throw new Error('fixture transport lost');
      if (options.settleResults) return options.settleResults[Math.min(state.settle.length - 1, options.settleResults.length - 1)];
      return options.settleResult ?? { success: true, transaction: TX, network: 'eip155:8453', payer: PAYER, amount: requirements.amount };
    },
  };
  const issuer = options.issuer === null ? undefined : (options.issuer ?? stubIssuer());
  const db = new DatabaseSync(':memory:');
  const app = express();
  const contract = await mountTenderSearch(app, {
    db, sellerAddress: SELLER, facilitator, apiKey: 'sts_fixture_secret', ownerBearer: options.owner === false ? undefined : OWNER,
    issuer, priceProvider: async () => ({ usd_per_btc: 100000, source: 'fixture', fetched_at: null }),
    upstreamUrl: `${upstream.url}/api/v1/search`, config: options.config,
  });
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const gate = await listen(app);
  t.after(async () => {
    for (const server of [gate.server, upstream.server]) await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const call = async ({ body = BODY, key = randomUUID(), headers = {}, method = 'POST', path = TENDERS_PATH } = {}) => {
    const response = await fetch(gate.url + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}), ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, headers: response.headers, body: json };
  };
  const quote = async (key = randomUUID(), body = BODY) => {
    const response = await call({ key, body });
    assert.equal(response.status, 402);
    return { response, key, required: decode(response.headers.get('payment-required')) };
  };
  const lightning = response => {
    const header = response.headers.get('www-authenticate');
    const token = /macaroon="([^"]+)"/.exec(header)?.[1];
    const invoice = /invoice="([^"]+)"/.exec(header)?.[1];
    return { token, invoice, preimage: issuer.preimages.get(invoice), header };
  };
  return { state, issuer, db, contract, call, quote, lightning };
}

test('config and request validation are bounded; Germany/tenders cannot be overridden', async t => {
  assert.equal(normalizeTenderConfig().amountAtomic, '10000');
  assert.throws(() => validateTenderBody({ country: 'France' }), /Unsupported/);
  assert.throws(() => validateTenderBody({ per_page: 51 }), /per_page/);
  const h = await harness(t);
  const q = await h.quote();
  assert.equal(q.required.accepts[0].amount, '10000');
  assert.equal(q.required.accepts[0].network, 'eip155:8453');
  assert.match(q.response.headers.get('www-authenticate'), /^L402 /);
  assert.match(q.response.headers.get('www-authenticate'), /, Payment id=/);
  assert.equal(q.response.body.data, undefined, 'withheld result is not in the 402');
  assert.equal(h.state.upstream[0].key, 'sts_fixture_secret');
  assert.equal(h.state.upstream[0].query.country, 'Germany');
  assert.equal(h.state.upstream[0].query.scope, 'tenders');
  assert.equal(h.state.upstream[0].query.q, 'cybersecurity');
  const decoded = decodeBolt11(h.lightning(q.response).invoice);
  assert.equal(decoded.amountSats, 10, '0.01 USD at 100000 USD/BTC rounds to 10 sats');
});

test('x402 pays once and private idempotent recovery returns the same JSON without another settlement', async t => {
  const h = await harness(t);
  const q = await h.quote();
  const paid = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.data[0].id, 'de-1');
  assert.equal(paid.headers.get('x-charged-usdc'), '0.01');
  assert.equal(h.state.settle.length, 1);
  const replay = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('x-charged-usdc'), '0');
  assert.deepEqual(replay.body, paid.body);
  assert.equal(h.state.settle.length, 1);
  assert.equal(h.state.upstream.length, 1);
});

test('L402 pays once; replay and a later x402 attempt cannot double charge', async t => {
  const h = await harness(t);
  const q = await h.quote();
  const l = h.lightning(q.response);
  const paid = await h.call({ key: q.key, headers: { Authorization: `L402 ${l.token}:${l.preimage}` } });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('x-charged-sats'), '10');
  const replay = await h.call({ key: q.key, headers: { Authorization: `L402 ${l.token}:${l.preimage}` } });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('x-charged-sats'), '0');
  const crossRail = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(crossRail.status, 200);
  assert.equal(h.state.verify.length + h.state.settle.length, 0, 'no x402 verification/settlement after Lightning delivery');
});

test('MPP Payment credential releases; a foreign invoice echo is refused before claim', async t => {
  const h = await harness(t);
  const q = await h.quote();
  const l = h.lightning(q.response);
  const credential = request => Buffer.from(JSON.stringify({ challenge: { id: l.token, request }, payload: { preimage: l.preimage } })).toString('base64url');
  const foreign = mppRequestFor({ bolt11: fakeBolt11(10, '00'.repeat(32)), amountSats: 10 });
  const bad = await h.call({ key: q.key, headers: { Authorization: `Payment ${credential(foreign)}` } });
  assert.equal(bad.status, 402);
  const goodRequest = mppRequestFor({ bolt11: l.invoice, amountSats: 10 });
  const good = await h.call({ key: q.key, headers: { Authorization: `Payment ${credential(goodRequest)}` } });
  assert.equal(good.status, 200);
  assert.equal(good.body.data[0].country, 'Germany');
});

test('wrong preimage leaves quote payable; x402 then wins and L402 cannot charge again', async t => {
  const h = await harness(t);
  const q = await h.quote();
  const l = h.lightning(q.response);
  const wrong = await h.call({ key: q.key, headers: { Authorization: `L402 ${l.token}:${'ab'.repeat(32)}` } });
  assert.equal(wrong.status, 402);
  const paid = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(paid.status, 200);
  const crossRail = await h.call({ key: q.key, headers: { Authorization: `L402 ${l.token}:${l.preimage}` } });
  assert.equal(crossRail.status, 200);
  assert.equal(crossRail.headers.get('x-charged-usdc'), '0');
  assert.equal(h.state.settle.length, 1);
});

test('definitive x402 rejection consumes no quote; Lightning can still pay it', async t => {
  const h = await harness(t, { settleResult: { success: false, errorReason: 'invalid_signature' } });
  const q = await h.quote();
  const rejected = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(rejected.status, 402);
  const l = h.lightning(q.response);
  const paid = await h.call({ key: q.key, headers: { Authorization: `L402 ${l.token}:${l.preimage}` } });
  assert.equal(paid.status, 200);
});

test('identical payment can be retried after a definitive rejection and settles once on success', async t => {
  const h = await harness(t, { settleResults: [
    { success: false, errorReason: 'invalid_signature' },
    { success: true, transaction: TX, network: 'eip155:8453', payer: PAYER, amount: '10000' },
  ] });
  const q = await h.quote();
  const signature = pay(q.required.accepts[0], q.required.resource.url);
  const rejected = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': signature } });
  assert.equal(rejected.status, 402);
  const retry = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': signature } });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data[0].id, 'de-1');
  assert.equal(h.state.settle.length, 2);
});

test('upstream failure, idempotency misuse and ambiguous settlement never release data or auto-retry payment', async t => {
  const failed = await harness(t, { upstreamStatus: 500 });
  const key = randomUUID();
  const error = await failed.call({ key });
  assert.equal(error.status, 502);
  assert.equal(failed.db.prepare('SELECT COUNT(*) AS n FROM tender_quotes').get().n, 0);
  const h = await harness(t, { settleThrow: true });
  const q = await h.quote();
  const conflict = await h.call({ key: q.key, body: { q: 'different' } });
  assert.equal(conflict.status, 400);
  const unknown = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(unknown.status, 503);
  const retry = await h.call({ key: q.key, headers: { 'PAYMENT-SIGNATURE': pay(q.required.accepts[0], q.required.resource.url) } });
  assert.equal(retry.status, 503);
  assert.equal(h.state.settle.length, 1);
});

test('owner bearer bypasses payment; wrong bearer does not; issuer outage leaves x402-only challenge', async t => {
  const h = await harness(t);
  const owner = await h.call({ key: null, headers: { Authorization: `Bearer ${OWNER}` } });
  assert.equal(owner.status, 200);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM tender_quotes').get().n, 0);
  const wrong = await h.call({ headers: { Authorization: 'Bearer wrong' } });
  assert.equal(wrong.status, 402);
  const brokenIssuer = stubIssuer();
  brokenIssuer.createInvoice = async () => { throw new Error('fixture issuer down'); };
  const degraded = await harness(t, { issuer: brokenIssuer });
  const q = await degraded.quote();
  assert.equal(q.response.headers.get('www-authenticate'), null);
  assert.ok(q.required.accepts[0]);
});

test('concurrent identical Lightning proofs release exactly once', async t => {
  const h = await harness(t);
  const q = await h.quote();
  const l = h.lightning(q.response);
  const headers = { Authorization: `L402 ${l.token}:${l.preimage}` };
  const [first, second] = await Promise.all([h.call({ key: q.key, headers }), h.call({ key: q.key, headers })]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  assert.deepEqual([first.headers.get('x-charged-sats'), second.headers.get('x-charged-sats')].sort(), ['0', '10']);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM tender_quotes WHERE state='completed'").get().n, 1);
});

test('free limits describe the actual fixed-price Germany JSON slice', async t => {
  const h = await harness(t);
  const limits = await h.call({ method: 'GET', path: '/v1/tenders/limits', key: null });
  assert.equal(limits.status, 200);
  assert.equal(limits.body.price.amount, '0.01');
  assert.equal(limits.body.daily_email, false);
  assert.deepEqual(limits.body.rails, ['x402 exact Base', 'L402', 'MPP Lightning']);
});

test('Arkade adapter sends only receive identity plus grant and independently verifies BOLT11', async () => {
  const preimage = randomBytes(32);
  const paymentHash = createHash('sha256').update(preimage).digest('hex');
  const invoice = fakeBolt11(10, paymentHash);
  const calls = [];
  const issuer = await createArkadeIssuer({
    baseUrl: 'https://arkade.fixture', credId: 'credential-fixture', clientPk33: `02${'11'.repeat(32)}`, grant: 'inbound-only-grant',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(JSON.stringify({ invoice, payment_hash_hex: paymentHash, expires_at_ms: Date.now() + 600000 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const created = await issuer.createInvoice({ amountSats: 10 });
  assert.equal(created.bolt11, invoice);
  assert.equal(created.paymentHash, paymentHash);
  assert.equal(calls[0].url, 'https://arkade.fixture/api/arkade/receive/invoice');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer inbound-only-grant');
  assert.deepEqual(JSON.parse(calls[0].options.body), { cred_id_b64u: 'credential-fixture', client_public_key_33_hex: `02${'11'.repeat(32)}`, amount_sats: 10 });
});

test('Arkade adapter refuses an amountless invoice instead of releasing on any preimage', async () => {
  const paymentHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  const issuer = await createArkadeIssuer({
    baseUrl: 'https://arkade.fixture', credId: 'credential-fixture', clientPk33: `02${'11'.repeat(32)}`,
    fetchImpl: async () => new Response(JSON.stringify({ invoice: fakeBolt11(null, paymentHash), payment_hash_hex: paymentHash, expires_at_ms: Date.now() + 600000 }), { status: 200 }),
  });
  await assert.rejects(() => issuer.createInvoice({ amountSats: 10 }), /amount required/);
});
