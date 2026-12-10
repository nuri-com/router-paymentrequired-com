// Exact-after-answer x402 billing (paymentMode: 'exact-after-answer').
//
// The answer is generated FIRST from the real upstream, its ACTUAL reported token
// usage is read, and only then is an exact x402 `exact` invoice for the metered
// amount returned as HTTP 402 / MCP PaymentRequired. The answer is withheld until
// that exact amount is settled through the PayAI x402 facilitator. The challenge
// resource is a unique URL carrying an opaque random token, so the cached answer
// can never be recovered from the (public) on-chain payment signature alone.
//
// Owned-wallet PoC: an unsigned request costs the provider one unpaid generation.
// The router puts no rate, concurrency or outstanding-quote limit on that path
// (removed 2026-12-05 on the operator's instruction, after a limit-free request
// path was mistaken for the cause of an upstream quota 429); it is NOT claimed
// that unsigned requests are free.
//
// No wallet keys, no signing and no money live here: the payer signs the exact
// invoice amount with the official x402 exact client and the official facilitator
// verifies + settles it. State is durable SQLite in the task DB, under new table
// names so previous payment rows are untouched.
import express from 'express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import { MAX_AUTHORIZED_ATOMIC, RATES, TARIFF, billUsage, formatAtomic, readUsage, withInvoice } from './metering.mjs';
import { billUsageForModel, modelTariffMap, ratesForModel, tariffForModel } from './tariff.mjs';
import { INTERNAL_BEARER_PATTERN, bearerTokenMatches, classifyProbe, createCreditHealthCatalog, mountCreditHealth, readBearerToken } from './credit-health.mjs';
import { mountMcp } from './mcp.mjs';
import { observeSseHealth } from './stream-health.mjs';
import { mountPublicModelTests } from './public-model-tests.mjs';
import { ABL_MODEL, mountAbliterated } from './abliterated.mjs';
import { createExpert } from './expert.mjs';
import { mountOrbs } from './orbs-gate.mjs';
import { createL402Rail, parseL402Authorization, parseMppAuthorization } from './l402.mjs';
import { mountPrepaidStreaming } from './prepaid-streaming.mjs';
import { BLOCKRUN_PREFIX } from './blockrun-upstream.mjs';
import { isNumesModel, upstreamNumesModelId } from './numes-upstream.mjs';
import { isWeaveModel } from './weave-upstream.mjs';
import { createApiKeysStore, isApiKeyCandidate } from './api-keys.mjs';
import { PREFERRED_AUTO_MODEL, prioritizeAutoModel, selectAutoCandidates } from './auto-router.mjs';
import { mountJobs } from './jobs.mjs';

export const POSTPRICED_MODE = 'exact-after-answer';
export const PAYAI_FACILITATOR = 'https://facilitator.payai.network';
export const BASE_NETWORK = 'eip155:8453';
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const QUOTE_TTL_MS = 10 * 60 * 1000;
const PATH = '/v1/chat/completions';
const AUTO_PATH = '/v1/auto/chat/completions';
const CEILING = BigInt(MAX_AUTHORIZED_ATOMIC);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;
const INVOICE_TOKEN = /^[0-9a-f]{48}$/;
// App version, read from package.json so the health endpoint and the README never
// drift apart. `built_at`/`built_by` come from the deploy env (see Dockerfile/run).
const APP_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || 'unknown'; } catch { return 'unknown'; } })();
// Context windows per model id, surfaced on /v1/models so OpenAI-compatible clients
// (Hermes, Goose, Cline, OpenCode) use full context instead of small fallbacks.
// Confirmed by the authenticated Kimi Coding /v1/models catalog and CPA upstream metadata.
const KIMI_CONTEXT = { 'k3.1-pro': 1048576, 'k3.1-pro-highspeed': 1048576, 'k3': 1048576, 'k3-256k': 262144, 'kimi-for-coding': 1048576, 'kimi-for-coding-highspeed': 262144 };
// MiniMax M Plan (coding-plan key, prefix sk-cp-) is a direct OpenAI-compatible
// upstream like Kimi. M4 always thinks (it cannot be switched off); the router
// ID maps to the vendor's capitalised upstream model ID. Context: MiniMax docs.
const MINIMAX_UPSTREAM = 'https://api.minimax.io/v1/chat/completions';
const MINIMAX_MODELS = { 'minimax-m4': 'MiniMax-M4' };
const MINIMAX_CONTEXT = { 'minimax-m4': 1000000 };
const ABLITERATED_CONTEXT = { 'abliterated-model-large-v2': 1000000, 'abliterated-model-large': 1000000, 'abliterated-model': 1000000 };
// Additional AllModels.io catalog entries (2026-12-04): three base models plus
// their :floor / :nitro routing variants. Context windows come from the
// authenticated AllModels /oai/models catalog; the variants share the base
// model's window. All of them bill on the base tariff until a cost-based
// override is added in tariff.mjs.
const ALLMODELS_EXTRA_CONTEXT = {
  'ergo-abliterated': 1048576,
  'deepseek-v4.1-flash-ultrafast': 1048576,
  'glm-5.3-flash-ultrafast': 1000000,
};
const ALLMODELS_EXTRA_IDS = Object.keys(ALLMODELS_EXTRA_CONTEXT)
  .flatMap(id => [id, `${id}-floor`, `${id}-nitro`]);
const ALLMODELS_EXTRA_CONTEXT_IDS = Object.fromEntries(ALLMODELS_EXTRA_IDS
  .map(id => [id, ALLMODELS_EXTRA_CONTEXT[id.replace(/-(?:floor|nitro)$/, '')]]));
const MODEL_CONTEXT = {
  ...KIMI_CONTEXT,
  ...MINIMAX_CONTEXT,
  ...ABLITERATED_CONTEXT,
  ...ALLMODELS_EXTRA_CONTEXT_IDS,
  'muse-wonder-1.0': 1048576, 'muse-wonder-1.0-contributor': 1048576,
  // Z.ai Coding Plan subscription models + AllModels fallbacks.
  'glm-5.4': 1048576, 'glm-5.3': 1048576, 'glm-5.3-flash': 1048576,
  'glm-5.2': 1048576, 'glm-5.1': 1048576, 'glm-5-turbo': 1048576, 'glm-5': 1048576,
  'glm-4.7': 1048576, 'glm-4.6': 1048576, 'glm-4.5': 1048576, 'glm-4.5-air': 1048576,
  'deepseek-v4.1-flash-abliterated': 1048576, 'deepseek-v4.1-flash-uncensored': 1048576,
  'glm-5.3-abliterated': 1048576, 'glm-5.3-flash-abliterated': 1048576,
  'kimi-k3.1-pro': 1048576, 'qwen3.8-27b-abliterated': 262144,
  'abliterated-model-large-v2': 1000000,
};
// :floor / :nitro variants of the already configured AllModels models keep the
// base model's context window.
for (const base of ['deepseek-v4.1-flash-abliterated', 'glm-5.3-flash-abliterated', 'kimi-k3.1-pro', 'glm-5.3-abliterated', 'qwen3.8-27b-abliterated']) {
  MODEL_CONTEXT[`${base}-floor`] = MODEL_CONTEXT[base];
  MODEL_CONTEXT[`${base}-nitro`] = MODEL_CONTEXT[base];
}
const AUTO_MODEL = 'auto';
const ZAI_MODELS = new Set([
  'glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1',
  'glm-5-turbo', 'glm-5', 'glm-4.7', 'glm-4.6', 'glm-4.5', 'glm-4.5-air',
]);
// Direct provider adapters, gated by the deployment flag `directAdapters` (default
// off). While the flag is off every id below keeps its loopback CLIProxyAPI route and
// no body shaping changes; with the flag on they go straight to the provider with the
// operator key from ZAI_API_KEY / ALLMODELS_API_KEY.
const ZAI_UPSTREAM = 'https://api.z.ai/api/coding/paas/v4/chat/completions';
const ALLMODELS_UPSTREAM = 'https://api.allmodels.io/oai/chat/completions';
const DIRECT_KEY_PATTERN = /^[A-Za-z0-9._-]{16,512}$/;
const ALLMODELS_BASE_IDS = [
  'deepseek-v4.1-flash-abliterated', 'deepseek-v4.1-flash-ultrafast', 'deepseek-v4.1-flash-uncensored',
  'ergo-abliterated', 'glm-5.3-abliterated', 'glm-5.3-flash-abliterated', 'glm-5.3-flash-ultrafast',
  'kimi-k3.1-pro', 'qwen3.8-27b-abliterated',
];
const ALLMODELS_NO_VARIANT_IDS = new Set(['deepseek-v4.1-flash-uncensored']);
export const ALLMODELS_MODEL_IDS = ALLMODELS_BASE_IDS.flatMap(id => (ALLMODELS_NO_VARIANT_IDS.has(id) ? [id] : [id, `${id}-floor`, `${id}-nitro`]));
const ALLMODELS_IDS = new Set(ALLMODELS_MODEL_IDS);
// Router alias -> EXACT AllModels upstream model id, captured from the real
// CLIProxyAPI config (docs/CPA-UPSTREAM-MAP.md, docs/CPA-CONFIG-REDACTED.yaml).
// `deepseek-v4.1-flash-uncensored` is the SAME upstream model as
// `deepseek-v4.1-flash-abliterated`; only its provider params differ.
const ALLMODELS_UPSTREAM_IDS = {
  'deepseek-v4.1-flash-abliterated': 'deepseek/deepseek-v4.1-flash-abliterated',
  'deepseek-v4.1-flash-uncensored': 'deepseek/deepseek-v4.1-flash-abliterated',
  'deepseek-v4.1-flash-ultrafast': 'deepseek/deepseek-v4.1-flash-ultrafast',
  'ergo-abliterated': 'amazon/ergo-abliterated',
  'glm-5.3-abliterated': 'z-ai/glm-5.3-abliterated',
  'glm-5.3-flash-abliterated': 'z-ai/glm-5.3-flash-abliterated',
  'glm-5.3-flash-ultrafast': 'z-ai/glm-5.3-flash-ultrafast',
  'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro-abliterated',
  'qwen3.8-27b-abliterated': 'qwen/qwen3.8-27b-abliterated',
};
// The per-id payload override the CPA applied (`provider.order` /
// `provider.allow_fallbacks`), captured verbatim from the same config. Exactly six
// ids carry one; every other AllModels id — including every `-floor` / `-nitro`
// variant, which expresses a routing preference of its own — sends NO provider params.
const ALLMODELS_PROVIDER_PARAMS = {
  'deepseek-v4.1-flash-abliterated': { order: ['experiential', 'lyber', 'hopper', 'refuseless'], allow_fallbacks: true },
  'deepseek-v4.1-flash-uncensored': { order: ['experiential', 'lyber', 'hopper', 'refuseless'], allow_fallbacks: true },
  'glm-5.3-abliterated': { order: ['abliteration', 'experiential', 'refuseless'], allow_fallbacks: true },
  'glm-5.3-flash-abliterated': { order: ['experiential', 'refuseless'], allow_fallbacks: true },
  'qwen3.8-27b-abliterated': { order: ['audn'], allow_fallbacks: true },
  'kimi-k3.1-pro': { allow_fallbacks: true },
};
// The router exposes the AllModels routing variants with a dash (`-floor` / `-nitro`);
// the upstream catalog names them with a colon suffix on the upstream model id.
export const allmodelsUpstreamModelId = id => {
  const variant = /-(floor|nitro)$/.exec(id);
  const base = variant ? id.slice(0, -variant[0].length) : id;
  const upstream = ALLMODELS_UPSTREAM_IDS[base];
  if (!upstream) return id;
  return variant ? `${upstream}:${variant[1]}` : upstream;
};
export const allmodelsPayloadOverride = id => {
  if (!ALLMODELS_IDS.has(id)) return null;
  const params = ALLMODELS_PROVIDER_PARAMS[id];
  if (!params) return {};
  return { provider: { ...params, ...(params.order ? { order: [...params.order] } : {}) } };
};
const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 500, 502, 503, 504]);
const maxOutputForModel = () => 65536;
const formatPerToken = atomicPerMillion => {
  const s = BigInt(atomicPerMillion).toString().padStart(13, '0');
  const whole = s.slice(0, -12), frac = s.slice(-12).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
};
const SUPPORTED_PARAMETERS = Object.freeze(['messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'response_format', 'reasoning_effort', 'reasoning', 'thinking']);
// OpenRouter free models (served through the free internal path, never the paid path).
const FREE_MODEL_CONTEXT = {

};
const sameAddress = (a, b) => typeof a === 'string' && b !== undefined && a.toLowerCase() === b.toLowerCase();
const hash = value => createHash('sha256').update(value).digest('hex');
const limits = { requestBytes: null, outputTokens: null, messages: null, streaming: 'prepaid realtime SSE (x402/L402/MPP), buffered JSON (post-priced)' };


// NOTE: reasoning models (e.g. Atria) stream their internal chain-of-thought in
// `delta.reasoning_content` and the actual answer in `delta.content`. Do NOT merge
// reasoning into content — that surfaces the model's thinking as if it were the
// answer (bug seen in production: "each word separately" gibberish). Pass both
// fields through verbatim; OpenAI-compatible clients show/hide reasoning on their
// own. The paid path's "no valid answer" check requires a non-empty `content` only.

/**
 * Builds the exact-after-answer core. `validateBody`/`normalizeModelIds` are the
 * shared server.mjs validators passed in by createApp (no import cycle).
 */
export async function createPostpricedCore({ sellerAddress, endpoint, upstreamKey, upstreamUrl, dbPath = '.state/postpriced.sqlite', modelIds, network, facilitatorUrl = PAYAI_FACILITATOR, facilitator, revision = 'development', orbs, validateBody, normalizeModelIds, internalBearer, expertBearer, expertModelIds, probeTimeoutMs, openrouterKey, kimiKey, minimaxKey, openrouterFreeModelIds, abliteratedKey, abliteratedModelIds, adaptiveThinkingModelIds, thinkingConsumingModelIds, answerableModelIds, autoTierOrder = [], fallbackOnQuota = false, l402: l402Options, endpointAliases = [], blockrunClient, blockrunModelIds = [], numesClient, numesModelIds = [], weaveClient, weaveModelIds = [], subscriptionModelIds = [], x402ModelIds = [], directAdapters = false, zaiKey, allmodelsKey }) {
  if (facilitatorUrl !== PAYAI_FACILITATOR || (network !== undefined && network !== BASE_NETWORK)) throw new Error('Unsupported or mismatched payment-network policy');
  if (!isAddress(sellerAddress) || !upstreamKey || typeof validateBody !== 'function' || typeof normalizeModelIds !== 'function') throw new Error('Seller, private upstream key and shared validators required');
  if (internalBearer != null && !INTERNAL_BEARER_PATTERN.test(internalBearer)) throw new Error('Internal bearer must be 16–256 letters, digits, dots, underscores or hyphens');
  const publicUrl = new URL(endpoint);
  if (publicUrl.protocol !== 'https:' || publicUrl.pathname !== PATH || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('Canonical HTTPS inference endpoint required');
  const paidEndpoints = [endpoint, ...endpointAliases];
  for (const candidate of paidEndpoints) { const url = new URL(candidate); if (url.protocol !== 'https:' || url.pathname !== PATH || url.search || url.hash) throw new Error('Invalid prepaid public endpoint'); }
  const autoPaidEndpoints = paidEndpoints.map(candidate => candidate.replace(/\/v1\/chat\/completions$/, AUTO_PATH));
  const endpointForHost = req => paidEndpoints.find(candidate => new URL(candidate).host === req.get('host')) ?? endpoint;
  const autoEndpointForHost = req => autoPaidEndpoints.find(candidate => new URL(candidate).host === req.get('host')) ?? autoPaidEndpoints[0];
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.pathname !== PATH) throw new Error('Upstream must be loopback inference endpoint');
  const pricedModels = normalizeModelIds(modelIds);
  const blockrunModels = (blockrunModelIds.length ? normalizeModelIds(blockrunModelIds) : []).filter(id => pricedModels.includes(id) && id.startsWith(BLOCKRUN_PREFIX));
  if (blockrunModels.length !== blockrunModelIds.length) throw new Error('BlockRun models must use blockrun/ prefix and be included in modelIds');
  if (blockrunModels.length && typeof blockrunClient?.complete !== 'function') throw new Error('Configured BlockRun models require a paid upstream client');
  const isBlockrun = id => blockrunModels.includes(id);
  const numesModels = (numesModelIds.length ? normalizeModelIds(numesModelIds) : []).filter(id => pricedModels.includes(id) && isNumesModel(id));
  if (numesModels.length !== numesModelIds.length) throw new Error('Numes models must use numes/ prefix and be included in modelIds');
  if (numesModels.length && (typeof numesClient?.chatUrl !== 'string' || typeof numesClient?.apiKey !== 'string' || typeof numesClient?.chargeFromUsage !== 'function')) {
    throw new Error('Configured Numes models require a Numes client');
  }
  const isNumes = id => numesModels.includes(id);
  // Weave Router (https://router.weaveos.com): token-billed by the router's OWN tariff
  // (billing class `tokens`, never `subscription`), so it only needs a route, not an
  // upstream-cost meter. Validated exactly like Numes: a configured id that is not a
  // Weave id, or is not priced, fails at startup instead of at the first paid request.
  const weaveModels = (weaveModelIds.length ? normalizeModelIds(weaveModelIds) : []).filter(id => pricedModels.includes(id) && isWeaveModel(id));
  if (weaveModels.length !== weaveModelIds.length) throw new Error('Weave models must be Weave model ids and be included in modelIds');
  if (weaveModels.length && (typeof weaveClient?.chatUrl !== 'string' || typeof weaveClient?.apiKey !== 'string' || typeof weaveClient?.upstreamModelId !== 'function')) {
    throw new Error('Configured Weave models require a Weave client');
  }
  const isWeave = id => weaveModels.includes(id);
  const kimiModels = pricedModels.filter(id => Object.hasOwn(KIMI_CONTEXT, id));
  if (kimiModels.length && (typeof kimiKey !== 'string' || !/^[A-Za-z0-9._-]{16,512}$/.test(kimiKey))) throw new Error('Configured Kimi Coding models require a valid KIMI_API_KEY');
  const minimaxModels = pricedModels.filter(id => Object.hasOwn(MINIMAX_MODELS, id));
  if (minimaxModels.length && (typeof minimaxKey !== 'string' || !/^[A-Za-z0-9._-]{16,512}$/.test(minimaxKey))) throw new Error('Configured MiniMax models require a valid MINIMAX_API_KEY');
  // Direct provider adapters are opt-in and fail closed: with `directAdapters` off the
  // two lists stay empty, so routing and body shaping are exactly what they were; with
  // it on, a configured direct model without its provider key refuses to start.
  const directZaiModels = directAdapters === true ? pricedModels.filter(id => ZAI_MODELS.has(id)) : [];
  const directAllmodelsModels = directAdapters === true ? pricedModels.filter(id => ALLMODELS_IDS.has(id)) : [];
  if (directZaiModels.length && (typeof zaiKey !== 'string' || !DIRECT_KEY_PATTERN.test(zaiKey))) throw new Error('Configured Z.ai Coding Plan models require a valid ZAI_API_KEY');
  if (directAllmodelsModels.length && (typeof allmodelsKey !== 'string' || !DIRECT_KEY_PATTERN.test(allmodelsKey))) throw new Error('Configured AllModels models require a valid ALLMODELS_API_KEY');
  // How the operator pays for a model upstream. Three classes, published on each
  // catalog entry as `upstream_billing`:
  //   subscription = a flat-rate plan with plan quota (`subscriptionModelIds`:
  //     Z.ai Coding Plan, Kimi Coding, MiniMax M Plan) — a bounded pool.
  //   tokens = per-token upstream credit (every other model: AllModels, Numes) —
  //     also a bounded pool, funded by the operator's money instead of a plan.
  //   x402 = the caller pays the upstream per call over x402 (`x402ModelIds`).
  //     Nothing is bounded and nothing is free: the router relays the upstream's
  //     own challenge and never floats the cost, so a bearer key must not reach
  //     such a model.
  const subscriptionModels = new Set((Array.isArray(subscriptionModelIds) ? subscriptionModelIds : []).map(id => String(id).toLowerCase()));
  const configuredLower = new Set(pricedModels.map(id => String(id).toLowerCase()));
  for (const id of subscriptionModels) if (!configuredLower.has(id)) throw new Error('subscriptionModelIds may only name configured models');
  const x402Models = new Set((Array.isArray(x402ModelIds) ? x402ModelIds : []).map(id => String(id).toLowerCase()));
  for (const id of x402Models) if (!configuredLower.has(id)) throw new Error('x402ModelIds may only name configured models');
  for (const id of x402Models) if (subscriptionModels.has(id)) throw new Error('a model cannot be both a subscription and an x402 upstream');
  const upstreamBillingOf = id => {
    const key = String(id).toLowerCase();
    if (subscriptionModels.has(key)) return 'subscription';
    if (x402Models.has(key)) return 'x402';
    return 'tokens';
  };
  // An x402-class model is paid by the CALLER per call, upstream. The router relays the
  // upstream's own challenge and never floats the cost, so no free path may reach it:
  // not a friend key, not the internal bearer, not `auto`. A refusal is a 402 (payment
  // required), never a 503 — the model is not broken, it simply has no free route.
  const isX402 = id => x402Models.has(String(id ?? '').toLowerCase());
  // A free caller whose only remaining option is a caller-paid upstream gets 402
  // (payment required), not 503 (unavailable): the model can answer, it is simply not free.
  const freeExhausted = requestedModel => {
    const paid = concretePriced.filter(id => isX402(id) && (() => {
      const entry = health.get(id);
      return !entry || entry.severity === 'ok' || entry.stale;
    })());
    return paid.length ? x402Refusal(requestedModel) : null;
  };
  // Route-level guard: an explicitly requested caller-paid model is refused before any
  // availability check, so a never-probed one answers 402 rather than 503.
  const refuseX402 = (res, match) => {
    if (!isX402(match)) return false;
    const refusal = x402Refusal(match);
    res.status(refusal.status).json(refusal.body);
    return true;
  };
  const x402Refusal = model => ({
    status: 402,
    headers: {},
    body: {
      error: 'This model is paid per call by the caller upstream (x402) and is never free; settle the 402 or use a subscription or tokens model',
      model,
      upstream_billing: 'x402',
    },
  });
  // Optional second upstream: Abliteration.ai (uncensored) models, routed on their
  // own key like the Kimi/OpenRouter special-cases above.
  const abliteratedIds = abliteratedModelIds === undefined ? Object.keys(ABLITERATED_CONTEXT) : abliteratedModelIds;
  const abliteratedModels = (Array.isArray(abliteratedIds) && abliteratedIds.length === 0 ? [] : normalizeModelIds(abliteratedIds)).filter(id => pricedModels.includes(id));
  if (abliteratedModels.length && (typeof abliteratedKey !== 'string' || !/^ak_[A-Za-z0-9_.-]{8,512}$/.test(abliteratedKey))) throw new Error('Configured Abliteration models require a valid ABLITERATED_API_KEY (ak_*)');
  if (expertBearer != null && !INTERNAL_BEARER_PATTERN.test(expertBearer)) throw new Error('Expert bearer must be 16–256 letters, digits, dots, underscores or hyphens');
  // Expert order: k3.1-pro first, then (optionally) one fallback. Claude is retired
  // (upstream 503 `auth_unavailable` for the whole organization), so the default is
  // the Kimi route instead. An explicit, deploy-supplied list still wins and is
  // validated strictly: it must be non-empty, because normalizeModelIds rejects `[]`
  // (unlike abliteratedModelIds, which is special-cased above). Only the DEFAULT path
  // may come out empty — the filter drops k3.1-pro when it is not priced — and that
  // is legal: createExpert takes zero model ids and ask_expert answers 503 until an
  // expert is configured.
  const expertModels = expertModelIds === undefined
    ? ['k3.1-pro'].filter(id => pricedModels.includes(id))
    : normalizeModelIds(expertModelIds);
  if (expertModels.length > 8 || expertModels.some(id => !pricedModels.includes(id))) throw new Error('Configure 1–8 priced expert model IDs');
  // Optional second upstream: OpenRouter free models, served ONLY through the free
  // internal path (never billed). A model id in `openrouterFreeModelIds` routes to
  // OpenRouter instead of the loopback CPA. Present only when a key is configured.
  const openrouterFree = (openrouterFreeModelIds ?? []).length ? normalizeModelIds(openrouterFreeModelIds) : [];
  // Adaptive-thinking models (e.g. claude-fable-5-1) cannot have thinking disabled:
  // the upstream ignores `thinking.type.disabled` and rejects `reasoning_effort`. Left
  // unconstrained they autonomously allocate a thinking budget that scales with
  // max_tokens and can consume the whole budget, returning empty `content` (and no
  // `reasoning_content` to show for it). Inject a sane default
  // (`output_config.effort: "low"`) for these models unless the caller already sent a
  // thinking control, so the answer always survives the thinking phase. Deepseek-style
  // reasoning models are unaffected: they already emit `reasoning_content`, which the
  // internal path passes through verbatim.
  const adaptiveThinking = new Set(((adaptiveThinkingModelIds ?? []).length ? normalizeModelIds(adaptiveThinkingModelIds) : []).map(id => id.toLowerCase()));
  // Probe/inference shaping sets: models whose answer only survives when thinking is
  // switched off (`answerable`), and models that spend a small budget on thinking
  // (`thinkingConsuming`). Both are declared before first use so they thread into
  // mountCreditHealth, the background prober and the paid path.
  const thinkingConsuming = new Set(((thinkingConsumingModelIds ?? []).length ? normalizeModelIds(thinkingConsumingModelIds) : []).map(id => id.toLowerCase()));
  const answerable = new Set(((answerableModelIds ?? []).length ? normalizeModelIds(answerableModelIds) : []).map(id => id.toLowerCase()));
  const withDefaultThinkingControls = body => {
    if (!body || typeof body !== 'object') return body;
    if (isNumes(body.model) || isNumesModel(body.model)) return body;
    let prepared = body;
    // OpenAI / OpenRouter parity: normalize max_completion_tokens and reasoning.effort
    // so every coding harness controls thinking levels identically across providers.
    if (prepared.max_tokens == null && Number.isInteger(prepared.max_completion_tokens) && prepared.max_completion_tokens > 0) {
      const { max_completion_tokens, ...rest } = prepared;
      prepared = { ...rest, max_tokens: max_completion_tokens };
    }
    if (prepared.reasoning_effort == null && typeof prepared.reasoning?.effort === 'string' && prepared.reasoning.effort.length > 0) {
      const { reasoning, ...rest } = prepared;
      prepared = { ...rest, reasoning_effort: reasoning.effort };
    }
    if (kimiModels.includes(prepared.model) || minimaxModels.includes(prepared.model)) {
      // Kimi and MiniMax models always spend part of the budget on reasoning (k3.1-pro cannot
      // disable thinking at all). Only guard tiny max_tokens (<=64, e.g. probes);
      // all normal calls default to maximum thinking effort unless caller overrides it.
      if (Number.isFinite(prepared.max_tokens) && prepared.max_tokens > 0 && prepared.max_tokens <= 64) {
        if (prepared.max_tokens < 64) prepared = { ...prepared, max_tokens: 64 };
        if (prepared.reasoning_effort == null && prepared.thinking == null && prepared.output_config == null) return { ...prepared, reasoning_effort: 'low' };
        return prepared;
      }
      if (prepared.reasoning_effort == null && prepared.thinking == null && prepared.output_config == null) return { ...prepared, reasoning_effort: 'max' };
      return prepared;
    }
    if (adaptiveThinking.has(String(prepared.model ?? '').toLowerCase())) {
      if (prepared.output_config != null || prepared.thinking != null || prepared.reasoning_effort != null) return prepared;
      return { ...prepared, output_config: { effort: 'low' } };
    }
    if (answerable.has(String(prepared.model ?? '').toLowerCase())) return prepared;
    // Default every model to max thinking effort unless the caller set an explicit
    // thinking control or requested a tiny probe-sized budget (<=64 tokens).
    if (prepared.reasoning_effort == null && prepared.thinking == null && prepared.output_config == null && !(Number.isFinite(prepared.max_tokens) && prepared.max_tokens > 0 && prepared.max_tokens <= 64)) {
      return { ...prepared, reasoning_effort: 'max' };
    }
    return prepared;
  };
  // Some upstreams (Xiaomi MiMo) spend a whole small max_tokens on reasoning and
  // return `finish_reason: length` with EMPTY content, which callers cannot use and
  // the metered paid path rejects as "no valid upstream answer" (the paid route then
  // answers upstream-502 although the inference itself succeeded). These models answer
  // reliably when thinking is switched off with the upstream's own switch, so inject
  // `thinking.type: disabled` for them before a small budget is spent on thinking.

  const shapeAnswerableBody = body => {
    if (!body || typeof body !== 'object') return body;
    const prepared = withDefaultThinkingControls(body);
    if (!answerable.has(String(prepared.model ?? '').toLowerCase())) return prepared;
    if (prepared.thinking != null || prepared.output_config != null) return prepared;
    return { ...prepared, thinking: { type: 'disabled' } };
  };
  // The per-id AllModels payload override the CPA applied (provider order). It is
  // applied here so every caller of the shared shaper — paid chat, free/internal chat,
  // prepaid streaming, jobs and the public model tester — sends the same body.
  const withAnswerableBody = body => {
    const shaped = shapeAnswerableBody(body);
    if (!directAllmodelsModels.length || !shaped || typeof shaped !== 'object') return shaped;
    const override = allmodelsPayloadOverride(String(shaped.model ?? ''));
    return override && Object.keys(override).length ? { ...shaped, ...override } : shaped;
  };
  const openrouterEndpoint = openrouterKey != null
    ? (() => { const u = new URL('https://openrouter.ai/api/v1/chat/completions'); if (!/^sk-or-v1-/.test(openrouterKey)) throw new Error('OpenRouter key must be sk-or-v1-*'); return u; })()
    : null;
  if (openrouterFree.length && !openrouterEndpoint) throw new Error('OpenRouter free models require an upstream key');
  if (openrouterFree.some(id => !id.endsWith(':free') || pricedModels.some(p => p.toLowerCase() === id.toLowerCase()))) throw new Error('Free model ids must be :free and separate from priced models');
  const allModels = [...pricedModels, ...openrouterFree];
  const tierOrder = [...new Set((Array.isArray(autoTierOrder) && autoTierOrder.length ? autoTierOrder : pricedModels).filter(id => pricedModels.includes(id) && id !== AUTO_MODEL && !isBlockrun(id) && !isNumes(id)))];
  const concretePriced = pricedModels.filter(id => !isBlockrun(id) && !isNumes(id) && id !== AUTO_MODEL);
  const routeForModel = model => {
    const resolved = model === AUTO_MODEL ? (resolveCandidates(AUTO_MODEL, { allowFallback: true, respectTariffCap: false })[0] ?? concretePriced[0]) : model;
    return isBlockrun(resolved)
      ? { blockrun: true, model: resolved }
      : isNumes(resolved)
        ? { numes: true, upstreamUrl: numesClient.chatUrl, upstreamKey: numesClient.apiKey, model: resolved, upstreamModel: upstreamNumesModelId(resolved) }
        // Weave is checked before the key-specific branches so no future `claude-*`
        // entry in those maps can silently steal a Weave route.
        : isWeave(resolved)
          ? { weave: true, upstreamUrl: weaveClient.chatUrl, upstreamKey: weaveClient.apiKey, model: resolved, upstreamModel: weaveClient.upstreamModelId(resolved) }
        : abliteratedModels.includes(resolved)
          ? { upstreamUrl: 'https://api.abliteration.ai/v1/chat/completions', upstreamKey: abliteratedKey, model: resolved }
          : minimaxModels.includes(resolved)
            ? { upstreamUrl: MINIMAX_UPSTREAM, upstreamKey: minimaxKey, model: resolved, upstreamModel: MINIMAX_MODELS[resolved] }
          : kimiModels.includes(resolved)
            ? { upstreamUrl: 'https://api.kimi.com/coding/v1/chat/completions', upstreamKey: kimiKey, model: resolved }
            : directZaiModels.includes(resolved)
              ? { upstreamUrl: ZAI_UPSTREAM, upstreamKey: zaiKey, model: resolved, upstreamModel: resolved }
            : directAllmodelsModels.includes(resolved)
              ? { upstreamUrl: ALLMODELS_UPSTREAM, upstreamKey: allmodelsKey, model: resolved, upstreamModel: allmodelsUpstreamModelId(resolved), payload: allmodelsPayloadOverride(resolved) ?? {} }
            : openrouterFree.includes(resolved)
              ? { upstreamUrl: openrouterEndpoint, upstreamKey: openrouterKey, model: resolved }
              : { upstreamUrl, upstreamKey, model: resolved };
  };
  const mcpEndpoint = new URL('/mcp', publicUrl).href;
  const allPaidEndpoints = [...paidEndpoints, ...autoPaidEndpoints, mcpEndpoint];
  const scheme = new ExactEvmScheme();
  const baseline = await scheme.parsePrice('$0.001', BASE_NETWORK);
  if (!sameAddress(baseline.asset, BASE_USDC) || baseline.extra?.name !== 'USD Coin' || baseline.extra?.version !== '2') throw new Error('Unexpected direct-USDC policy');
  facilitator ??= new HTTPFacilitatorClient({ url: facilitatorUrl });
  const supported = await facilitator.getSupported();
  const kind = supported.kinds.find(k => k.x402Version === 2 && k.scheme === 'exact' && k.network === BASE_NETWORK && k.extra?.name !== 'GatewayWalletBatched');
  if (!kind) throw new Error('Expected payment kind unavailable');
  if (kind.extra?.assetTransferMethod !== undefined && kind.extra.assetTransferMethod !== 'eip3009') throw new Error('Facilitator published an unsupported exact transfer method');

  // The official exact server scheme converts the ACTUAL invoice amount and
  // publishes the EIP-712 domain; nothing about the price is hand-rolled.
  const requirementsFor = async atomic => {
    if (BigInt(atomic) > CEILING) throw new Error('Invoice amount exceeds the authorization ceiling');
    const priced = await scheme.parsePrice(`$${formatAtomic(atomic)}`, BASE_NETWORK);
    if (!sameAddress(priced.asset, BASE_USDC) || BigInt(priced.amount) !== BigInt(atomic)) throw new Error('Unexpected direct-USDC price');
    return { scheme: 'exact', network: BASE_NETWORK, amount: priced.amount, asset: priced.asset, payTo: sellerAddress, maxTimeoutSeconds: 600, extra: { ...priced.extra, assetTransferMethod: 'eip3009' } };
  };
  const invoiceUrl = (base, token) => `${base}?invoice=${token}`;
  const challenge = async (base, model, atomic, token, error = 'payment_required') => {
    const pricing = tariffForModel(model);
    const paymentRequired = {
      x402Version: 2,
      resource: { url: invoiceUrl(base, token), description: isBlockrun(model)
        ? `BlockRun upstream via l402.space; exact ${formatAtomic(atomic)} USDC invoice = paid upstream receipt plus 2% margin; direct USDC via x402 exact (EIP-3009); keep this private invoice URL for the paid retry`
        : isNumes(model)
          ? `Numes upstream (${numesClient.currency.toUpperCase()}); exact ${formatAtomic(atomic)} USDC invoice = upstream usage cost plus 2% margin; direct USDC via x402 exact (EIP-3009); keep this private invoice URL for the paid retry`
          : `mainnet Base LLM; exact ${formatAtomic(atomic)} USDC invoice for the answer already generated and metered from the provider's reported usage (${pricing.input_per_million}/M input + ${pricing.output_per_million}/M output + ${pricing.request_fee} request fee); direct USDC via x402 exact (EIP-3009); no Gateway deposit; keep this private invoice URL for the paid retry`, mimeType: 'application/json' },
      accepts: [await requirementsFor(atomic)],
      model, pricing, max_cost_usdc: pricing.max_authorized_usdc, flow: 'prepare_answer_then_exact_invoice',
    };
    return { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired) }, body: { error, ...(model ? { model } : {}) } };
  };
  // Non-payable metadata: the exact invoice can only be minted after an answer exists.
  const estimateQuote = (model = pricedModels[0]) => ({
    model, network: BASE_NETWORK, asset: BASE_USDC, pay_to: sellerAddress, pricing: tariffForModel(model),
    max_cost_usdc: TARIFF.max_authorized_usdc, flow: 'prepare_answer_then_exact_invoice', payable: false,
    resource: { url: endpoint },
    note: 'Non-payable estimate: the exact amount is the metered usage of the answer generated for this request; the payable 402/invoice is returned only after the answer exists.',
  });
  // The internal credit health catalog: one probe per model, never on the payment path.
  // Probe budget. A sweep tick only probes models whose last observation is due, so the
  // prober never burns the quota it is meant to measure: OpenRouter free tier is 1000
  // requests/day for ALL free ids together (20 ids x 1440 ticks would exhaust it in
  // ~50 minutes), and subscription pools count every max_tokens:1 probe as a request.
  const freeIds = new Set(openrouterFree);
  const PROBE_EVERY_MS = { paidOk: 4 * 60_000, paidFailed: 15 * 60_000, freeOk: 60 * 60_000, freeFailed: 60 * 60_000 };
  const FREE_STALE_MS = 75 * 60_000;
  const creditProbeIntervalMs = Number(process.env.CREDIT_PROBE_INTERVAL_MS || 0);
  const PAID_STALE_MS = Number.isFinite(creditProbeIntervalMs) && creditProbeIntervalMs > 300_000 ? creditProbeIntervalMs + 120_000 : undefined;
  const health = createCreditHealthCatalog({ maxConcurrentProbes: 4, staleMsFor: model => freeIds.has(model) ? FREE_STALE_MS : PAID_STALE_MS });
  const probeDue = (model, now = Date.now()) => {
    const entry = health.get(model);
    if (!entry?.observed_at) return true;
    if (entry.severity !== 'ok' && entry.resets_at_ms != null && now >= entry.resets_at_ms) {
      return now - entry.observed_at >= 60_000;
    }
    const free = freeIds.has(model);
    const every = entry.severity === 'ok' ? (free ? PROBE_EVERY_MS.freeOk : PROBE_EVERY_MS.paidOk) : (free ? PROBE_EVERY_MS.freeFailed : PROBE_EVERY_MS.paidFailed);
    return now - entry.observed_at >= every;
  };
  // Live quota feedback: when a REAL request gets a 429/402/403/5xx from the upstream,
  // reclassify that model in the health catalog immediately (not on the next 5-min probe)
  // so it leaves the /v1/models catalog at once. A `warn`/`down` classification hides the
  // model; a healthy one keeps it. Never throws — feedback is best-effort.
  const noteUpstream = (model, httpStatus, text, previousSeq) => {
    if (model === ABL_MODEL) return; // GPU lifecycle is never a background health-probe target.
    try {
      let payload = null;
      try { payload = text?.length ? JSON.parse(text) : null; } catch { payload = null; }
      const classified = classifyProbe({ httpStatus, payload });
      if (classified.severity === 'ok' && health.get(model)?.probe_seq !== previousSeq) return;
      health.record({ model, http_status: httpStatus, ...classified });
    } catch { /* best-effort */ }
  };
  const getPaymentRequired = (url = endpoint, model = pricedModels[0]) => ({ ...estimateQuote(model), x402Version: 2, resource: { url, description: 'non-payable estimate; the exact invoice is returned after the answer is generated and metered', mimeType: 'application/json' }, accepts: [] });
  // Builds the /v1/models catalog for the given ids. Used both for the static full
  // list and the credit-filtered "servable" list.
  const isCooledDown = id => {
    const entry = health.get(id);
    if (!entry || entry.severity === 'ok' || entry.stale) return false;
    if (entry.resets_at_ms != null && Date.now() >= entry.resets_at_ms) return false;
    return true;
  };
  const sameOrCheaperTariff = (candidate, anchor) => {
    if (!anchor || anchor === AUTO_MODEL) return true;
    const baseRates = ratesForModel(anchor);
    const candRates = ratesForModel(candidate);
    return candRates.inputAtomicPerMillion <= baseRates.inputAtomicPerMillion
      && candRates.outputAtomicPerMillion <= baseRates.outputAtomicPerMillion
      && candRates.feeAtomic <= baseRates.feeAtomic;
  };
  const resolveCandidates = (requestedModel, { allowFallback = fallbackOnQuota, respectTariffCap = true } = {}) => {
    if (requestedModel !== AUTO_MODEL && !allowFallback) return [requestedModel];
    const basePool = prioritizeAutoModel(tierOrder.length ? tierOrder : concretePriced).filter(id => !isX402(id));
    const eligiblePool = basePool.filter(id => id !== requestedModel && (id === PREFERRED_AUTO_MODEL || !respectTariffCap || sameOrCheaperTariff(id, requestedModel)));
    const healthyFirst = [];
    const unprobedNext = [];
    for (const id of eligiblePool) {
      const entry = health.get(id);
      if (entry?.severity === 'ok' && !entry.stale) healthyFirst.push(id);
      else if (!isCooledDown(id)) unprobedNext.push(id);
    }
    if (requestedModel === AUTO_MODEL) {
      return [...healthyFirst, ...unprobedNext];
    }
    if (!isCooledDown(requestedModel)) {
      return [requestedModel, ...healthyFirst, ...unprobedNext];
    }
    return [...healthyFirst, ...unprobedNext, requestedModel];
  };
  const activeAutoModel = () => resolveCandidates(AUTO_MODEL, { allowFallback: true, respectTariffCap: false })[0] ?? null;
  const buildCatalog = ids => ({ object: 'list', pricing: { ...TARIFF }, tariffs: modelTariffMap(ids), data: ids.map(id => {
    const effective = id === AUTO_MODEL ? activeAutoModel() : id;
    const contextLength = MODEL_CONTEXT[effective] || 1048576;
    const maxCompletionTokens = maxOutputForModel(effective);
    const tariff = tariffForModel(effective);
    const rates = ratesForModel(effective);
    return {
      id, object: 'model', context_length: contextLength, max_completion_tokens: maxCompletionTokens,
      upstream_billing: upstreamBillingOf(effective),
      ...(id === AUTO_MODEL && effective ? { active_model: effective } : {}),
      top_provider: { context_length: contextLength, max_completion_tokens: maxCompletionTokens, is_moderated: false },
      pricing: { prompt: formatPerToken(rates.inputAtomicPerMillion), completion: formatPerToken(rates.outputAtomicPerMillion), request: tariff.request_fee },
      supported_parameters: SUPPORTED_PARAMETERS,
      payment: {
        protocol: 'x402-v2', scheme: 'exact', network: BASE_NETWORK, asset: BASE_USDC, assetTransferMethod: 'eip3009',
        facilitator: facilitatorUrl, payTo: sellerAddress, billing: isBlockrun(id) ? 'upstream_receipt_plus_2_percent_exact_after_answer' : isNumes(id) ? 'upstream_cost_plus_2_percent_exact_after_answer' : 'actual_tokens_exact_after_answer', unit: isBlockrun(id) ? 'upstream_receipt' : isNumes(id) ? 'upstream_cost' : 'actual_tokens_and_request',
        gatewayDepositRequired: false, restrictedPayer: false, restrictedTestnet: false, priceUSDC: tariff.request_fee,
        responseRecoveryHours: 24, pricing: { ...tariff, ...(isBlockrun(id) ? { pricing_model: 'upstream_receipt_plus_margin', margin_percent: '2' } : isNumes(id) ? { pricing_model: 'upstream_cost_plus_margin', margin_percent: '2' } : {}) },
        ...(l402Options ? { l402: { protocol: 'L402', scheme: 'bolt11', unit: 'sats', settleMode: l402Options.issuer.settleMode, inRollout: true, minSats: l402Options.minSats ?? 1, challenge: 'WWW-Authenticate: L402 macaroon="<token>", invoice="<bolt11>"', authorization: 'Authorization: L402 <token>:<preimage>' } } : {}),
        prepaid_streaming: { enabled: !isBlockrun(id), realtime_sse: !isBlockrun(id), package_usdc: '1', rails: ['x402', ...(l402Options ? ['l402'] : [])], purchase_endpoint: new URL('../credits', endpoint).href, balance_endpoint: new URL('../credits', endpoint).href, credential: 'Authorization: Bearer <credit_key> or cached L402 credential', billing: 'actual_reported_usage_debited_from_reusable_remainder' },
      }, limits,
    };
  }) });
  // Full catalog (all configured models) plus the credit-filtered view (only models
  // that still have credit — what OpenRouter-style clients should actually see).
  // Free routes can also fail or exhaust quota; use the same availability filter.
  const models = buildCatalog(pricedModels);
  const buildFreeCatalog = ids => ({ object: 'list', data: ids.map(id => ({ id, object: 'model', context_length: FREE_MODEL_CONTEXT[id] || 128000, free: true })) });
  const servableBlockrun = () => blockrunModels.filter(id => {
    const entry = health.get(id);
    return !entry || entry.severity === 'ok';
  });
  const isNumesServable = id => {
    const entry = health.get(id);
    return !entry || entry.severity === 'ok' || entry.stale;
  };
  const isModelServable = id => (isNumes(id) ? isNumesServable(id) : health.servable([id]).length > 0);
  const servableNumes = () => numesModels.filter(isNumesServable);
  const servablePriced = () => {
    const healthyConcrete = health.servable(concretePriced);
    // A caller-paid upstream is never background-probed (that would spend the operator's
    // money), so it has no healthy observation. It stays sellable unless a real call
    // reported it down: never probed, or probed and fine, both count as servable.
    const servableX402 = () => concretePriced.filter(id => isX402(id) && (() => {
      const entry = health.get(id);
      return !entry || entry.severity === 'ok' || entry.stale;
    })());
    const withAuto = pricedModels.includes(AUTO_MODEL) && healthyConcrete.length > 0 ? [AUTO_MODEL, ...healthyConcrete] : healthyConcrete;
    return [...withAuto, ...servableX402(), ...servableBlockrun(), ...servableNumes()];
  };
  const servableModels = () => {
    const priced = buildCatalog(servablePriced());
    return { ...priced, data: [...priced.data, ...buildFreeCatalog(health.servable(openrouterFree)).data] };
  };
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS postpriced_invoices (token TEXT PRIMARY KEY, token_hash TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, key_hash TEXT, model TEXT NOT NULL, response TEXT NOT NULL, usage TEXT NOT NULL, atomic TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS postpriced_nonces (nonce TEXT PRIMARY KEY, invoice_hash TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX IF NOT EXISTS postpriced_key ON postpriced_invoices(key_hash, request_hash) WHERE key_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS postpriced_expiry ON postpriced_invoices(state, expires_at)`);
  const apiKeys = createApiKeysStore(db);
  const l402 = l402Options ? createL402Rail({ db, ...l402Options, invoiceTtlMs: QUOTE_TTL_MS, endpoint, mcpEndpoint, modelIds: pricedModels, revision }) : null;
  const l402AnswerState = l402 ? db.prepare('SELECT state FROM l402_invoices WHERE answer_token_hash=?') : null;
  const l402ByToken = l402 ? db.prepare('SELECT answer_token_hash FROM l402_invoices WHERE token_hash=?') : null;
  const byToken = db.prepare('SELECT * FROM postpriced_invoices WHERE token_hash=?');
  const byKey = db.prepare('SELECT * FROM postpriced_invoices WHERE key_hash=? AND request_hash=?');
  const byNonce = db.prepare('SELECT * FROM postpriced_nonces WHERE nonce=?');
  const insertInvoice = db.prepare('INSERT INTO postpriced_invoices(token,token_hash,request_id,request_hash,key_hash,model,response,usage,atomic,state,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const reserveNonce = db.prepare("INSERT OR IGNORE INTO postpriced_nonces(nonce,invoice_hash,request_id,state) VALUES(?,?,?,'settling')");
  const setInvoice = db.prepare('UPDATE postpriced_invoices SET state=?, receipt=? WHERE token=?');
  const claimInvoice = db.prepare("UPDATE postpriced_invoices SET state='settlement_unknown' WHERE token=? AND state='quoted' AND expires_at>?");
  const setNonce = db.prepare('UPDATE postpriced_nonces SET state=?, receipt=? WHERE nonce=?');
  const prune = () => db.prepare("DELETE FROM postpriced_invoices WHERE state='quoted' AND expires_at<?").run(Date.now());
  // ponytail: one process owns this journal; use durable generation claims before adding workers.
  const pendingKeys = new Set();

  const failure = (status, error, requestId, headers = {}) => ({ status, headers, body: { error, ...(requestId ? { requestId } : {}) } });
  const invoiceOf = (row, replay) => ({
    scheme: 'exact', network: BASE_NETWORK, currency: TARIFF.currency, tariff_version: tariffForModel(row.model).version,
    ...(isBlockrun(row.model) ? { pricing_model: 'upstream_receipt_plus_margin', margin_percent: '2' } : isNumes(row.model) ? { pricing_model: 'upstream_cost_plus_margin', margin_percent: '2' } : {}),
    usage: JSON.parse(row.usage),
    rates: { input_atomic_per_million: ratesForModel(row.model).inputAtomicPerMillion.toString(), output_atomic_per_million: ratesForModel(row.model).outputAtomicPerMillion.toString(), request_fee_atomic: ratesForModel(row.model).feeAtomic.toString() },
    amount_atomic: row.atomic, amount_usdc: formatAtomic(row.atomic),
    authorized_max_atomic: MAX_AUTHORIZED_ATOMIC, authorized_max_usdc: TARIFF.max_authorized_usdc,
    charged_usdc: replay ? '0' : formatAtomic(row.atomic), replayed: !!replay,
    asset: BASE_USDC, pay_to: sellerAddress,
    receipt: row.receipt ? { ...JSON.parse(row.receipt), network: BASE_NETWORK } : null,
  });
  const success = (row, replay) => {
    const x402 = invoiceOf(row, replay);
    return { status: 200, headers: {
      'Content-Type': 'application/json', 'X-Request-ID': row.request_id,
      'PAYMENT-RESPONSE': encodePaymentResponseHeader(JSON.parse(row.receipt)),
      'X-Charged-USDC': x402.charged_usdc, 'X-Idempotent-Replay': String(replay),
      'X-Invoice': JSON.stringify(x402), 'X-Usage-Input-Tokens': String(x402.usage.input_tokens), 'X-Usage-Output-Tokens': String(x402.usage.output_tokens),
    }, body: withInvoice(row.response, x402) };
  };
  const nonceOf = payment => {
    const auth = payment.payload?.authorization;
    return auth && isAddress(auth.from) && typeof auth.nonce === 'string' ? `${BASE_NETWORK}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}` : null;
  };

  const withL402Challenge = (result, x402Token) => {
    const lightning = l402?.challengeFor(x402Token);
    return lightning ? { ...result, headers: { ...result.headers, 'WWW-Authenticate': lightning.header }, body: { ...result.body, l402: lightning.body } } : result;
  };

  const validCompletion = completion => {
    const message = completion?.choices?.[0]?.message;
    const hasContent = typeof message?.content === 'string' && message.content.length > 0;
    const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.some(call =>
      call?.type === 'function' && typeof call.function?.name === 'string' && call.function.name.length > 0
      && (typeof call.function?.arguments === 'string'
        || (call.function?.arguments && typeof call.function.arguments === 'object' && !Array.isArray(call.function.arguments))));
    return !completion?.error && completion?.choices?.length === 1 && (hasContent || hasToolCalls);
  };

  // Unpaid: generate the real answer, meter the ACTUAL reported usage, persist it
  // durably and hand back an exact invoice. The answer itself is never returned.
  async function prepareUnpaid(body, requestHash, base, keyHash, generate, allowGeneration, autoCandidates) {
    prune();
    if (keyHash) {
      const existing = byKey.get(keyHash, requestHash);
      if (existing) {
        const lightningRecovery = l402?.recoverFor(existing.token, keyHash);
        if (lightningRecovery) return lightningRecovery;
        if (existing.state === 'completed' && existing.receipt) return success(existing, true);
        if (existing.state === 'quoted' && existing.expires_at > Date.now()) return withL402Challenge(await challenge(base, existing.model, existing.atomic, existing.token), existing.token);
        if (existing.state === 'settlement_unknown') return failure(503, 'Settlement outcome unknown for this Idempotency-Key; do not pay again', existing.request_id);
        return failure(409, 'This Idempotency-Key already produced an answer; reuse its private invoice URL or wait for it to expire', existing.request_id);
      }
    }
    if (!allowGeneration) return failure(409, 'Cached invoice is unavailable or expired; this request will not generate another answer');
    const pendingKey = keyHash ? `${keyHash}:${requestHash}` : null;
    if (pendingKey && pendingKeys.has(pendingKey)) return failure(409, 'This request is already generating; retry with the same Idempotency-Key; nothing was charged');
    // No outstanding-quote or concurrency cap here: the request path is unlimited.
    if (pendingKey) pendingKeys.add(pendingKey);
    const requestId = randomUUID();
    let servedModel = body.model;
    let previousSeq = health.get(servedModel)?.probe_seq;
    try {
      let completion;
      let blockrunCharge;
      let notedFailure = false;
      try {
        if (generate) completion = await generate(body);
        else {
          if (body.model !== AUTO_MODEL && !fallbackOnQuota) {
            const entry = health.get(body.model);
            if (entry && entry.severity !== 'ok' && !entry.stale) {
              const status = entry.status?.startsWith('quota_') ? 429 : 503;
              const resetAt = entry.resets_at_ms ? new Date(entry.resets_at_ms).toISOString() : null;
              return { status, headers: {}, body: { error: 'Model temporarily unavailable', model: body.model, status: entry.status, ...(resetAt ? { reset_at: resetAt } : {}), requestId } };
            }
          }
          const candidates = (autoCandidates ?? resolveCandidates(body.model, { allowFallback: fallbackOnQuota, respectTariffCap: true })).slice(0, 6);
          if (!candidates.length) throw new Error('No healthy model available');
          for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i];
            notedFailure = false;
            const route = routeForModel(candidate);
            const targetModel = route.model ?? candidate;
            servedModel = targetModel;
            previousSeq = health.get(targetModel)?.probe_seq;
            if (route.blockrun) {
              const result = await blockrunClient.complete(withAnswerableBody({ ...body, model: targetModel, stream: false }));
              completion = result.completion;
              blockrunCharge = result.chargeAtomic;
              servedModel = targetModel;
              break;
            }
            if (route.numes) await numesClient.ensureBtcPrice?.();
            const shaped = withAnswerableBody({ ...body, model: targetModel, stream: false });
            const outgoing = route.upstreamModel ? { ...shaped, model: route.upstreamModel } : shaped;
            let response;
            try {
              response = await fetch(route.upstreamUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.upstreamKey}` }, body: JSON.stringify(outgoing), redirect: 'error', signal: AbortSignal.timeout((targetModel || '').startsWith('devin-') ? 900000 : 600000) });
            } catch (error) {
              noteUpstream(targetModel, 502, '');
              notedFailure = true;
              if (i + 1 < candidates.length) continue;
              throw error;
            }
            if (!response.ok) {
              const errText = await response.text().catch(() => '');
              noteUpstream(targetModel, response.status, errText);
              notedFailure = true;
              if (RETRYABLE_UPSTREAM_STATUSES.has(response.status) && i + 1 < candidates.length) continue;
              throw new Error('Upstream rejected');
            }
            try {
              completion = JSON.parse(await response.text());
            } catch (error) {
              noteUpstream(targetModel, 502, '');
              notedFailure = true;
              if (i + 1 < candidates.length) continue;
              throw error;
            }
            if (!validCompletion(completion)) {
              noteUpstream(targetModel, 502, '');
              notedFailure = true;
              if (i + 1 < candidates.length) continue;
              throw new Error('No valid upstream answer');
            }
            break;
          }
        }
        if (!validCompletion(completion)) throw new Error('No valid upstream answer');
      } catch {
        if (!notedFailure) noteUpstream(servedModel, 502, '');
        return failure(502, 'Upstream failed or returned an incomplete answer; nothing was charged', requestId);
      }
      let usage, atomic;
      try {
        usage = readUsage(completion);
        atomic = blockrunCharge ?? (isNumes(servedModel) ? numesClient.chargeFromUsage(completion.usage).chargeAtomic : billUsageForModel(servedModel, usage));
      } catch (error) { noteUpstream(servedModel, 502, ''); return failure(502, `${error.message}; nothing was charged`, requestId); }
      if (atomic > CEILING) return failure(502, `Reported usage bills ${formatAtomic(atomic)} USDC, above the ${TARIFF.max_authorized_usdc} USDC ceiling; nothing was charged`, requestId);
      noteUpstream(servedModel, 200, JSON.stringify(completion), previousSeq);
      const token = randomBytes(24).toString('hex');
      insertInvoice.run(token, hash(token), requestId, requestHash, keyHash, servedModel, JSON.stringify(completion), JSON.stringify(usage), atomic.toString(), 'quoted', Date.now() + QUOTE_TTL_MS);
      if (l402) await l402.issueFor({ base, model: servedModel, atomic: atomic.toString(), usage, completion, requestId, requestHash, keyHash, x402Token: token });
      return withL402Challenge(await challenge(base, servedModel, atomic.toString(), token), token);
    } finally {
      if (pendingKey) pendingKeys.delete(pendingKey);
    }
  }

  // Paid retry: the private invoice URL selects the withheld answer; the exact
  // invoice amount is verified + settled once per nonce, never auto-resettled.
  async function settlePaid(paymentHeader, requestHash, keyHash) {
    let payment, token;
    try {
      if (typeof paymentHeader !== 'string' || paymentHeader.length > 8192) throw new Error('Oversized payment');
      payment = decodePaymentSignatureHeader(paymentHeader);
      if (payment.x402Version !== 2) throw new Error('Invalid payment envelope');
      const paid = new URL(payment.resource?.url);
      if (!allPaidEndpoints.some(candidate => paid.href.startsWith(`${candidate}?`)) || paid.searchParams.size !== 1 || !paid.searchParams.has('invoice')) throw new Error('Unknown paid resource');
      token = paid.searchParams.get('invoice');
      if (!INVOICE_TOKEN.test(token)) throw new Error('Malformed invoice token');
    } catch { return failure(402, 'invalid_invoice'); }
    const tokenHash = hash(token);
    const row = byToken.get(tokenHash);
    if (!row || row.request_hash !== requestHash) return failure(402, 'invalid_invoice');
    const lightningTwin = l402AnswerState?.get(tokenHash)?.state;
    if (lightningTwin === 'completed') return failure(409, 'This answer was already delivered over Lightning; do not pay again', row.request_id);
    if (lightningTwin === 'settlement_unknown') return failure(503, 'The Lightning settlement for this answer is uncertain; do not pay again', row.request_id);
    const knownNonce = nonceOf(payment) ? byNonce.get(nonceOf(payment)) : undefined;
    if (row.state === 'completed' && row.receipt) {
      if ((keyHash && row.key_hash === keyHash) || (knownNonce?.state === 'completed' && knownNonce.invoice_hash === tokenHash)) return success(row, true);
      return failure(409, 'Invoice already paid; supply its private Idempotency-Key or the original payment to recover the answer', row.request_id);
    }
    if (row.state === 'settlement_unknown') return failure(503, 'Settlement outcome unknown for this invoice; do not pay again', row.request_id);
    if (row.state === 'rejected') return failure(402, row.receipt ? (JSON.parse(row.receipt).errorReason ?? 'payment_rejected') : 'payment_rejected', row.request_id);
    if (row.state !== 'quoted' || row.expires_at < Date.now()) return failure(409, 'Invoice expired or is no longer payable; nothing was charged', row.request_id);
    const auth = payment.payload?.authorization, accepted = payment.accepted;
    if (!auth || !isAddress(auth.from) || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce) || !/^0x(?:[0-9a-fA-F]{2}){1,2048}$/.test(payment.payload.signature)) return failure(402, 'invalid_payment');
    if (accepted?.scheme !== 'exact' || accepted?.network !== BASE_NETWORK || !sameAddress(accepted?.asset, BASE_USDC) || accepted?.amount !== row.atomic || !sameAddress(accepted?.payTo, sellerAddress)) return failure(402, 'invalid_payment');
    if (accepted.extra?.name !== 'USD Coin' || accepted.extra?.version !== '2' || accepted.extra?.assetTransferMethod !== 'eip3009') return failure(402, 'invalid_payment');
    if (!sameAddress(auth.to, sellerAddress) || auth.value !== row.atomic) return failure(402, 'invalid_payment');
    const nonce = nonceOf(payment);
    const bound = byNonce.get(nonce);
    // A nonce can only ever pay one invoice, and a pending/unknown nonce must never
    // be auto-resettled.
    if (bound && bound.invoice_hash !== tokenHash) return failure(409, 'This payment nonce is already bound to another invoice; nothing was charged', bound.request_id);
    if (bound && bound.state !== 'completed') return failure(bound.state === 'settling' ? 409 : 503, 'A payment is already pending or its outcome is unknown for this nonce; do not pay again', bound.request_id);
    let requirements, verification;
    try { requirements = await requirementsFor(row.atomic); } catch { return failure(503, 'Payment requirements unavailable; nothing was charged'); }
    try { verification = await facilitator.verify(payment, requirements); } catch { return failure(503, 'Payment verification unavailable; no settlement submitted'); }
    if (verification?.isValid !== true) return failure(402, verification?.invalidReason || 'invalid_payment');
    const payer = verification.payer ?? auth.from;
    if (!sameAddress(payer, auth.from)) return failure(402, 'unexpected_verified_payer');
    // Verification awaits a remote service. Atomically recheck the invoice AND
    // claim the nonce afterwards, including when two different nonces race.
    db.exec('BEGIN IMMEDIATE');
    try {
      const racedLightning = l402AnswerState?.get(tokenHash)?.state;
      if (racedLightning && racedLightning !== 'quoted') {
        db.exec('ROLLBACK');
        return failure(racedLightning === 'settlement_unknown' ? 503 : 409, 'This answer is already settling or was delivered over Lightning; do not pay again', row.request_id);
      }
      if (!claimInvoice.run(token, Date.now()).changes || !reserveNonce.run(nonce, tokenHash, row.request_id).changes) {
        db.exec('ROLLBACK');
        const raced = byNonce.get(nonce);
        if (raced?.state === 'completed' && raced.invoice_hash === tokenHash) return success(byToken.get(tokenHash), true);
        return failure(409, 'Invoice expired or payment already pending; do not pay again', row.request_id);
      }
      // The uncertain state is durable before any external settlement side effect.
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    let settlement;
    try { settlement = await facilitator.settle(payment, requirements); }
    catch { setNonce.run('settlement_unknown', null, nonce); return failure(503, 'Settlement outcome unknown; answer retained for reconciliation; do not pay again', row.request_id); }
    if (settlement?.success === false && (settlement.errorReason === 'settlement_pending' || settlement.transaction)) {
      setNonce.run('settlement_unknown', JSON.stringify(settlement), nonce);
      return failure(503, 'Settlement may already be on chain; retained for reconciliation; do not pay again', row.request_id);
    }
    if (settlement?.success === false) {
      setInvoice.run('rejected', JSON.stringify(settlement), token);
      setNonce.run('rejected', JSON.stringify(settlement), nonce);
      return failure(402, settlement.errorReason || 'payment_rejected', row.request_id);
    }
    if (settlement?.success !== true) return failure(503, 'Malformed settlement result; retained for reconciliation; do not pay again', row.request_id);
    settlement = { ...settlement, payer: settlement.payer ?? payer };
    if (!sameAddress(settlement.payer, payer) || settlement.network !== BASE_NETWORK || typeof settlement.transaction !== 'string' || !settlement.transaction || (settlement.amount !== undefined && settlement.amount !== row.atomic)) {
      setInvoice.run('paid_unexpected', JSON.stringify(settlement), token);
      setNonce.run('paid_unexpected', JSON.stringify(settlement), nonce);
      return failure(502, 'Unexpected payment receipt; retained for reconciliation; do not pay again', row.request_id);
    }
    const receipt = JSON.stringify(settlement);
    let writingReceipt = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      writingReceipt = true;
      setInvoice.run('completed', receipt, token);
      setNonce.run('completed', receipt, nonce);
      db.exec('COMMIT');
    } catch {
      if (writingReceipt) db.exec('ROLLBACK');
      return failure(503, 'Payment settled but its receipt could not be persisted; retained for reconciliation; do not pay again', row.request_id);
    }
    return success(byToken.get(tokenHash), false);
  }

  async function executePaid({ body: input, paymentHeader, authorization, resourceUrl = endpoint, idempotencyKey, generate, allowGeneration = true, autoCandidates }) {
    let body;
    try {
      // Only the internal GPU service supplies this callback. HTTP/MCP input cannot select it.
      if (generate && (typeof generate !== 'function' || input?.model !== ABL_MODEL)) throw new Error('Invalid GPU billing route');
      body = validateBody(input, generate ? [ABL_MODEL] : pricedModels);
      if (autoCandidates !== undefined && (body.model !== AUTO_MODEL || !Array.isArray(autoCandidates) || autoCandidates.length === 0 || autoCandidates.some(id => id === AUTO_MODEL || !pricedModels.includes(id)))) throw new Error('Invalid auto candidate list');
      if (!allPaidEndpoints.includes(resourceUrl)) throw new Error('Unknown paid resource');
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey))) throw new Error('Idempotency-Key must be 8–128 letters, digits, dots, underscores or hyphens');
    } catch (error) { return failure(400, error.message); }
    const requestHash = hash(JSON.stringify(body));
    const keyHash = idempotencyKey ? hash(idempotencyKey) : null;
    if (authorization !== undefined) {
      if (!l402) return failure(402, 'Lightning payments are not enabled');
      return l402.settlePaid(authorization, requestHash, keyHash);
    }
    return paymentHeader ? settlePaid(paymentHeader, requestHash, keyHash) : prepareUnpaid(body, requestHash, resourceUrl, keyHash, generate, allowGeneration, autoCandidates);
  }

  const executeFreeExpert = async body => {
    const previousSeq = health.get(body.model)?.probe_seq;
    try {
      const route = routeForModel(body.model);
      let completion;
      let upstreamOk = true;
      if (route.blockrun) {
        completion = (await blockrunClient.complete(withAnswerableBody(body))).completion;
        noteUpstream(body.model, 200, JSON.stringify(completion), previousSeq);
      } else {
      if (route.numes) await numesClient.ensureBtcPrice?.();
      const shaped = withAnswerableBody(body);
      const outgoing = route.upstreamModel ? { ...shaped, model: route.upstreamModel } : shaped;
      const response = await fetch(route.upstreamUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.upstreamKey}` },
        body: JSON.stringify(outgoing), redirect: 'error', signal: AbortSignal.timeout(180000),
      });
      upstreamOk = response.ok;
      const text = await response.text();
      noteUpstream(body.model, response.status, text, previousSeq);
      completion = JSON.parse(text);
      }
      if (!upstreamOk || completion.error || typeof completion.choices?.[0]?.message?.content !== 'string' || !completion.choices[0].message.content.trim()) return failure(502, 'Expert unavailable or returned no text. No customer payment was made.');
      return { status: 200, headers: {}, body: completion };
    } catch {
      noteUpstream(body.model, 502, '');
      return failure(502, 'Expert request failed. No customer payment was made.');
    }
  };
  const askExpert = createExpert({ db, modelIds: expertModels, health, executePaid, executeFree: executeFreeExpert, mcpEndpoint, endpoint });
  const authorizeApiKey = token => (token && isApiKeyCandidate(token) ? apiKeys.verify(token) : null);
  const authorizeExpert = token => bearerTokenMatches(token, expertBearer ?? internalBearer) || !!authorizeApiKey(token);
  const resolveSmartAuto = (body, overrideTier) => selectAutoCandidates(body, { servable: health.servable(concretePriced), tierOrder, contextMap: MODEL_CONTEXT, overrideTier });
  const stripInternalFields = body => {
    if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'routing_mode')) return body;
    const { routing_mode: _dropRoutingMode, ...rest } = body;
    return rest;
  };
  const executeFreeChat = async (inputBody, { apiKey = null } = {}) => {
    if (!inputBody || typeof inputBody !== 'object' || Array.isArray(inputBody)) return failure(400, 'JSON object required');
    if (!Array.isArray(inputBody.messages) || inputBody.messages.length < 1) return failure(400, 'Supply at least one message');
    const cleanBody = stripInternalFields(inputBody);
    const requestedRaw = String(cleanBody.model ?? '').toLowerCase();
    const autoAlias = (requestedRaw === 'router/auto' || requestedRaw === 'best') && pricedModels.includes(AUTO_MODEL) ? AUTO_MODEL : null;
    const freeMatch = openrouterFree.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
    const pricedMatch = autoAlias ?? pricedModels.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
    const match = freeMatch ?? pricedMatch;
    if (!match) return failure(404, 'Unknown model');
    if (isX402(match)) return x402Refusal(match);
    let candidates;
    if (freeMatch) {
      if (health.servable([freeMatch]).length === 0) return failure(503, 'Model temporarily unavailable');
      candidates = [freeMatch];
    } else if (match === AUTO_MODEL) {
      candidates = resolveCandidates(AUTO_MODEL, { allowFallback: true, respectTariffCap: false }).filter(id => health.servable([id]).length > 0).slice(0, 6);
      if (!candidates.length) return failure(503, 'No healthy upstream model available');
    } else {
      if (!isModelServable(match)) {
        const entry = health.get(match);
        return {
          status: entry?.status?.startsWith('quota_') ? 429 : 503,
          headers: {},
          body: { error: 'Model temporarily unavailable', model: match, status: entry?.status ?? 'never_probed', ...(entry?.resets_at_ms ? { reset_at: new Date(entry.resets_at_ms).toISOString() } : {}) },
        };
      }
      candidates = [match];
    }
    // Never let a free request fall over onto a caller-paid upstream.
    candidates = candidates.filter(id => !isX402(id));
    if (!candidates.length) return x402Refusal(match);
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const route = routeForModel(candidate);
      const { upstreamUrl: target, upstreamKey: targetKey, model: resolvedModel, upstreamModel } = route;
      const actualModel = resolvedModel ?? candidate;
      const previousSeq = health.get(actualModel)?.probe_seq;
      try {
        if (route.numes) await numesClient.ensureBtcPrice?.();
        const shaped = withAnswerableBody({ ...cleanBody, model: actualModel, stream: false });
        const routed = upstreamModel ? { ...shaped, model: upstreamModel } : shaped;
        const response = await fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${targetKey}` },
          body: JSON.stringify(routed),
          redirect: 'error',
          signal: AbortSignal.timeout((actualModel || '').startsWith('devin-') ? 900000 : 600000),
        });
        const text = await response.text();
        noteUpstream(actualModel, response.status, text, previousSeq);
        if (!response.ok) {
          if (RETRYABLE_UPSTREAM_STATUSES.has(response.status) && i + 1 < candidates.length) continue;
          return { status: response.status, headers: {}, body: (() => { try { return JSON.parse(text); } catch { return { error: text || 'Upstream rejected' }; } })() };
        }
        const completion = JSON.parse(text);
        if (apiKey) {
          let usage = null;
          try { usage = readUsage(completion); } catch {}
          apiKeys.recordUsage(apiKey.id, usage ?? {});
        }
        return { status: 200, headers: { 'X-Charged-USDC': '0', 'X-Request-ID': randomUUID(), 'X-Router-Model': actualModel }, body: completion };
      } catch {
        noteUpstream(actualModel, 502, '');
        if (i + 1 < candidates.length) continue;
      }
    }
    return failure(502, 'Upstream unreachable');
  };
  async function proxyFreeChat(req, res, { candidates: requestedCandidates, requestedModel, apiKey = null, extraHeaders = {} }) {
    // Free access never reaches a caller-paid upstream: drop those candidates up front
    // and refuse with 402 when nothing free is left to serve.
    const candidates = (requestedCandidates ?? []).filter(id => !isX402(id));
    if (!candidates.length) {
      const refusal = x402Refusal(requestedModel);
      return res.status(refusal.status).set(extraHeaders).type('application/json').send(refusal.body);
    }
    const cleanBody = stripInternalFields(req.body ?? {});
    let lastStatus = 502, lastText = JSON.stringify({ error: 'Upstream unreachable' }), lastType = 'application/json';
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const route = routeForModel(candidate);
      const { upstreamUrl: target, upstreamKey: targetKey, model: resolvedModel, upstreamModel } = route;
      const actualModel = resolvedModel ?? candidate;
      const baseForward = cleanBody.stream && apiKey
        ? { ...cleanBody, stream_options: { ...(cleanBody.stream_options || {}), include_usage: true } }
        : cleanBody;
      const previousSeq = health.get(actualModel)?.probe_seq;
      try {
        if (route.numes) await numesClient.ensureBtcPrice?.();
        const shaped = withAnswerableBody({ ...baseForward, model: actualModel });
        const routed = upstreamModel ? { ...shaped, model: upstreamModel } : shaped;
        const response = await fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${targetKey}` },
          body: JSON.stringify(routed),
          redirect: 'error',
          signal: AbortSignal.timeout((routed.model || '').startsWith('devin-') ? 900000 : 600000),
        });
        if (!response.ok) {
          const text = await response.text();
          noteUpstream(actualModel, response.status, text);
          lastStatus = response.status;
          lastText = text;
          lastType = 'application/json';
          if (RETRYABLE_UPSTREAM_STATUSES.has(response.status) && i + 1 < candidates.length) continue;
          res.status(response.status).set(extraHeaders).type('application/json').send(text);
          return;
        }
        res.set('X-Router-Model', actualModel);
        if (actualModel !== requestedModel) res.set('X-Router-Fallback-From', requestedModel);
        if (apiKey) res.set('X-Router-Auth', 'api_key');
        for (const [k, v] of Object.entries(extraHeaders)) res.set(k, v);
        if (cleanBody.stream) {
          // Real streaming: pass the upstream SSE through unmodified (reasoning stays
          // in `delta.reasoning_content`, the answer stays in `delta.content`).
          res.status(response.status);
          res.set('Content-Type', response.headers.get('content-type') || 'text/event-stream; charset=utf-8');
          res.set('Cache-Control', 'no-cache, no-store');
          res.set('X-Accel-Buffering', 'no');
          res.flushHeaders();
          const source = Readable.fromWeb(response.body);
          let sseBuffer = '', finalUsage = null, usageRecorded = false;
          const finishKeyUsage = () => {
            if (!apiKey || usageRecorded) return;
            usageRecorded = true;
            apiKeys.recordUsage(apiKey.id, finalUsage ?? {});
          };
          const observer = observeSseHealth({
            failure: () => noteUpstream(actualModel, 502, ''),
            success: () => {
              finishKeyUsage();
              if (health.get(actualModel)?.probe_seq === previousSeq) health.record({ model: actualModel, status: 'healthy', detail: 'complete upstream stream' });
            },
          });
          if (apiKey) {
            source.on('data', chunk => {
              sseBuffer += chunk.toString('utf8');
              const events = sseBuffer.split(/\r?\n\r?\n/);
              sseBuffer = events.pop() ?? '';
              for (const event of events) {
                for (const line of event.split(/\r?\n/)) {
                  if (!line.startsWith('data:')) continue;
                  const payload = line.slice(5).trim();
                  if (!payload || payload === '[DONE]') continue;
                  try { const parsed = JSON.parse(payload); if (parsed.usage) finalUsage = readUsage(parsed); } catch {}
                }
              }
            });
          }
          source.on('end', finishKeyUsage);
          source.on('error', error => { noteUpstream(actualModel, 502, ''); observer.destroy(); res.destroy(error); });
          observer.on('error', error => { noteUpstream(actualModel, 502, ''); source.destroy(); res.destroy(error); });
          res.on('close', () => { finishKeyUsage(); if (!source.readableEnded) source.destroy(); observer.destroy(); });
          source.pipe(observer).pipe(res);
          return;
        }
        const text = await response.text();
        noteUpstream(actualModel, response.status, text, previousSeq);
        if (apiKey) {
          let usage = null;
          try { usage = readUsage(JSON.parse(text)); } catch {}
          apiKeys.recordUsage(apiKey.id, usage ?? {});
        }
        res.status(response.status).type(response.headers.get('content-type') || 'application/json').send(text);
        return;
      } catch (error) {
        noteUpstream(actualModel, 502, '');
        lastStatus = 502;
        lastText = JSON.stringify({ error: 'Upstream unreachable', detail: error.message });
        if (i + 1 < candidates.length) continue;
      }
    }
    res.status(lastStatus).set(extraHeaders).type(lastType).send(lastText);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key, PAYMENT-SIGNATURE, HTTP-Referer, X-Title, X-Router-Tier',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, WWW-Authenticate, X-Request-ID, X-Charged-USDC, X-Idempotent-Replay, X-Invoice, X-Usage-Input-Tokens, X-Usage-Output-Tokens, X-Credit-Charged-USDC, X-Credit-Balance-USDC, X-Router-Model, X-Router-Fallback-From, X-Router-Auth, X-Router-Auto-Tier, X-Router-Auto-Reason',
    });
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  // Paid orbs (fixed-price Circle Gateway rail) and the owner's free orb routes.
  // Mounted before the /v1/internal router and the app-wide JSON parser because they
  // bring their own body limits, and only when the deployment supplies ORBD_URL +
  // INTERNAL_BEARER (env, never git).
  const orbsContract = orbs ? mountOrbs(app, { db, sellerAddress, ...orbs }) : null;

  // GPU requests use the bounded MCP tool or owner-only HTTP path, never public
  // model tests, the ordinary paid catalog, or background credit probes.
  const abliterated = mountAbliterated(app, { db, internalBearer });
  const authorizeGpuOwner = token => !!abliterated && bearerTokenMatches(token, internalBearer);
  const askAbliterated = abliterated ? createExpert({
    db, modelIds: [ABL_MODEL], background: true, maxRequestsPerDay: 16, mcpEndpoint, endpoint,
    health: { servable: () => abliterated.status().enabled ? [ABL_MODEL] : [] },
    executePaid: args => executePaid({ ...args, generate: body => abliterated.generate(body) }),
    executeFree: async body => {
      try { return { status: 200, headers: {}, body: await abliterated.generate(body) }; }
      catch { return failure(503, 'GPU inference failed. Inspect gpu_status; no automatic retry or customer payment.'); }
    },
  }) : undefined;
  const gpuStatus = abliterated ? async (ownerAccess = false) => {
    const status = await abliterated.progress();
    return { model: ABL_MODEL, enabled: status.enabled, state: status.state, progress: status.progress,
      active_requests: status.active_requests, idle_seconds: status.idle_seconds, idle_remaining_seconds: status.idle_remaining_seconds,
      zero_resources_verified: status.zero_resources_verified, session_deadline: status.session_deadline,
      max_session_seconds: status.max_session_seconds, max_sessions_per_24h: status.max_sessions_per_24h,
      sessions_started_last_24h: status.sessions_started_last_24h, max_requests_per_24h: 16,
      pricing: tariffForModel(ABL_MODEL), payment_flow: 'prepare_answer_then_exact_invoice',
      ...(ownerAccess ? { last_failure: status.last_failure, error: status.error } : {}) };
  } : undefined;

  // Internal zero-payment inference bypass for our own machines. Registered BEFORE the
  // paid path's 20kb JSON parser so it is never subject to paid-path request limits, and
  // it streams upstream SSE straight through (real streaming, like OpenRouter). This
  // route only exists when INTERNAL_BEARER is configured, never journals, never settles
  // and never issues a 402.
  if (internalBearer != null) {
    const internal = express.Router();
    internal.use(express.json({ limit: '100mb', strict: true }));
    internal.get('/models', (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      const catalog = req.query.all === '1' ? buildCatalog(pricedModels) : servableModels();
      if (abliterated?.status().enabled) catalog.data.push({ ...abliterated.catalog, availability: abliterated.status().state });
      res.json(catalog);
    });
    const bucketForModel = id => isNumes(id)
      ? 'numes'
      : kimiModels.includes(id)
        ? 'kimi'
      : minimaxModels.includes(id)
        ? 'minimax'
        : ZAI_MODELS.has(id)
          ? 'zai'
          : openrouterFree.includes(id)
            ? 'openrouter'
            : 'allmodels';
    const quotaHandler = (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      const snap = health.snapshot(allModels.filter(id => !isBlockrun(id) && id !== AUTO_MODEL));
      const buckets = {};
      const items = snap.map(entry => {
        const bucket = bucketForModel(entry.model);
        const status = entry.severity === 'ok'
          ? 'ok'
          : (entry.status === 'quota_cooldown' || entry.status === 'quota_subscription' || entry.status === 'quota_unknown')
            ? 'model_cooldown'
            : entry.status === 'never_probed'
              ? 'unknown'
              : 'down';
        const resetMs = entry.resets_at_ms ?? (entry.observed_at != null && Number.isSafeInteger(entry.resets_in_seconds) ? entry.observed_at + entry.resets_in_seconds * 1000 : null);
        const resetAt = resetMs != null ? new Date(resetMs).toISOString() : null;
        if (!buckets[bucket]) buckets[bucket] = { status: 'ok', healthy: 0, cooldown: 0, total: 0, reset_at: null, remaining_pct: null };
        const b = buckets[bucket];
        b.total++;
        if (status === 'ok') b.healthy++;
        if (status === 'model_cooldown') b.cooldown++;
        if (resetAt && (!b.reset_at || resetAt < b.reset_at)) b.reset_at = resetAt;
        return {
          id: entry.model,
          bucket,
          status,
          raw_status: entry.status,
          reset_at: resetAt,
          remaining_pct: status === 'ok' ? 100 : status === 'model_cooldown' ? 0 : null,
          context_length: MODEL_CONTEXT[entry.model] || 1048576,
          max_completion_tokens: maxOutputForModel(entry.model),
          checked_at: entry.observed_at != null ? new Date(entry.observed_at).toISOString() : null,
          detail: entry.detail ?? null,
        };
      });
      for (const b of Object.values(buckets)) {
        b.remaining_pct = b.total > 0 ? Math.round((b.healthy / b.total) * 100) : null;
        b.status = b.healthy === b.total ? 'ok' : b.cooldown > 0 ? 'model_cooldown' : b.healthy > 0 ? 'degraded' : 'down';
      }
      const autoActive = pricedModels.includes(AUTO_MODEL) ? activeAutoModel() : null;
      res.json({ status: 'ok', generated_at: new Date().toISOString(), ...(autoActive ? { auto: { active_model: autoActive, tier_order: tierOrder } } : {}), buckets, models: items });
    };
    internal.get('/quota', quotaHandler);
    internal.get('/health', quotaHandler);
    internal.get('/numes/credits', async (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      if (!numesClient) return res.status(503).json({ error: 'Numes client not configured' });
      try { return res.json(await numesClient.fetchCredits()); }
      catch (error) { return res.status(502).json({ error: error.message || 'Failed to fetch Numes credits' }); }
    });
    internal.get('/numes/models', async (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      if (!numesClient) return res.status(503).json({ error: 'Numes client not configured' });
      try { return res.json(await numesClient.fetchModels()); }
      catch (error) { return res.status(502).json({ error: error.message || 'Failed to fetch Numes models' }); }
    });
    internal.post('/keys', (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      try {
        const created = apiKeys.create(req.body?.name);
        return res.status(201).json(created);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    });
    internal.get('/keys', (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      return res.json({ object: 'list', data: apiKeys.list() });
    });
    internal.delete('/keys/:id', (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      const revoked = apiKeys.revoke(req.params.id);
      if (!revoked) return res.status(404).json({ error: 'API key not found' });
      return res.json(revoked);
    });
    internal.post('/chat/completions', async (req, res) => {
      if (!bearerTokenMatches(readBearerToken(req), internalBearer)) return res.status(401).json({ error: 'Unauthorized' });
      const body = req.body ?? {};
      if (!body || typeof body !== 'object') return res.status(404).json({ error: 'Unknown model' });
      if (abliterated && body.model === ABL_MODEL) return abliterated.complete(req, res);
      // Match configured IDs case-insensitively, then resolve tiered fallback chain on quota/5xx.
      const requestedRaw = String(body.model ?? '').toLowerCase();
      const autoAlias = (requestedRaw === 'router/auto' || requestedRaw === 'best') && pricedModels.includes(AUTO_MODEL) ? AUTO_MODEL : null;
      const freeMatch = openrouterFree.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
      const pricedMatch = autoAlias ?? pricedModels.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
      const match = freeMatch ?? pricedMatch;
      if (!match) return res.status(404).json({ error: 'Unknown model' });
      if (refuseX402(res, match)) return;
      // Internal callers fail over by default: one exhausted subscription must not
      // end the turn while a healthy model exists. X-No-Fallback keeps the strict
      // per-model answer for diagnostics.
      const allowFallback = req.get('X-No-Fallback') !== '1';
      const candidates = freeMatch
        ? [freeMatch]
        : resolveCandidates(match, { allowFallback, respectTariffCap: false }).slice(0, 6);
      if (!candidates.length) {
        const refusal = freeExhausted(match);
        if (refusal) return res.status(refusal.status).json(refusal.body);
        return res.status(503).json({ error: 'No healthy upstream model available' });
      }
      return proxyFreeChat(req, res, { candidates, requestedModel: match });
    });
    app.use('/v1/internal', internal);
  }

  app.use('/mcp/expert', express.json({ limit: '256kb', strict: true }));
  mountPublicModelTests(app, { db, models: { ...models, data: models.data.filter(row => !isBlockrun(row.id) && !isNumes(row.id) && !isX402(row.id) && row.id !== AUTO_MODEL), tariffs: models.tariffs.filter(row => !isBlockrun(row.model) && !isNumes(row.model) && !isX402(row.model) && row.model !== AUTO_MODEL) }, displayModels: { ...models, data: [...models.data.filter(row => !isNumes(row.id) && !isX402(row.id) && row.id !== AUTO_MODEL), ...buildFreeCatalog(openrouterFree).data] }, health, routeForModel, adaptiveThinking, answerable, origin: publicUrl.origin });
  app.use(express.json({ limit: '100mb', strict: true }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', version: APP_VERSION, built_at: process.env.BUILT_AT || null, built_by: process.env.BUILT_BY || null, revision, network: BASE_NETWORK, mode: POSTPRICED_MODE, streaming: 'prepaid-realtime-sse', rails: ['x402', ...(l402 ? ['l402'] : [])], ...(orbsContract ? { orbs: true, orbs_healthy: orbsContract.healthStatus().healthy } : {}), ...(numesClient ? { numes: { enabled: true, currency: numesClient.currency, models: numesModels.length } } : {}), ...(weaveClient ? { weave: { enabled: true, models: weaveModels.length } } : {}) }));
  app.get('/v1/models', (req, res) => res.json(req.query.all === '1' ? models : servableModels()));
  app.get(/^\/v1\/models\/(.+)$/, (req, res) => {
    const requested = decodeURIComponent(req.params[0] || '').toLowerCase();
    const found = servableModels().data.find(model => model.id.toLowerCase() === requested);
    if (!found) return res.status(404).json({ error: 'Model unavailable' });
    res.json(found);
  });
  app.post(PATH, async (req, res, next) => {
    const token = readBearerToken(req);
    if (!isApiKeyCandidate(token)) return next();
    const apiKey = apiKeys.verify(token);
    if (!apiKey) return res.status(401).json({ error: 'Invalid or revoked API key' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages) || body.messages.length < 1) {
      return res.status(400).json({ error: 'Supply at least one message' });
    }
    const requestedRaw = String(body.model ?? '').toLowerCase();
    const autoAlias = (requestedRaw === 'router/auto' || requestedRaw === 'best') && pricedModels.includes(AUTO_MODEL) ? AUTO_MODEL : null;
    const freeMatch = openrouterFree.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
    const pricedMatch = autoAlias ?? pricedModels.find(id => typeof id === 'string' && id.toLowerCase() === requestedRaw);
    const match = freeMatch ?? pricedMatch;
    if (!match) return res.status(404).json({ error: 'Unknown model' });
    if (refuseX402(res, match)) return;
    if (freeMatch) {
      if (health.servable([freeMatch]).length === 0) return res.status(503).json({ error: 'Model temporarily unavailable', model: freeMatch });
      return proxyFreeChat(req, res, { candidates: [freeMatch], requestedModel: freeMatch, apiKey });
    }
    if (match === AUTO_MODEL) {
      const candidates = resolveCandidates(AUTO_MODEL, { allowFallback: true, respectTariffCap: false }).filter(id => health.servable([id]).length > 0).slice(0, 6);
      if (!candidates.length) {
        const refusal = freeExhausted(AUTO_MODEL);
        if (refusal) return res.status(refusal.status).json(refusal.body);
        return res.status(503).json({ error: 'No healthy upstream model available' });
      }
      return proxyFreeChat(req, res, { candidates, requestedModel: AUTO_MODEL, apiKey });
    }
    if (!isModelServable(match)) {
      const entry = health.get(match);
      const status = entry?.status?.startsWith('quota_') ? 429 : 503;
      const resetAt = entry?.resets_at_ms ? new Date(entry.resets_at_ms).toISOString() : null;
      return res.status(status).json({ error: 'Model temporarily unavailable', model: match, status: entry?.status ?? 'never_probed', ...(resetAt ? { reset_at: resetAt } : {}) });
    }
    return proxyFreeChat(req, res, { candidates: [match], requestedModel: match, apiKey });
  });
  app.post(AUTO_PATH, async (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages) || body.messages.length < 1) {
      return res.status(400).json({ error: 'Supply at least one message' });
    }
    const token = readBearerToken(req);
    const isInternal = internalBearer != null && bearerTokenMatches(token, internalBearer);
    const isApiCand = !isInternal && isApiKeyCandidate(token);
    const apiKey = isApiCand ? apiKeys.verify(token) : null;
    if (isApiCand && !apiKey) return res.status(401).json({ error: 'Invalid or revoked API key' });

    const cleanBody = stripInternalFields(body);
    const overrideTier = req.get('X-Router-Tier') || body.routing_mode;
    const { decision, candidates } = resolveSmartAuto(cleanBody, overrideTier);
    const autoHeaders = { 'X-Router-Auto-Tier': decision.tier, 'X-Router-Auto-Reason': decision.reason };
    res.set(autoHeaders);

    if (isInternal || apiKey) {
      if (!candidates.length) {
        const refusal = freeExhausted(AUTO_MODEL);
        if (refusal) return res.status(refusal.status).json(refusal.body);
        return res.status(503).json({ error: 'No healthy upstream model available' });
      }
      return proxyFreeChat(req, res, { candidates: candidates.slice(0, 6), requestedModel: AUTO_MODEL, apiKey, extraHeaders: autoHeaders });
    }

    // Paid retry recovery on /v1/auto/chat/completions must preserve the originally
    // invoiced model even if live availability shifted between challenge and settle.
    let pinnedInvoice = null;
    let pinnedBody = null;
    const bodyForInvoice = row => {
      for (const model of new Set([AUTO_MODEL, row.model, ...pricedModels])) {
        const candidate = { ...cleanBody, model };
        if (hash(JSON.stringify(candidate)) === row.request_hash) return candidate;
      }
      return { ...cleanBody, model: row.model };
    };
    const paymentHeader = req.get('PAYMENT-SIGNATURE');
    if (paymentHeader) {
      try {
        const payment = decodePaymentSignatureHeader(paymentHeader);
        const paid = new URL(payment.resource?.url);
        const invToken = paid.searchParams.get('invoice');
        if (INVOICE_TOKEN.test(invToken ?? '')) pinnedInvoice = byToken.get(hash(invToken)) ?? null;
      } catch { /* let settlePaid handle invalid payment */ }
    }
    if (!pinnedInvoice && l402ByToken) {
      const authorization = req.get('Authorization') || '';
      const lightning = parseL402Authorization(authorization) ?? parseMppAuthorization(authorization);
      if (lightning?.token) {
        const twin = l402ByToken.get(hash(lightning.token));
        if (twin) pinnedInvoice = byToken.get(twin.answer_token_hash) ?? null;
      }
    }
    if (!pinnedInvoice) {
      const idempotencyKey = req.get('Idempotency-Key');
      if (idempotencyKey && IDEMPOTENCY_KEY.test(idempotencyKey)) {
        const rows = db.prepare('SELECT model, request_hash FROM postpriced_invoices WHERE key_hash=?').all(hash(idempotencyKey));
        for (const row of rows) {
          const candidate = bodyForInvoice(row);
          if (hash(JSON.stringify(candidate)) === row.request_hash) { pinnedInvoice = row; pinnedBody = candidate; break; }
        }
      }
    }
    if (pinnedInvoice) {
      req.autoSmart = { decision, candidates: [pinnedInvoice.model] };
      // Recover the exact original body hash: new invoices use virtual auto;
      // legacy invoices may name a candidate that later failed over.
      req.body = pinnedBody ?? bodyForInvoice(pinnedInvoice);
      return next();
    }
    if (!candidates.length) return res.status(503).json({ error: 'No healthy upstream model available' });
    req.autoSmart = { decision, candidates };
    req.body = { ...cleanBody, model: AUTO_MODEL };
    return next();
  });
  const prepaid = mountPrepaidStreaming({
    app, db, facilitator, sellerAddress, endpoint, endpoints: paidEndpoints,
    modelIds: pricedModels.filter(id => !isBlockrun(id)),
    routeForModel,
    resolveCandidates: id => resolveCandidates(id, { allowFallback: fallbackOnQuota, respectTariffCap: true }),
    shapeBody: withAnswerableBody,
    maxOutputFor: maxOutputForModel,
    noteUpstream, health, l402: l402Options,
    isModelServable,
    prepareUpstream: route => (route.numes ? numesClient.ensureBtcPrice?.() : undefined),
    billRequest: (servedModel, usage, rawUsage) => (isNumes(servedModel) ? numesClient.chargeFromUsage(rawUsage).chargeAtomic : billUsageForModel(servedModel, usage)),
  });
  const schedulerIntervalMs = internalBearer != null && Number.isFinite(creditProbeIntervalMs) && creditProbeIntervalMs > 0 ? 15_000 : 0;
  const jobs = mountJobs({ app, db, prepaid, modelIds: pricedModels, isBlockedModel: id => isBlockrun(id) || isNumes(id) || id === AUTO_MODEL, routeForModel, shapeBody: withAnswerableBody, maxOutputFor: maxOutputForModel, noteUpstream, health, tickIntervalMs: schedulerIntervalMs });
  app.post([PATH, AUTO_PATH], async (req, res) => {
    const result = await executePaid({ body: req.body, paymentHeader: req.get('PAYMENT-SIGNATURE'), authorization: /^(?:L402|Payment)(?:\s|$)/i.test(req.get('Authorization') || '') ? req.get('Authorization') : undefined, resourceUrl: req.path === AUTO_PATH ? autoEndpointForHost(req) : endpointForHost(req), idempotencyKey: req.get('Idempotency-Key'), autoCandidates: req.body.model === AUTO_MODEL ? req.autoSmart?.candidates : undefined });
    res.status(result.status).set(result.headers).send(result.body);
  });
  const core = { probeDue, app, db, l402, prepaid, jobs, apiKeys, authorizeApiKey, executeFreeChat, version: APP_VERSION, executePaid, askExpert, authorizeExpert, askAbliterated, gpuStatus, authorizeGpuOwner, gpuStart: abliterated?.arm, gpuStop: abliterated?.stop, getPaymentRequired, estimateQuote, models, availableModels: () => buildCatalog(servablePriced()), mcpEndpoint, modelIds: pricedModels, pricing: { ...TARIFF }, tariffs: modelTariffMap(pricedModels), health, limits, paymentMode: POSTPRICED_MODE, network: BASE_NETWORK, asset: BASE_USDC, facilitatorUrl, orbs: orbsContract };
  mountMcp(app, core);
  // The internal credit-health endpoint is only mounted with a bearer, and never on
  // the payment path: it answers no 402, journals nothing and settles nothing.
  const probableModels = allModels.filter(id => !isBlockrun(id) && !isNumes(id) && !isX402(id) && id !== AUTO_MODEL);
  if (internalBearer != null && probableModels.length > 0) mountCreditHealth(app, { catalog: health, modelIds: probableModels, internalBearer, upstreamUrl, upstreamKey, probeTimeoutMs, routeForModel, adaptiveThinking, thinkingConsuming, answerable });
  // Background credit prober: keeps the catalog warm so /v1/models only ever lists
  // models that still have credit. Opt-in via CREDIT_PROBE_INTERVAL_MS (production);
  // off by default so tests and bare deployments never fire background upstream calls.
  if (internalBearer != null && Number.isFinite(creditProbeIntervalMs) && creditProbeIntervalMs > 0) {
    const probeCtx = { routeForModel, timeoutMs: probeTimeoutMs, background: true, adaptiveThinking, thinkingConsuming, answerable };
    let warming = false;
    const probeModelGroup = async list => {
      if (!list.length) return;
      await Promise.all([
        health.probeAll(list.filter(model => !ZAI_MODELS.has(model)), probeCtx),
        // Probe Z.ai sequentially alongside non-Z.ai probes so its per-key concurrency
        // limit never triggers false 429s and never waits behind slow AllModels timeouts.
        (async () => {
          for (const zModel of list.filter(model => ZAI_MODELS.has(model))) {
            await health.probe(zModel, probeCtx);
          }
        })(),
      ]);
    };
    const warmCredits = async () => {
      if (warming) return;
      warming = true;
      try {
        const due = probableModels.filter(model => probeDue(model));
        await Promise.all([
          probeModelGroup(due),
          orbsContract?.checkHealth?.().catch(() => {}),
        ]);
      } catch {} finally { warming = false; }
    };
    const warmDueResets = async () => {
      if (warming) return;
      const now = Date.now();
      const dueResets = probableModels.filter(model => {
        const entry = health.get(model);
        return entry && entry.severity !== 'ok' && entry.resets_at_ms != null && now >= entry.resets_at_ms && probeDue(model, now);
      });
      if (!dueResets.length) return;
      warming = true;
      try {
        await probeModelGroup(dueResets);
      } catch {} finally { warming = false; }
    };
    warmCredits();
    const creditTimer = setInterval(warmCredits, creditProbeIntervalMs);
    creditTimer.unref?.();
    const resetTimer = setInterval(warmDueResets, 60_000);
    resetTimer.unref?.();
  }
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url)), { dotfiles: 'deny', index: 'index.html', maxAge: 0 }));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, _req, res, _next) => res.status(Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : error instanceof SyntaxError ? 400 : 500).json({ error: 'Request rejected' }));
  return core;
}
