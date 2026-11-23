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

export const TARIFF_VERSION = 'beta-2';
const PER_MILLION = 1_000_000n;

// Per-model rate overrides. `input_per_million` and `output_per_million` are USDC
// per million tokens; `request_fee` is USDC per request.
//
// The allmodels abliterated models are priced off the MEASURED cost of their pinned
// primary provider (live probe, USD/1M in/out), with the same posture the base
// tariff already applies to deepseek-v4.1-flash-abliterated (0.3165/1.266 cost vs
// 1/3 price, i.e. ~3.16x input and ~2.37x output):
//   glm-5.3-abliterated        3.165/5.275 (abliteration) -> 10/12.5
//   qwen3.8-27b-abliterated    2.11/8.44   (audn)         -> 6.7/20
// glm-5.3-flash-abliterated costs 0.1583/0.5275 (experiential), but keeps the base
// 1/3 price: it is the cheap, image-capable 1M-context entry, not a reasoning tier.
export const MODEL_TARIFFS = Object.freeze({
  'subs/gpt-6-astra': { input_per_million: '1', output_per_million: '3', request_fee: '0.002' },
  'subs/gpt-5.6-luna': { input_per_million: '2', output_per_million: '6', request_fee: '0.003' },
  'subs/gpt-6.5-think': { input_per_million: '4', output_per_million: '12', request_fee: '0.006' },
  'subs/gpt-5.5-flash': { input_per_million: '0.5', output_per_million: '1.5', request_fee: '0.001' },
  'glm-5.3-abliterated': { input_per_million: '10', output_per_million: '12.5', request_fee: '0.002' },
  'glm-5.3': { input_per_million: '10', output_per_million: '12.5', request_fee: '0.002' },
  'glm-5.3-flash-abliterated': { input_per_million: '1', output_per_million: '3', request_fee: '0.002' },
  'qwen3.8-27b-abliterated': { input_per_million: '6.7', output_per_million: '20', request_fee: '0.002' },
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
