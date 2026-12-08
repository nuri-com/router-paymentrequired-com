import test from 'node:test';
import assert from 'node:assert/strict';
import registerProvider, { refreshRouterModels, toPiModels } from './pi-provider.mjs';

const fixture = {
  object: 'list',
  data: [
    {
      id: 'auto',
      context_length: 1000000,
      max_completion_tokens: 65536,
      supported_parameters: ['messages', 'reasoning_effort'],
      payment: { pricing: { input_per_million: '0.816', output_per_million: '3.162' } },
    },
    {
      id: 'text-model',
      top_provider: { context_length: 262144, max_completion_tokens: 8192 },
      supported_parameters: ['messages'],
      payment: { pricing: { input_per_million: '1', output_per_million: '3' } },
    },
  ],
};

test('Pi catalog mapping preserves IDs, limits, prices and thinking controls', () => {
  const models = toPiModels(fixture);
  assert.deepEqual(models.map(model => model.id), ['auto', 'text-model']);
  assert.equal(models[0].contextWindow, 1000000);
  assert.equal(models[0].maxTokens, 65536);
  assert.deepEqual(models[0].cost, { input: 0.816, output: 3.162, cacheRead: 0, cacheWrite: 0 });
  assert.equal(models[0].thinkingLevelMap.max, 'max');
  assert.equal(models[0].thinkingLevelMap.xhigh, 'max');
  assert.equal(models[0].reasoning, true);
  assert.equal(models[1].reasoning, false);
  assert.equal(models[1].thinkingLevelMap, undefined);
  assert.deepEqual(models[1].compat, { supportsDeveloperRole: false });
});

test('Pi catalog rejects malformed and duplicate model IDs', () => {
  for (const payload of [null, {}, { data: null }, { data: [{}] }, { data: [{ id: '' }] }, { data: [{ id: 'bad id' }] }]) {
    assert.throws(() => toPiModels(payload));
  }
  assert.throws(() => toPiModels({ data: [{ id: 'same' }, { id: 'same' }] }), /duplicate/);
});

test('Pi refresh performs exactly one cancellable public GET and no inference or payment call', async t => {
  const controller = new AbortController();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return Response.json(fixture);
  });
  const models = await refreshRouterModels({ signal: controller.signal });
  assert.equal(models.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://router.paymentrequired.com/v1/models?all=1');
  assert.equal(calls[0].options.method, undefined);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(calls[0].options.headers, { Accept: 'application/json' });
});

test('Pi refresh fails closed on HTTP and JSON errors', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
  await assert.rejects(refreshRouterModels({ signal: AbortSignal.timeout(1000) }), /HTTP 503/);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => new Response('not json', { status: 200 }));
  await assert.rejects(refreshRouterModels({ signal: AbortSignal.timeout(1000) }));
});

test('the extension registers only the paymentrequired provider refresh hook', async () => {
  let registration;
  registerProvider({ registerProvider: (name, config) => { registration = { name, config }; } });
  assert.equal(registration.name, 'paymentrequired');
  assert.equal(registration.config.api, 'openai-completions');
  assert.equal(registration.config.refreshModels, refreshRouterModels);
  assert.equal(registration.config.baseUrl, undefined, 'models.json keeps the caller endpoint');
  assert.equal(registration.config.apiKey, undefined, 'models.json keeps the caller credential');
});
