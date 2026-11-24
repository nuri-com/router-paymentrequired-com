import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { encodePaymentSignatureHeader, decodePaymentRequiredHeader } from '@x402/core/http';
import { mountPrepaidStreaming } from './prepaid-streaming.mjs';

const seller = '0x1111111111111111111111111111111111111111';
const endpoint = 'https://router.example/v1/chat/completions';
const key = 'a'.repeat(48);
const secretHash = value => createHash('sha256').update(`bearer:${value}:`).digest('hex');
const payment = resource => encodePaymentSignatureHeader({ x402Version: 2, resource: { url: resource }, accepted: { scheme: 'exact', network: 'eip155:8453', amount: '1000000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: seller, extra: { assetTransferMethod: 'eip3009' } }, payload: { authorization: { from: seller, to: seller, value: '1000000', nonce: `0x${'12'.repeat(32)}` }, signature: '0x1234' } });
async function fixture({ fetchImpl, l402 } = {}) {
  const db = new DatabaseSync(':memory:');
  const app = express(); app.use(express.json());
  let settlements = 0;
  const facilitator = { verify: async () => ({ isValid: true, payer: seller }), settle: async () => { settlements++; return { success: true, network: 'eip155:8453', transaction: '0xabc', payer: seller }; } };
  mountPrepaidStreaming({ app, db, facilitator, sellerAddress: seller, endpoint, endpoints: [endpoint, 'https://router.nuri.com/v1/chat/completions'], modelIds: ['test-model'], routeForModel: () => ({ upstreamUrl: 'http://upstream.test/v1/chat/completions', upstreamKey: 'secret' }), shapeBody: body => body, l402 });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = globalThis.fetch;
  const upstreamFetch = fetchImpl ?? (async () => new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
  globalThis.fetch = (url, options) => String(url).startsWith('http://upstream.test/') ? upstreamFetch(url, options) : originalFetch(url, options);
  return { db, base, close: async () => { globalThis.fetch = originalFetch; await new Promise(resolve => server.close(resolve)); db.close(); }, settlements: () => settlements };
}
function credit(db, atomic = '1000000') { db.prepare('INSERT INTO prepaid_accounts(id,secret_hash,balance_atomic) VALUES(?,?,?)').run('account', secretHash(key), atomic); }
async function completion(base, extra = {}) { return fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...extra }, body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } }) }); }

test('real SSE passes chunks and debits actual usage once; remainder is reusable', async t => {
  const f = await fixture(); t.after(f.close); credit(f.db);
  const first = await completion(f.base); assert.equal(first.status, 200); assert.match(first.headers.get('content-type'), /text\/event-stream/);
  const text = await first.text(); assert.match(text, /hello/); assert.match(text, /event: credit/); assert.match(text, /997840/);
  assert.equal(f.db.prepare('SELECT balance_atomic FROM prepaid_accounts').get().balance_atomic, '997840');
  const second = await completion(f.base); await second.text();
  assert.equal(f.db.prepare('SELECT balance_atomic FROM prepaid_accounts').get().balance_atomic, '995680');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM prepaid_usage').get().n, 2);
});

test('unpaid stream returns a payable x402 challenge without calling upstream', async t => {
  let called = false; const f = await fixture({ fetchImpl: async () => { called = true; throw new Error('unexpected'); } }); t.after(f.close);
  const response = await completion(f.base, { Authorization: '' }); assert.equal(response.status, 402);
  const quote = decodePaymentRequiredHeader(response.headers.get('payment-required'));
  assert.equal(quote.resource.url, 'https://router.example/v1/credits'); assert.equal(quote.accepts[0].amount, '1000000'); assert.equal(called, false);
  const aliasHeader = await new Promise((resolve, reject) => {
    const req = httpRequest(`${f.base}/v1/chat/completions`, { method: 'POST', headers: { Host: 'router.nuri.com', 'Content-Type': 'application/json' } }, res => { res.resume(); resolve(res.headers['payment-required']); });
    req.on('error', reject); req.end(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }], stream: true }));
  });
  assert.equal(decodePaymentRequiredHeader(aliasHeader).resource.url, 'https://router.nuri.com/v1/credits');
});

test('x402 purchase settles once and returns a bearer credit', async t => {
  const f = await fixture(); t.after(f.close);
  const response = await fetch(`${f.base}/v1/credits`, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': payment(endpoint.replace('/chat/completions', '/credits')) } });
  assert.equal(response.status, 201); const body = await response.json(); assert.match(body.credit_key, /^[0-9a-f]{48}$/); assert.equal(body.balance_usdc, '1'); assert.equal(f.settlements(), 1);
  const replay = await fetch(`${f.base}/v1/credits`, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': payment(endpoint.replace('/chat/completions', '/credits')) } }); assert.equal(replay.status, 503); assert.equal(f.settlements(), 1);
});

test('L402 purchase binds token, preimage and reusable account', async t => {
  const preimage = '34'.repeat(32), paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
  const issuer = { settleMode: 'direct', createInvoice: async () => ({ bolt11: 'lnbc1invoiceinvoiceinvoiceinvoice', paymentHash, expiresAt: Date.now() + 60000 }) };
  const f = await fixture({ l402: { issuer, priceProvider: async () => ({ usd_per_btc: 100000, source: 'test' }), minSats: 1 } }); t.after(f.close);
  const unpaid = await completion(f.base, { Authorization: '' }); const challenge = unpaid.headers.get('www-authenticate'); const token = /macaroon="([0-9a-f]{48})"/.exec(challenge)[1];
  const bought = await fetch(`${f.base}/v1/credits`, { method: 'POST', headers: { Authorization: `L402 ${token}:${preimage}` } }); assert.equal(bought.status, 201); assert.equal((await bought.json()).balance_usdc, '1');
  const authorized = await fetch(`${f.base}/v1/credits`, { headers: { Authorization: `L402 ${token}:${preimage}` } }); assert.equal(authorized.status, 200); assert.equal((await authorized.json()).balance_usdc, '1');
  assert.equal((await fetch(`${f.base}/v1/credits`, { headers: { Authorization: `L402 ${token}:${'00'.repeat(32)}` } })).status, 401);
});

test('pi402 paid L402 retry receives SSE immediately, not a purchase JSON detour', async t => {
  const preimage = '56'.repeat(32), paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
  const issuer = { settleMode: 'direct', createInvoice: async () => ({ bolt11: 'lnbc1invoiceinvoiceinvoiceinvoice', paymentHash, expiresAt: Date.now() + 60000 }) };
  const f = await fixture({ l402: { issuer, priceProvider: async () => ({ usd_per_btc: 100000, source: 'test' }) } }); t.after(f.close);
  const unpaid = await completion(f.base, { Authorization: '' }); const token = /macaroon="([0-9a-f]{48})"/.exec(unpaid.headers.get('www-authenticate'))[1];
  const paid = await completion(f.base, { Authorization: `L402 ${token}:${preimage}` });
  assert.equal(paid.status, 200, await paid.clone().text()); assert.match(paid.headers.get('content-type'), /text\/event-stream/); assert.match(await paid.text(), /hello/);
});

test('one credit cannot run concurrent streams; insufficient balance never calls upstream', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
  const f = await fixture({ fetchImpl: async () => { calls++; return new Response(new ReadableStream({ async pull(controller) { await gate; controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); } })); } }); t.after(f.close); credit(f.db);
  t.after(() => release());
  const first = await completion(f.base); const second = await completion(f.base); assert.equal(second.status, 409, await second.text()); release(); await first.text(); assert.equal(calls, 1);
  f.db.prepare('UPDATE prepaid_accounts SET balance_atomic=?').run('1'); const poor = await completion(f.base); assert.equal(poor.status, 402); assert.equal(calls, 1);
});

test('missing usage and incomplete streams debit nothing and release the credit', async t => {
  const f = await fixture({ fetchImpl: async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n') }); t.after(f.close); credit(f.db);
  const response = await completion(f.base); const text = await response.text(); assert.match(text, /incomplete/); assert.match(text, /charged_usdc":"0/);
  assert.equal(f.db.prepare('SELECT balance_atomic FROM prepaid_accounts').get().balance_atomic, '1000000'); assert.equal(f.db.prepare('SELECT state FROM prepaid_accounts').get().state, 'ready');
});

test('prepaid credits clamp max_tokens to model cap, honor max_completion_tokens, and support stream:false', async t => {
  const seen = [];
  const f = await fixture({
    fetchImpl: async (_url, options) => {
      const sent = JSON.parse(options.body);
      seen.push(sent);
      if (sent.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      return new Response(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'json-ok' } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { headers: { 'Content-Type': 'application/json' } });
    },
  });
  t.after(f.close); credit(f.db);
  const s1 = await completion(f.base); assert.equal(s1.status, 200); await s1.text();
  assert.equal(seen[0].max_tokens, 65536, 'default max_tokens clamps to model max output instead of 332k');
  const s2 = await fetch(`${f.base}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'TEST-MODEL', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 512, stream: false }) });
  assert.equal(s2.status, 200);
  assert.equal(seen[1].model, 'test-model');
  assert.equal(seen[1].max_tokens, 512);
  assert.equal(seen[1].max_completion_tokens, undefined);
  assert.equal((await s2.json()).choices[0].message.content, 'json-ok');
  assert.ok(Number(s2.headers.get('x-credit-charged-usdc')) > 0);
});

test('prepaid streaming falls back on live 429 and bills the served model', async t => {
  const db = new DatabaseSync(':memory:');
  const app = express(); app.use(express.json());
  const facilitator = { verify: async () => ({ isValid: true, payer: seller }), settle: async () => ({ success: true, network: 'eip155:8453', transaction: '0xabc', payer: seller }) };
  const calls = [];
  mountPrepaidStreaming({
    app, db, facilitator, sellerAddress: seller, endpoint, endpoints: [endpoint],
    modelIds: ['auto', 'tier-1', 'tier-2'],
    routeForModel: id => ({ upstreamUrl: 'http://upstream.test/v1/chat/completions', upstreamKey: 'secret', model: id === 'auto' ? 'tier-1' : id }),
    resolveCandidates: () => ['tier-1', 'tier-2'],
    shapeBody: body => body,
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    if (!String(url).startsWith('http://upstream.test/')) return origFetch(url, opts);
    const b = JSON.parse(opts.body);
    calls.push(b.model);
    if (b.model === 'tier-1') return Promise.resolve(new Response('{"error":{"code":429}}', { status: 429 }));
    return Promise.resolve(new Response('data: {"choices":[{"delta":{"content":"fallback-ok"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
  };
  t.after(async () => { globalThis.fetch = origFetch; await new Promise(r => server.close(r)); db.close(); });
  credit(db);
  const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], stream: true }) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-router-model'), 'tier-2');
  const txt = await res.text();
  assert.match(txt, /fallback-ok/);
  assert.match(txt, /"model":"tier-2"/);
  assert.deepEqual(calls, ['tier-1', 'tier-2']);
});
