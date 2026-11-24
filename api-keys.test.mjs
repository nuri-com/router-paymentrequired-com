import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  API_KEY_ID_PATTERN,
  API_KEY_PATTERN,
  API_KEY_PREFIX,
  createApiKeysStore,
  isApiKeyCandidate,
} from './api-keys.mjs';

function openMemoryStore(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, store: createApiKeysStore(db) };
}

test('createApiKeysStore validates db interface', () => {
  assert.throws(() => createApiKeysStore(null), TypeError);
  assert.throws(() => createApiKeysStore({}), TypeError);
  assert.throws(() => createApiKeysStore({ exec() {} }), TypeError);
});

test('create, verify, and list handle key lifecycle without leaking secrets', t => {
  const { db, store } = openMemoryStore(t);

  const first = store.create('  CI Runner  ');
  assert.match(first.id, API_KEY_ID_PATTERN);
  assert.equal(first.name, 'CI Runner');
  assert.match(first.api_key, API_KEY_PATTERN);
  assert.ok(first.api_key.startsWith(API_KEY_PREFIX));
  assert.equal(first.key_prefix, first.api_key.slice(0, 16) + '...');
  assert.equal(typeof first.created_at, 'string');
  assert.ok(first.created_at.length > 0);

  // Only SHA-256 hash is stored in SQLite, never plaintext secret.
  const expectedHash = createHash('sha256').update(first.api_key).digest('hex');
  const rawRow = db.prepare('SELECT key_hash FROM api_keys WHERE id = ?').get(first.id);
  assert.equal(rawRow.key_hash, expectedHash);

  const verified = store.verify(first.api_key);
  assert.deepEqual(verified, {
    id: first.id,
    name: 'CI Runner',
    key_prefix: first.key_prefix,
  });
  assert.equal('key_hash' in verified, false);
  assert.equal('api_key' in verified, false);

  // Invalid / unknown tokens fail verify cleanly.
  assert.equal(store.verify(null), null);
  assert.equal(store.verify(undefined), null);
  assert.equal(store.verify(12345), null);
  assert.equal(store.verify(''), null);
  assert.equal(store.verify(API_KEY_PREFIX + '0'.repeat(48)), null);
  assert.equal(store.verify(first.api_key.toUpperCase()), null);
  assert.equal(store.verify('0'.repeat(48)), null);

  const second = store.create('Local Dev');
  const listed = store.list();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, second.id);
  assert.equal(listed[1].id, first.id);

  for (const item of listed) {
    assert.equal(item.active, true);
    assert.equal(item.revoked_at, null);
    assert.equal(item.last_used_at, null);
    assert.equal(item.request_count, 0);
    assert.equal(item.input_tokens, 0);
    assert.equal(item.output_tokens, 0);
    assert.equal('key_hash' in item, false);
    assert.equal('api_key' in item, false);
  }

  const serialized = JSON.stringify(listed);
  assert.equal(serialized.includes(first.api_key), false);
  assert.equal(serialized.includes(second.api_key), false);
  assert.equal(serialized.includes(expectedHash), false);
});

test('revoke disables verification immediately and handles repeat/invalid IDs', t => {
  const { store } = openMemoryStore(t);
  const created = store.create('Disposable');

  const firstRevoke = store.revoke(created.id);
  assert.equal(firstRevoke.id, created.id);
  assert.equal(firstRevoke.revoked, true);
  assert.equal(firstRevoke.already_revoked, false);
  assert.equal(typeof firstRevoke.revoked_at, 'string');

  assert.equal(store.verify(created.api_key), null);

  const [listed] = store.list();
  assert.equal(listed.active, false);
  assert.equal(listed.revoked_at, firstRevoke.revoked_at);

  const secondRevoke = store.revoke(created.id);
  assert.deepEqual(secondRevoke, {
    id: created.id,
    revoked: true,
    already_revoked: true,
    revoked_at: firstRevoke.revoked_at,
  });

  assert.equal(store.revoke('key_000000000000'), null);
  assert.equal(store.revoke('not-a-key-id'), null);
  assert.equal(store.revoke(''), null);
  assert.equal(store.revoke(null), null);
  assert.equal(store.revoke(undefined), null);
  assert.equal(store.revoke(42), null);
});

test('recordUsage increments counters, sets last_used_at, and ignores unsafe values', t => {
  const { store } = openMemoryStore(t);
  const created = store.create('Usage Key');

  store.recordUsage(created.id, { input_tokens: 120, output_tokens: 45 });
  store.recordUsage(created.id, { input_tokens: 30, output_tokens: 5 });
  store.recordUsage(created.id, { input_tokens: -10, output_tokens: 1.5 });
  store.recordUsage(created.id, { input_tokens: Number.NaN, output_tokens: Number.POSITIVE_INFINITY });
  store.recordUsage(created.id, { input_tokens: '500', output_tokens: Number.MAX_SAFE_INTEGER + 1 });
  store.recordUsage(created.id, null);
  store.recordUsage(created.id);
  store.recordUsage('key_000000000000', { input_tokens: 99, output_tokens: 99 });

  const [row] = store.list();
  assert.equal(row.request_count, 7);
  assert.equal(row.input_tokens, 150);
  assert.equal(row.output_tokens, 50);
  assert.equal(typeof row.last_used_at, 'string');
  assert.ok(row.last_used_at.length > 0);
});

test('name validation enforces string, 1..80 trimmed chars, and no newlines or tabs', t => {
  const { store } = openMemoryStore(t);

  assert.throws(() => store.create(), /string/i);
  assert.throws(() => store.create(null), /string/i);
  assert.throws(() => store.create(123), /string/i);
  assert.throws(() => store.create(''), /1 and 80/);
  assert.throws(() => store.create('   \t  '), /1 and 80/);
  assert.throws(() => store.create('a'.repeat(81)), /1 and 80/);
  assert.throws(() => store.create('bad\nname'), /tabs or newlines/i);
  assert.throws(() => store.create('bad\rname'), /tabs or newlines/i);
  assert.throws(() => store.create('bad\tname'), /tabs or newlines/i);

  const single = store.create('x');
  assert.equal(single.name, 'x');
  const maxLen = store.create(' ' + 'z'.repeat(80) + ' ');
  assert.equal(maxLen.name, 'z'.repeat(80));
});

test('isApiKeyCandidate distinguishes nuri_sk_* from 48-hex prepaid keys and arbitrary strings', () => {
  const validCandidate = API_KEY_PREFIX + randomBytes(24).toString('hex');
  const prepaidKey = randomBytes(24).toString('hex');

  assert.equal(isApiKeyCandidate(validCandidate), true);
  assert.equal(isApiKeyCandidate('nuri_sk_short'), true);
  assert.equal(isApiKeyCandidate('nuri_sk_'), true);

  assert.equal(isApiKeyCandidate(prepaidKey), false);
  assert.equal(isApiKeyCandidate('a'.repeat(48)), false);
  assert.equal(isApiKeyCandidate('NURI_SK_' + 'a'.repeat(48)), false);
  assert.equal(isApiKeyCandidate('Bearer ' + validCandidate), false);
  assert.equal(isApiKeyCandidate(''), false);
  assert.equal(isApiKeyCandidate(null), false);
  assert.equal(isApiKeyCandidate(undefined), false);
  assert.equal(isApiKeyCandidate(123), false);
});
