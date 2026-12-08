// Pi provider discovery for the Nuri router. Chat authentication and baseUrl stay
// in models.json; this extension only refreshes the public configured catalog.
const CATALOG_URL = 'https://router.paymentrequired.com/v1/models?all=1';
const THINKING_LEVELS = { off: 'none', minimal: 'low', low: 'low', medium: 'low', high: 'high', xhigh: 'max', max: 'max' };
const positiveInteger = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
const price = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

export function toPiModels(payload) {
  if (!payload || !Array.isArray(payload.data)) throw new Error('Router catalog must contain a data array');
  const ids = new Set();
  return payload.data.map(model => {
    if (!model || typeof model.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/:-]{0,63}$/.test(model.id)) throw new Error('Router catalog contains an invalid model ID');
    if (ids.has(model.id)) throw new Error(`Router catalog contains duplicate model ID: ${model.id}`);
    ids.add(model.id);
    const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : [];
    const reasoning = ['reasoning_effort', 'reasoning', 'thinking'].some(name => parameters.includes(name));
    const pricing = model.payment?.pricing ?? {};
    return {
      id: model.id,
      name: model.id,
      reasoning,
      ...(reasoning ? { thinkingLevelMap: THINKING_LEVELS } : {}),
      input: ['text'],
      cost: {
        input: price(pricing.input_per_million),
        output: price(pricing.output_per_million),
        cacheRead: 0,
        cacheWrite: 0,
      },
      contextWindow: positiveInteger(model.context_length ?? model.top_provider?.context_length, 128000),
      maxTokens: positiveInteger(model.max_completion_tokens ?? model.top_provider?.max_completion_tokens, 16384),
      compat: { supportsDeveloperRole: false },
    };
  });
}

export async function refreshRouterModels({ signal, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(CATALOG_URL, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error(`Router catalog refresh failed with HTTP ${response.status}`);
  return toPiModels(await response.json());
}

export default function (pi) {
  pi.registerProvider('paymentrequired', {
    name: 'Nuri Router',
    api: 'openai-completions',
    refreshModels: refreshRouterModels,
  });
}
