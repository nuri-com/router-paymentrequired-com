// Metered billing for the Base `upto` policy.
//
// The tariff is a transparent beta price expressed per million tokens, but the
// charge for one request is integer atomic-USDC arithmetic over the token usage
// the inference provider ACTUALLY reported for that answer. Nothing here
// estimates, rounds to a unit price, or invents a count.
//
// Rates are exact BigInt atomic USDC (6 decimals):
//   input  1 atomic/token  = 1.000000 USDC per million input tokens
//   output 3 atomic/token  = 3.000000 USDC per million output tokens
//   fee    2000 atomic     = 0.002000 USDC per request
export const RATES = { inputAtomicPerToken: 1n, outputAtomicPerToken: 3n, feeAtomic: 2000n };

// Signed/request authorization ceiling in atomic USDC (0.01 USDC). This is the
// amount the payer signs as `permitted.amount`; it is a limit, not the price.
export const MAX_AUTHORIZED_ATOMIC = '10000';

export const ATOMIC_DECIMALS = 6;
const ATOMIC_UNIT = 10n ** BigInt(ATOMIC_DECIMALS);

// Public tariff metadata, mirrored in the model catalog and every quote.
export const TARIFF = {
  currency: 'USDC',
  input_per_million: '1',
  output_per_million: '3',
  request_fee: '0.002',
  max_authorized_usdc: '0.01',
  version: 'beta-1',
};

if (formatAtomic(MAX_AUTHORIZED_ATOMIC) !== TARIFF.max_authorized_usdc) throw new Error('Tariff ceiling does not match MAX_AUTHORIZED_ATOMIC');

/** Exact atomic → USDC decimal string (6 decimals, trailing zeros trimmed). */
export function formatAtomic(atomic) {
  const value = BigInt(atomic);
  if (value < 0n) throw new Error('Negative atomic amount');
  const whole = value / ATOMIC_UNIT;
  const fraction = (value % ATOMIC_UNIT).toString().padStart(ATOMIC_DECIMALS, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

// Only an integer count is billable: a float, a string, a negative or an absent
// field is a metering failure, never something to guess at.
function tokenCount(value, field) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]{0,15})$/.test(value)) return BigInt(value);
  throw new Error(`Upstream token usage is missing or malformed (${field})`);
}

/**
 * Reads the provider's reported token usage from one completion. Accepts the
 * OpenAI `prompt_tokens`/`completion_tokens` shape and the
 * `input_tokens`/`output_tokens` alias; anything else is not billable.
 */
export function readUsage(completion) {
  const usage = completion?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Upstream reported no token usage for a metered answer');
  const input = usage.prompt_tokens !== undefined ? tokenCount(usage.prompt_tokens, 'usage.prompt_tokens')
    : usage.input_tokens !== undefined ? tokenCount(usage.input_tokens, 'usage.input_tokens') : undefined;
  const output = usage.completion_tokens !== undefined ? tokenCount(usage.completion_tokens, 'usage.completion_tokens')
    : usage.output_tokens !== undefined ? tokenCount(usage.output_tokens, 'usage.output_tokens') : undefined;
  if (input === undefined || output === undefined) throw new Error('Upstream reported no token usage for a metered answer');
  if (output < 1n) throw new Error('Upstream reported no completion tokens for a generated answer');
  if (input > BigInt(Number.MAX_SAFE_INTEGER) || output > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unsafe token usage integer');
  return { input_tokens: Number(input), output_tokens: Number(output) };
}

/** Usage of a buffered non-stream completion, or of the SSE record that carries it. */
export function reportedUsage({ completion, records }) {
  const source = completion ?? [...(records ?? [])].reverse().find(record => record?.usage);
  if (!source) throw new Error('Upstream reported no token usage for a metered answer');
  return readUsage(source);
}

/** Exact charge in atomic USDC for the reported usage. */
export function billUsage(usage) {
  return RATES.feeAtomic + BigInt(usage.input_tokens) * RATES.inputAtomicPerToken + BigInt(usage.output_tokens) * RATES.outputAtomicPerToken;
}

/**
 * The itemised invoice returned with a metered answer (and persisted with it).
 * On a cached/idempotent replay `charged_usdc` is 0 while the original amount
 * and usage stay visible.
 */
export function meteredInvoice({ usage, atomic, replayed = false, binding }) {
  const amount = formatAtomic(atomic);
  return {
    scheme: 'upto',
    network: binding.network,
    currency: TARIFF.currency,
    tariff_version: TARIFF.version,
    usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
    rates: {
      input_atomic_per_token: RATES.inputAtomicPerToken.toString(),
      output_atomic_per_token: RATES.outputAtomicPerToken.toString(),
      request_fee_atomic: RATES.feeAtomic.toString(),
    },
    amount_atomic: BigInt(atomic).toString(),
    amount_usdc: amount,
    authorized_max_atomic: MAX_AUTHORIZED_ATOMIC,
    authorized_max_usdc: TARIFF.max_authorized_usdc,
    charged_usdc: replayed ? '0' : amount,
    replayed: !!replayed,
    asset: binding.asset,
    pay_to: binding.payTo,
    facilitator_address: binding.facilitatorAddress,
    receipt: { transaction: binding.transaction, network: binding.network, payer: binding.payer },
  };
}

/** Attaches the invoice to a buffered JSON answer; an SSE body keeps it in headers. */
export function withInvoice(raw, invoice) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    return JSON.stringify({ ...parsed, x402: invoice });
  } catch { return raw; }
}
