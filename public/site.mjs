const PUBLISHED_ORIGIN = 'https://router.paymentrequired.com';
const initialized = new WeakMap();
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;

export function availabilityStatus(availability, unconfirmed = false) {
  if (unconfirmed || availability?.stale !== false || !validTime(availability?.checked_at)) return ['unknown', 'Unknown / stale'];
  switch (availability.status) {
    case 'healthy': return ['available', 'Available'];
    case 'quota_subscription':
    case 'quota_cooldown':
    case 'quota_unknown': return ['waiting', 'Waiting for reset / cooldown'];
    case 'payment_required': return ['funding', 'Funding required'];
    case 'forbidden':
    case 'unreachable':
    case 'upstream_error': return ['unavailable', 'Unavailable'];
    default: return ['unknown', 'Unknown / stale'];
  }
}

export function readModels(payload) {
  if (!payload || !Array.isArray(payload.data)) throw new Error('The catalog did not return a model list.');
  const seen = new Set();
  return payload.data.filter(model => {
    if (!model || typeof model.id !== 'string' || !model.id.trim() || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function filterModels(models, query, filter) {
  const needle = query.trim().toLowerCase();
  return models.filter(model => model.id.toLowerCase().includes(needle)
    && (filter !== 'coding' || /code|coding|devin/i.test(model.id)));
}

export function price(value, currency = 'USDC') {
  // Missing or malformed metadata is never a zero price. Keep decimal strings exact.
  if (currency !== 'USDC' || !['string', 'number'].includes(typeof value)
    || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(String(value))) return 'Not published';
  return `${value} USDC`;
}

const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;
export function upstreamBilling(value) {
  // How the operator pays for this model upstream. A missing field is never
  // presented as either basis.
  if (value === 'subscription') return 'Subscription';
  if (value === 'tokens') return 'Per token';
  if (value === 'x402') return 'Per call (x402)';
  return 'Not published';
}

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
  if (initialized.has(doc)) return initialized.get(doc);
  const get = id => doc.getElementById(id);
  const timers = doc.defaultView ?? globalThis;
  let models = [];
  let selectedId = '';
  let lastTestId = '';
  let testing = false;
  let unconfirmed = false;
  let loadingModels = null;
  let refreshTimer = null;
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
    if (selectedId !== model.id) lastTestId = '';
    selectedId = model.id;
    const availability = model.availability;
    if (lastTestId !== selectedId) {
      testResult.textContent = availability || unconfirmed
        ? `Provider observation: ${availabilityStatus(availability, unconfirmed)[1]}. Click Test for a text-answer check.`
        : 'No text-answer test yet.';
    }
    get('model-id').textContent = model.id;
    get('model-id').closest('.copy-area').querySelector('[role="status"]').textContent = '';
    const pricing = model.payment?.pricing;
    const rows = [
      ['Input / 1M tokens', price(pricing?.input_per_million, pricing?.currency)],
      ['Output / 1M tokens', price(pricing?.output_per_million, pricing?.currency)],
      ['Request fee', price(pricing?.request_fee, pricing?.currency)],
      ['Authorization ceiling', price(pricing?.max_authorized_usdc, pricing?.currency)],
      ['Upstream is paid', model.upstream_billing === 'subscription' ? 'Subscription (plan quota)' : model.upstream_billing === 'x402' ? 'Caller pays per call (x402)' : upstreamBilling(model.upstream_billing)],
    ];
    get('model-rates').replaceChildren(...rows.map(([label, value]) => {
      const row = doc.createElement('div');
      row.append(element('dt', label), element('dd', value));
      return row;
    }));
    const publicRoute = model.payment?.scheme === 'exact' && model.payment?.network === 'eip155:8453' && model.free !== true;
    testButton.disabled = testing || !publicRoute;
    testButton.setAttribute('title', publicRoute ? 'Run a fixed public mini-test' : 'Token-only models show cached provider observations; public mini-tests are not enabled');
    get('model-route').textContent = publicRoute
      ? 'Pay with Lightning sats or direct Base USDC. Availability may change before your request.'
      : 'A public paid route is not confirmed by this entry. Missing payment metadata does not mean public free inference.';
    get('model-meta').textContent = Number.isSafeInteger(model.context_length) && model.context_length > 0
      ? `Published context: ${model.context_length.toLocaleString('en-US')} tokens. The ceiling is a limit, not a charge.`
      : 'Context limit not published. The ceiling is a limit, not a charge.';
    get('chat-command').textContent = unsignedCommand(publicRoute ? model.id : undefined);
  }

  function renderModels() {
    const matches = filterModels(models, search.value, filter.value);
    const time = value => {
      const date = new Date(value), today = new Date();
      const options = { hour: '2-digit', minute: '2-digit' };
      if (date.toDateString() !== today.toDateString()) Object.assign(options, { month: '2-digit', day: '2-digit' });
      if (date.getFullYear() !== today.getFullYear()) options.year = 'numeric';
      const node = element('time', date.toLocaleString(undefined, options));
      node.setAttribute('datetime', date.toISOString());
      node.setAttribute('title', date.toLocaleString());
      node.setAttribute('aria-label', date.toLocaleString());
      return node;
    };
    get('model-status-table').hidden = matches.length === 0;
    get('model-status-rows').replaceChildren(...matches.map(model => {
      const row = doc.createElement('tr');
      const name = element('th', model.id);
      name.setAttribute('scope', 'row');
      const availability = model.availability;
      const [kind, label] = availabilityStatus(availability, unconfirmed);
      const status = element('td', kind === 'waiting' ? 'Waiting' : label);
      status.setAttribute('data-status', kind);
      status.setAttribute('title', label);
      status.setAttribute('aria-label', label);
      const checked = element('td', 'Unknown');
      if (validTime(availability?.checked_at)) checked.replaceChildren(time(availability.checked_at));
      const reset = element('td', 'Unknown');
      if (validTime(availability?.resets_at_ms)) {
        const remaining = availability.resets_at_ms - Date.now();
        reset.replaceChildren(time(availability.resets_at_ms), element('small', remaining <= 0
          ? 'Recheck due'
          : `~${Math.ceil(remaining / 60000)} min`));
        reset.setAttribute('title', remaining <= 0 ? 'Reset due; recovery remains unconfirmed until a new check' : 'Estimated time remaining until the provider reset');
      }
      const basis = element('td', upstreamBilling(model.upstream_billing));
      basis.setAttribute('data-basis', model.upstream_billing ?? 'unknown');
      row.append(name, status, checked, reset, basis);
      return row;
    }));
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
    if (unconfirmed) modelStatus.textContent += ' Refresh failed. Retained observations and prices are stale / unconfirmed.';
    showModel();
  }

  function loadModels() {
    if (loadingModels) return loadingModels;
    loadingModels = refreshModels().finally(() => { loadingModels = null; });
    return loadingModels;
  }

  async function refreshModels() {
    retry.disabled = true;
    retry.textContent = 'Loading…';
    controls.setAttribute('aria-busy', 'true');
    modelStatus.textContent = models.length ? 'Refreshing status metadata…' : 'Loading the model catalog…';
    try {
      models = readModels(await fetchJSON('/v1/model-tests', fetcher));
      unconfirmed = false;
      renderModels();
      retry.textContent = 'Refresh models';
    } catch {
      unconfirmed = true;
      renderModels();
      if (!models.length) modelStatus.textContent = 'Could not load models. Availability and prices are unconfirmed. Retry or open the raw catalog.';
      retry.textContent = 'Retry loading models';
    } finally {
      retry.disabled = false;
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
    lastTestId = model;
    testing = true;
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
      testing = false;
      testButton.disabled = false;
      showModel();
    }
  }

  testButton.addEventListener('click', testModel);
  search.addEventListener('input', renderModels);
  filter.addEventListener('change', renderModels);
  select.addEventListener('change', showModel);
  retry.addEventListener('click', loadModels);
  healthRetry.addEventListener('click', loadHealth);
  function stopRefresh() {
    if (refreshTimer !== null) timers.clearInterval(refreshTimer);
    refreshTimer = null;
  }
  function startRefresh() {
    if (!doc.hidden && refreshTimer === null) {
      refreshTimer = timers.setInterval(() => { if (!doc.hidden) return loadModels(); }, 30000);
    }
  }
  doc.addEventListener('visibilitychange', () => {
    stopRefresh();
    if (!doc.hidden) {
      loadModels();
      startRefresh();
    }
  });
  timers.addEventListener?.('pagehide', stopRefresh);
  timers.addEventListener?.('pageshow', startRefresh);
  startRefresh();
  const ready = Promise.allSettled([loadModels(), loadHealth()]);
  initialized.set(doc, ready);
  return ready;
}

if (typeof document !== 'undefined') initSite();
