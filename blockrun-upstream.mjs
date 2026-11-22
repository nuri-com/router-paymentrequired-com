// Paid BlockRun upstream through l402.space. The caller supplies a wallet payer;
// no wallet key or signing key is stored in this module.
import { randomUUID } from 'node:crypto';

export const BLOCKRUN_PREFIX = 'blockrun/';
export const BLOCKRUN_CHAT_URL = 'https://l402.space/https%3A%2F%2Fblockrun.ai%2Fapi%2Fv1%2Fchat%2Fcompletions';
export const BLOCKRUN_MODELS_URL = 'https://blockrun.ai/api/v1/models';
export const BLOCKRUN_MARGIN_BPS = 10200n; // 2% markup.
const ATOMIC = 1000000n;

export function upstreamModelId(model) {
  if (typeof model !== 'string' || !model) throw new Error('Model required');
  return model.startsWith(BLOCKRUN_PREFIX) ? model.slice(BLOCKRUN_PREFIX.length) : model;
}

export function usdcToAtomic(value) {
  const match = /^\s*(\d+)(?:\.(\d{1,6}))?(?:\s*USDC)?\s*$/.exec(String(value));
  if (!match) throw new Error('Invalid USDC amount');
  return BigInt(match[1]) * ATOMIC + BigInt((match[2] || '').padEnd(6, '0'));
}

export function addMargin(amountAtomic, marginBps = BLOCKRUN_MARGIN_BPS) {
  const amount = BigInt(amountAtomic);
  if (amount < 0n || marginBps < 10000n) throw new Error('Invalid margin');
  return (amount * marginBps + 9999n) / 10000n; // Round up: never sell below cost + margin.
}

export async function fetchBlockrunModels({ fetchImpl = fetch } = {}) {
  const response = await fetchImpl(BLOCKRUN_MODELS_URL, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`BlockRun models HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.data)) throw new Error('Invalid BlockRun catalog');
  return body.data;
}

export function createBlockrunClient({ pay, maxAmount = '1', prefer = 'usdc' } = {}) {
  if (typeof pay !== 'function') throw new Error('Wallet payer required');
  return {
    async complete(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
      const model = upstreamModelId(body.model);
      const result = await pay({
        to: BLOCKRUN_CHAT_URL,
        method: 'POST',
        body: JSON.stringify({ ...body, model, stream: false }),
        prefer,
        max_amount: maxAmount,
        request_id: `blockrun-${randomUUID()}`,
      });
      if (result?.status !== 'done' || result.http_status !== 200 || !result.resource?.body) {
        throw new Error(result?.error || 'BlockRun upstream failed');
      }
      const completion = JSON.parse(result.resource.body);
      const amount = result.receipt?.amount;
      if (!completion?.choices?.length || !amount) throw new Error('BlockRun response or receipt missing');
      const costAtomic = usdcToAtomic(amount);
      return { completion, costAtomic, chargeAtomic: addMargin(costAtomic), receipt: result.receipt };
    },
  };
}

export function createNuriWalletPayer({ baseUrl = 'https://wallet.nuri.com', walletKey, fetchImpl = fetch } = {}) {
  if (typeof walletKey !== 'string' || !walletKey.startsWith('npw1_')) throw new Error('Nuri wallet key required');
  const endpoint = new URL('/v1/pay', baseUrl).href;
  return async args => {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${walletKey}` },
      body: JSON.stringify({ action: 'pay', ...args }),
      signal: AbortSignal.timeout(240000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error || `Wallet HTTP ${response.status}`);
    return result;
  };
}
