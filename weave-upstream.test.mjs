import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEAVE_BASE_URL,
  WEAVE_CHAT_URL,
  WEAVE_KEY_RE,
  WEAVE_MESSAGES_URL,
  WEAVE_MODELS,
  WEAVE_MODELS_URL,
  createWeaveClient,
  isWeaveModel,
  upstreamModelId,
} from './weave-upstream.mjs';

// Obviously fake key: it only has to satisfy the shape check, never a real credential.
const FAKE_KEY = 'weave-fixture-key-0123456789';

const CATALOG_IDS = [
  'claude-fable-5-2',
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'claude-fable-5-1',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-fable-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-opus-4-5-20251101',
  'claude-haiku-4-5-20251001',
];

function stubResponse({ ok = true, status = 200, body = {} } = {}) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
  };
}

function stubFetch(response, calls = []) {
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return { fetchImpl, calls };
}

test('WEAVE_KEY_RE accepts key-shaped strings and rejects everything else', () => {
  assert.equal(WEAVE_KEY_RE.test(FAKE_KEY), true);
  assert.equal(WEAVE_KEY_RE.test('a'.repeat(16)), true);
  assert.equal(WEAVE_KEY_RE.test('a'.repeat(512)), true);
  assert.equal(WEAVE_KEY_RE.test('abcd.ef-gh_ijklm'), true); // 16 chars, full charset

  assert.equal(WEAVE_KEY_RE.test('a'.repeat(15)), false); // too short
  assert.equal(WEAVE_KEY_RE.test('a'.repeat(513)), false); // too long
  assert.equal(WEAVE_KEY_RE.test('has space in it!!!!'), false);
  assert.equal(WEAVE_KEY_RE.test('has/slash/in/it!!!!!'), false);
  assert.equal(WEAVE_KEY_RE.test(''), false);
});

test('WEAVE_MODELS holds all 16 router ids and maps the two effort labels to base ids', () => {
  assert.equal(Object.keys(WEAVE_MODELS).length, 16);
  for (const id of CATALOG_IDS) {
    assert.equal(WEAVE_MODELS[id], id, `${id} must map to itself`);
  }
  assert.equal(WEAVE_MODELS['claude-opus-5-5-high'], 'claude-opus-5-5');
  assert.equal(WEAVE_MODELS['claude-sonnet-5-5-high'], 'claude-sonnet-5-5');
  // Weave's own `auto` must stay out: the router already has an `auto` mode.
  assert.equal(Object.hasOwn(WEAVE_MODELS, 'auto'), false);
  assert.equal(Object.isFrozen(WEAVE_MODELS), true);
});

test('isWeaveModel is an exact, case-sensitive own-property lookup', () => {
  assert.equal(isWeaveModel('claude-opus-5-5'), true);
  assert.equal(isWeaveModel('claude-opus-5-5-high'), true);
  assert.equal(isWeaveModel('claude-haiku-4-5-20251001'), true);

  assert.equal(isWeaveModel('auto'), false);
  assert.equal(isWeaveModel('Claude-Opus-5-5'), false);
  assert.equal(isWeaveModel('claude-opus-5-5 '), false);
  assert.equal(isWeaveModel('claude-opus-5'), true); // distinct catalog entry
  assert.equal(isWeaveModel('gpt-5'), false);
  assert.equal(isWeaveModel(''), false);
  assert.equal(isWeaveModel(undefined), false);
  assert.equal(isWeaveModel(null), false);
  assert.equal(isWeaveModel(42), false);
  // Inherited Object properties must not read as models.
  assert.equal(isWeaveModel('constructor'), false);
  assert.equal(isWeaveModel('toString'), false);
});

test('upstreamModelId maps known ids and returns null for unknown ones', () => {
  assert.equal(upstreamModelId('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(upstreamModelId('claude-opus-5-5-high'), 'claude-opus-5-5');
  assert.equal(upstreamModelId('claude-sonnet-5-5-high'), 'claude-sonnet-5-5');
  assert.equal(upstreamModelId('claude-opus-4-5-20251101'), 'claude-opus-4-5-20251101');

  // Unknown ids must never pass through to Weave unchanged.
  assert.equal(upstreamModelId('auto'), null);
  assert.equal(upstreamModelId('claude-opus-5-5-HIGH'), null);
  assert.equal(upstreamModelId('gpt-5'), null);
  assert.equal(upstreamModelId(''), null);
  assert.equal(upstreamModelId(undefined), null);
});

test('createWeaveClient rejects a missing or malformed key', () => {
  assert.throws(() => createWeaveClient(), /Valid WEAVE_API_KEY required/);
  assert.throws(() => createWeaveClient({}), /Valid WEAVE_API_KEY required/);
  assert.throws(() => createWeaveClient({ apiKey: '' }), /Valid WEAVE_API_KEY required/);
  assert.throws(() => createWeaveClient({ apiKey: 'short' }), /Valid WEAVE_API_KEY required/);
  assert.throws(() => createWeaveClient({ apiKey: 1234567890123456 }), /Valid WEAVE_API_KEY required/);
  assert.throws(() => createWeaveClient({ apiKey: null }), /Valid WEAVE_API_KEY required/);
});

test('createWeaveClient exposes urls, keys and the id mapper', () => {
  const client = createWeaveClient({ apiKey: FAKE_KEY, fetchImpl: async () => stubResponse() });

  assert.equal(WEAVE_BASE_URL, 'https://router.weaveos.com');
  assert.equal(WEAVE_CHAT_URL, 'https://router.weaveos.com/v1/chat/completions');
  assert.equal(WEAVE_MESSAGES_URL, 'https://router.weaveos.com/v1/messages');
  assert.equal(WEAVE_MODELS_URL, 'https://router.weaveos.com/v1/models');

  assert.equal(client.apiKey, FAKE_KEY);
  assert.equal(client.chatUrl, WEAVE_CHAT_URL);
  assert.equal(client.messagesUrl, WEAVE_MESSAGES_URL);
  assert.deepEqual(client.keys, Object.keys(WEAVE_MODELS));
  assert.equal(client.keys.length, 16);
  assert.equal(client.upstreamModelId('claude-sonnet-5-5-high'), 'claude-sonnet-5-5');
  assert.equal(client.upstreamModelId('auto'), null);
  assert.equal(typeof client.fetchModels, 'function');
});

test('fetchModels sends an authenticated GET and returns the catalog array', async () => {
  const data = [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5' }];
  const { fetchImpl, calls } = stubFetch(stubResponse({ body: { object: 'list', data } }));
  const client = createWeaveClient({ apiKey: FAKE_KEY, fetchImpl });

  const models = await client.fetchModels();
  assert.deepEqual(models, data);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, WEAVE_MODELS_URL);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('fetchModels throws on a non-200 response', async () => {
  const { fetchImpl, calls } = stubFetch(stubResponse({ ok: false, status: 401, body: { error: 'unauthorized' } }));
  const client = createWeaveClient({ apiKey: FAKE_KEY, fetchImpl });

  await assert.rejects(() => client.fetchModels(), /Weave models HTTP 401/);
  assert.equal(calls.length, 1);
});

test('fetchModels throws when the body has no data array', async () => {
  for (const body of [{}, { data: null }, { data: { id: 'claude-opus-5-5' } }, { error: { message: 'nope' } }, null]) {
    const { fetchImpl } = stubFetch(stubResponse({ body }));
    const client = createWeaveClient({ apiKey: FAKE_KEY, fetchImpl });
    await assert.rejects(() => client.fetchModels(), /Invalid Weave models catalog/);
  }
});

test('fetchModels propagates a transport error without swallowing it', async () => {
  const fetchImpl = async () => {
    throw new Error('socket hang up');
  };
  const client = createWeaveClient({ apiKey: FAKE_KEY, fetchImpl });
  await assert.rejects(() => client.fetchModels(), /socket hang up/);
});
