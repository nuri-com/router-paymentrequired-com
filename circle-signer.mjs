// Client-side adapter only. Circle signs remotely; no wallet keys enter this process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getAddress, getTypesForEIP712Domain } from 'viem';
import { PERMIT2_ADDRESS, x402UptoPermit2ProxyAddress } from '@x402/evm';

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
export const DEXTER_FACILITATOR = '0x402Feee072D655B85e08f1751AF9ddbCd249521f';
const same = (a, b) => getAddress(a) === getAddress(b);
const serialize = value => {
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]));
  return typeof value === 'bigint' || typeof value === 'number' ? String(value) : value;
};

export function createCircleSigner({ address, maxAtomic, scheme = 'upto', onBeforeSign = () => {}, signCommand } = {}) {
  address = getAddress(address);
  const cap = BigInt(maxAtomic);
  assert.ok(cap >= 0n && cap <= 50000n, 'This test adapter never authorizes more than 0.05 USDC');
  let signed = false;
  return {
    address,
    async signTypedData(data) {
      assert.equal(signed, false, 'One payment signature per logical call; no automatic fresh authorization');
      assert.equal(Number(data.domain.chainId), 8453);
      let amount, deadline, validAfter;
      if (scheme === 'exact') {
        assert.equal(data.primaryType, 'TransferWithAuthorization');
        assert.equal(data.domain.name, 'USD Coin');
        assert.equal(data.domain.version, '2');
        assert.ok(same(data.domain.verifyingContract, BASE_USDC));
        assert.ok(same(data.message.from, address));
        assert.ok(same(data.message.to, SELLER));
        amount = data.message.value;
        deadline = data.message.validBefore;
        validAfter = data.message.validAfter;
      } else {
        assert.equal(scheme, 'upto');
        assert.equal(data.primaryType, 'PermitWitnessTransferFrom');
        assert.equal(data.domain.name, 'Permit2');
        assert.ok(same(data.domain.verifyingContract, PERMIT2_ADDRESS));
        assert.ok(same(data.message.permitted.token, BASE_USDC));
        assert.ok(same(data.message.spender, x402UptoPermit2ProxyAddress));
        assert.ok(same(data.message.witness.to, SELLER));
        assert.ok(same(data.message.witness.facilitator, DEXTER_FACILITATOR));
        amount = data.message.permitted.amount;
        deadline = data.message.deadline;
        validAfter = data.message.witness.validAfter;
      }
      assert.ok(BigInt(amount) >= 0n && BigInt(amount) <= cap);
      const now = BigInt(Math.floor(Date.now() / 1000));
      assert.ok(BigInt(deadline) > now && BigInt(deadline) <= now + 660n);
      assert.ok(BigInt(validAfter) <= now);
      const circleData = { ...data, types: { ...data.types, EIP712Domain: getTypesForEIP712Domain({ domain: data.domain }) }, message: serialize(data.message) };
      const encoded = JSON.stringify(circleData, (_key, v) => typeof v === 'bigint' ? v.toString() : v);
      signed = true;
      await onBeforeSign({ amountAtomic: String(amount), nonce: String(data.message.nonce), deadline: String(deadline) });
      const args = ['wallet', 'sign', 'typed-data', encoded, '--address', address, '--chain', 'BASE', '--quiet'];
      const signature = signCommand ? await signCommand(args) : execFileSync('circle', args, { encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      assert.match(signature, /^0x(?:[0-9a-fA-F]{2})+$/);
      return signature;
    },
  };
}
