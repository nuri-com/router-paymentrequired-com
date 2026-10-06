import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createApp } from './server.mjs';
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
  assert.equal(spec.servers[0].url, 'https://router.paymentrequired.com');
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
  assert.equal(spec.externalDocs.url, 'https://router.paymentrequired.com/docs');
  const docs = read('./public/docs.html');
  assert.ok(docs.includes('/v1/gateway/chat/completions') && docs.includes('0.010000 USDC'));
  assert.ok(docs.includes('funded Circle Gateway balance') && docs.includes('Idempotency-Key'));
  assert.ok(docs.includes('support@nuri.com'));
  assert.ok(read('./public/index.html').includes('href="/openapi.json"'));
  assert.ok(read('./public/llms.txt').includes('[OpenAPI 3.1](https://router.paymentrequired.com/openapi.json)'));
});
test('all declared paid operations have typed request schemas and honest protocol metadata', () => {
  const operations = Object.values(spec.paths).flatMap(path => Object.values(path)).filter(op => op['x-payment-info']);
  assert.equal(operations.length, 2, 'Gateway chat and paid orbs');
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


test('deployed app wiring serves OpenAPI aliases and docs without payment', async t => {
  const core = await createApp({paymentMode:'exact-after-answer',network:'eip155:8453',sellerAddress:config.sellerAddress,endpoint:config.endpoint,modelIds:config.modelIds,upstreamKey:'unfunded-fixture-key',dbPath:':memory:',facilitator:{getSupported:async()=>({kinds:[{x402Version:2,scheme:'exact',network:'eip155:8453'}]}),verify:async()=>{throw Error('unexpected verification')},settle:async()=>{throw Error('unexpected settlement')}}});
  const server=core.app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(r=>server.close(r));core.db.close()});
  const origin=`http://127.0.0.1:${server.address().port}`;
  for(const path of ['/openapi.json','/.well-known/openapi.json']){
    const response=await fetch(origin+path);assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/json/);
    assert.deepEqual(await response.json(),spec);
    assert.match(response.headers.get('link'),/service-desc/);
  }
  const docs=await fetch(origin+'/docs');assert.equal(docs.status,200);assert.match(await docs.text(),/API documentation/);
  assert.equal(core.db.prepare('SELECT count(*) AS n FROM gateway_chat_nonces').get().n,0);
});

test('OpenAPI paid orbs route matches the deployment config and the token routes are free', () => {
  const orbs = spec.paths['/v1/orbs'].post;
  assert.deepEqual(orbs['x-payment-info'], { price: { mode: 'fixed', currency: 'USDC', amount: Number(config.orbs.priceUSDC).toFixed(6) }, protocols: [{ x402: {} }] });
  const schema = orbs.requestBody.content['application/json'].schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['model', 'task', 'ttl_s']);
  assert.deepEqual(schema.properties.model.enum, config.orbs.models);
  assert.equal(schema.properties.ttl_s.maximum, config.orbs.maxTtlS);
  assert.ok(orbs.responses['402'].headers['PAYMENT-REQUIRED']);
  for (const path of ['/v1/orbs/{id}', '/v1/orbs/{id}/result', '/v1/orbs/limits']) {
    for (const op of Object.values(spec.paths[path])) assert.equal(op['x-payment-info'], undefined, `${path} is free`);
  }
  assert.ok(!JSON.stringify(spec).includes('sslip.io'), 'single public hostname');
  assert.ok(!JSON.stringify(spec).includes('/v1/internal'), 'owner routes are not advertised');
  const llms = read('./public/llms.txt');
  assert.ok(llms.includes('https://router.paymentrequired.com/v1/orbs') && llms.includes(`${config.orbs.priceUSDC} USDC`));
});
