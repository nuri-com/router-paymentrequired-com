import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModelIds } from './server.mjs';
import { MAX_AUTHORIZED_ATOMIC } from './metering.mjs';
import { tariffForModel } from './tariff.mjs';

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
];
// Re-enabled 2026-12-05 on the new Antigravity account, all probed HTTP 200.
const ANTIGRAVITY_FRONTIER = [
  'gemini-4-neon-xhigh', 'gemini-4-hydrogen-xhigh', 'gemini-4-carbon-high',
  'claude-opus-5-5-high', 'claude-sonnet-5-5-high',
];

test('the live deployment enables the probed Antigravity frontier and matches its billing ceiling', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalizeModelIds(config.modelIds), config.modelIds);
  assert.equal(config.modelIds.length, 49, 'auto + 10 Z.ai + 26 allmodels/open-weights incl. floor/nitro + 6 Kimi + 1 MiniMax + 5 Antigravity frontier');
  for (const model of ANTIGRAVITY_FRONTIER) assert.ok(config.modelIds.includes(model), `${model} is exposed on the new Antigravity account`);
  assert.ok(config.modelIds.includes('auto') && config.fallbackOnQuota === false, 'strict availability is enforced for explicit models; auto uses tiered fallback');
  assert.ok(config.modelIds.includes('glm-5.4') && config.modelIds.includes('glm-5.3-flash'), 'Z.ai Coding Plan GLM 5.4 family is configured');
  assert.equal(config.autoTierOrder[0], 'k3.1-pro');
  assert.ok(config.autoTierOrder.every(id => config.modelIds.includes(id) && id !== 'auto'));
  // The router publishes how every model is paid for upstream: subscription =
  // flat-rate plan quota, tokens = the AllModels catalog, paid per token.
  assert.deepEqual(config.subscriptionModelIds, [
    'claude-opus-5-5-high', 'claude-sonnet-5-5-high',
    'gemini-4-carbon-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-neon-xhigh',
    'glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4',
    'k3', 'k3-256k', 'k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed',
    'minimax-m4',
  ]);
  assert.equal(config.subscriptionModelIds.length + config.modelIds.filter(id => id !== 'auto' && !config.subscriptionModelIds.includes(id)).length, config.modelIds.length - 1, 'auto aside, every model is either subscription or tokens');
  assert.ok(!config.subscriptionModelIds.includes('kimi-k3.1-pro'), 'kimi-k3.1-pro is the AllModels model paid per token, not the Kimi Coding subscription');
  for (const key of ['modelIds', 'autoTierOrder', 'expertModelIds', 'thinkingConsumingModelIds']) {
    assert.ok(config[key].every(id => !ANTIGRAVITY_MODELS.includes(id)), `${key} contains no Antigravity route`);
  }
  assert.ok(config.orbs.models.every(id => !ANTIGRAVITY_MODELS.includes(id)), 'Orbs contains no Antigravity route');
  assert.deepEqual(config.blockrunModelIds, [], 'no paid BlockRun models are enabled');
  for (const model of ['codex-auto-review', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-daybreak-blue-latest']) assert.ok(!config.modelIds.includes(model));
  for (const model of ['claude-fable-5-1', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-sonnet-5']) {
    assert.ok(!config.modelIds.includes(model), `${model} stays retired`);
  }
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
  assert.equal(config.autoTierOrder[1], 'minimax-m4', 'MiniMax M4 sits directly behind Kimi in the frontier order');
  assert.equal(config.kimiKey, undefined, 'the provider credential must not be stored in public configuration');
  assert.equal(config.minimaxKey, undefined, 'the MiniMax credential must not be stored in public configuration');
  assert.equal(config.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions');
  assert.equal(config.paymentMode, 'exact-after-answer');
});
