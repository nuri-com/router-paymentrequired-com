import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_ROUTER_URL,
  USAGE,
  formatKeyHeader,
  formatKeyRow,
  parseArgs,
  run,
} from './router-auth.mjs';

const BEARER = 'test-internal-bearer-value';
const FULL_KEY = 'nuri_sk_' + 'a'.repeat(48);

function collector() {
  const chunks = [];
  return { write: text => chunks.push(String(text)), text: () => chunks.join('') };
}

function harness(response, { env = {} } = {}) {
  const calls = [];
  const stdout = collector();
  const stderr = collector();
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (typeof response === 'function') return response(url, options);
    return response;
  };
  return {
    calls,
    stdout,
    stderr,
    options: {
      fetchImpl,
      env: { INTERNAL_BEARER: BEARER, ...env },
      stdout,
      stderr,
    },
  };
}

const jsonResponse = (status, body) => ({ status, text: async () => JSON.stringify(body) });

const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

test('parseArgs recognises help forms', () => {
  for (const argv of [[], ['help'], ['-h'], ['--help']]) {
    assert.deepEqual(parseArgs(argv), { kind: 'help' });
  }
});

test('parseArgs recognises the key verbs', () => {
  assert.deepEqual(parseArgs(['key', 'add', 'alice']), { kind: 'add', name: 'alice' });
  assert.deepEqual(parseArgs(['key', 'add', 'a.b_c-1']), { kind: 'add', name: 'a.b_c-1' });
  assert.deepEqual(parseArgs(['key', 'list']), { kind: 'list' });
  assert.deepEqual(parseArgs(['key', 'revoke', 'key_0123456789ab']), { kind: 'revoke', id: 'key_0123456789ab' });
});

test('parseArgs rejects invalid input without throwing', () => {
  const invalid = [
    ['nope'],
    ['key'],
    ['key', 'delete'],
    ['key', 'list', 'extra'],
    ['key', 'add'],
    ['key', 'add', 'alice', 'extra'],
    ['key', 'add', ''],
    ['key', 'add', 'x'.repeat(65)],
    ['key', 'add', 'has space'],
    ['key', 'add', 'semi;colon'],
    ['key', 'add', 'sl/ash'],
    ['key', 'revoke'],
    ['key', 'revoke', 'key_0123456789ab', 'extra'],
    ['key', 'revoke', 'key_ZZZ'],
    ['key', 'revoke', 'key_0123456789'],
    ['key', 'revoke', '0123456789ab'],
    ['key', 'revoke', 'key_0123456789ABC'],
  ];
  for (const argv of invalid) {
    const parsed = parseArgs(argv);
    assert.equal(parsed.kind, 'error', `expected error for ${JSON.stringify(argv)}`);
    assert.equal(typeof parsed.message, 'string');
    assert.ok(parsed.message.length > 0);
  }
});

test('parseArgs accepts a 64 character name and a 12 hex id', () => {
  assert.equal(parseArgs(['key', 'add', 'x'.repeat(64)]).kind, 'add');
  assert.equal(parseArgs(['key', 'revoke', 'key_ffffffffffff']).kind, 'revoke');
});

test('formatKeyRow renders an active entry', () => {
  const row = formatKeyRow({
    id: 'key_0123456789ab',
    name: 'alice',
    key_prefix: 'nuri_sk_01234567...',
    active: true,
    revoked_at: null,
    request_count: 12,
    input_tokens: 340,
    output_tokens: 900,
  });
  assert.match(row, /^key_0123456789ab\s+active\s+nuri_sk_01234567\.\.\.\s+12\s+340\s+900\s+alice$/);
});

test('formatKeyRow renders a revoked entry', () => {
  const row = formatKeyRow({
    id: 'key_fedcba987654',
    name: 'bob',
    key_prefix: 'nuri_sk_fedcba98...',
    active: false,
    revoked_at: '2026-12-10 10:00:00',
    request_count: 0,
    input_tokens: 0,
    output_tokens: 0,
  });
  assert.match(row, /^key_fedcba987654\s+revoked\s+nuri_sk_fedcba98\.\.\.\s+0\s+0\s+0\s+bob$/);
});

test('formatKeyRow never emits a full key or a hash', () => {
  const row = formatKeyRow({
    id: 'key_0123456789ab',
    name: 'alice',
    key_prefix: 'nuri_sk_01234567...',
    active: true,
    api_key: FULL_KEY,
    key_hash: 'd'.repeat(64),
  });
  assert.equal(row.includes(FULL_KEY), false);
  assert.equal(row.includes('d'.repeat(64)), false);
  assert.equal(row.includes('api_key'), false);
});

test('formatKeyHeader aligns with the row columns', () => {
  const header = formatKeyHeader();
  const row = formatKeyRow({
    id: 'key_0123456789ab',
    name: 'alice',
    key_prefix: 'nuri_sk_01234567...',
    active: true,
  });
  for (const column of ['ID', 'STATE', 'KEY PREFIX', 'REQUESTS', 'INPUT TOKENS', 'OUTPUT TOKENS', 'NAME']) {
    assert.ok(header.includes(column), `header missing ${column}`);
  }
  assert.equal(header.indexOf('STATE'), row.indexOf('active'));
  assert.equal(header.indexOf('NAME'), row.indexOf('alice'));
});

test('run() prints usage for help and no args', async () => {
  for (const argv of [[], ['help']]) {
    const h = harness(jsonResponse(200, {}));
    const code = await run(argv, h.options);
    assert.equal(code, 0);
    assert.equal(h.stdout.text(), USAGE);
    assert.equal(h.calls.length, 0);
  }
});

test('run() key add prints the key exactly once and posts the name', async () => {
  const created = {
    id: 'key_0123456789ab',
    name: 'alice',
    api_key: FULL_KEY,
    key_prefix: 'nuri_sk_aaaaaaaa...',
    created_at: '2026-12-10 10:00:00',
  };
  const h = harness(jsonResponse(201, created));
  const code = await run(['key', 'add', 'alice'], h.options);

  assert.equal(code, 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, DEFAULT_ROUTER_URL + '/v1/internal/keys');
  assert.equal(h.calls[0].options.method, 'POST');
  assert.equal(h.calls[0].options.body, JSON.stringify({ name: 'alice' }));
  assert.equal(h.calls[0].options.headers.Authorization, 'Bearer ' + BEARER);

  const out = h.stdout.text();
  assert.equal(countOccurrences(out, FULL_KEY), 1);
  assert.match(out, /shown once/i);
  assert.equal(h.stderr.text(), '');
});

test('run() key list renders rows and never prints a full key', async () => {
  const h = harness(jsonResponse(200, {
    object: 'list',
    data: [
      {
        id: 'key_0123456789ab',
        name: 'alice',
        key_prefix: 'nuri_sk_01234567...',
        active: true,
        revoked_at: null,
        request_count: 3,
        input_tokens: 30,
        output_tokens: 60,
      },
      {
        id: 'key_fedcba987654',
        name: 'bob',
        key_prefix: 'nuri_sk_fedcba98...',
        active: false,
        revoked_at: '2026-12-10 10:00:00',
        request_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        api_key: FULL_KEY,
        key_hash: 'd'.repeat(64),
      },
    ],
  }));
  const code = await run(['key', 'list'], h.options);

  assert.equal(code, 0);
  assert.equal(h.calls[0].options.method, 'GET');
  const out = h.stdout.text();
  assert.ok(out.includes(formatKeyHeader()));
  assert.ok(out.includes(formatKeyRow({
    id: 'key_0123456789ab',
    name: 'alice',
    key_prefix: 'nuri_sk_01234567...',
    active: true,
    request_count: 3,
    input_tokens: 30,
    output_tokens: 60,
  })));
  assert.match(out, /key_0123456789ab\s+active/);
  assert.match(out, /key_fedcba987654\s+revoked/);
  assert.equal(out.includes(FULL_KEY), false);
  assert.equal(out.includes('d'.repeat(64)), false);
});

test('run() key list handles an empty list', async () => {
  const h = harness(jsonResponse(200, { object: 'list', data: [] }));
  assert.equal(await run(['key', 'list'], h.options), 0);
  assert.match(h.stdout.text(), /\(no keys\)/);
});

test('run() key revoke succeeds and reports an already revoked key with exit 0', async () => {
  const fresh = harness(jsonResponse(200, { id: 'key_0123456789ab', revoked: true, already_revoked: false, revoked_at: '2026-12-10 10:00:00' }));
  assert.equal(await run(['key', 'revoke', 'key_0123456789ab'], fresh.options), 0);
  assert.equal(fresh.calls[0].url, DEFAULT_ROUTER_URL + '/v1/internal/keys/key_0123456789ab');
  assert.equal(fresh.calls[0].options.method, 'DELETE');
  assert.match(fresh.stdout.text(), /key_0123456789ab revoked at 2026-12-10 10:00:00/);

  const repeat = harness(jsonResponse(200, { id: 'key_0123456789ab', revoked: true, already_revoked: true, revoked_at: '2026-12-10 10:00:00' }));
  assert.equal(await run(['key', 'revoke', 'key_0123456789ab'], repeat.options), 0);
  assert.match(repeat.stdout.text(), /already revoked/);
});

test('run() reports a refused bearer on 401', async () => {
  const h = harness(jsonResponse(401, { error: 'Unauthorized' }));
  const code = await run(['key', 'list'], h.options);
  assert.equal(code, 1);
  assert.match(h.stderr.text(), /internal bearer was refused/i);
  assert.match(h.stderr.text(), /401/);
  assert.equal(h.stdout.text(), '');
});

test('run() reports status and body on a non-2xx response', async () => {
  const h = harness(jsonResponse(404, { error: 'API key not found' }));
  const code = await run(['key', 'revoke', 'key_0123456789ab'], h.options);
  assert.equal(code, 1);
  assert.match(h.stderr.text(), /HTTP 404/);
  assert.match(h.stderr.text(), /API key not found/);
  assert.equal(h.stdout.text(), '');
});

test('run() masks a key that leaks into an error body', async () => {
  const h = harness(jsonResponse(500, { error: 'boom', echo: FULL_KEY }));
  const code = await run(['key', 'add', 'alice'], h.options);
  assert.equal(code, 1);
  assert.equal(h.stderr.text().includes(FULL_KEY), false);
  assert.match(h.stderr.text(), /nuri_sk_\[redacted\]/);
});

test('run() fails with exit 1 when the network throws', async () => {
  const h = harness(() => { throw new Error('ECONNREFUSED'); });
  const code = await run(['key', 'list'], h.options);
  assert.equal(code, 1);
  assert.match(h.stderr.text(), /ECONNREFUSED/);
});

test('run() fails with exit 1 when add returns no api_key', async () => {
  const h = harness(jsonResponse(201, { id: 'key_0123456789ab', name: 'alice' }));
  const code = await run(['key', 'add', 'alice'], h.options);
  assert.equal(code, 1);
  assert.match(h.stderr.text(), /did not contain an api_key/);
});

test('run() requires INTERNAL_BEARER and makes no request', async () => {
  for (const env of [{}, { INTERNAL_BEARER: '' }, { INTERNAL_BEARER: '   ' }]) {
    const h = harness(jsonResponse(200, {}));
    const code = await run(['key', 'list'], { ...h.options, env });
    assert.equal(code, 2);
    assert.match(h.stderr.text(), /INTERNAL_BEARER/);
    assert.equal(h.calls.length, 0);
  }
});

test('run() rejects a bad name and a bad id before any network call', async () => {
  for (const argv of [['key', 'add', 'bad name'], ['key', 'add', ''], ['key', 'revoke', 'key_zzz'], ['nope']]) {
    const h = harness(jsonResponse(200, {}));
    const code = await run(argv, h.options);
    assert.equal(code, 2, `expected exit 2 for ${JSON.stringify(argv)}`);
    assert.equal(h.calls.length, 0);
    assert.equal(h.stdout.text(), '');
    assert.match(h.stderr.text(), /router-auth:/);
  }
});

test('run() strips a trailing slash from ROUTER_URL', async () => {
  const h = harness(jsonResponse(200, { object: 'list', data: [] }), { env: { ROUTER_URL: 'https://example.test///' } });
  assert.equal(await run(['key', 'list'], h.options), 0);
  assert.equal(h.calls[0].url, 'https://example.test/v1/internal/keys');
});
