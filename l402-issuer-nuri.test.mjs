import test from 'node:test';
import assert from 'node:assert/strict';
import { createIssuer, createPriceProvider, decodeBolt11 } from './l402-issuer-nuri.mjs';

const INVOICE = 'lnbc100n1p42du0kpp5px20k03mmmxk9vu9jccehhwzx8ntfy70l5het2jv3hagycj77kzssp58rher0th5pv8dc7hzkzxl359ay30zkqsy0cgetaujdcg04f9afcsxqzjcnp4qvyndeaqzman7h898jxm98dzkm0mlrsx36s93smrur7h0azyyuxc5rzjq25carzepgd4vqsyn44jrk85ezrpju92xyrk9apw4cdjh6yrwt5jgqqqqrt49lmtcqqqqqqqqqqq86qq9qcqzpudq6ds6rqv3qwdcxzuntypc8ymmzv59qyyssqxeumg7z0ayhjc99ey3sls6wsdp9zd4f6t572ys8ql7hmmvz9pvf59g65frl33qhxa06hlu3h86tp2fev369vfdltxx8a7pz2gseth6gpn0y4nt';
const HASH = '0994fb3e3bdecd62b38596319bddc231e6b493cffd2f95aa4c8dfa82625ef585';
const response = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const metadata = {
  tag: 'payRequest', callback: 'https://nuri.com/lnurl/callback/emino', minSendable: 1000, maxSendable: 1000000,
  metadata: JSON.stringify([['text/identifier', 'emino@nuri.com']]),
};

test('emino@nuri.com LNURL-pay determines the destination and returns verified invoice facts', async () => {
  const requests = [];
  const issuer = createIssuer({ fetchImpl: async (url, options) => {
    requests.push(String(url));
    if (requests.length === 1) return response(metadata);
    return response({ pr: INVOICE });
  } });
  const invoice = await issuer.createInvoice({ amountSats: 10 });
  assert.equal(requests[0], 'https://nuri.com/.well-known/lnurlp/emino');
  assert.equal(requests[1], 'https://nuri.com/lnurl/callback/emino?amount=10000');
  assert.equal(invoice.paymentHash, HASH);
  assert.equal(issuer.destination, 'emino@nuri.com');
});

test('fails closed on amount, identity, callback and HTTP mismatches', async () => {
  for (const changed of [
    { metadata: JSON.stringify([['text/identifier', 'someone-else@nuri.com']]) },
    { callback: 'https://evil.example/invoice' },
  ]) {
    const issuer = createIssuer({ fetchImpl: async () => response({ ...metadata, ...changed }) });
    await assert.rejects(() => issuer.createInvoice({ amountSats: 10 }), /mismatch|untrusted/);
  }
  const wrongAmount = createIssuer({ fetchImpl: async url => response(String(url).includes('.well-known') ? metadata : { pr: INVOICE }) });
  await assert.rejects(() => wrongAmount.createInvoice({ amountSats: 11 }), /amount mismatch/);
  const belowMinimum = createIssuer({ fetchImpl: async () => response(metadata) });
  await assert.rejects(() => belowMinimum.createInvoice({ amountSats: 0 }), /positive integer/);
});

test('the production minimum advertised by emino@nuri.com is enforced', async () => {
  const liveShape = { ...metadata, minSendable: 340000, maxSendable: 398780000 };
  const issuer = createIssuer({ fetchImpl: async () => response(liveShape) });
  await assert.rejects(() => issuer.createInvoice({ amountSats: 339 }), /340/);
});

test('price provider caches spot and labels stale fallback', async () => {
  let calls = 0, fail = false, now = 0;
  const provider = createPriceProvider({ now: () => now, fetchImpl: async () => {
    calls++; if (fail) throw new Error('offline');
    return response({ data: { amount: '100000', currency: 'USD' } });
  } });
  assert.equal((await provider()).usd_per_btc, 100000);
  await provider(); assert.equal(calls, 1);
  now = 61000; fail = true;
  assert.match((await provider()).source, /stale/);
});
