// Per-model tariff map.
//
// The shared metering module prices every configured model with the SAME beta
// tariff, because there is exactly one pricing policy per deployment. But the
// router fronts many upstream models and they do not all have the same cost: a
// heavy reasoning model is not priced like a small text model. This module holds
// a per-model map that overrides the base rates, while leaving the signed
// authorization ceiling untouched for every model.
//
// Billing itself never changed and never guesses: the atomic arithmetic still
// happens in one place. This map only selects which rates that arithmetic uses
// for a given model id, and the catalog still exposes the effective tariff per
// model. Rates are kept as atomic-USDC per MILLION tokens (not per token) so a
// sub-dollar rate like 0.5 stays exact; the per-million amount is divided by
// 1_000_000 only when the request's token counts are known, which truncates at
// most one sub-atomic unit per request and never rounds a price up.
import { MAX_AUTHORIZED_ATOMIC, RATES as BASE_RATES, TARIFF as BASE_TARIFF, billUsage as baseBillUsage, formatAtomic } from './metering.mjs';

export const TARIFF_VERSION = 'beta-3';
const PER_MILLION = 1_000_000n;

// Per-model rate overrides. `input_per_million` and `output_per_million` are USDC
// per million tokens; `request_fee` is USDC per request.
//
// Paid upstream models are priced from AllModels.io exact primary-provider live
// cost + 2% margin, while subscription-backed models follow coherent tier rates.
export const MODEL_TARIFFS = Object.freeze({
  // Legacy test fixture entries (kept intact for unit tests)
  'subs/gpt-6-astra': { input_per_million: '1', output_per_million: '3', request_fee: '0.002' },
  'subs/gpt-5.6-luna': { input_per_million: '2', output_per_million: '6', request_fee: '0.003' },
  'subs/gpt-6.5-think': { input_per_million: '4', output_per_million: '12', request_fee: '0.006' },
  'subs/gpt-5.5-flash': { input_per_million: '0.5', output_per_million: '1.5', request_fee: '0.001' },

  // Paid upstream: AllModels.io exact primary-provider cost + 2% margin
  // deepseek/deepseek-v4.1-flash-abliterated (hopper: $0.3165/$1.266 -> +2% = $0.32283/$1.29132)
  'deepseek-v4.1-flash-abliterated': { input_per_million: '0.32283', output_per_million: '1.29132', request_fee: '0.001' },
  'deepseek-v4.1-flash-uncensored': { input_per_million: '0.32283', output_per_million: '1.29132', request_fee: '0.001' },
  // z-ai/glm-5.3-flash-abliterated (experiential: $0.15825/$0.5275 -> +2% = $0.161415/$0.53805)
  'glm-5.3-flash-abliterated': { input_per_million: '0.161415', output_per_million: '0.53805', request_fee: '0.001' },
  // moonshotai/kimi-k3.1-pro-abliterated (refuseless: $1.5825/$3.165 -> +2% = $1.61415/$3.2283)
  'kimi-k3.1-pro': { input_per_million: '1.61415', output_per_million: '3.2283', request_fee: '0.002' },
  // z-ai/glm-5.3-abliterated (abliteration: $3.165/$5.275 -> +2% = $3.2283/$5.3805)
  'glm-5.3-abliterated': { input_per_million: '3.2283', output_per_million: '5.3805', request_fee: '0.002' },
  // qwen/qwen3.8-27b-abliterated (audn: $2.11/$8.44 -> +2% = $2.1522/$8.6088)
  'qwen3.8-27b-abliterated': { input_per_million: '2.1522', output_per_million: '8.6088', request_fee: '0.002' },

  // Subscription Tier 1 — Ultra / Frontier ($5 / $20 + $0.003)
  'claude-opus-5-5-high': { input_per_million: '5', output_per_million: '20', request_fee: '0.003' },
  'gemini-4-hydrogen-xhigh': { input_per_million: '5', output_per_million: '20', request_fee: '0.003' },
  'gemini-4-neon-xhigh': { input_per_million: '5', output_per_million: '20', request_fee: '0.003' },

  // Subscription Tier 2 — Pro / Coding Flagship ($2 / $8 + $0.002)
  'claude-sonnet-5-5-high': { input_per_million: '2', output_per_million: '8', request_fee: '0.002' },
  'gemini-4-argon-high': { input_per_million: '2', output_per_million: '8', request_fee: '0.002' },
  'k3.1-pro': { input_per_million: '2', output_per_million: '8', request_fee: '0.002' },
  'k3.1-pro-highspeed': { input_per_million: '2', output_per_million: '8', request_fee: '0.002' },
  'glm-5.4': { input_per_million: '2', output_per_million: '8', request_fee: '0.002' },

  // Subscription Tier 3 — Workhorse / Mid ($0.8 / $2.5 + $0.002)
  'k3': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'k3-256k': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'kimi-for-coding': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'kimi-for-coding-highspeed': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'glm-5.3': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'glm-5.2': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'glm-5.1': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'glm-5': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'glm-5-turbo': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'gemini-3.8-flash-high': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },
  'gemini-3.8-flash-tiered': { input_per_million: '0.8', output_per_million: '2.5', request_fee: '0.002' },

  // Subscription Tier 4 — Fast / Lite / Economy ($0.2 / $0.6 + $0.001)
  'gemini-3-flash': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'gemini-3.1-flash-image': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'gemini-3.5-flash-lite': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'gemini-3.1-flash-lite': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'gpt-oss-120b-medium': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'glm-5.3-flash': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'glm-4.7': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'glm-4.6': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'glm-4.5': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
  'glm-4.5-air': { input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001' },
});
export const PRICED_TARIFF_MODELS = Object.freeze([...Object.keys(MODEL_TARIFFS)]);

const ATOMIC_DECIMALS = 6;
const ATOMIC_UNIT = 10n ** BigInt(ATOMIC_DECIMALS);
const USDC_DECIMAL = /^(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,6})?$/;

/** Exact USDC decimal string → atomic USDC BigInt. Rejects anything that is not a price. */
export function usdcToAtomic(usdc) {
  if (typeof usdc !== 'string' || !USDC_DECIMAL.test(usdc)) throw new Error(`Invalid USDC rate: ${usdc}`);
  const [whole, fraction = ''] = usdc.split('.');
  return BigInt(whole) * ATOMIC_UNIT + BigInt(fraction.padEnd(ATOMIC_DECIMALS, '0'));
}

const rateOf = model => MODEL_TARIFFS[model] ?? { ...BASE_TARIFF };

/**
 * The effective rates for one model, in atomic USDC per MILLION tokens. The base
 * tariff is the fallback, so a model without an entry is priced exactly as before
 * (no price can change by accident) and the signed ceiling stays identical.
 */
export function ratesForModel(model) {
  const tariff = rateOf(model);
  return {
    model,
    inputAtomicPerMillion: usdcToAtomic(tariff.input_per_million),
    outputAtomicPerMillion: usdcToAtomic(tariff.output_per_million),
    feeAtomic: usdcToAtomic(tariff.request_fee),
  };
}

/** Effective public tariff metadata for one model, with the shared ceiling. */
export function tariffForModel(model) {
  const tariff = rateOf(model);
  return {
    currency: BASE_TARIFF.currency,
    version: TARIFF_VERSION,
    input_per_million: tariff.input_per_million,
    output_per_million: tariff.output_per_million,
    request_fee: tariff.request_fee,
    max_authorized_usdc: BASE_TARIFF.max_authorized_usdc,
  };
}

/**
 * The exact charge in atomic USDC for a reported usage, priced with the model's
 * own rates. Anything the provider did not report is still not billable.
 */
export function billUsageForModel(model, usage) {
  const rates = ratesForModel(model);
  const input = BigInt(usage.input_tokens) * rates.inputAtomicPerMillion / PER_MILLION;
  const output = BigInt(usage.output_tokens) * rates.outputAtomicPerMillion / PER_MILLION;
  return rates.feeAtomic + input + output;
}

/** Per-model rate map for the catalog: one entry per priced model. */
export function modelTariffMap(models = PRICED_TARIFF_MODELS) {
  return [...new Set([...models])].filter(id => typeof id === 'string' && id.length).map(id => {
    const rates = ratesForModel(id);
    return {
      model: id,
      tariff: tariffForModel(id),
      rates: {
        input_atomic_per_million: rates.inputAtomicPerMillion.toString(),
        output_atomic_per_million: rates.outputAtomicPerMillion.toString(),
        request_fee_atomic: rates.feeAtomic.toString(),
      },
      ceiling_atomic: MAX_AUTHORIZED_ATOMIC,
      ceiling_usdc: BASE_TARIFF.max_authorized_usdc,
      sample_10i_20o_usdc: formatAtomic(billUsageForModel(id, { input_tokens: 10, output_tokens: 20 })),
    };
  });
}

/** True only when the model tariff matches the base tariff exactly. */
export function usesBaseTariff(model) {
  const tariff = rateOf(model);
  return tariff.input_per_million === BASE_TARIFF.input_per_million
    && tariff.output_per_million === BASE_TARIFF.output_per_million
    && tariff.request_fee === BASE_TARIFF.request_fee;
}

/** The base-tariff charge, unchanged, for models without a per-model entry. */
export { MAX_AUTHORIZED_ATOMIC, baseBillUsage, formatAtomic, PER_MILLION };
