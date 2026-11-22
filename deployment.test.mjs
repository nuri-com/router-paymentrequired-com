import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModelIds } from './server.mjs';
import { MAX_AUTHORIZED_ATOMIC } from './metering.mjs';

test('the live deployment catalog starts, excludes ChatGPT/Codex- and Claude-backed models, and matches its billing ceiling', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalizeModelIds(config.modelIds), config.modelIds);
  assert.equal(config.modelIds.length, 11, 'the catalog is exactly the 10 configured paid IDs plus Gemini 4 Neon on the subscription proxy');
  assert.ok(config.modelIds.includes('gemini-4-neon-xhigh'), 'Gemini 4 Neon rides the CPA subscription upstream');
  assert.deepEqual(config.blockrunModelIds, [], 'no paid BlockRun models while the subscription proxy serves Neon');
  for (const model of ['codex-auto-review', 'gpt-6.1-sol', 'gpt-daybreak-blue-latest']) assert.ok(!config.modelIds.includes(model));
  // Claude is retired: the whole organization returns 503 auth_unavailable (OAuth
  // permission_error) upstream. No Claude id may survive in ANY catalog set, or a
  // caller picks a model that can never answer.
  const claude = ['claude-fable-5-1', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'];
  for (const list of ['modelIds', 'expertModelIds', 'adaptiveThinkingModelIds', 'answerableModelIds'])
    assert.deepEqual(config[list].filter(model => model.startsWith('claude-')), [], `${list} carries no retired Claude id`);
  for (const model of claude) assert.ok(!config.modelIds.includes(model));
  const removedFreePrefixes = [
    'nvidia/nemotron-3-super-120b-a12b',
    'nvidia/nemotron-3.5-content-safety',
    'poolside/laguna-s-2.1',
    'poolside/laguna-xs-2.1',
  ];
  for (const prefix of removedFreePrefixes)
    assert.ok(!config.openrouterFreeModelIds.some(model => model.startsWith(`${prefix}:free`)), `${prefix}:free stays retired`);
  assert.equal(config.openrouterFreeModelIds.length, 5, 'the catalog is exactly the five configured free IDs');
  for (const model of ['cohere/north-mini-code:free', 'nvidia/nemotron-3.5-lightning:free'])
    assert.ok(config.openrouterFreeModelIds.includes(model));
  assert.deepEqual(config.expertModelIds, ['k3.1-pro'], 'the retired Claude expert slot falls back to the Kimi route');
  assert.deepEqual(config.modelIds.filter(model => model.startsWith('muse-')), []);
  for (const model of ['gemini-4-argon-high', 'deepseek-v4.1-flash-abliterated']) assert.ok(config.modelIds.includes(model));
  for (const model of ['atria-dawn-preview', 'abliterated-model-large-v2', 'devin-fable-5-1-high', 'devin-fusion', 'zai-glm-5.3', 'deepseek-chat', 'muse-wonder-full-1.0', 'k3', 'k3-256k']) assert.ok(!config.modelIds.includes(model));
  assert.deepEqual(config.abliteratedModelIds, [], 'the allmodels abliterated models use the CPA upstream, not the GPU abliteration key');
  assert.deepEqual(config.modelIds.filter(model => model.includes('abliterated')), [
    'deepseek-v4.1-flash-abliterated',
    'glm-5.3-abliterated',
    'glm-5.3-flash-abliterated',
  ], 'exactly the three configured abliterated allmodels IDs, all on the CPA route');
  assert.ok(config.orbs.models.every(model => config.modelIds.includes(model)));
  assert.ok(config.orbs.models.every(model => !model.startsWith('muse-')), 'quota-exhausted Muse must not be sold as an orb');
  for (const model of ['k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed']) assert.ok(config.modelIds.includes(model));
  assert.equal(config.kimiKey, undefined, 'the provider credential must not be stored in public configuration');
  assert.equal(config.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions');
  assert.equal(config.paymentMode, 'exact-after-answer');
});
