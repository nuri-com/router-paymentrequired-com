// Weave Router upstream adapter (`https://router.weaveos.com`).
// Thin registry + direct route: Weave bills the operator's key, the router bills
// callers with its own tariff, so there is no upstream-cost metering here.
// The key is read from the environment at runtime (`WEAVE_API_KEY`); nothing in
// this module stores or defaults a credential.

export const WEAVE_BASE_URL = 'https://router.weaveos.com';
export const WEAVE_CHAT_URL = `${WEAVE_BASE_URL}/v1/chat/completions`;
export const WEAVE_MESSAGES_URL = `${WEAVE_BASE_URL}/v1/messages`;
export const WEAVE_MODELS_URL = `${WEAVE_BASE_URL}/v1/models`;

// Weave keys are opaque; accept the documented charset only so a misconfigured
// env file fails at client construction instead of at the first paid request.
export const WEAVE_KEY_RE = /^[A-Za-z0-9._-]{16,512}$/;

// Router id -> Weave id. The router keeps bare `claude-*` ids; the two `-high`
// entries are router-level effort labels that Weave does not know, so they map to
// the base model. Weave's own `auto` is deliberately absent: it would collide with
// the router's `auto` routing mode.
export const WEAVE_MODELS = Object.freeze({
  'claude-fable-5-2': 'claude-fable-5-2',
  'claude-haiku-5-5': 'claude-haiku-5-5',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
  'claude-opus-5-5': 'claude-opus-5-5',
  'claude-fable-5-1': 'claude-fable-5-1',
  'claude-opus-5': 'claude-opus-5',
  'claude-sonnet-5': 'claude-sonnet-5',
  'claude-fable-5': 'claude-fable-5',
  'claude-opus-4-8': 'claude-opus-4-8',
  'claude-opus-4-7': 'claude-opus-4-7',
  'claude-sonnet-4-6': 'claude-sonnet-4-6',
  'claude-opus-4-6': 'claude-opus-4-6',
  'claude-opus-4-5-20251101': 'claude-opus-4-5-20251101',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5-20251001',
  'claude-opus-5-5-high': 'claude-opus-5-5',
  'claude-sonnet-5-5-high': 'claude-sonnet-5-5',
});

/** Returns true when `id` is a router id served by Weave (exact, case-sensitive). */
export function isWeaveModel(id) {
  return typeof id === 'string' && Object.hasOwn(WEAVE_MODELS, id);
}

/** Maps a router id to its Weave id, or null when the id is not a Weave model. */
export function upstreamModelId(id) {
  if (!isWeaveModel(id)) return null;
  return WEAVE_MODELS[id];
}

/** Creates a thin HTTP client for the Weave Router. */
export function createWeaveClient({ apiKey, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== 'string' || !WEAVE_KEY_RE.test(apiKey)) throw new Error('Valid WEAVE_API_KEY required');
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl must be a function');

  async function fetchModels() {
    const response = await fetchImpl(WEAVE_MODELS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`Weave models HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new Error('Invalid Weave models catalog');
    return body.data;
  }

  return {
    apiKey,
    chatUrl: WEAVE_CHAT_URL,
    messagesUrl: WEAVE_MESSAGES_URL,
    keys: Object.keys(WEAVE_MODELS),
    upstreamModelId,
    fetchModels,
  };
}
