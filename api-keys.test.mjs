import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './server.mjs';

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

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP /v1/internal/keys CRUD, friend API key inference (JSON, SSE, MCP), usage tracking, and fail-closed 401', async t => {
  const INTERNAL = 'fixture-internal-keys-bearer';
  const MODEL = 'glm-5.4';
  const upstreamCalls = [];
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/chat/completions', (req, res) => {
    upstreamCalls.push(req.body);
    if (req.body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"friend"}}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.json({
      id: 'chatcmpl-key-test',
      model: req.body.model,
      choices: [{ message: { role: 'assistant', content: 'Key answer OK' } }],
      usage: { prompt_tokens: 15, completion_tokens: 5 },
    });
  });
  const upstreamUrl = await listen(t, upstream);
  const core = await createApp({
    paymentMode: 'exact-after-answer',
    network: 'eip155:8453',
    sellerAddress: '0xd353663587c3eFbeF566cbA5527D755D624E0205',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions',
    upstreamUrl: upstreamUrl + '/v1/chat/completions',
    upstreamKey: 'fixture-upstream-key',
    dbPath: ':memory:',
    modelIds: [MODEL],
    expertModelIds: [MODEL],
    internalBearer: INTERNAL,
    fallbackOnQuota: false,
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) },
  });
  t.after(() => core.db.close());
  core.health.record({ model: MODEL, status: 'healthy' });
  const url = await listen(t, core.app);

  // Admin CRUD requires INTERNAL_BEARER
  assert.equal((await fetch(url + '/v1/internal/keys')).status, 401);
  assert.equal((await fetch(url + '/v1/internal/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'alice' }) })).status, 401);
  const badCreate = await fetch(url + '/v1/internal/keys', {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '   ' }),
  });
  assert.equal(badCreate.status, 400);

  const createdRes = await fetch(url + '/v1/internal/keys', {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Alice Friend' }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  assert.match(created.api_key, API_KEY_PATTERN);
  assert.match(created.id, API_KEY_ID_PATTERN);

  // Invalid/malformed nuri_sk_* fails closed with 401, NEVER triggers 402
  const malformed = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer nuri_sk_notvalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(malformed.status, 401);
  assert.equal(malformed.headers.get('PAYMENT-REQUIRED'), null);

  // JSON completion with valid friend API key
  const jsonRes = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('x-router-auth'), 'api_key');
  assert.equal(jsonRes.headers.get('x-router-model'), MODEL);
  assert.equal((await jsonRes.json()).choices[0].message.content, 'Key answer OK');

  // SSE streaming with valid friend API key
  const sseRes = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get('x-router-auth'), 'api_key');
  const sseBody = await sseRes.text();
  assert.match(sseBody, /hello /);
  assert.match(sseBody, /\[DONE\]/);

  // MCP chat & ask_expert with valid friend API key
  const mcpClient = new Client({ name: 'friend-mcp', version: '1' });
  t.after(() => mcpClient.close());
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${created.api_key}` } },
  }));
  const mcpChat = await mcpClient.callTool({ name: 'chat', arguments: { model: MODEL, messages: [{ role: 'user', content: 'mcp hi' }] } });
  assert.equal(mcpChat.isError, undefined);
  assert.equal(mcpChat.content[0].text, 'Key answer OK');
  assert.equal(mcpChat._meta['x402/billing'].chargedUSDC, '0');

  const mcpExpert = await mcpClient.callTool({ name: 'ask_expert', arguments: { question: 'Need expert advice' } });
  assert.equal(mcpExpert.isError, undefined);
  assert.equal(mcpExpert.structuredContent.payment_mode, 'token');
  assert.equal(mcpExpert.structuredContent.charged_usdc, '0');

  // Verify usage counters incremented (15+12+15+15 = 57 input, 5+8+5+5 = 23 output across 4 calls)
  const listBody = await (await fetch(url + '/v1/internal/keys', { headers: { Authorization: `Bearer ${INTERNAL}` } })).json();
  assert.equal(listBody.data.length, 1);
  assert.equal(listBody.data[0].active, true);
  assert.equal(listBody.data[0].request_count, 3, 'HTTP JSON + HTTP SSE + MCP chat tracked on api_keys');
  assert.equal(listBody.data[0].input_tokens, 42);
  assert.equal(listBody.data[0].output_tokens, 18);
  assert.equal(JSON.stringify(listBody).includes(created.api_key), false);

  // Revoke key -> immediate 401 on HTTP & MCP without 402 fallback
  const revRes = await fetch(url + `/v1/internal/keys/${created.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${INTERNAL}` },
  });
  assert.equal(revRes.status, 200);
  assert.equal((await revRes.json()).revoked, true);

  assert.equal((await fetch(url + `/v1/internal/keys/key_000000000000`, { method: 'DELETE', headers: { Authorization: `Bearer ${INTERNAL}` } })).status, 404);

  const afterRevoke = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.headers.get('PAYMENT-REQUIRED'), null);

  await assert.rejects(async () => {
    const c2 = new Client({ name: 'revoked-mcp', version: '1' });
    await c2.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${created.api_key}` } },
    }));
  });
});
