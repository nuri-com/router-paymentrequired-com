import express from 'express';
import { BatchFacilitatorClient } from '@circle-fin/x402-batching/server';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { UptoEvmScheme } from '@x402/evm/upto/server';
import { isUptoPermit2Payload, x402UptoPermit2ProxyAddress } from '@x402/evm';
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { getAddress, isAddress } from 'viem';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MAX_AUTHORIZED_ATOMIC, RATES, TARIFF, billUsage, formatAtomic, meteredInvoice, reportedUsage, withInvoice } from './metering.mjs';
import { mountMcp } from './mcp.mjs';
import { BASE_NETWORK, PAYAI_FACILITATOR, POSTPRICED_MODE, createPostpricedCore } from './postpriced.mjs';
import { createBlockrunClient, createNuriWalletPayer } from './blockrun-upstream.mjs';
import { createNumesClient } from './numes-upstream.mjs';
import { createWeaveClient } from './weave-upstream.mjs';

export { MAX_AUTHORIZED_ATOMIC, RATES, TARIFF };
export { BASE_NETWORK, PAYAI_FACILITATOR, POSTPRICED_MODE };

export const NETWORK = 'eip155:84532';
export const FACILITATOR = 'https://gateway-api-testnet.circle.com';
export const BASE_FACILITATOR = 'https://x402.dexter.cash';
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const MODEL = 'subs/gpt-6-astra';
export const AMOUNT = '1000'; // 0.001 USDC per bounded canary request on the legacy exact canaries, not token-based pricing.
const PATH = '/v1/chat/completions';
export const NETWORK_POLICIES = {
  'eip155:84532': { gateway: true, testnet: true, port: 8402, facilitatorUrl: FACILITATOR, asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', contract: '0x0077777d7eba4688bdef3e311b846f25870a19b9' },
  'eip155:137': { gateway: true, testnet: false, port: 8403, facilitatorUrl: 'https://gateway-api.circle.com', asset: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', contract: '0x77777777dcc4d5a8b6e418fd04d8997ef11000ee' },
  // Base mainnet only: usage-metered `upto` (Permit2) instead of a fixed exact price. The payer
  // signs a request ceiling; the router settles the actual reported token usage below it.
  'eip155:8453': { gateway: false, publicPayers: true, testnet: false, metered: true, port: 8404, facilitatorUrl: BASE_FACILITATOR, asset: BASE_USDC, ceilingAtomic: MAX_AUTHORIZED_ATOMIC },
};
const RECOVERY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sameAddress = (a, b) => typeof a === 'string' && b !== undefined && a.toLowerCase() === b.toLowerCase();

// Model ids are the only per-deployment configuration for the metered policy.
export function normalizeModelIds(modelIds) {
  const list = modelIds === undefined ? [MODEL] : modelIds;
  if (!Array.isArray(list) || list.length < 1 || list.length > 64) throw new Error('modelIds must be an array of 1–64 model ids');
  for (const id of list) if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/:-]{0,63}$/.test(id)) throw new Error('Invalid model id');
  if (new Set(list).size !== list.length) throw new Error('Duplicate model id');
  return [...list];
}

export function validateBody(body, modelIds = [MODEL]) {
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('JSON object required');
  if (!modelIds.includes(body.model)) throw new Error(`Only ${modelIds.join(', ')} ${modelIds.length > 1 ? 'are' : 'is'} priced in this canary`);
  if (!Array.isArray(body.messages) || body.messages.length < 1) throw new Error('Supply at least one message');
  // 1:1 OpenRouter: no field whitelist, no message/max_tokens/byte caps. The exact
  // invoice is metered from the upstream's reported usage, so cost is bounded by the
  // signed ceiling (MAX_AUTHORIZED_ATOMIC), not by request-shape limits. Every field
  // (tools, temperature, top_p, array content, ...) passes through to the upstream.
  return body;
}

export async function createApp({ sellerAddress, testPayer, endpoint, upstreamKey, upstreamUrl = 'http://127.0.0.1:4001/v1/chat/completions', dbPath = '.state/payments.sqlite', network: requestedNetwork = NETWORK, facilitatorUrl, facilitator, revision = 'development', modelIds, paymentMode, internalBearer, expertBearer, expertModelIds, probeTimeoutMs, openrouterKey, kimiKey, minimaxKey, openrouterFreeModelIds, abliteratedKey, abliteratedModelIds, adaptiveThinkingModelIds, thinkingConsumingModelIds, answerableModelIds, autoTierOrder, fallbackOnQuota, orbs, l402, endpointAliases, blockrunClient, blockrunModelIds, numesClient, numesModelIds, weaveClient, weaveModelIds, subscriptionModelIds, x402ModelIds, directAdapters, zaiKey, allmodelsKey }) {
  // Explicit response-first mode: the answer is generated and metered first, then
  // billed as an exact x402 invoice for the ACTUAL amount (PayAI facilitator). The
  // legacy exact canaries and the upto metered policy are untouched and defaulted.
  if (paymentMode === POSTPRICED_MODE) {
    return createPostpricedCore({ sellerAddress, endpoint, upstreamKey, upstreamUrl, dbPath, modelIds, network: requestedNetwork, facilitatorUrl, facilitator, revision, validateBody, normalizeModelIds, internalBearer, expertBearer, expertModelIds, probeTimeoutMs, openrouterKey, kimiKey, minimaxKey, openrouterFreeModelIds, abliteratedKey, abliteratedModelIds, adaptiveThinkingModelIds, thinkingConsumingModelIds, answerableModelIds, autoTierOrder, fallbackOnQuota, orbs, l402, endpointAliases, blockrunClient, blockrunModelIds, numesClient, numesModelIds, weaveClient, weaveModelIds, subscriptionModelIds, x402ModelIds, directAdapters, zaiKey, allmodelsKey });
  }
  const policy = NETWORK_POLICIES[requestedNetwork];
  if (!policy || (facilitatorUrl !== undefined && facilitatorUrl !== policy.facilitatorUrl)) throw new Error('Unsupported or mismatched payment-network policy');
  const NETWORK = requestedNetwork;
  const ASSET = policy.asset;
  const CONTRACT = policy.contract;
  const METERED = !!policy.metered;
  const CEILING = METERED ? BigInt(policy.ceilingAtomic) : undefined;
  const pricedModels = METERED ? normalizeModelIds(modelIds) : [MODEL];
  facilitator ??= policy.gateway ? new BatchFacilitatorClient({ url: policy.facilitatorUrl }) : new HTTPFacilitatorClient({ url: policy.facilitatorUrl });
  if (!isAddress(sellerAddress) || (!policy.publicPayers && !isAddress(testPayer)) || !upstreamKey) throw new Error('Seller, test payer and private upstream key required');
  const publicUrl = new URL(endpoint);
  if (publicUrl.protocol !== 'https:' || publicUrl.pathname !== PATH || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('Canonical HTTPS inference endpoint required');
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.pathname !== PATH) throw new Error('Upstream must be loopback inference endpoint');
  const supported = await facilitator.getSupported();
  const kind = supported.kinds.find(k => k.x402Version === 2 && k.scheme === (METERED ? 'upto' : 'exact') && k.network === NETWORK && (policy.gateway ? k.extra?.name === 'GatewayWalletBatched' : METERED ? true : k.extra?.name !== 'GatewayWalletBatched'));
  if (!kind) throw new Error('Expected payment kind unavailable');
  let price, facilitatorAddress, minPaymentAtomic = 0n;
  if (policy.gateway) {
    const asset = kind.extra.assets?.find(a => a.symbol === 'USDC' && a.decimals === 6 && sameAddress(a.address, ASSET));
    if (!asset || kind.extra.version !== '1' || !sameAddress(kind.extra.verifyingContract, CONTRACT)) throw new Error('Expected Gateway payment kind unavailable');
    price = { asset: asset.address, amount: AMOUNT, extra: { name: kind.extra.name, version: kind.extra.version, verifyingContract: kind.extra.verifyingContract } };
  } else if (METERED) {
    // The official server scheme converts the ceiling price and normalizes the upto
    // authorization identity (assetTransferMethod "permit2" + checksummed
    // facilitatorAddress) exactly as the facilitator publishes it via getExtra().
    const scheme = new UptoEvmScheme();
    const priced = await scheme.parsePrice(`$${TARIFF.max_authorized_usdc}`, NETWORK);
    if (!sameAddress(priced.asset, ASSET) || priced.amount !== MAX_AUTHORIZED_ATOMIC || priced.extra?.assetTransferMethod !== 'permit2') throw new Error('Unexpected upto-USDC policy');
    if (!isAddress(kind.extra?.facilitatorAddress)) throw new Error('Facilitator did not publish an upto facilitatorAddress');
    facilitatorAddress = getAddress(kind.extra.facilitatorAddress);
    const signers = supported.signers?.['eip155:*'];
    if (Array.isArray(signers) && !signers.some(a => sameAddress(a, facilitatorAddress))) throw new Error('Published upto facilitatorAddress is not a facilitator signer');
    if (kind.extra.minPaymentAmountAtomic !== undefined) {
      if (!/^\d{1,20}$/.test(kind.extra.minPaymentAmountAtomic)) throw new Error('Malformed facilitator minimum');
      minPaymentAtomic = BigInt(kind.extra.minPaymentAmountAtomic);
    }
    if (minPaymentAtomic > CEILING) throw new Error('Facilitator minimum exceeds the signed request ceiling');
    price = await scheme.enhancePaymentRequirements(
      { scheme: 'upto', network: NETWORK, amount: MAX_AUTHORIZED_ATOMIC, asset: ASSET, payTo: sellerAddress, maxTimeoutSeconds: 600, extra: priced.extra },
      { ...kind, extra: { ...kind.extra, facilitatorAddress } }, [],
    );
    if (price.extra?.assetTransferMethod !== 'permit2' || !sameAddress(price.extra.facilitatorAddress, facilitatorAddress)) throw new Error('Facilitator did not confirm the upto Permit2 binding');
  } else {
    price = await new ExactEvmScheme().parsePrice('$0.001', NETWORK);
    if (!sameAddress(price.asset, ASSET) || price.amount !== AMOUNT || price.extra.name !== 'USD Coin' || price.extra.version !== '2') throw new Error('Unexpected direct-USDC policy');
    price.extra.assetTransferMethod = 'eip3009';
  }
  const requirements = METERED
    ? { scheme: 'upto', network: NETWORK, amount: price.amount, asset: price.asset, payTo: sellerAddress, maxTimeoutSeconds: 600, extra: price.extra }
    : { scheme: 'exact', network: NETWORK, ...price, payTo: sellerAddress, maxTimeoutSeconds: policy.gateway ? 604900 : 600 };
  // The beta-1 tariff prices every configured model with the same ceiling, asset and
  // payTo, so this resolves the requirements the caller's chosen model is quoted.
  // The model itself is part of the journaled request hash, so a payment made for
  // one priced model can never be replayed for another.
  const requirementsFor = model => {
    if (!pricedModels.includes(model)) throw new Error(`Unpriced model: ${model}`);
    return requirements;
  };
  const mcpEndpoint = new URL('/mcp', publicUrl).href;
  const getPaymentRequired = (url = endpoint, model = pricedModels[0]) => ({
    x402Version: 2,
    resource: { url, description: METERED
      ? `mainnet Base LLM; metered ${TARIFF.input_per_million} USDC per million input tokens + ${TARIFF.output_per_million} USDC per million output tokens + ${TARIFF.request_fee} USDC per request, charged after the answer from the provider's reported usage; the signed ${TARIFF.max_authorized_usdc} USDC ceiling is an authorization limit, not a price; 16 KiB input / 512 output tokens; direct USDC from your own wallet via x402 upto (Permit2); no Gateway deposit; use a private UUIDv4 Idempotency-Key for free recovery`
      : `${policy.testnet ? 'testnet' : 'mainnet'} LLM; 0.001 ${policy.testnet ? 'test ' : ''}USDC per completed response; 16 KiB input / 512 output tokens; ${policy.gateway ? 'Circle Gateway funded wallet required' : 'direct USDC from own wallet; no Gateway deposit; use a private UUIDv4 Idempotency-Key for free recovery'}`, mimeType: 'application/json' },
    accepts: [requirementsFor(model)],
    ...(METERED ? { model, pricing: { ...TARIFF } } : {}),
  });
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS payments (nonce TEXT PRIMARY KEY, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  // Additive migration: old receipts/tombstones remain non-replayable on rollback.
  const columns = new Set(db.prepare('PRAGMA table_info(payments)').all().map(c => c.name));
  for (const [name, type] of Object.entries({ signature_hash: 'TEXT', response: 'TEXT', logical_key: 'TEXT', response_expires: 'INTEGER', invoice: 'TEXT' })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE payments ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS payment_logical_key ON payments(logical_key) WHERE logical_key IS NOT NULL');
  const byNonce = db.prepare('SELECT * FROM payments WHERE nonce=?');
  const byKey = db.prepare('SELECT * FROM payments WHERE logical_key=?');
  const reserve = db.prepare("INSERT OR IGNORE INTO payments(nonce,request_id,request_hash,signature_hash,logical_key,state) VALUES(?,?,?,?,?,'generating')");
  const update = db.prepare('UPDATE payments SET state=?, receipt=? WHERE nonce=?');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const limits = { requestBytes: 16384, outputTokens: 512, messages: 16, streaming: 'buffered-SSE, not realtime' };
  const models = METERED ? {
    object: 'list',
    pricing: { ...TARIFF },
    data: pricedModels.map(id => ({ id, object: 'model', payment: {
      protocol: 'x402-v2', scheme: 'upto', network: NETWORK, asset: ASSET, assetTransferMethod: 'permit2',
      facilitator: policy.facilitatorUrl, facilitatorAddress, proxyAddress: x402UptoPermit2ProxyAddress,
      ceilingAtomic: MAX_AUTHORIZED_ATOMIC, ceilingUSDC: TARIFF.max_authorized_usdc, minPaymentAtomic: minPaymentAtomic.toString(),
      billing: 'actual_reported_input_output_tokens_after_answer', unit: 'actual_tokens_and_request',
      restrictedTestnet: false, restrictedPayer: false, gatewayDepositRequired: false, responseRecoveryHours: 24,
      pricing: { ...TARIFF },
    }, limits })),
  } : { object: 'list', data: [{ id: MODEL, object: 'model', payment: {
    protocol: 'x402-v2', scheme: policy.gateway ? 'GatewayWalletBatched' : 'EIP3009', network: NETWORK, amount: AMOUNT, asset: ASSET,
    restrictedTestnet: policy.testnet, restrictedPayer: !policy.publicPayers, gatewayDepositRequired: !!policy.gateway,
    priceUSDC: '0.001', unit: 'completed_response', responseRecoveryHours: 24,
  }, limits }] };
  const failure = (status, error, requestId, headers = {}) => ({ status, headers, body: { error, ...(requestId ? { requestId } : {}) } });
  const challenge = (url, model, error = 'payment_required') => failure(402, error, undefined, { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(getPaymentRequired(url, model)) });
  const conflict = row => failure(409, 'Request is pending, expired, or needs reconciliation; do not pay again automatically', row.request_id);
  const success = (row, replay) => {
    let invoice;
    if (METERED && row.invoice) {
      try {
        const stored = JSON.parse(row.invoice);
        invoice = { ...stored, charged_usdc: replay ? '0' : stored.amount_usdc, replayed: !!replay };
      } catch { invoice = undefined; }
    }
    return { status: 200, headers: {
      'Content-Type': 'application/json', 'X-Request-ID': row.request_id,
      'PAYMENT-RESPONSE': encodePaymentResponseHeader(JSON.parse(row.receipt)),
      'X-Charged-USDC': replay ? '0' : METERED ? invoice?.amount_usdc ?? '0' : '0.001', 'X-Idempotent-Replay': String(replay),
      ...(invoice ? { 'X-Invoice': JSON.stringify(invoice), 'X-Usage-Input-Tokens': String(invoice.usage.input_tokens), 'X-Usage-Output-Tokens': String(invoice.usage.output_tokens) } : {}),
    }, body: invoice ? withInvoice(row.response, invoice) : row.response };
  };

  async function executePaid({ body: input, paymentHeader, resourceUrl = endpoint, idempotencyKey }) {
    let body;
    try {
      body = validateBody(input, pricedModels);
      if (![endpoint, mcpEndpoint].includes(resourceUrl)) throw new Error('Unknown paid resource');
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._-]{8,128}$/.test(idempotencyKey))) throw new Error('Idempotency-Key must be 8–128 letters, digits, dots, underscores or hyphens');
      if (policy.publicPayers && idempotencyKey !== undefined && !RECOVERY_KEY.test(idempotencyKey)) throw new Error('Direct-payment recovery requires a private, random UUIDv4 Idempotency-Key');
    } catch (error) { return failure(400, error.message); }
    if (!paymentHeader) return challenge(resourceUrl, body.model);
    let payment, paymentNonce, claimedFrom;
    try {
      if (typeof paymentHeader !== 'string' || paymentHeader.length > 8192) throw new Error('Oversized payment');
      payment = decodePaymentSignatureHeader(paymentHeader);
      const accepted = requirementsFor(body.model);
      if (payment.x402Version !== 2 || payment.resource?.url !== resourceUrl) throw new Error('Invalid payment envelope');
      if (METERED) {
        // Shape and identity are normalized with the official SDK validator and the
        // published Permit2 proxy constant, not a hand-rolled field list.
        if (!isUptoPermit2Payload(payment.payload)) throw new Error('Invalid upto payload');
        const auth = payment.payload.permit2Authorization;
        const extra = payment.accepted?.extra;
        if (payment.accepted?.scheme !== 'upto' || payment.accepted?.network !== NETWORK || !sameAddress(payment.accepted?.asset, ASSET) || payment.accepted?.amount !== accepted.amount || !sameAddress(payment.accepted?.payTo, sellerAddress)) throw new Error('Accepted requirements mismatch');
        if (extra?.assetTransferMethod !== 'permit2' || !sameAddress(extra.facilitatorAddress, accepted.extra.facilitatorAddress)) throw new Error('Accepted upto metadata mismatch');
        if (!isAddress(auth.from) || !sameAddress(auth.spender, x402UptoPermit2ProxyAddress) || !sameAddress(auth.permitted.token, ASSET) || !sameAddress(auth.witness.to, sellerAddress) || !sameAddress(auth.witness.facilitator, facilitatorAddress)) throw new Error('Permit2 authorization is not bound to this seller, facilitator and asset');
        if (!/^\d{1,78}$/.test(auth.nonce) || !/^\d{1,20}$/.test(auth.deadline) || !/^\d{1,20}$/.test(auth.witness.validAfter)) throw new Error('Malformed Permit2 authorization fields');
        // The signed ceiling must be exactly the quoted authorization amount. The
        // settled amount is derived later and may be lower.
        if (BigInt(auth.permitted.amount) !== BigInt(accepted.amount)) throw new Error('Permit2 amount must equal the quoted request ceiling');
        const now = Math.floor(Date.now() / 1000);
        if (BigInt(auth.deadline) <= BigInt(now) || BigInt(auth.witness.validAfter) > BigInt(now)) throw new Error('Permit2 authorization is outside its validity window');
        if (!/^0x(?:[0-9a-fA-F]{2}){64,65}$/.test(payment.payload.signature)) throw new Error('Malformed Permit2 signature');
        claimedFrom = auth.from;
        paymentNonce = BigInt(auth.nonce).toString(); // Canonical decimal identity: leading zeros cannot fork the journal.
      } else {
        const auth = payment.payload?.authorization;
        if (payment.accepted?.network !== NETWORK || payment.accepted?.scheme !== 'exact' || payment.accepted?.amount !== AMOUNT || !sameAddress(payment.accepted?.payTo, sellerAddress) || !sameAddress(payment.accepted?.asset, ASSET) || !auth || !isAddress(auth.from) || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce) || !(policy.gateway ? /^0x[0-9a-fA-F]{130}$/ : /^0x(?:[0-9a-fA-F]{2}){1,2048}$/).test(payment.payload.signature)) throw new Error('Invalid payment envelope');
        if (!policy.publicPayers && !sameAddress(auth.from, testPayer)) return failure(403, 'Canary is restricted to its configured payer; no payment submitted');
        if (payment.accepted.extra?.name !== requirements.extra.name || payment.accepted.extra?.version !== requirements.extra.version || (policy.gateway ? !sameAddress(payment.accepted.extra?.verifyingContract, CONTRACT) : payment.accepted.extra?.assetTransferMethod !== 'eip3009')) throw new Error('Payment scheme metadata mismatch');
        if (!sameAddress(auth.to, sellerAddress) || auth.value !== AMOUNT) throw new Error('Wrong payment recipient/amount');
        claimedFrom = auth.from;
        paymentNonce = auth.nonce.toLowerCase();
      }
    } catch { return challenge(resourceUrl, body.model, 'invalid_payment'); }
    const payer = claimedFrom.toLowerCase();
    const nonce = `${NETWORK}:${payer}:${paymentNonce}`;
    const logicalKey = idempotencyKey ? `${NETWORK}:${payer}:${hash(idempotencyKey)}` : null;
    const requestHash = hash(JSON.stringify(body));
    // This is a recovery bearer proof, not local cryptographic verification.
    // First-use authenticity is always checked by the official facilitator.
    const signatureHash = hash(payment.payload.signature.toLowerCase());
    db.prepare("UPDATE payments SET response=NULL WHERE state='completed' AND response_expires<? AND response IS NOT NULL").run(Date.now());
    let previous = byNonce.get(nonce) ?? (logicalKey ? byKey.get(logicalKey) : undefined);
    const sameProof = previous?.nonce === nonce && previous.signature_hash === signatureHash;
    if (previous?.nonce === nonce && !sameProof) {
      if (!previous.signature_hash) return conflict(previous); // Legacy rows have no recoverable proof/result.
      return challenge(resourceUrl, body.model, 'invalid_recovery_proof');
    }
    const replay = row => {
      // Direct payment signatures become public calldata. They alone cannot authorize response recovery.
      if (policy.publicPayers && (!logicalKey || row.logical_key !== logicalKey)) return failure(409, 'Recovery requires the original private Idempotency-Key; no new payment submitted', row.request_id);
      if (row.request_hash !== requestHash || (logicalKey && row.logical_key !== logicalKey)) return failure(409, 'Payment or Idempotency-Key belongs to a different request', row.request_id);
      if (row.state === 'completed' && row.response && row.response_expires > Date.now()) {
        const result = success(row, true);
        if (body.stream) result.headers['Content-Type'] = 'text/event-stream';
        return result;
      }
      if (row.state === 'unpaid_error') return failure(502, 'Previous upstream attempt failed; no payment submitted', row.request_id);
      if (row.state !== 'payment_rejected' || !row.response || row.response_expires <= Date.now()) return conflict(row);
      return null; // Definitively unpaid generated answer may be settled, never regenerated.
    };
    if (sameProof) {
      const cached = replay(previous);
      if (cached) return cached;
    }
    // Never let an unverified envelope create a durable reservation or recover another payer's answer.
    let verification;
    try { verification = await facilitator.verify(payment, requirements); }
    catch { return failure(503, 'Payment verification unavailable; no settlement submitted'); }
    if (verification?.isValid !== true) return challenge(resourceUrl, body.model, verification?.invalidReason || 'invalid_payment');
    const verifiedPayer = verification.payer ?? claimedFrom;
    if (!sameAddress(verifiedPayer, claimedFrom)) return challenge(resourceUrl, body.model, 'unexpected_verified_payer');
    previous ??= byNonce.get(nonce) ?? (logicalKey ? byKey.get(logicalKey) : undefined);
    if (previous) {
      const cached = replay(previous);
      if (cached) return cached;
      // Never settle a new authorization against an old rejected nonce record.
      if (previous.nonce !== nonce) return failure(409, 'Retry a rejected payment with its original authorization', previous.request_id);
    }
    // No payer-concurrency cap: one payer may settle several requests at once.
    {
      const requestId = previous?.request_id ?? randomUUID();
      if (previous) {
        if (!db.prepare("UPDATE payments SET state='generating' WHERE nonce=? AND state='payment_rejected'").run(nonce).changes) return conflict(byNonce.get(nonce));
      } else if (!reserve.run(nonce, requestId, requestHash, signatureHash, logicalKey).changes) {
        return conflict(byNonce.get(nonce) ?? byKey.get(logicalKey));
      }
      let raw = previous?.response;
      let completion, records;
      if (!raw) {
        try {
          // Metered streaming is only billable with reported usage, so the upstream is
          // asked for the usage record; without it the answer is returned to no one.
          const upstreamBody = METERED && body.stream ? { ...body, stream_options: { include_usage: true } } : body;
          const response = await fetch(upstream, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` }, body: JSON.stringify(upstreamBody), redirect: 'error', signal: AbortSignal.timeout((body.model||"").startsWith("devin-") ? 900000 : 180000) });
          if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('Upstream rejected'); }
          const chunks = [];
          let bytes = 0;
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > 1048576) throw new Error('Oversized upstream response');
            chunks.push(chunk);
          }
          raw = Buffer.concat(chunks).toString('utf8');
          if (body.stream) {
            const events = raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean);
            if (events.at(-1) !== '[DONE]') throw new Error('Incomplete upstream stream');
            records = events.slice(0, -1).map(event => JSON.parse(event));
            if (records.some(r => r.error) || !records.some(r => r.choices?.some(c => typeof c.delta?.content === 'string' && c.delta.content.length))) throw new Error('No valid upstream answer');
          } else {
            const parsed = JSON.parse(raw);
            if (parsed.error || parsed.choices?.length !== 1 || typeof parsed.choices[0]?.message?.content !== 'string' || !parsed.choices[0].message.content.length) throw new Error('No valid upstream answer');
            completion = parsed;
          }
        } catch {
          update.run('unpaid_error', null, nonce);
          return failure(502, 'Upstream failed or returned an incomplete answer; no payment submitted', requestId);
        }
      } else if (body.stream) {
        try { records = raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).slice(0, -1).map(event => JSON.parse(event)); } catch { records = undefined; }
      } else {
        try { completion = JSON.parse(raw); } catch { completion = undefined; }
      }
      // Meter the ACTUAL reported usage before any settlement side effect. Missing,
      // malformed or over-ceiling usage is refused: no settlement, no invented bill.
      let usage, atomic;
      if (METERED) {
        try { usage = reportedUsage({ completion, records }); atomic = billUsage(usage); }
        catch (error) { update.run('unpaid_error', null, nonce); return failure(502, `${error.message}; no payment submitted`, requestId); }
        if (atomic > CEILING) {
          update.run('unpaid_error', null, nonce);
          return failure(502, `Reported usage bills ${formatAtomic(atomic)} USDC, above the signed ${formatAtomic(CEILING)} USDC request ceiling; no payment submitted`, requestId);
        }
        if (atomic < minPaymentAtomic) {
          update.run('unpaid_error', null, nonce);
          return failure(502, `Reported usage bills ${formatAtomic(atomic)} USDC, below the facilitator minimum ${formatAtomic(minPaymentAtomic)} USDC; no payment submitted`, requestId);
        }
      }
      // Persist answer + uncertain marker BEFORE the external settlement side effect.
      db.prepare("UPDATE payments SET response=?, response_expires=?, state='settlement_unknown' WHERE nonce=?").run(raw, Date.now() + 24 * 60 * 60 * 1000, nonce);
      // The official resource server forwards the final amount as an atomic
      // requirements override (settlementOverrides.amount -> effectiveRequirements)
      // while verify() keeps the signed ceiling; the official upto facilitator
      // re-checks the signed ceiling and settles exactly this amount.
      const settleRequirements = METERED && atomic !== undefined ? { ...requirements, amount: atomic.toString() } : requirements;
      let settlement;
      try { settlement = await facilitator.settle(payment, settleRequirements); }
      catch { return failure(503, 'Settlement outcome unknown; answer retained for reconciliation; do not pay again', requestId); }
      if (settlement?.success === false && (settlement.errorReason === 'settlement_pending' || settlement.transaction)) {
        update.run('settlement_unknown', JSON.stringify(settlement), nonce);
        return failure(503, 'Settlement may already be on chain; retained for reconciliation; do not pay again', requestId);
      }
      if (settlement?.success === false) {
        update.run('payment_rejected', JSON.stringify(settlement), nonce);
        return { ...challenge(resourceUrl, body.model, settlement.errorReason || 'payment_rejected'), headers: { ...challenge(resourceUrl, body.model).headers, 'X-Request-ID': requestId } };
      }
      if (settlement?.success !== true) return failure(503, 'Malformed settlement result; retained for reconciliation; do not pay again', requestId);
      settlement = { ...settlement, payer: settlement.payer ?? verifiedPayer };
      if (!sameAddress(settlement.payer, verifiedPayer) || settlement.network !== NETWORK || typeof settlement.transaction !== 'string' || !settlement.transaction) {
        update.run('paid_unexpected', JSON.stringify(settlement), nonce);
        return failure(502, 'Unexpected payment receipt; retained for reconciliation; do not pay again', requestId);
      }
      if (METERED && atomic !== undefined && settlement.amount !== undefined && settlement.amount !== atomic.toString()) {
        update.run('paid_unexpected', JSON.stringify(settlement), nonce);
        return failure(502, 'Settlement amount does not match the metered invoice; retained for reconciliation; do not pay again', requestId);
      }
      const invoice = METERED && atomic !== undefined
        ? meteredInvoice({ usage, atomic, binding: { network: NETWORK, asset: ASSET, payTo: sellerAddress, facilitatorAddress, transaction: settlement.transaction, payer: settlement.payer } })
        : null;
      db.prepare("UPDATE payments SET state='completed', receipt=?, invoice=? WHERE nonce=?").run(JSON.stringify(settlement), invoice ? JSON.stringify(invoice) : null, nonce);
      const result = success(byNonce.get(nonce), false);
      if (body.stream) result.headers['Content-Type'] = 'text/event-stream';
      return result;
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '20kb', strict: true }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', revision, network: NETWORK, mode: policy.publicPayers ? 'mainnet-direct' : policy.testnet ? 'testnet-canary' : 'mainnet-canary' }));
  app.get('/v1/models', (_req, res) => res.json(models));
  app.post(PATH, async (req, res) => {
    const result = await executePaid({ body: req.body, paymentHeader: req.get('PAYMENT-SIGNATURE'), idempotencyKey: req.get('Idempotency-Key') });
    res.status(result.status).set(result.headers).send(result.body);
  });
  const core = { app, db, requirements, executePaid, getPaymentRequired, models, mcpEndpoint, modelIds: pricedModels, pricing: METERED ? { ...TARIFF } : null, limits };
  // The paid MCP surface shares this core (one journal, one settlement path) and must
  // be mounted before the 404 catch-all.
  mountMcp(app, core);
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url)), { dotfiles: 'deny', index: 'index.html', maxAge: 0 }));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, _req, res, _next) => res.status(Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : error instanceof SyntaxError ? 400 : 500).json({ error: 'Request rejected' }));
  return core;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(new URL(process.env.CONFIG_FILE || './deployment.json', import.meta.url)));
  const policy = NETWORK_POLICIES[config.network];
  let port;
  if (config.paymentMode === POSTPRICED_MODE) {
    // Pinned policy: Base mainnet USDC through the PayAI facilitator only. No
    // arbitrary facilitator URL and no other network can be configured.
    if (config.network !== BASE_NETWORK || config.facilitatorUrl !== PAYAI_FACILITATOR || config.ceilingAtomic !== MAX_AUTHORIZED_ATOMIC) throw new Error('Payment policy mismatch');
    port = config.port ?? 8404;
  } else {
    const priceOk = policy?.metered ? config.ceilingAtomic === MAX_AUTHORIZED_ATOMIC : config.priceAtomic === AMOUNT;
    if (!policy || config.facilitatorUrl !== policy.facilitatorUrl || !priceOk) throw new Error('Payment policy mismatch');
    port = policy.port;
  }
  // Paid orbs: compute stays on the agent box. Enabled only when BOTH env vars are
  // set; the orbd URL and the owner bearer never live in git. Price and caps come
  // from the deployment JSON (`orbs`), defaulted in orbs-gate.mjs.
  let orbs;
  if (process.env.ORBD_URL && process.env.INTERNAL_BEARER) {
    orbs = { orbdUrl: process.env.ORBD_URL, ownerBearer: process.env.INTERNAL_BEARER, config: config.orbs };
  } else if (config.paymentMode === POSTPRICED_MODE) {
    console.log(JSON.stringify({ orbs: 'disabled (ORBD_URL and INTERNAL_BEARER not both set)' }));
  }
  let l402;
  if (config.l402IssuerModule) {
    const issuerModule = await import(new URL(config.l402IssuerModule, import.meta.url));
    const issuer = await issuerModule.createIssuer({ revision: process.env.BUILD_SHA || 'development' });
    l402 = { issuer, priceProvider: issuerModule.priceProvider, minSats: config.l402MinSats ?? 1 };
  }
  const blockrunModelIds = config.blockrunModelIds ?? [];
  const blockrunClient = blockrunModelIds.length ? createBlockrunClient({ pay: createNuriWalletPayer({ walletKey: process.env.BLOCKRUN_WALLET_KEY }), maxAmount: '0.9' }) : undefined;
  const envNumesModels = (process.env.NUMES_MODELS || '').split(',').map(s => s.trim()).filter(Boolean);
  const numesModelIds = [...new Set([...(config.numesModelIds ?? []), ...envNumesModels])];
  const numesClient = process.env.NUMES_API_KEY
    ? createNumesClient({
      apiKey: process.env.NUMES_API_KEY,
      managementKey: process.env.NUMES_MANAGEMENT_KEY || undefined,
      currency: (process.env.NUMES_CURRENCY || 'usd').toLowerCase(),
      marginBps: process.env.NUMES_MARGIN_BPS ? BigInt(process.env.NUMES_MARGIN_BPS) : undefined,
      priceProvider: l402?.priceProvider,
      lowBalanceWarn: process.env.NUMES_LOW_BALANCE_WARN ? Number(process.env.NUMES_LOW_BALANCE_WARN) : undefined,
    })
    : undefined;
  if (numesModelIds.length > 0 && !numesClient) throw new Error('Configured Numes models require NUMES_API_KEY');
  // Weave Router: the key lives only in the operator env file (`WEAVE_API_KEY`),
  // never in the deployment JSON. Ids stay reviewable in the JSON.
  const weaveModelIds = config.weaveModelIds ?? [];
  const weaveClient = process.env.WEAVE_API_KEY ? createWeaveClient({ apiKey: process.env.WEAVE_API_KEY }) : undefined;
  if (weaveModelIds.length > 0 && !weaveClient) throw new Error('Configured Weave models require WEAVE_API_KEY');
  const mergedModelIds = [...new Set([...(config.modelIds ?? []), ...numesModelIds, ...weaveModelIds])];
  const { app } = await createApp({ ...config, modelIds: mergedModelIds, orbs, l402, blockrunClient, blockrunModelIds, numesClient, numesModelIds, weaveClient, weaveModelIds, upstreamKey: process.env.UPSTREAM_KEY, dbPath: process.env.DB_PATH || '.state/payments.sqlite', revision: process.env.BUILD_SHA || 'development', internalBearer: process.env.INTERNAL_BEARER, expertBearer: process.env.EXPERT_BEARER, probeTimeoutMs: Number(process.env.PROBE_TIMEOUT_MS || 60000), openrouterKey: process.env.OPENROUTER_KEY, kimiKey: process.env.KIMI_API_KEY, minimaxKey: process.env.MINIMAX_API_KEY, abliteratedKey: process.env.ABLITERATED_API_KEY, directAdapters: config.directAdapters === true, zaiKey: process.env.ZAI_API_KEY, allmodelsKey: process.env.ALLMODELS_API_KEY, openrouterFreeModelIds: config.openrouterFreeModelIds, abliteratedModelIds: config.abliteratedModelIds, thinkingConsumingModelIds: config.thinkingConsumingModelIds, answerableModelIds: config.answerableModelIds });
  const host = process.env.HOST || '127.0.0.1';
  const server = app.listen(port, host, () => console.log(JSON.stringify({ listening: `${host}:${port}`, network: config.network, paymentMode: config.paymentMode ?? 'legacy-exact-or-upto', lightning: !!l402 })));
  server.requestTimeout = 620000;
  server.headersTimeout = 10000;
}
