import { createHash, randomBytes } from 'node:crypto';

export const API_KEY_PREFIX = 'nuri_sk_';
export const API_KEY_PATTERN = /^nuri_sk_[0-9a-f]{48}$/;
export const API_KEY_ID_PATTERN = /^key_[0-9a-f]{12}$/;

export const isApiKeyCandidate = token =>
  typeof token === 'string' && token.startsWith(API_KEY_PREFIX);

const VALID_NAME_PATTERN = /^[^\r\n\t]{1,80}$/;

const sha256 = value => createHash('sha256').update(value).digest('hex');

const toNonNegSafeInt = value =>
  Number.isSafeInteger(value) && value >= 0 ? value : 0;

/**
 * Create a SQLite-backed store for Nuri API keys (`nuri_sk_*`).
 * Plaintext secrets are returned only on creation; only SHA-256 hashes are persisted.
 */
export function createApiKeysStore(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('createApiKeysStore requires a sqlite database with exec() and prepare()');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT,
      last_used_at TEXT,
      request_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0
    );
  `);

  const insertKeyStmt = db.prepare(`
    INSERT INTO api_keys (id, name, key_prefix, key_hash)
    VALUES (?, ?, ?, ?)
  `);
  const selectCreatedAtStmt = db.prepare(`
    SELECT created_at FROM api_keys WHERE id = ?
  `);
  const listKeysStmt = db.prepare(`
    SELECT id, name, key_prefix, created_at, revoked_at, last_used_at,
           request_count, input_tokens, output_tokens
    FROM api_keys
    ORDER BY created_at DESC, rowid DESC
  `);
  const selectForRevokeStmt = db.prepare(`
    SELECT id, revoked_at FROM api_keys WHERE id = ?
  `);
  const revokeKeyStmt = db.prepare(`
    UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?
  `);
  const selectForVerifyStmt = db.prepare(`
    SELECT id, name, key_prefix, revoked_at FROM api_keys WHERE key_hash = ?
  `);
  const recordUsageStmt = db.prepare(`
    UPDATE api_keys
    SET request_count = request_count + 1,
        input_tokens = input_tokens + ?,
        output_tokens = output_tokens + ?,
        last_used_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  function create(name) {
    if (typeof name !== 'string') {
      throw new Error('API key name must be a string');
    }
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      throw new Error('API key name must be between 1 and 80 characters');
    }
    if (!VALID_NAME_PATTERN.test(trimmed)) {
      throw new Error('API key name must not contain tabs or newlines');
    }

    const id = 'key_' + randomBytes(6).toString('hex');
    const apiKey = API_KEY_PREFIX + randomBytes(24).toString('hex');
    const keyPrefix = apiKey.slice(0, 16) + '...';
    const keyHash = sha256(apiKey);

    insertKeyStmt.run(id, trimmed, keyPrefix, keyHash);
    const row = selectCreatedAtStmt.get(id);

    return {
      id,
      name: trimmed,
      api_key: apiKey,
      key_prefix: keyPrefix,
      created_at: row.created_at,
    };
  }

  function list() {
    return listKeysStmt.all().map(row => ({
      id: row.id,
      name: row.name,
      key_prefix: row.key_prefix,
      active: row.revoked_at === null,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
      last_used_at: row.last_used_at,
      request_count: row.request_count,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
    }));
  }

  function revoke(id) {
    if (typeof id !== 'string' || !API_KEY_ID_PATTERN.test(id)) {
      return null;
    }
    const existing = selectForRevokeStmt.get(id);
    if (!existing) {
      return null;
    }
    if (existing.revoked_at !== null) {
      return {
        id,
        revoked: true,
        already_revoked: true,
        revoked_at: existing.revoked_at,
      };
    }

    revokeKeyStmt.run(id);
    const updated = selectForRevokeStmt.get(id);
    return {
      id,
      revoked: true,
      already_revoked: false,
      revoked_at: updated.revoked_at,
    };
  }

  function verify(token) {
    if (typeof token !== 'string' || !API_KEY_PATTERN.test(token)) {
      return null;
    }
    const row = selectForVerifyStmt.get(sha256(token));
    if (!row || row.revoked_at !== null) {
      return null;
    }
    return {
      id: row.id,
      name: row.name,
      key_prefix: row.key_prefix,
    };
  }

  function recordUsage(id, usage = {}) {
    if (typeof id !== 'string') {
      return;
    }
    const inputTokens = toNonNegSafeInt(usage?.input_tokens);
    const outputTokens = toNonNegSafeInt(usage?.output_tokens);
    recordUsageStmt.run(inputTokens, outputTokens, id);
  }

  return { create, list, revoke, verify, recordUsage };
}
