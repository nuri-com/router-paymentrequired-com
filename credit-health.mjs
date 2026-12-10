// Credit-probe health catalog for the x402 LLM router.
//
// The router's upstream (CLIProxyAPI on loopback, 127.0.0.1:8317) does not answer
// a depleted key with a plain 402. It reports STRUCTURED quota states, and those
// states are the only thing that tells the operator whether a model is usable
// right now, or when it will be again:
//
//   (a) HTTP 429 {error:{type:"usage_limit_reached", plan_type:"pro",
//       resets_at:<epoch seconds>, resets_in_seconds:<n>}}
//       -> the subscription quota is exhausted with an EXACT reset time.
//   (b) HTTP 429 {error:{code:"model_cooldown",
//       last_upstream_error:"usage_limit_reached: ..."}}
//       -> every credential backing THIS model is in cooldown.
//   plus 402 (the upstream wants money), 403 (credential refused) and 200 (fine).
//
// This module turns those signals into a per-model health catalog and mounts an
// INTERNAL bearer-only endpoint that reports it. That endpoint is deliberately
// NOT part of the x402 payment path: it never returns a 402/PAYMENT-REQUIRED
// header, never journals a payment and never settles anything.
//
// Probes use the configured upstream and can consume its quota or credits.
// They never bill a router customer or touch the payment journal.
import { timingSafeEqual } from 'node:crypto';

export const HEALTH_PATH = '/internal/health/credits';

export const PROBE_STATUSES = Object.freeze({
  healthy: 'healthy',
  quota_subscription: 'quota_subscription',
  quota_cooldown: 'quota_cooldown',
  quota_unknown: 'quota_unknown',
  payment_required: 'payment_required',
  forbidden: 'forbidden',
  unreachable: 'unreachable',
  upstream_error: 'upstream_error',
});

const SEVERITY = Object.freeze({
  healthy: 'ok',
  quota_subscription: 'warn',
  quota_cooldown: 'warn',
  quota_unknown: 'warn',
  payment_required: 'down',
  forbidden: 'down',
  unreachable: 'down',
  upstream_error: 'down',
});
export const HEALTH_SEVERITIES = Object.freeze([...new Set(Object.values(SEVERITY))]);
export const NEVER_PROBED = 'never_probed';

const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;

/** Public metadata is an allowlist; provider details stay in the internal catalog. */
export function publicAvailability(entry) {
  const checkedAt = timestamp(entry?.observed_at);
  const seconds = entry?.resets_in_seconds;
  const relativeReset = checkedAt !== null && Number.isSafeInteger(seconds) && seconds >= 0
    ? timestamp(checkedAt + seconds * 1000) : null;
  return {
    status: Object.hasOwn(PROBE_STATUSES, entry?.status) ? entry.status : NEVER_PROBED,
    checked_at: checkedAt,
    stale: entry?.stale !== false || checkedAt === null,
    resets_at_ms: timestamp(entry?.resets_at_ms) ?? relativeReset,
  };
}

export const PROBE_COST = 'No router payment; max_tokens:1 probe may consume upstream quota or credits';
const PROBE_BODY_BYTES = 65536;
const BEARER_PATTERN = /^Bearer\s+([A-Za-z0-9._-]+)$/i;
export const INTERNAL_BEARER_PATTERN = /^[A-Za-z0-9._-]{16,256}$/;

const epochSeconds = value => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]{0,9})$/.test(value)) return Number(value);
  return null;
};

/** The deepest error object of a probe payload, in any of the shapes the upstreams speak. */
export function readProbeError(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const direct = payload.error;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  if (typeof direct === 'string' && direct.trim()) return { message: direct };
  if (payload.type === 'error' && payload.error && typeof payload.error === 'object') return payload.error;
  if ((payload.code || payload.type) && payload.message) return { code: payload.code, type: payload.type, message: payload.message };
  return null;
}

/**
 * Maps one raw upstream probe response to a health status. Pure: no state, no IO,
 * so every quota signal the router must recognize is unit-testable in isolation.
 */
export function classifyProbe({ httpStatus, payload }) {
  const status = typeof httpStatus === 'number' ? Math.trunc(httpStatus) : 0;
  const error = readProbeError(payload);
  const message = payload?.choices?.[0]?.message;
  const content = message?.content;
  const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.some(call =>
    call?.type === 'function' && typeof call.function?.name === 'string' && call.function.name.length > 0);
  if (status >= 200 && status < 300 && !error && ((typeof content === 'string' && content.trim()) || hasToolCalls)) {
    return { status: PROBE_STATUSES.healthy, severity: SEVERITY.healthy, detail: hasToolCalls && !(typeof content === 'string' && content.trim()) ? 'upstream returned valid tool calls' : 'upstream answered the probe' };
  }
  const finishReason = payload?.choices?.[0]?.finish_reason;
  const completionTokens = Number(payload?.usage?.completion_tokens);
  if (status >= 200 && status < 300 && !error && (finishReason === 'length' || finishReason === 'max_tokens') && completionTokens > 0) {
    // Reasoning upstreams burn a tiny probe budget on thinking and return empty
    // content with finish_reason length. A CLIProxyAPI route can report
    // the same condition as max_tokens (its native naming). Token usage on a 2xx
    // proves credit and reachability; real-request failures still reclassify the
    // model live.
    return { status: PROBE_STATUSES.healthy, severity: SEVERITY.healthy, detail: 'upstream answered the probe (reasoning consumed the probe budget)' };
  }
  if (status === 429) {
    const rawErr = typeof error?.last_upstream_error === 'string' ? error.last_upstream_error : null;
    let resetsAt = epochSeconds(error?.resets_at);
    let resetsIn = epochSeconds(error?.resets_in_seconds);
    const hintText = [error?.reset_at, error?.reset_time, error?.quotaResetTimeStamp, error?.message, rawErr].filter(v => typeof v === 'string').join(' ');
    if (resetsAt === null) {
      const isoMatch = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/.exec(hintText);
      if (isoMatch) {
        const parsed = Date.parse(isoMatch[0]);
        if (Number.isFinite(parsed) && parsed > 0) resetsAt = Math.floor(parsed / 1000);
      }
    }
    if (resetsAt === null && resetsIn === null && hintText) {
      const rem = /(?:remaining=|resets?\s+(?:in|after)\s+)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(hintText);
      if (rem && (rem[1] || rem[2] || rem[3])) {
        resetsIn = Number(rem[1] || 0) * 3600 + Number(rem[2] || 0) * 60 + Number(rem[3] || 0);
      }
    }
    if (error?.type === 'usage_limit_reached') {
      // (a) The subscription quota, with the exact moment it resets.
      return {
        status: PROBE_STATUSES.quota_subscription, severity: SEVERITY.quota_subscription,
        detail: `subscription quota reached${error.plan_type ? ` (plan ${error.plan_type})` : ''}`,
        resets_at: resetsAt, resets_in_seconds: resetsIn,
        plan_type: typeof error.plan_type === 'string' ? error.plan_type : null,
      };
    }
    if (error?.code === 'model_cooldown') {
      // (b) Every credential backing this model is cooling down.
      return {
        status: PROBE_STATUSES.quota_cooldown, severity: SEVERITY.quota_cooldown,
        detail: 'all credentials for this model are in cooldown',
        ...(resetsAt !== null ? { resets_at: resetsAt } : {}),
        ...(resetsIn !== null ? { resets_in_seconds: resetsIn } : {}),
        last_upstream_error: rawErr,
      };
    }
    return {
      status: PROBE_STATUSES.quota_unknown, severity: SEVERITY.quota_unknown,
      detail: error?.message || 'rate limited',
      ...(resetsAt !== null ? { resets_at: resetsAt } : {}),
      ...(resetsIn !== null ? { resets_in_seconds: resetsIn } : {}),
    };
  }
  if (status === 402) return { status: PROBE_STATUSES.payment_required, severity: SEVERITY.payment_required, detail: error?.message || 'upstream demands payment' };
  if (status === 403) return { status: PROBE_STATUSES.forbidden, severity: SEVERITY.forbidden, detail: error?.message || 'credential refused' };
  if (error) return { status: PROBE_STATUSES.upstream_error, severity: SEVERITY.upstream_error, detail: error.message || 'upstream error' };
  if (status >= 200 && status < 300) return { status: PROBE_STATUSES.upstream_error, severity: SEVERITY.upstream_error, detail: 'probe answered with an error object' };
  return { status: PROBE_STATUSES.upstream_error, severity: SEVERITY.upstream_error, detail: `upstream http ${status}` };
}

/**
 * One credit probe: a single loopback call with max_tokens:1. Nothing is settled,
 * nothing is journaled and no payer is involved. `upstreamUrl` must already be the
 * loopback inference endpoint the router validates at startup.
 */
export async function probeModel({ model, upstreamModel = null, upstreamUrl, upstreamKey, timeoutMs = 60000, adaptiveThinking = false, thinkingConsuming = null, answerable = null, replyCheck = false, payloadOverride = null }) {
  const started = Date.now();
  try {
  // Answer-shaping rules, applied to the probe body exactly like a real request:
  // (a) answerable models must produce content, so thinking is switched off with the
  //     upstream's own switch and a real token budget is granted;
  // (b) adaptive-thinking models cannot disable thinking, so their own effort control
  //     plus a budget that can still emit content is used;
  // (c) everything else gets the classic 1-token shape.
  const isAnswerable = answerable instanceof Set && answerable.has(String(model).toLowerCase());
  const isThinkingConsuming = thinkingConsuming instanceof Set && thinkingConsuming.has(String(model).toLowerCase());

  const probeBody = isAnswerable
    ? { model: upstreamModel ?? model, messages: [{ role: 'user', content: 'credit probe' }], max_tokens: 64, thinking: { type: 'disabled' }, stream: false }
    : adaptiveThinking
      ? { model: upstreamModel ?? model, messages: [{ role: 'user', content: 'credit probe' }], max_tokens: 16, output_config: { effort: 'low' }, stream: false }
      : isThinkingConsuming
        ? { model: upstreamModel ?? model, messages: [{ role: 'user', content: 'credit probe' }], max_tokens: 256, reasoning_effort: 'low', stream: false }
        : { model: upstreamModel ?? model, messages: [{ role: 'user', content: 'credit probe' }], max_tokens: 1, reasoning_effort: 'low', stream: false };
  if (replyCheck) {
    probeBody.messages = [{ role: 'user', content: 'Reply with exactly OK.' }];
    probeBody.max_tokens = 64;
  }
  // Per-route payload overrides (e.g. the direct AllModels provider order) must reach
  // the probe too, or a probe would exercise a different upstream selection than a call.
  if (payloadOverride && typeof payloadOverride === 'object') Object.assign(probeBody, payloadOverride);
  const response = await fetch(upstreamUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` },
    // A small probe still consumes upstream resources; no customer is billed.
    body: JSON.stringify(probeBody),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (text.length > PROBE_BODY_BYTES) throw new Error('Oversized probe response');
  let payload = null;
  try { payload = text.length ? JSON.parse(text) : null; } catch { payload = null; }
  const classified = classifyProbe({ httpStatus: response.status, payload });
  return {
    model, http_status: response.status, payload,
    latency_ms: Date.now() - started,
    unparsed_body: payload === null && text.length ? text.slice(0, 256) : null,
    ...classified,
  };
  } catch (error) {
    return { model, status: PROBE_STATUSES.unreachable, severity: 'down', http_status: null,
      latency_ms: Date.now() - started,
      detail: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'probe timed out' : 'probe failed' };
  }
}

/**
 * Per-model health catalog. Entries expire and then go stale, so an operator
 * reading the internal endpoint always knows whether a status is current.
 * Probes are deduplicated and concurrency-capped; a probe failure is recorded,
 * never thrown, so the catalog is always answerable.
 */
export function createCreditHealthCatalog({ ttlMs = 60_000, staleMs = 300_000, minProbeIntervalMs = 5_000, maxConcurrentProbes = 4, staleMsFor = null } = {}) {
  if (!Number.isInteger(ttlMs) || ttlMs < 1000) throw new Error('ttlMs must be at least 1000ms');
  if (!Number.isInteger(staleMs) || staleMs < ttlMs) throw new Error('staleMs must be at least ttlMs');
  if (!Number.isInteger(minProbeIntervalMs) || minProbeIntervalMs < 0) throw new Error('minProbeIntervalMs must be non-negative');
  if (!Number.isInteger(maxConcurrentProbes) || maxConcurrentProbes < 1) throw new Error('maxConcurrentProbes must be at least 1');
  const entries = new Map();
  const inflight = new Map();
  let seq = 0;
  let running = 0;

  const record = result => {
    const now = Date.now();
    const observed = {
      model: result.model,
      status: result.status,
      severity: SEVERITY[result.status] ?? 'down',
      http_status: result.http_status ?? null,
      detail: result.detail ?? 'no detail',
      observed_at: now,
      expires_at: now + ttlMs,
      // Per-model window: rarely probed routes (free tier) must not go stale between sweeps.
      stale_after: now + (staleMsFor?.(result.model) ?? staleMs),
      resets_at: result.resets_at ?? null,
      resets_at_ms: result.resets_at !== undefined && result.resets_at !== null
        ? result.resets_at * 1000
        : (Number.isSafeInteger(result.resets_in_seconds) && result.resets_in_seconds >= 0 && result.resets_in_seconds <= 8.64e12 ? now + result.resets_in_seconds * 1000 : null),
      resets_in_seconds: result.resets_in_seconds ?? null,
      last_upstream_error: result.last_upstream_error ?? null,
      plan_type: result.plan_type ?? null,
      latency_ms: result.latency_ms ?? null,
      probe_seq: ++seq,
      cost: PROBE_COST,
      unparsed_body: result.unparsed_body ?? null,
    };
    entries.set(observed.model, observed);
    return observed;
  };

  /** Probes one model, or returns a fresh enough entry without calling the upstream. */
  async function probe(model, ctx = {}) {
    const existing = entries.get(model);
    const now = Date.now();
    if (!ctx.force && existing && now - existing.observed_at < minProbeIntervalMs) return { ...existing, deduped: true };
    const pending = inflight.get(model);
    if (pending) return pending;
    if (running >= maxConcurrentProbes) {
        // Capacity bound: keep the last known state rather than blocking the caller.
        return existing ? { ...existing, deduped: true, reason: 'probe capacity reached' } : { model, status: NEVER_PROBED, severity: 'unknown', reason: 'probe capacity reached' };
    }
    running++;
    const run = Promise.resolve().then(async () => {
      try {
        const route = ctx.routeForModel ? ctx.routeForModel(model) : ctx;
        const result = await probeModel({ model, upstreamModel: route.upstreamModel ?? null, upstreamUrl: route.upstreamUrl, upstreamKey: route.upstreamKey, payloadOverride: route.payload ?? null, timeoutMs: ctx.timeoutMs, adaptiveThinking: ctx.adaptiveThinking?.has?.(model) ?? false, thinkingConsuming: ctx.thinkingConsuming ?? null, answerable: ctx.answerable ?? null });
        // An in-flight probe must not erase newer real-request failure feedback.
        if (entries.get(model) !== existing) return entries.get(model);
        return record(result);
      } catch (error) {
        return record({ model, status: PROBE_STATUSES.unreachable, http_status: null, latency_ms: Date.now() - now, detail: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'probe timed out' : 'probe failed' });
      } finally { running--; inflight.delete(model); }
    });
    inflight.set(model, run);
    return run;
  }

  /** Probes a model list with bounded concurrency; never rejects. */
  async function probeAll(models, ctx = {}) {
    const ids = [...new Set([...(models ?? [])].filter(id => typeof id === 'string' && id.length))];
    const results = [];
    const capacity = ctx.background ? Math.max(1, maxConcurrentProbes - 1) : maxConcurrentProbes;
    for (const id of ids) {
      // A requested health check must actually run, not return never_probed just
      // because the background sweep currently owns the available slots.
      while (running >= capacity && !inflight.has(id)) await Promise.race(inflight.values());
      results.push(probe(id, ctx).catch(() => ({ model: id, status: NEVER_PROBED, severity: 'unknown' })));
    }
    return Promise.all(results);
  }

  /** One entry, with live `stale`/`expired` flags; `null` when never observed. */
  function get(model) {
    const entry = entries.get(model);
    if (!entry) return null;
    const now = Date.now();
    return { ...entry, expired: now > entry.expires_at, stale: now > entry.stale_after };
  }

  /** Catalog snapshot for a model list, including never-probed models. */
  function snapshot(models) {
    return [...(models ?? [])].map(model => {
      const entry = get(model);
      return entry ?? { model, status: NEVER_PROBED, severity: 'unknown', observed_at: null, cost: PROBE_COST };
    });
  }

  /** Buckets the catalog; unknown holds the models that were never probed. */
  function summary(models) {
    // `unknown` holds the models that were never probed, so it is always reported.
  const buckets = Object.fromEntries([...HEALTH_SEVERITIES, 'unknown'].map(severity => [severity, []]));
    for (const entry of snapshot(models)) buckets[entry.severity]?.push(entry.model);
    return { generated_at: Date.now(), counts: Object.fromEntries(Object.entries(buckets).map(([key, list]) => [key, list.length])), ...buckets };
  }

  // Drops a cached entry so the next probe re-reads the upstream on demand.
  function forget(model) { return entries.delete(model); }

  /** Advertise only fresh successful observations. Unknown or stale is not proof
   *  of availability; a failed model cannot reappear merely because time passed. */
  function servable(models) {
    return [...(models ?? [])].filter(model => {
      const entry = get(model);
      return entry?.severity === 'ok' && !entry.stale;
    });
  }

  return { probe, probeAll, get, snapshot, summary, record, forget, servable, get size() { return entries.size; } };
}

/** Constant-time bearer comparison; a missing or differently-sized token never matches. */
export function bearerTokenMatches(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string' || received.length !== expected.length || received.length === 0) return false;
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

export function readBearerToken(req) {
  const header = req.get('authorization');
  if (typeof header !== 'string') return null;
  const match = BEARER_PATTERN.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Mounts the INTERNAL credit-health endpoint. The route is only registered when an
 * internal bearer is configured, so without one the surface does not exist at all.
 * It answers no x402 challenge, journals nothing and settles nothing: a valid
 * internal bearer grants access to health metadata ONLY and never to an answer.
 * Must be registered before the app's 404 catch-all.
 */
export function mountCreditHealth(app, { catalog, modelIds, internalBearer, upstreamUrl, upstreamKey, probeTimeoutMs, routeForModel, adaptiveThinking, thinkingConsuming, answerable }) {
  if (!app || typeof app.get !== 'function') throw new Error('mountCreditHealth requires an express app');
  if (!catalog || typeof catalog.snapshot !== 'function') throw new Error('mountCreditHealth requires a credit health catalog');
  if (!Array.isArray(modelIds) || !modelIds.length) throw new Error('mountCreditHealth requires the priced model ids');
  if (!INTERNAL_BEARER_PATTERN.test(internalBearer ?? '')) throw new Error('Internal bearer must be 16–256 letters, digits, dots, underscores or hyphens');
  const ids = [...modelIds];
  const ctx = { upstreamUrl, upstreamKey, timeoutMs: probeTimeoutMs, routeForModel, adaptiveThinking, thinkingConsuming, answerable };
  app.get(HEALTH_PATH, async (req, res) => {
    // TTL-fresh entries are normally deduped; `force` re-probes on demand.
    if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
    let models = ids;
    if (typeof req.query.model === 'string' && req.query.model.length) {
      if (!ids.includes(req.query.model)) return res.status(404).json({ error: 'Unknown model' });
      models = [req.query.model];
    }
    let probed = null;
    if (req.query.probe === '1') {
      probed = await catalog.probeAll(models, { ...ctx, force: req.query.force === '1' });
      models = probed.map(entry => entry.model);
    }
    res.status(200).json({
      status: 'ok',
      surface: 'internal-bearer',
      payment_required: false,
      generated_at: Date.now(),
      upstream: upstreamUrl ? new URL(upstreamUrl).host + new URL(upstreamUrl).pathname : null,
      probed: probed ? probed.map(entry => ({ model: entry.model, status: entry.status, deduped: !!entry.deduped })) : null,
      summary: catalog.summary(models),
      models: catalog.snapshot(models),
    });
  });
}
