// Numes AI upstream adapter (`https://api.numes.ai/api/v1`).
// Uses a prepaid USD or BTC float funded on Numes; bills callers exact upstream
// `usage.cost` + configurable margin (default +2%, rounded up to atomic USDC).
import { readPrice } from './l402.mjs';

export const NUMES_PREFIX = 'numes/';
export const NUMES_API_BASE = 'https://api.numes.ai/api/v1';
export const NUMES_CHAT_URL = 'https://api.numes.ai/api/v1/chat/completions';
export const NUMES_MARGIN_BPS = 10200n; // +2% markup.

const ATOMIC_SCALE = 6;
const SATS_SCALE = 9;
const SATS_DENOM = 10n ** 17n; // 10^8 sats/BTC * 10^9 sats decimal scale = 10^17
const PRICE_CACHE_MS = 60_000;
const CANONICAL_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;
const SK_KEY_RE = /^sk-[A-Za-z0-9_.-]{8,512}$/;
const MK_KEY_RE = /^mk-[A-Za-z0-9_.-]{8,512}$/;
const DECIMAL_SCI_RE = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/** Returns true when `model` uses the Numes upstream prefix. */
export function isNumesModel(model) {
  return typeof model === 'string' && model.startsWith(NUMES_PREFIX);
}

/** Strips `numes/` and validates Numes canonical `author/model` identifier. */
export function upstreamNumesModelId(model) {
  if (typeof model !== 'string' || !model) throw new Error('Numes model id required');
  const stripped = model.startsWith(NUMES_PREFIX) ? model.slice(NUMES_PREFIX.length) : model;
  if (!CANONICAL_MODEL_RE.test(stripped)) throw new Error(`Invalid Numes model id: ${model}`);
  return stripped;
}

/** Converts a non-negative decimal/scientific value into a ceil-rounded integer scaled by `10^scaleDigits`. */
function parseScaledCeil(value, scaleDigits, label) {
  if (value === null || value === undefined || (typeof value !== 'number' && typeof value !== 'string')) {
    throw new Error(`Invalid ${label}`);
  }
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}`);
    text = Object.is(value, -0) ? '0' : String(value);
  } else {
    text = value.trim();
    if (!text || text.startsWith('-')) throw new Error(`Invalid ${label}`);
  }
  const match = DECIMAL_SCI_RE.exec(text);
  if (!match) throw new Error(`Invalid ${label}`);
  const intPart = match[1] || '';
  const fracPart = match[2] ?? match[3] ?? '';
  const exp = match[4] ? Number(match[4]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) throw new Error(`Invalid ${label} exponent`);
  const rawDigits = (intPart + fracPart).replace(/^0+(?=\d)/, '');
  if (!rawDigits || /^0+$/.test(rawDigits)) return 0n;
  const digits = BigInt(rawDigits);
  const netExp = exp - fracPart.length + scaleDigits;
  if (netExp >= 0) return digits * (10n ** BigInt(netExp));
  const divisor = 10n ** BigInt(-netExp);
  return (digits + divisor - 1n) / divisor;
}

/** Converts finite non-negative USD cost into atomic USDC (10^-6 USD), rounding up. */
export function usdCostToAtomic(cost) {
  return parseScaledCeil(cost, ATOMIC_SCALE, 'USD cost');
}

/** Converts exact decimal satoshis (`1 = 1 sat`) at `usdMicroPerBtc` into atomic USDC, rounding up. */
export function satsCostToAtomic(sats, usdMicroPerBtc) {
  let micro;
  if (typeof usdMicroPerBtc === 'bigint') micro = usdMicroPerBtc;
  else if (typeof usdMicroPerBtc === 'number' && Number.isSafeInteger(usdMicroPerBtc)) micro = BigInt(usdMicroPerBtc);
  else if (typeof usdMicroPerBtc === 'string' && /^\d{1,30}$/.test(usdMicroPerBtc.trim())) micro = BigInt(usdMicroPerBtc.trim());
  else throw new Error('Valid positive usdMicroPerBtc required');
  if (micro <= 0n) throw new Error('usdMicroPerBtc must be positive');
  const satsScaled = parseScaledCeil(sats, SATS_SCALE, 'satoshi cost');
  if (satsScaled === 0n) return 0n;
  return (satsScaled * micro + SATS_DENOM - 1n) / SATS_DENOM;
}

/** Applies basis-point margin (`>= 10000`) to atomic cost, rounding up. */
export function addNumesMargin(costAtomic, marginBps = NUMES_MARGIN_BPS) {
  const cost = BigInt(costAtomic);
  const bps = BigInt(marginBps);
  if (cost < 0n || bps < 10000n) throw new Error('Invalid Numes cost or margin');
  return (cost * bps + 9999n) / 10000n;
}

/** Creates an HTTP client and usage-cost billing adapter for Numes AI. */
export function createNumesClient({
  apiKey,
  managementKey,
  currency = 'usd',
  marginBps = NUMES_MARGIN_BPS,
  baseUrl = NUMES_API_BASE,
  priceProvider,
  fetchImpl = fetch,
  lowBalanceWarn,
} = {}) {
  if (typeof apiKey !== 'string' || !SK_KEY_RE.test(apiKey)) throw new Error('Valid Numes inference key (sk-*) required');
  if (managementKey !== undefined && (typeof managementKey !== 'string' || !MK_KEY_RE.test(managementKey))) {
    throw new Error('Valid Numes management key (mk-*) required');
  }
  const normalizedCurrency = typeof currency === 'string' ? currency.toLowerCase() : '';
  if (normalizedCurrency !== 'usd' && normalizedCurrency !== 'btc') throw new Error("Numes currency must be 'usd' or 'btc'");
  const bps = BigInt(marginBps);
  if (bps < 10000n) throw new Error('Numes marginBps must be >= 10000');
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl must be a function');
  const defaultWarn = normalizedCurrency === 'btc' ? 5000 : 5;
  const warnThreshold = lowBalanceWarn ?? defaultWarn;
  if (typeof warnThreshold !== 'number' || !Number.isFinite(warnThreshold) || warnThreshold < 0) {
    throw new Error('lowBalanceWarn must be a finite non-negative number');
  }
  const parsedBase = new URL(baseUrl);
  const base = parsedBase.href.endsWith('/') ? parsedBase.href : `${parsedBase.href}/`;
  const chatUrl = new URL('chat/completions', base).href;
  const modelsUrl = new URL('models', base).href;
  const keyUrl = new URL('key', base).href;
  const creditsUrl = new URL('credits', base).href;

  let priceCache = null;

  async function ensureBtcPrice() {
    if (normalizedCurrency === 'usd') return null;
    if (typeof priceProvider !== 'function') throw new Error('Numes BTC billing requires a priceProvider');
    if (priceCache && Date.now() - priceCache.at < PRICE_CACHE_MS) return priceCache.sample;
    const sample = await readPrice(priceProvider);
    priceCache = { at: Date.now(), sample };
    return sample;
  }

  function chargeFromUsage(rawUsage, { usdMicroPerBtc } = {}) {
    if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage) || rawUsage.cost === undefined || rawUsage.cost === null) {
      throw new Error('Numes usage.cost missing');
    }
    let costAtomic;
    if (normalizedCurrency === 'usd') {
      costAtomic = usdCostToAtomic(rawUsage.cost);
    } else {
      const micro = usdMicroPerBtc ?? priceCache?.sample?.usd_micro;
      if (!micro) throw new Error('Numes BTC price unavailable; cannot meter request');
      costAtomic = satsCostToAtomic(rawUsage.cost, micro);
    }
    const chargeAtomic = addNumesMargin(costAtomic, bps);
    return { costAtomic, chargeAtomic, currency: normalizedCurrency, rawCost: rawUsage.cost };
  }

  async function requestJson(url, token, timeoutMs) {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Numes HTTP ${response.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  async function fetchModels() {
    const body = await requestJson(modelsUrl, apiKey, 20_000);
    if (!Array.isArray(body?.data)) throw new Error('Invalid Numes models catalog');
    const data = body.data.map(model => ({
      ...model,
      router_id: `${NUMES_PREFIX}${model.id}`,
      upstream_id: model.id,
      context_length: model.context_length ?? null,
      pricing: model.pricing ?? null,
      pricing_basis: model.pricing_basis ?? null,
      reference: model.reference ?? null,
    }));
    return { currency: normalizedCurrency, count: data.length, data };
  }

  async function fetchKeyInfo() {
    return requestJson(keyUrl, apiKey, 15_000);
  }

  async function fetchCredits() {
    if (managementKey) {
      const payload = await requestJson(creditsUrl, managementKey, 15_000);
      const data = payload?.data ?? payload;
      const bucket = data?.[normalizedCurrency] && typeof data[normalizedCurrency] === 'object' ? data[normalizedCurrency] : data;
      const totalCredits = Number(bucket?.total_credits);
      const totalUsage = Number(bucket?.total_usage ?? 0);
      const available = Number.isFinite(totalCredits) && Number.isFinite(totalUsage) ? totalCredits - totalUsage : null;
      return {
        currency: normalizedCurrency,
        source: 'credits',
        data,
        available,
        low_balance_threshold: warnThreshold,
        low_balance: available !== null ? available < warnThreshold : null,
      };
    }
    const payload = await fetchKeyInfo();
    const data = payload?.data ?? payload;
    const limitRemaining = typeof data?.limit_remaining === 'number' && Number.isFinite(data.limit_remaining) ? data.limit_remaining : null;
    return {
      currency: normalizedCurrency,
      source: 'key',
      data,
      available: limitRemaining,
      low_balance_threshold: warnThreshold,
      low_balance: limitRemaining !== null ? limitRemaining < warnThreshold : null,
    };
  }

  return {
    apiKey,
    chatUrl,
    currency: normalizedCurrency,
    marginBps: bps,
    ensureBtcPrice,
    chargeFromUsage,
    fetchModels,
    fetchKeyInfo,
    fetchCredits,
  };
}
