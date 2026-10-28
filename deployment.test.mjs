import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModelIds } from './server.mjs';
import { MAX_AUTHORIZED_ATOMIC } from './metering.mjs';

test('the live deployment catalog starts, excludes ChatGPT/Codex-backed models, and matches its billing ceiling', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalizeModelIds(config.modelIds), config.modelIds);
  for (const model of ['codex-auto-review', 'gpt-6.1-sol', 'gpt-daybreak-blue-latest']) assert.ok(!config.modelIds.includes(model));
  assert.deepEqual(config.modelIds.filter(model => model.startsWith('muse-')), [
    'muse-wonder-1.0',
    'muse-wonder-1.0-contributor',
  ]);
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gemini-4-argon-high', 'muse-wonder-1.0', 'deepseek-v4.1-flash-abliterated']) assert.ok(config.modelIds.includes(model));
  for (const model of ['atria-dawn-preview', 'abliterated-model-large-v2', 'devin-fable-5-1-high', 'devin-fusion', 'zai-glm-5.3', 'deepseek-chat', 'muse-wonder-full-1.0', 'k3', 'k3-256k']) assert.ok(!config.modelIds.includes(model));
  assert.deepEqual(config.abliteratedModelIds, []);
  assert.ok(config.orbs.models.every(model => config.modelIds.includes(model)));
  assert.ok(config.orbs.models.every(model => !model.startsWith('muse-')), 'quota-exhausted Muse must not be sold as an orb');
  for (const model of ['k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed']) assert.ok(config.modelIds.includes(model));
  assert.equal(config.kimiKey, undefined, 'the provider credential must not be stored in public configuration');
  assert.equal(config.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions');
  assert.equal(config.paymentMode, 'exact-after-answer');
});
