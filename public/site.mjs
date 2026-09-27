const PUBLISHED_ORIGIN = 'https://router.paymentrequired.com';
const CODEX_MODEL = 'codex-auto-review';

export function readModels(payload) {
  if (!payload || !Array.isArray(payload.data)) throw new Error('The catalog did not return a model list.');
  const seen = new Set();
  return payload.data.filter(model => {
    if (!model || typeof model.id !== 'string' || !model.id.trim() || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  }).sort((a, b) => {
    if (a.id === CODEX_MODEL) return -1;
    if (b.id === CODEX_MODEL) return 1;
    return a.id.localeCompare(b.id);
  });
}

export function filterModels(models, query, filter) {
  const needle = query.trim().toLowerCase();
  return models.filter(model => model.id.toLowerCase().includes(needle)
    && (filter !== 'coding' || /codex|code|coding|devin/i.test(model.id)));
}

export function price(value, currency = 'USDC') {
  // Missing or malformed metadata is never a zero price. Keep decimal strings exact.
  if (currency !== 'USDC' || !['string', 'number'].includes(typeof value)
    || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(String(value))) return 'Not published';
  return `${value} USDC`;
}

const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;
export function unsignedCommand(modelId = 'MODEL_ID_FROM_CATALOG') {
  const body = JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'Say hello.' }], max_tokens: 64, stream: false });
  return `# Run once per NEW request. Keep this shell open.
# Keep the key and returned invoice private.
router_request_id="$(node -p 'crypto.randomUUID()')"
curl -sS -i ${PUBLISHED_ORIGIN}/v1/chat/completions \\
  -H 'Content-Type: application/json' \\
  -H "Idempotency-Key: $router_request_id" \\
  --data-raw ${shellQuote(body)}`;
}

export async function fetchJSON(path, fetcher = globalThis.fetch) {
  const response = await fetcher(path, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export async function copyText(target, status, clipboard = globalThis.navigator?.clipboard) {
  try {
    if (!clipboard?.writeText) throw new Error('Clipboard unavailable');
    await clipboard.writeText(target.textContent);
    status.textContent = 'Copied.';
  } catch {
    // Keep the original visible text available when clipboard permission is denied.
    try {
      target.focus();
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Clipboard unavailable. Text selected; press Command+C or Ctrl+C, or use your device’s Copy action.';
    } catch {
      status.textContent = 'Clipboard unavailable. Select the visible text and copy it manually.';
    }
  }
}

export function initSite(doc = document, fetcher = globalThis.fetch) {
  const get = id => doc.getElementById(id);
  let models = [];
  let selectedId = '';
  const search = get('model-search');
  const filter = get('model-filter');
  const select = get('model-select');
  const modelStatus = get('models-status');
  const retry = get('models-retry');
  const healthRetry = get('health-retry');
  const testButton = get('model-test');
  const testResult = get('test-result');
  const controls = get('model-controls');
  const catalog = get('catalog');
  const element = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text;
    return node;
  };

  for (const button of doc.querySelectorAll('[data-copy]')) {
    button.hidden = false;
    button.addEventListener('click', () => copyText(get(button.dataset.copy), button.closest('.copy-area').querySelector('[role="status"]')));
  }
  controls.hidden = false;
  healthRetry.hidden = false;

  function showModel() {
    const model = models.find(item => item.id === select.value);
    if (!model) return;
    selectedId = model.id;
    const availability = model.availability;
    testResult.textContent = availability
      ? `Provider observation: ${availability.status}${availability.stale ? ' (stale)' : ''}. Click Test for a text-answer check.`
      : 'No text-answer test yet.';
    get('model-id').textContent = model.id;
    get('model-id').closest('.copy-area').querySelector('[role="status"]').textContent = '';
    const pricing = model.payment?.pricing;
    const rows = [
      ['Input / 1M tokens', price(pricing?.input_per_million, pricing?.currency)],
      ['Output / 1M tokens', price(pricing?.output_per_million, pricing?.currency)],
      ['Request fee', price(pricing?.request_fee, pricing?.currency)],
      ['Authorization ceiling', price(pricing?.max_authorized_usdc, pricing?.currency)],
    ];
    get('model-rates').replaceChildren(...rows.map(([label, value]) => {
      const row = doc.createElement('div');
      row.append(element('dt', label), element('dd', value));
      return row;
    }));
    const publicRoute = model.payment?.scheme === 'exact' && model.payment?.network === 'eip155:8453' && model.free !== true;
    get('model-route').textContent = publicRoute
      ? 'Listed for direct Base USDC payment. Availability may change before your request.'
      : 'A public paid route is not confirmed by this entry. Missing payment metadata does not mean public free inference.';
    get('model-meta').textContent = Number.isSafeInteger(model.context_length) && model.context_length > 0
      ? `Published context: ${model.context_length.toLocaleString('en-US')} tokens. The ceiling is a limit, not a charge.`
      : 'Context limit not published. The ceiling is a limit, not a charge.';
    get('chat-command').textContent = unsignedCommand(publicRoute ? model.id : undefined);
  }

  function renderModels() {
    const matches = filterModels(models, search.value, filter.value);
    select.replaceChildren(...matches.map(model => {
      const option = element('option', model.id);
      option.value = model.id;
      return option;
    }));
    catalog.hidden = matches.length === 0;
    if (!matches.length) {
      modelStatus.textContent = models.length
        ? 'No matching models. Clear the search or choose All models.'
        : 'No models returned. Availability is not confirmed; refresh later or inspect the raw catalog.';
      get('chat-command').textContent = unsignedCommand();
      return;
    }
    select.value = matches.some(model => model.id === selectedId) ? selectedId : matches[0].id;
    modelStatus.textContent = `${matches.length} of ${models.length} configured models. Select one to inspect rates and test its response.`;
    showModel();
  }

  async function loadModels() {
    if (retry.disabled) return;
    retry.disabled = true;
    retry.textContent = 'Loading…';
    search.disabled = true;
    filter.disabled = true;
    controls.setAttribute('aria-busy', 'true');
    catalog.hidden = true;
    modelStatus.textContent = 'Loading the model catalog…';
    get('codex-status').textContent = 'Checking the current catalog…';
    get('chat-command').textContent = unsignedCommand();
    try {
      models = readModels(await fetchJSON('/v1/model-tests', fetcher));
      get('codex-status').textContent = models.some(model => model.id === CODEX_MODEL)
        ? 'Listed in the latest catalog.'
        : 'Not returned by the current catalog; availability is not confirmed.';
      renderModels();
      retry.textContent = 'Refresh models';
    } catch (error) {
      models = [];
      select.replaceChildren();
      modelStatus.textContent = `Could not load models (${error.message}). Availability and prices are unconfirmed. Retry or open the raw catalog.`;
      get('codex-status').textContent = 'Availability could not be checked.';
      retry.textContent = 'Retry loading models';
    } finally {
      retry.disabled = false;
      search.disabled = false;
      filter.disabled = false;
      controls.setAttribute('aria-busy', 'false');
    }
  }

  async function loadHealth() {
    if (healthRetry.disabled) return;
    healthRetry.disabled = true;
    get('health-status').textContent = 'Checking /healthz…';
    try {
      const health = await fetchJSON('/healthz', fetcher);
      if (typeof health?.status !== 'string' || !health.status.trim()) throw new Error('Status not published');
      get('health-status').textContent = `Service reports: ${health.status} · Checked ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (error) {
      get('health-status').textContent = `Service status unavailable (${error.message}). Model availability and payment status are not inferred.`;
    } finally {
      healthRetry.disabled = false;
    }
  }

  async function testModel() {
    if (testButton.disabled || !models.some(model => model.id === selectedId)) return;
    const model = selectedId;
    testButton.disabled = true;
    testResult.textContent = `Testing ${model}… This can take 20 seconds.`;
    try {
      const response = await fetcher('/v1/model-tests', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }), credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(25000),
      });
      const result = await response.json();
      if (selectedId !== model) return;
      if (!response.ok) {
        testResult.textContent = response.status === 429
          ? `Public tests are busy or the shared budget is used. Retry in ${Math.max(1, Math.ceil((Number(result.retry_after_seconds) || 60) / 60))} minute(s). No model failure is inferred.`
          : `Test unavailable (HTTP ${response.status}). Model status is unconfirmed.`;
        return;
      }
      if (result.model !== model || !Number.isFinite(result.checked_at)) throw new Error('Invalid test response');
      const labels = { healthy: 'Answer received', no_answer: 'No text answer within the small test budget', quota_subscription: 'Subscription credits exhausted', quota_cooldown: 'Provider cooldown', quota_unknown: 'Provider rate limit', payment_required: 'Provider requires funding', forbidden: 'Provider access denied', unreachable: 'Provider unreachable or timed out', upstream_error: 'Provider error or empty response' };
      const label = result.status === 'healthy' && (!result.answered || !result.answer) ? 'No text answer confirmed' : labels[result.status] || 'Unconfirmed result';
      testResult.textContent = `${label} · ${result.cached ? 'Cached result (up to 60 seconds)' : 'New test'} · ${new Date(result.checked_at).toLocaleTimeString()} · ${result.latency_ms} ms${result.answered && result.answer ? ` · Reply: ${result.answer}` : ''}`;
    } catch {
      if (selectedId === model) testResult.textContent = 'Test did not complete. Model status is unconfirmed; retry may return the saved result.';
    } finally {
      testButton.disabled = false;
    }
  }

  testButton.addEventListener('click', testModel);
  search.addEventListener('input', renderModels);
  filter.addEventListener('change', renderModels);
  select.addEventListener('change', showModel);
  retry.addEventListener('click', loadModels);
  healthRetry.addEventListener('click', loadHealth);
  return Promise.allSettled([loadModels(), loadHealth()]);
}

if (typeof document !== 'undefined') initSite();
