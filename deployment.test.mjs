import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModelIds } from './server.mjs';
import { MAX_AUTHORIZED_ATOMIC } from './metering.mjs';

test('the live deployment catalog starts, retains Codex, and matches its billing ceiling', () => {
  const config = JSON.parse(readFileSync(new URL('./deployment-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalizeModelIds(config.modelIds), config.modelIds);
  assert.ok(config.modelIds.includes('codex-auto-review'));
  assert.deepEqual(config.modelIds.filter(model => model.startsWith('muse-')), [
    'muse-wonder-1.0',
    'muse-wonder-1.0-contributor',
  ]);
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'gpt-6.1-sol', 'muse-wonder-1.0', 'abliterated-model-large-v2']) assert.ok(config.modelIds.includes(model));
  for (const model of ['k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed']) assert.ok(config.modelIds.includes(model));
  assert.equal(config.kimiKey, undefined, 'the provider credential must not be stored in public configuration');
  assert.equal(config.ceilingAtomic, MAX_AUTHORIZED_ATOMIC);
  assert.equal(config.upstreamUrl, 'http://127.0.0.1:8317/v1/chat/completions');
  assert.equal(config.paymentMode, 'exact-after-answer');
});
