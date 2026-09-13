import { readFileSync } from 'node:fs';
import { encodePaymentSignatureHeader, decodePaymentRequiredHeader } from '@x402/core/http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

// No signing, depositing or paying. The only submitted signature is provably invalid.
const config = JSON.parse(readFileSync(new URL(process.argv.includes('--mainnet') ? './deployment-mainnet.json' : './deployment.json', import.meta.url)));
const body = { model: 'subs/gpt-6-astra', max_tokens: 8, messages: [{ role: 'user', content: 'Reply OK' }] };
const send = (payload, headers = {}) => fetch(config.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
const unpaid = await send(body);
assert.equal(unpaid.status, 402);
const quote = decodePaymentRequiredHeader(unpaid.headers.get('PAYMENT-REQUIRED'));
assert.equal(quote.x402Version, 2);
assert.equal(quote.accepts.length, 1);
assert.equal(quote.accepts[0].network, config.network);
assert.equal(quote.accepts[0].amount, '1000');
assert.equal(quote.accepts[0].payTo, config.sellerAddress);
assert.equal(quote.resource.url, config.endpoint);
const bearer = await send(body, { Authorization: 'Bearer not-a-payment' });
assert.equal(bearer.status, 402);
const invalidModel = await send({ ...body, model: 'unpriced' });
assert.equal(invalidModel.status, 400);
const malformed = await send(body, { 'PAYMENT-SIGNATURE': 'not-json' });
assert.equal(malformed.status, 402);
const nonce = `0x${randomBytes(32).toString('hex')}`;
const now = Math.floor(Date.now() / 1000);
const badSignature = {
  x402Version: 2, accepted: quote.accepts[0], resource: quote.resource,
  payload: { signature: `0x${'00'.repeat(65)}`, authorization: { from: config.testPayer, to: config.sellerAddress, value: '1000', validAfter: '0', validBefore: String(now + 604900), nonce } },
};
const rejected = await send(body, { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(badSignature) });
assert.equal(rejected.status, 402);
const rejection = await rejected.json();
console.log(JSON.stringify({ endpoint: config.endpoint, unpaid: unpaid.status, bearerWithoutPayment: bearer.status, unpricedModel: invalidModel.status, malformedPayment: malformed.status, realFacilitatorInvalidSignature: { status: rejected.status, body: rejection }, quote, paymentMade: false }, null, 2));
