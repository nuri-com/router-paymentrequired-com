import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModelIds } from './server.mjs';
import { MAX_AUTHORIZED_ATOMIC } from './metering.mjs';
import { tariffForModel } from './tariff.mjs';
import { WEAVE_MODELS, isWeaveModel } from './weave-upstream.mjs';

test('allmodels floor/nitro variants inherit the base tariff; ultrafast routes are configured', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  for (const base of ['deepseek-v4.1-flash-ultrafast', 'glm-5.3-flash-ultrafast', 'ergo-abliterated']) {
    for (const id of [base, `${base}-floor`, `${base}-nitro`]) assert.ok(config.modelIds.includes(id), `${id} is exposed`);
  }
  for (const base of ['kimi-k3.1-pro', 'glm-5.3-abliterated', 'qwen3.8-27b-abliterated', 'deepseek-v4.1-flash-abliterated', 'glm-5.3-flash-abliterated']) {
    const baseTariff = tariffForModel(base);
    for (const variant of ['floor', 'nitro']) {
      assert.deepEqual(tariffForModel(`${base}-${variant}`), baseTariff, `${base}-${variant} bills exactly like ${base}`);
    }
  }
});

const ANTIGRAVITY_MODELS = [
  'gpt-oss-120b-medium',
  'gemini-3-flash', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite', 'gemini-3.8-flash-high', 'gemini-3.8-flash-tiered',
  'gemini-4-neon-xhigh', 'gemini-4-hydrogen-xhigh', 'gemini-4-carbon-high',
];
// The two `claude-*-high` ids used to ride the Antigravity route and stayed retired.
// They are Weave Router ids now (token-billed), so they left the Antigravity list.

test('the live deployment excludes Antigravity and matches its billing ceiling', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalizeModelIds(config.modelIds), config.modelIds);
  assert.equal(config.modelIds.length, 60, 'auto + 11 Z.ai + 25 AllModels variants + 6 Kimi + 1 MiniMax + 16 Weave claude ids');
  assert.ok(config.modelIds.length <= 64, 'normalizeModelIds caps a deployment at 64 model ids');
  for (const model of ANTIGRAVITY_MODELS) assert.ok(!config.modelIds.includes(model), `${model} is not exposed`);
  assert.ok(config.modelIds.includes('auto') && config.fallbackOnQuota === false, 'strict availability is enforced for explicit models; auto uses tiered fallback');
  assert.ok(config.modelIds.includes('glm-5.4') && config.modelIds.includes('glm-5.3-flash'), 'Z.ai Coding Plan GLM 5.4 family is configured');
  assert.equal(config.autoTierOrder[0], 'minimax-m4');
  assert.equal(config.autoTierOrder[1], 'k3.1-pro');
  assert.ok(config.autoTierOrder.every(id => config.modelIds.includes(id) && id !== 'auto'));
  // The router publishes how every model is paid for upstream: subscription =
  // flat-rate plan quota, tokens = the AllModels catalog, paid per token.
  assert.deepEqual(config.subscriptionModelIds, [
    'glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4',
    'k3', 'k3-256k', 'k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed',
    'minimax-m4',
  ]);
  assert.equal(config.subscriptionModelIds.length + config.modelIds.filter(id => id !== 'auto' && !config.subscriptionModelIds.includes(id)).length, config.modelIds.length - 1, 'auto aside, every model is either subscription, tokens or x402');
  assert.deepEqual(config.x402ModelIds, [], 'no caller-paid x402 upstream is configured yet');
  assert.ok(config.x402ModelIds.every(id => !config.subscriptionModelIds.includes(id)), 'a model is never both a subscription and an x402 upstream');
  assert.ok(!config.subscriptionModelIds.includes('kimi-k3.1-pro'), 'kimi-k3.1-pro is the AllModels model paid per token, not the Kimi Coding subscription');
  for (const key of ['modelIds', 'autoTierOrder', 'expertModelIds', 'thinkingConsumingModelIds']) {
    assert.ok(config[key].every(id => !ANTIGRAVITY_MODELS.includes(id)), `${key} contains no Antigravity route`);
  }
  assert.ok(config.orbs.models.every(id => !ANTIGRAVITY_MODELS.includes(id)), 'Orbs contains no Antigravity route');
  assert.deepEqual(config.blockrunModelIds, [], 'no paid BlockRun models are enabled');
  for (const model of ['codex-auto-review', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-daybreak-blue-latest']) assert.ok(!config.modelIds.includes(model));
  // Weave Router is a first-class, token-billed upstream: every Weave id is priced,
  // listed and routed there, and none of them may claim a subscription plan.
  assert.equal(config.weaveModelIds.length, 16, 'the full Weave catalog is configured');
  assert.deepEqual([...config.weaveModelIds].sort(), Object.keys(WEAVE_MODELS).sort(), 'weaveModelIds matches the Weave registry exactly');
  for (const model of config.weaveModelIds) {
    assert.ok(config.modelIds.includes(model), `${model} is exposed`);
    assert.ok(isWeaveModel(model), `${model} is a Weave model id`);
    assert.ok(!config.subscriptionModelIds.includes(model), `${model} is billed per token, never by a subscription plan`);
    assert.ok(config.adaptiveThinkingModelIds.includes(model), `${model} rejects the injected reasoning_effort`);
  }
  for (const model of ['claude-fable-5-1', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high']) {
    assert.ok(config.modelIds.includes(model), `${model} is served again through Weave`);
  }
  assert.ok(config.subscriptionModelIds.every(id => !id.startsWith('claude-')), 'no claude id is a subscription model');
  assert.deepEqual(config.openrouterFreeModelIds, [], 'OpenRouter free models are removed completely');
  assert.deepEqual(config.expertModelIds, ['k3.1-pro', 'glm-5.4'], 'expert failover uses remaining healthy pools');
  assert.ok(config.expertModelIds.every(id => config.modelIds.includes(id)));
  assert.deepEqual(config.modelIds.filter(model => model.startsWith('muse-')), []);
  for (const model of ['deepseek-v4.1-flash-abliterated', 'deepseek-v4.1-flash-uncensored', 'glm-5.3', 'kimi-k3.1-pro']) {
    assert.ok(config.modelIds.includes(model), `${model} is exposed`);
  }
  for (const model of ['atria-dawn-preview', 'abliterated-model-large-v2', 'devin-fable-5-1-high', 'devin-fusion', 'zai-glm-5.3', 'deepseek-chat', 'muse-wonder-full-1.0']) assert.ok(!config.modelIds.includes(model));
  assert.deepEqual(config.abliteratedModelIds, [], 'the allmodels abliterated models use the CPA upstream, not the GPU abliteration key');
  assert.deepEqual(config.modelIds.filter(model => model.includes('abliterated')), [
    'deepseek-v4.1-flash-abliterated', 'ergo-abliterated', 'glm-5.3-abliterated',
    'glm-5.3-flash-abliterated', 'qwen3.8-27b-abliterated',
  ].flatMap(base => [base, `${base}-floor`, `${base}-nitro`]).sort(),
  'every abliterated allmodels base and its floor/nitro variants ride the CPA route');
  assert.deepEqual(config.orbs.models, ['glm-5.3-flash', 'glm-4.5-air']);
  assert.ok(config.orbs.models.every(model => config.modelIds.includes(model)));
  for (const risky of ['deepseek-v4.1-flash-abliterated', 'glm-5.3-flash-abliterated', 'k3.1-pro']) {
    assert.ok(!config.orbs.models.includes(risky), `expensive or cash-burn model ${risky} must not ride $0.05 flat orbs`);
  }
  for (const model of ['k3', 'k3-256k', 'k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed']) assert.ok(config.modelIds.includes(model));
  assert.ok(config.modelIds.includes('minimax-m4') && config.thinkingConsumingModelIds.includes('minimax-m4'), 'MiniMax M4 is configured as a thinking-consuming model');
  assert.equal(config.autoTierOrder.filter(id => id === 'minimax-m4').length, 1, 'MiniMax M4 appears once at the front of the auto order');
  assert.equal(config.kimiKey, undefined, 'the provider credential must not be stored in public configuration');
  assert.equal(config.minimaxKey, undefined, 'the MiniMax credential must not be stored in public configuration');
  assert.equal(config.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions');
  assert.equal(config.paymentMode, 'exact-after-answer');
});

test('the direct provider adapters are on and carry no credential', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.equal(config.directAdapters, true, 'the 36 ids now route straight to Z.ai and AllModels instead of CLIProxyAPI');
  assert.equal(config.zaiKey, undefined, 'the Z.ai credential must not be stored in public configuration');
  assert.equal(config.allmodelsKey, undefined, 'the AllModels credential must not be stored in public configuration');
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions', 'the loopback upstream stays configured as the fallback for ids without a direct route');
  // The 36 ids the direct adapters would take over: 11 Z.ai Coding Plan + 25 AllModels.
  const zai = ['glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4'];
  const allmodels = ['deepseek-v4.1-flash-abliterated', 'deepseek-v4.1-flash-ultrafast', 'deepseek-v4.1-flash-uncensored', 'ergo-abliterated', 'glm-5.3-abliterated', 'glm-5.3-flash-abliterated', 'glm-5.3-flash-ultrafast', 'kimi-k3.1-pro', 'qwen3.8-27b-abliterated'];
  for (const id of zai) assert.ok(config.modelIds.includes(id) && config.subscriptionModelIds.includes(id), `${id} is a Z.ai subscription model`);
  assert.deepEqual(allmodels.flatMap(id => (id === 'deepseek-v4.1-flash-uncensored' ? [id] : [id, `${id}-floor`, `${id}-nitro`])).filter(id => !config.modelIds.includes(id)), [], 'every AllModels base and variant id is configured');
  assert.equal(zai.length + allmodels.reduce((n, id) => n + (id === 'deepseek-v4.1-flash-uncensored' ? 1 : 3), 0), 36);
});
