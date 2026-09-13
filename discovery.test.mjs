import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const spec = JSON.parse(read('./public/openapi.json'));
const config = JSON.parse(read('./deployment-direct.json'));
const route = spec.paths['/v1/gateway/chat/completions'].post;
function described(schema, path = 'request') {
  assert.ok(typeof schema.description === 'string' && schema.description.trim(), `${path} needs a description`);
  for (const [key, field] of Object.entries(schema.properties ?? {})) described(field, `${path}.${key}`);
  if (schema.items) described(schema.items, `${path}[]`);
}
test('OpenAPI declares the real Gateway route with complete described input and exact USDC price', () => {
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.servers[0].url, 'https://402.paymentrequired.com');
  assert.deepEqual(route['x-payment-info'], { price: { mode: 'fixed', currency: 'USDC', amount: '0.010000' }, protocols: [{ x402: {} }] });
  const content = route.requestBody.content['application/json'];
  described(content.schema);
  assert.equal(content.schema.additionalProperties, false);
  assert.deepEqual(content.schema.properties.model.enum, config.modelIds);
  assert.equal(content.schema.properties.max_tokens.maximum, 128);
  assert.equal(content.schema.properties.messages.maxItems, 16);
  assert.equal(content.schema.properties.stream.const, false);
  assert.ok(config.modelIds.includes(content.example.model));
  assert.ok(content.example.messages.length && content.example.max_tokens <= 128);
  for (const p of route.parameters ?? []) described(p.schema, p.name);
  assert.ok(route.responses['402'].headers['PAYMENT-REQUIRED']);
  assert.ok(route.responses['200'].headers['PAYMENT-RESPONSE']);
});
test('agent guidance, human contact and linked text docs are present and concise', () => {
  assert.ok(spec.info['x-guidance'].length > 100 && Buffer.byteLength(spec.info['x-guidance']) < 1000);
  assert.equal(spec.info.contact.email, 'support@nuri.com');
  assert.equal(spec.externalDocs.url, 'https://402.paymentrequired.com/docs');
  const docs = read('./public/docs.html');
  assert.ok(docs.includes('/v1/gateway/chat/completions') && docs.includes('0.010000 USDC'));
  assert.ok(docs.includes('funded Circle Gateway balance') && docs.includes('Idempotency-Key'));
  assert.ok(docs.includes('support@nuri.com'));
  assert.ok(read('./public/index.html').includes('href="/openapi.json"'));
  assert.ok(read('./public/llms.txt').includes('[OpenAPI 3.1](https://402.paymentrequired.com/openapi.json)'));
});
test('all declared paid operations have typed request schemas and honest protocol metadata', () => {
  const operations = Object.values(spec.paths).flatMap(path => Object.values(path)).filter(op => op['x-payment-info']);
  assert.equal(operations.length, 1);
  for (const op of operations) {
    const price = op['x-payment-info'].price;
    assert.match(price.amount, /^\d+\.\d{6}$/);
    assert.equal(price.currency, 'USDC');
    assert.ok(op['x-payment-info'].protocols.some(p => p.x402));
    assert.equal(op['x-payment-info'].protocols.some(p => p.mpp), false);
    described(op.requestBody.content['application/json'].schema);
    for (const response of Object.values(op.responses)) {
      assert.ok(response.description);
      assert.ok(response.content['application/json'].schema.type);
    }
  }
});
