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
// That is bounded by MAX_OUTSTANDING_QUOTES + MAX_CONCURRENT_GENERATIONS + the
// explicit quote TTL; it is NOT claimed that unsigned requests are free.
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
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import { MAX_AUTHORIZED_ATOMIC, RATES, TARIFF, billUsage, formatAtomic, readUsage, withInvoice } from './metering.mjs';
import { createL402Rail } from './l402.mjs';
import { mountMcp } from './mcp.mjs';
import { mountGatewayChat } from './gateway-chat.mjs';

export const POSTPRICED_MODE = 'exact-after-answer';
export const PAYAI_FACILITATOR = 'https://facilitator.payai.network';
export const BASE_NETWORK = 'eip155:8453';
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const QUOTE_TTL_MS = 10 * 60 * 1000;
export const MAX_OUTSTANDING_QUOTES = 8;
export const MAX_CONCURRENT_GENERATIONS = 2;
const PATH = '/v1/chat/completions';
const CEILING = BigInt(MAX_AUTHORIZED_ATOMIC);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;
const INVOICE_TOKEN = /^[0-9a-f]{48}$/;
const sameAddress = (a, b) => typeof a === 'string' && b !== undefined && a.toLowerCase() === b.toLowerCase();
const hash = value => createHash('sha256').update(value).digest('hex');
const limits = { requestBytes: 16384, outputTokens: 512, messages: 16, streaming: 'not supported (buffered JSON)' };

/**
 * Builds the exact-after-answer core. `validateBody`/`normalizeModelIds` are the
 * shared server.mjs validators passed in by createApp (no import cycle).
 *
 * `l402` (optional) = `{ issuer, priceProvider, minSats?, invoiceTtlMs? }` turns on
 * the Lightning rail. New unsigned requests select it with `executePaid`'s
 * `paymentRail: 'l402'` or HTTP `Payment-Rail: l402`; the default is x402.
 * A keyed retry keeps its original rail when selection is omitted and rejects an
 * explicit switch. Payment proofs recover existing invoices without selection.
 */
export async function createPostpricedCore({ sellerAddress, endpoint, upstreamKey, upstreamUrl, dbPath = '.state/postpriced.sqlite', modelIds, network, facilitatorUrl = PAYAI_FACILITATOR, facilitator, revision = 'development', l402, validateBody, normalizeModelIds }) {
  if (facilitatorUrl !== PAYAI_FACILITATOR || (network !== undefined && network !== BASE_NETWORK)) throw new Error('Unsupported or mismatched payment-network policy');
  if (!isAddress(sellerAddress) || !upstreamKey || typeof validateBody !== 'function' || typeof normalizeModelIds !== 'function') throw new Error('Seller, private upstream key and shared validators required');
  const publicUrl = new URL(endpoint);
  if (publicUrl.protocol !== 'https:' || publicUrl.pathname !== PATH || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('Canonical HTTPS inference endpoint required');
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.pathname !== PATH) throw new Error('Upstream must be loopback inference endpoint');
  const pricedModels = normalizeModelIds(modelIds);
  const mcpEndpoint = new URL('/mcp', publicUrl).href;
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
  // A quote exposes exactly one payable rail. Lightning settles outside HTTP, so
  // offering both challenges cannot be made safe by a later database check.
  const challenge = async (base, model, atomic, token, error = 'payment_required', l402Challenge = null) => {
    if (l402Challenge) return { status: 402, headers: { 'WWW-Authenticate': l402Challenge.header }, body: { error, model, l402: l402Challenge.body } };
    const paymentRequired = {
      x402Version: 2,
      resource: { url: invoiceUrl(base, token), description: `mainnet Base LLM; exact ${formatAtomic(atomic)} USDC invoice for the answer already generated and metered from the provider's reported usage (${TARIFF.input_per_million}/M input + ${TARIFF.output_per_million}/M output + ${TARIFF.request_fee} request fee); direct USDC via x402 exact (EIP-3009); no Gateway deposit; keep this private invoice URL for the paid retry`, mimeType: 'application/json' },
      accepts: [await requirementsFor(atomic)],
      model, pricing: { ...TARIFF }, max_cost_usdc: TARIFF.max_authorized_usdc, flow: 'prepare_answer_then_exact_invoice',
    };
    return { status: 402, headers: {
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader(paymentRequired),
    }, body: { error, ...(model ? { model } : {}) } };
  };
  // Non-payable metadata: the exact invoice can only be minted after an answer exists.
  const estimateQuote = (model = pricedModels[0]) => ({
    model, network: BASE_NETWORK, asset: BASE_USDC, pay_to: sellerAddress, pricing: { ...TARIFF },
    max_cost_usdc: TARIFF.max_authorized_usdc, flow: 'prepare_answer_then_exact_invoice', payable: false,
    resource: { url: endpoint },
    note: 'Non-payable estimate: the exact amount is the metered usage of the answer generated for this request; the payable 402/invoice is returned only after the answer exists.',
  });
  const getPaymentRequired = (url = endpoint, model = pricedModels[0]) => ({ ...estimateQuote(model), x402Version: 2, resource: { url, description: 'non-payable estimate; the exact invoice is returned after the answer is generated and metered', mimeType: 'application/json' }, accepts: [] });
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS postpriced_invoices (token TEXT PRIMARY KEY, token_hash TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, key_hash TEXT, model TEXT NOT NULL, response TEXT NOT NULL, usage TEXT NOT NULL, atomic TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS postpriced_nonces (nonce TEXT PRIMARY KEY, invoice_hash TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX IF NOT EXISTS postpriced_key ON postpriced_invoices(key_hash, request_hash) WHERE key_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS postpriced_expiry ON postpriced_invoices(state, expires_at)`);
  // Additive migration: old rows keep their tokens, bodies, receipts and hashes.
  if (!db.prepare('PRAGMA table_info(postpriced_invoices)').all().some(column => column.name === 'payment_rail')) {
    db.exec("ALTER TABLE postpriced_invoices ADD COLUMN payment_rail TEXT NOT NULL DEFAULT 'legacy'");
  }
  const byToken = db.prepare('SELECT * FROM postpriced_invoices WHERE token_hash=?');
  const byKey = db.prepare('SELECT * FROM postpriced_invoices WHERE key_hash=? AND request_hash=?');
  const byNonce = db.prepare('SELECT * FROM postpriced_nonces WHERE nonce=?');
  const insertInvoice = db.prepare('INSERT INTO postpriced_invoices(token,token_hash,request_id,request_hash,key_hash,model,response,usage,atomic,state,expires_at,payment_rail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  const reserveNonce = db.prepare("INSERT OR IGNORE INTO postpriced_nonces(nonce,invoice_hash,request_id,state) VALUES(?,?,?,'settling')");
  const setInvoice = db.prepare('UPDATE postpriced_invoices SET state=?, receipt=? WHERE token=?');
  const claimInvoice = db.prepare("UPDATE postpriced_invoices SET state='settlement_unknown' WHERE token=? AND state='quoted' AND expires_at>?");
  const setNonce = db.prepare('UPDATE postpriced_nonces SET state=?, receipt=? WHERE nonce=?');
  let generating = 0;
  // ponytail: at most MAX_CONCURRENT_GENERATIONS entries, for this core/process.
  // Multiple writer processes require a durable generation reservation instead.
  const preparing = new Map();

  // Third rail, in rollout: L402 over Lightning. It shares this journal database
  // and the SAME withheld answer, and it is only built when an issuer is injected,
  // so a deployment without one keeps serving exactly the x402 response it did
  // before. Persisted Lightning twins also block direct x402 settlement below.
  const rail = l402 ? createL402Rail({
    db, issuer: l402.issuer, priceProvider: l402.priceProvider,
    minSats: l402.minSats, invoiceTtlMs: l402.invoiceTtlMs ?? QUOTE_TTL_MS, issuerTimeoutMs: l402.issuerTimeoutMs,
    endpoint, mcpEndpoint, modelIds: pricedModels, revision,
  }) : null;
  // Consult persisted twins even if this process has Lightning issuance disabled.
  const hasLightningTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l402_invoices'").get();
  const lightningTwin = hasLightningTable ? db.prepare('SELECT state FROM l402_invoices WHERE answer_token_hash=? LIMIT 1') : null;
  const prune = () => db.prepare(`DELETE FROM postpriced_invoices WHERE state='quoted' AND expires_at<=? AND payment_rail!='l402'
    ${hasLightningTable ? 'AND NOT EXISTS (SELECT 1 FROM l402_invoices WHERE answer_token_hash=postpriced_invoices.token_hash)' : ''}`).run(Date.now());
  const selectedRail = row => row.payment_rail === 'legacy' ? (lightningTwin?.get(row.token_hash) ? 'l402' : 'x402') : row.payment_rail;

  const models = { object: 'list', pricing: { ...TARIFF }, data: pricedModels.map(id => ({ id, object: 'model', payment: {
    protocol: 'x402-v2', scheme: 'exact', network: BASE_NETWORK, asset: BASE_USDC, assetTransferMethod: 'eip3009',
    facilitator: facilitatorUrl, payTo: sellerAddress, billing: 'actual_tokens_exact_after_answer', unit: 'actual_tokens_and_request',
    gatewayDepositRequired: false, restrictedPayer: false, restrictedTestnet: false, priceUSDC: TARIFF.request_fee,
    responseRecoveryHours: 24, pricing: { ...TARIFF },
    // Third rail, in rollout: the same withheld answer can also be paid in sats.
    ...(rail ? { l402: {
      protocol: 'L402', scheme: 'bolt11', unit: 'sats', settleMode: rail.settleMode, minSats: rail.minSats,
      billing: 'actual_tokens_exact_after_answer', inRollout: true, pricing: rail.pricing,
      challenge: 'WWW-Authenticate: L402 macaroon="<token>", invoice="<bolt11>"',
      authorization: 'Authorization: L402 <token>:<preimage>',
      note: 'The preimage of the issued BOLT11 is the payment proof; no node RPC and no router account are involved.',
    } } : {}),
  }, limits })) };

  const failure = (status, error, requestId, headers = {}) => ({ status, headers, body: { error, ...(requestId ? { requestId } : {}) } });
  const invoiceOf = (row, replay) => ({
    scheme: 'exact', network: BASE_NETWORK, currency: TARIFF.currency, tariff_version: TARIFF.version,
    usage: JSON.parse(row.usage),
    rates: { input_atomic_per_token: RATES.inputAtomicPerToken.toString(), output_atomic_per_token: RATES.outputAtomicPerToken.toString(), request_fee_atomic: RATES.feeAtomic.toString() },
    amount_atomic: row.atomic, amount_usdc: formatAtomic(row.atomic),
    authorized_max_atomic: row.atomic, authorized_max_usdc: formatAtomic(row.atomic),
    client_budget_max_usdc: TARIFF.max_authorized_usdc,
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

  // Unpaid: generate the real answer, meter the ACTUAL reported usage, persist it
  // durably and hand back an exact invoice. The answer itself is never returned.
  async function prepareUnpaid(body, requestHash, base, keyHash, paymentRail) {
    const pendingKey = keyHash ? `${keyHash}:${requestHash}` : null;
    const pending = pendingKey ? preparing.get(pendingKey) : null;
    if (pending) {
      if (paymentRail !== undefined && paymentRail !== pending.rail) return failure(409, 'Idempotency-Key is bound to a different payment rail');
      return pending.promise;
    }
    prune();
    if (keyHash) {
      const existing = byKey.get(keyHash, requestHash);
      if (existing) {
        const boundRail = selectedRail(existing);
        if (paymentRail !== undefined && paymentRail !== boundRail) return failure(409, 'Idempotency-Key is bound to a different payment rail', existing.request_id);
        if (existing.state === 'completed' && existing.receipt) return success(existing, true);
        if (existing.state === 'quoted' && boundRail === 'l402') {
          const issued = rail?.challengeFor(existing.token);
          if (issued) return challenge(base, existing.model, existing.atomic, existing.token, 'payment_required', issued);
          return failure(503, 'Lightning invoice unavailable or expired; answer retained for proof recovery; do not pay again', existing.request_id);
        }
        if (existing.state === 'quoted' && existing.expires_at > Date.now()) return challenge(base, existing.model, existing.atomic, existing.token);
        if (existing.state === 'settlement_unknown') return failure(503, 'Settlement outcome unknown for this Idempotency-Key; do not pay again', existing.request_id);
        // The L402 twin retired this row AFTER paying and delivering the answer:
        // the private key holder recovers that paid answer here at zero charge.
        if (existing.state === 'rejected' && existing.receipt) {
          try {
            if (JSON.parse(existing.receipt).errorReason === 'answer_already_delivered_via_l402') {
              return rail?.recoverAnswer(existing.token) ?? failure(503, 'Lightning recovery unavailable; retain the original proof and do not pay again', existing.request_id);
            }
          } catch { /* malformed receipt falls through to the 409 */ }
        }
        return failure(409, 'This Idempotency-Key already produced an answer; reuse its private invoice URL or wait for it to expire', existing.request_id);
      }
    }
    paymentRail ??= 'x402';
    if (paymentRail === 'l402' && !rail) return failure(400, 'The L402 rail is not enabled on this deployment');
    // Expiry ends quote capacity, not proof recovery. Keep issued Lightning rows
    // for late proofs without letting eight abandoned quotes disable the service.
    const outstanding = db.prepare("SELECT COUNT(*) AS n FROM postpriced_invoices WHERE state='quoted' AND expires_at>?").get(Date.now()).n;
    if (outstanding + generating >= MAX_OUTSTANDING_QUOTES) return failure(429, `Too many unpaid quotes outstanding (${MAX_OUTSTANDING_QUOTES}); nothing was charged`);
    if (generating >= MAX_CONCURRENT_GENERATIONS) return failure(429, 'Generation capacity reached; nothing was charged');
    generating++;
    const promise = Promise.resolve().then(() => generateInvoice(body, requestHash, base, keyHash, paymentRail));
    if (pendingKey) preparing.set(pendingKey, { rail: paymentRail, promise });
    try { return await promise; }
    finally { generating--; if (pendingKey) preparing.delete(pendingKey); }
  }

  async function generateInvoice(body, requestHash, base, keyHash, paymentRail) {
    const requestId = randomUUID();
    let completion;
    try {
      const response = await fetch(upstream, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` }, body: JSON.stringify({ ...body, stream: false }), redirect: 'error', signal: AbortSignal.timeout(180000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Upstream rejected'); }
      completion = JSON.parse(await response.text());
      if (completion.error || completion.choices?.length !== 1 || typeof completion.choices[0]?.message?.content !== 'string' || !completion.choices[0].message.content.length) throw new Error('No valid upstream answer');
    } catch { return failure(502, 'Upstream failed or returned an incomplete answer; nothing was charged', requestId); }
    let usage, atomic;
    try { usage = readUsage(completion); atomic = billUsage(usage); } catch (error) { return failure(502, `${error.message}; nothing was charged`, requestId); }
    if (atomic > CEILING) return failure(502, `Reported usage bills ${formatAtomic(atomic)} USDC, above the ${TARIFF.max_authorized_usdc} USDC ceiling; nothing was charged`, requestId);
    const token = randomBytes(24).toString('hex');
    insertInvoice.run(token, hash(token), requestId, requestHash, keyHash, body.model, JSON.stringify(completion), JSON.stringify(usage), atomic.toString(), 'quoted', Date.now() + QUOTE_TTL_MS, paymentRail);
    // Persist the rail BEFORE issuance. A timeout may have created an invoice;
    // retain the answer and never switch rails or regenerate on a keyed retry.
    const l402Challenge = paymentRail === 'l402' ? await rail.issueFor({ base, model: body.model, atomic: atomic.toString(), usage, completion, requestId, requestHash, keyHash, x402Token: token }) : null;
    if (paymentRail === 'l402' && !l402Challenge) return failure(503, 'Lightning issuance unavailable; answer retained for reconciliation; do not switch rails or pay again', requestId);
    return challenge(base, body.model, atomic.toString(), token, 'payment_required', l402Challenge);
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
      if (![endpoint, mcpEndpoint].some(candidate => paid.href.startsWith(`${candidate}?`)) || paid.searchParams.size !== 1 || !paid.searchParams.has('invoice')) throw new Error('Unknown paid resource');
      token = paid.searchParams.get('invoice');
      if (!INVOICE_TOKEN.test(token)) throw new Error('Malformed invoice token');
    } catch { return failure(402, 'invalid_invoice'); }
    const tokenHash = hash(token);
    const row = byToken.get(tokenHash);
    if (!row || row.request_hash !== requestHash) return failure(402, 'invalid_invoice');
    const knownNonce = nonceOf(payment) ? byNonce.get(nonceOf(payment)) : undefined;
    if (row.state === 'completed' && row.receipt) {
      if ((keyHash && row.key_hash === keyHash) || (knownNonce?.state === 'completed' && knownNonce.invoice_hash === tokenHash)) return success(row, true);
      return failure(409, 'Invoice already paid; supply its private Idempotency-Key or the original payment to recover the answer', row.request_id);
    }
    if (row.state === 'settlement_unknown') return failure(503, 'Settlement outcome unknown for this invoice; do not pay again', row.request_id);
    if (row.state === 'rejected') return failure(402, row.receipt ? (JSON.parse(row.receipt).errorReason ?? 'payment_rejected') : 'payment_rejected', row.request_id);
    if (row.payment_rail === 'l402' || lightningTwin?.get(tokenHash)) return failure(409, 'Lightning invoice issued or issuance uncertain for this answer; use its Lightning proof; do not pay via x402', row.request_id);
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
    // Reserve the nonce ONLY after a valid verify. INSERT OR IGNORE is atomic, so a
    // concurrent or replayed identical authorization can never settle twice.
    db.exec('BEGIN IMMEDIATE');
    try {
      if (lightningTwin?.get(tokenHash)) {
        db.exec('ROLLBACK');
        return failure(409, 'Lightning invoice issued for this answer; do not pay via x402', row.request_id);
      }
      // Both a nonce AND its invoice are single-use, even with different signatures
      // racing across the awaited verification. Recheck expiry at this boundary.
      if (!claimInvoice.run(token, Date.now()).changes || !reserveNonce.run(nonce, tokenHash, row.request_id).changes) {
        db.exec('ROLLBACK');
        const raced = byNonce.get(nonce);
        if (raced?.state === 'completed' && raced.invoice_hash === tokenHash) return success(byToken.get(tokenHash), true);
        return failure(409, 'Invoice expired or payment already pending; do not pay again', row.request_id);
      }
      // Persist the uncertain marker BEFORE the external settlement side effect.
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

  async function executePaid({ body: input, paymentHeader, l402Header, resourceUrl = endpoint, idempotencyKey, paymentRail }) {
    let body;
    try {
      body = validateBody(input, pricedModels);
      if (![endpoint, mcpEndpoint].includes(resourceUrl)) throw new Error('Unknown paid resource');
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey))) throw new Error('Idempotency-Key must be 8–128 letters, digits, dots, underscores or hyphens');
      if (paymentRail !== undefined && paymentRail !== 'x402' && paymentRail !== 'l402') throw new Error('Payment-Rail must be x402 or l402');
    } catch (error) { return failure(400, error.message); }
    const requestHash = hash(JSON.stringify(body));
    const keyHash = idempotencyKey ? hash(idempotencyKey) : null;
    // Proofs select an already issued invoice; paymentRail selects new issuance.
    // An `Authorization` that merely claims L402 or MPP `Payment` uses that rail
    // (including its rejections); any other Authorization is ignored, so a stray
    // Bearer token still gets the ordinary challenge instead of a rejected payment.
    if (typeof l402Header === 'string' && /^(?:L402|Payment)(?:\s|$)/i.test(l402Header.trim())) {
      if (!rail) return failure(400, 'The L402 rail is not enabled on this deployment');
      if (l402Header.length > 8192) return failure(402, 'invalid_l402');
      return rail.settlePaid(l402Header, requestHash, keyHash);
    }
    return paymentHeader ? settlePaid(paymentHeader, requestHash, keyHash) : prepareUnpaid(body, requestHash, resourceUrl, keyHash, paymentRail);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '20kb', strict: true }));
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', revision, network: BASE_NETWORK, mode: POSTPRICED_MODE, rails: rail ? ['x402', 'l402'] : ['x402'] }));
  app.get('/v1/models', (_req, res) => res.json(models));
  app.use((_req, res, next) => {
    res.set('Link', '<https://router.paymentrequired.com/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json", <https://router.paymentrequired.com/docs>; rel="service-doc"');
    next();
  });
  const publicRoot = fileURLToPath(new URL('./public/', import.meta.url));
  app.get(['/openapi.json', '/.well-known/openapi.json'], (_req, res) => res.sendFile('openapi.json', { root: publicRoot }));
  app.get(['/docs', '/docs/'], (_req, res) => res.sendFile('docs.html', { root: publicRoot }));
  mountGatewayChat(app, { db, sellerAddress, upstreamKey, upstreamUrl: upstream.href, modelIds: pricedModels, validateBody });
  app.post(PATH, async (req, res) => {
    const result = await executePaid({ body: req.body, paymentHeader: req.get('PAYMENT-SIGNATURE'), l402Header: req.get('Authorization'), idempotencyKey: req.get('Idempotency-Key'), paymentRail: req.get('Payment-Rail') });
    res.status(result.status).set(result.headers).send(result.body);
  });
  const core = { app, db, executePaid, getPaymentRequired, estimateQuote, models, mcpEndpoint, modelIds: pricedModels, pricing: { ...TARIFF }, limits, paymentMode: POSTPRICED_MODE, network: BASE_NETWORK, asset: BASE_USDC, facilitatorUrl, l402: rail };
  mountMcp(app, core);
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url)), { dotfiles: 'deny', index: 'index.html', maxAge: 0 }));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, _req, res, _next) => res.status(Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : error instanceof SyntaxError ? 400 : 500).json({ error: 'Request rejected' }));
  return core;
}
