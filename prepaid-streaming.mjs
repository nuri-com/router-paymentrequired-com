import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { isAddress } from 'viem';
import { formatAtomic, readUsage } from './metering.mjs';
import { billUsageForModel, ratesForModel, tariffForModel } from './tariff.mjs';
import { formatL402Challenge, formatMppChallenge, parseL402Authorization, parseMppAuthorization, readPrice, satsForAtomic } from './l402.mjs';

export const CREDIT_ATOMIC = 1000000n;
const PATH = '/v1/chat/completions';
const AUTO_PATH = '/v1/auto/chat/completions';
const NETWORK = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const KEY = /^[0-9a-f]{48}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sameAddress = (a, b) => typeof a === 'string' && a.toLowerCase() === b?.toLowerCase();
const secretFor = (scheme, token, preimage = '') => sha256(`${scheme}:${token}:${preimage}`);
const balance = row => ({ credit_id: row.id, balance_atomic: row.balance_atomic, balance_usdc: formatAtomic(row.balance_atomic) });

/** Mount prepaid inference before the legacy post-priced route. */
export function mountPrepaidStreaming({ app, db, facilitator, sellerAddress, endpoint, endpoints = [endpoint], modelIds, routeForModel, resolveCandidates, shapeBody, maxOutputFor = () => 65536, noteUpstream, health, l402, isModelServable, prepareUpstream, billRequest }) {
  if (!isAddress(sellerAddress)) throw new Error('Valid seller required');
  const checkServable = isModelServable ?? (id => !health?.servable || health.servable([id]).length > 0);
  const computeCharge = billRequest ?? ((model, usage) => billUsageForModel(model, usage));
  const scheme = new ExactEvmScheme();
  const requirementsFor = async () => ({ scheme: 'exact', network: NETWORK, ...(await scheme.parsePrice('$1', NETWORK)), payTo: sellerAddress, maxTimeoutSeconds: 600, extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' } });
  db.exec(`CREATE TABLE IF NOT EXISTS prepaid_accounts (id TEXT PRIMARY KEY, secret_hash TEXT UNIQUE NOT NULL, balance_atomic TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS prepaid_x402 (nonce TEXT PRIMARY KEY, request_id TEXT NOT NULL, state TEXT NOT NULL, account_id TEXT, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS prepaid_l402 (token TEXT PRIMARY KEY, payment_hash TEXT UNIQUE NOT NULL, bolt11 TEXT NOT NULL, amount_sats INTEGER NOT NULL, expires_at INTEGER NOT NULL, account_id TEXT, state TEXT NOT NULL DEFAULT 'quoted', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS prepaid_usage (request_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, model TEXT NOT NULL, usage TEXT, atomic TEXT, balance_atomic TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`);
  const bySecret = db.prepare('SELECT * FROM prepaid_accounts WHERE secret_hash=?');
  const byNonce = db.prepare('SELECT * FROM prepaid_x402 WHERE nonce=?');
  const byL402 = db.prepare('SELECT * FROM prepaid_l402 WHERE token=?');

  function auth(req) {
    const header = req.get('authorization') || '';
    if (header.startsWith('Bearer ') && KEY.test(header.slice(7))) return { scheme: 'bearer', token: header.slice(7), hash: secretFor('bearer', header.slice(7)) };
    const native = parseL402Authorization(header);
    const mpp = native ? null : parseMppAuthorization(header);
    const proof = native ?? mpp;
    if (!proof || !byL402.get(proof.token)) return null;
    return { scheme: native ? 'l402' : 'mpp', ...proof, hash: secretFor('l402', proof.token, proof.preimage) };
  }
  function accountFor(credential) {
    const account = bySecret.get(credential.hash);
    if (!account) return null;
    if (credential.scheme !== 'bearer') {
      const invoice = byL402.get(credential.token);
      if (invoice.account_id !== account.id || invoice.state !== 'completed' || sha256(Buffer.from(credential.preimage, 'hex')) !== invoice.payment_hash) return null;
    }
    return account;
  }
  const failure = (status, error, body = {}, httpHeaders = {}) => ({ status, error, body, httpHeaders });
  const endpointFor = req => endpoints.find(candidate => new URL(candidate).host === req.get('host')) ?? endpoint;
  async function challenge(req, error = 'payment_required') {
    const resourceUrl = requirementsResource(endpointFor(req));
    const headers = { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ x402Version: 2, resource: { url: resourceUrl, description: 'Buy a reusable 1 USDC prepaid streaming credit. Pay once; actual reported input/output usage is debited per model.', mimeType: 'application/json' }, accepts: [await requirementsFor()] }) };
    let l402Error;
    if (l402) {
      try {
        const price = await readPrice(l402.priceProvider);
        const sats = Math.max(l402.minSats ?? 1, satsForAtomic(CREDIT_ATOMIC, price.usd_micro));
        const token = randomBytes(24).toString('hex');
        const invoice = await l402.issuer.createInvoice({ amountSats: sats, memo: 'router 1 USDC prepaid streaming credit', expirySeconds: 600 });
        if (!/^lnbc[0-9a-z]+$/i.test(invoice.bolt11) || !/^[0-9a-f]{64}$/.test(invoice.paymentHash)) throw new Error('Invalid invoice');
        db.prepare('INSERT INTO prepaid_l402(token,payment_hash,bolt11,amount_sats,expires_at) VALUES(?,?,?,?,?)').run(token, invoice.paymentHash, invoice.bolt11, sats, Math.min(invoice.expiresAt, Date.now() + 600000));
        const expiresAt = Date.now() + 600000;
        headers['WWW-Authenticate'] = `${formatL402Challenge({ macaroon: token, invoice: invoice.bolt11 })}, ${formatMppChallenge({ token, bolt11: invoice.bolt11, amountSats: sats, realm: new URL(endpointFor(req)).host, expiresAt })}`;
      } catch (cause) { l402Error = 'L402 issuer unavailable; x402 remains available'; console.warn(JSON.stringify({ event: 'prepaid_l402_unavailable', error: cause instanceof Error ? cause.message : String(cause) })); }
    }
    return failure(402, error, { ...(l402Error ? { l402_error: l402Error } : {}), package_usdc: '1' }, headers);
  }
  async function purchase(req, credential) {
    const paymentHeader = req.get('PAYMENT-SIGNATURE');
    if (credential?.scheme !== 'bearer' && credential) {
      const invoice = byL402.get(credential.token);
      if (!invoice || sha256(Buffer.from(credential.preimage, 'hex')) !== invoice.payment_hash || invoice.expires_at < Date.now()) return challenge(req, 'invalid_l402');
      if (invoice.state === 'completed') return bySecret.get(credential.hash) ? failure(200, undefined, balance(bySecret.get(credential.hash))) : failure(503, 'Credit requires reconciliation; do not pay again');
      const id = randomUUID(), secret = randomBytes(24).toString('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!db.prepare("UPDATE prepaid_l402 SET state='completed',account_id=? WHERE token=? AND state='quoted'").run(id, credential.token).changes) throw new Error('raced');
        db.prepare('INSERT INTO prepaid_accounts(id,secret_hash,balance_atomic) VALUES(?,?,?)').run(id, secretFor('l402', credential.token, credential.preimage), CREDIT_ATOMIC.toString());
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); return failure(409, 'L402 payment is already being redeemed; do not pay again'); }
      return { ...failure(201, undefined, { ...balance({ id, balance_atomic: CREDIT_ATOMIC.toString() }), authorization: `L402 ${credential.token}:${credential.preimage}` }), account: { id, balance_atomic: CREDIT_ATOMIC.toString(), state: 'ready' } };
    }
    if (!paymentHeader) return challenge(req);
    let payment, authz, nonce, requirements;
    try {
      payment = decodePaymentSignatureHeader(paymentHeader);
      authz = payment.payload?.authorization;
      requirements = await requirementsFor();
      const accepted = payment.accepted;
      if (payment.x402Version !== 2 || payment.resource?.url !== requirementsResource(endpointFor(req)) || !authz || !isAddress(authz.from) || !/^0x[0-9a-f]{64}$/.test(authz.nonce) || accepted?.scheme !== 'exact' || accepted.network !== NETWORK || accepted.amount !== CREDIT_ATOMIC.toString() || !sameAddress(accepted.asset, USDC) || !sameAddress(accepted.payTo, sellerAddress) || !sameAddress(authz.to, sellerAddress) || authz.value !== CREDIT_ATOMIC.toString() || accepted.extra?.assetTransferMethod !== 'eip3009') throw new Error('invalid');
      nonce = `${NETWORK}:${authz.from.toLowerCase()}:${authz.nonce.toLowerCase()}`;
    } catch { return challenge(req, 'invalid_payment'); }
    const known = byNonce.get(nonce);
    if (known) return failure(known.state === 'settling' ? 409 : 503, 'Payment is pending or settled; use its original recovery response; do not pay again');
    let verification;
    try { verification = await facilitator.verify(payment, requirements); } catch { return failure(503, 'Verification unavailable; no settlement submitted'); }
    if (!verification?.isValid || !sameAddress(verification.payer ?? authz.from, authz.from)) return challenge(req, verification?.invalidReason || 'invalid_payment');
    const requestId = randomUUID();
    if (!db.prepare("INSERT OR IGNORE INTO prepaid_x402(nonce,request_id,state) VALUES(?,?,'settling')").run(nonce, requestId).changes) return failure(409, 'Payment already pending; do not pay again');
    let receipt;
    try { receipt = await facilitator.settle(payment, requirements); } catch { db.prepare("UPDATE prepaid_x402 SET state='settlement_unknown' WHERE nonce=?").run(nonce); return failure(503, 'Settlement unknown; reconcile by nonce; do not pay again'); }
    if (!receipt?.success || receipt.network !== NETWORK || typeof receipt.transaction !== 'string' || !receipt.transaction) {
      db.prepare("UPDATE prepaid_x402 SET state=?,receipt=? WHERE nonce=?").run(receipt?.success === false && !receipt.transaction ? 'rejected' : 'settlement_unknown', JSON.stringify(receipt), nonce);
      return failure(receipt?.success === false && !receipt.transaction ? 402 : 503, receipt?.errorReason || 'Settlement requires reconciliation; do not pay again');
    }
    const id = randomUUID(), secret = randomBytes(24).toString('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO prepaid_accounts(id,secret_hash,balance_atomic) VALUES(?,?,?)').run(id, secretFor('bearer', secret), CREDIT_ATOMIC.toString());
      const account = bySecret.get(secretFor('bearer', secret));
      db.prepare("UPDATE prepaid_x402 SET state='completed',account_id=?,receipt=? WHERE nonce=?").run(account.id, JSON.stringify(receipt), nonce);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); db.prepare("UPDATE prepaid_x402 SET state='settlement_unknown' WHERE nonce=?").run(nonce); return failure(503, 'Payment settled; credit reconciliation required; do not pay again'); }
    return { ...failure(201, undefined, { ...balance({ id, balance_atomic: CREDIT_ATOMIC.toString() }), credit_key: secret, authorization: `Bearer ${secret}`, receipt }, { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(receipt) }), account: { id, balance_atomic: CREDIT_ATOMIC.toString(), state: 'ready' } };
  }
  async function runPrepaid(req, res, account) {
    if (account.state !== 'ready') return res.status(409).json({ error: 'Another request is using this credit; retry after it finishes' });
    const body = req.body;
    const wantStream = !!body?.stream;
    const rawModel = String(body?.model ?? '').toLowerCase();
    const autoAlias = (rawModel === 'router/auto' || rawModel === 'best') && modelIds.includes('auto') ? 'auto' : null;
    const requestedModel = req.autoSmart ? 'auto' : (autoAlias ?? modelIds.find(id => id.toLowerCase() === rawModel));
    const rawCandidates = req.autoSmart?.candidates
      ? req.autoSmart.candidates
      : (requestedModel ? (resolveCandidates ? resolveCandidates(requestedModel) : [requestedModel]) : []);
    const candidates = rawCandidates.filter(checkServable).slice(0, 6);
    const model = candidates[0];
    if (!requestedModel || !model) return res.status(404).json({ error: 'Model unavailable' });
    if (!Array.isArray(body?.messages) || body.messages.length < 1) return res.status(400).json({ error: 'Supply at least one message' });
    const rawMax = body.max_completion_tokens ?? body.max_tokens;
    if (rawMax !== undefined && (!Number.isInteger(rawMax) || rawMax < 1)) return res.status(400).json({ error: 'max_tokens must be a positive integer' });
    if (BigInt(account.balance_atomic) <= ratesForModel(model).feeAtomic) return res.status(402).json({ error: 'insufficient_credit', ...balance(account) });
    // A credit serializes requests and reserves its full remainder. This prevents
    // concurrent overdrafts. Cap output using a conservative UTF-8 input estimate
    // and the model's own max completion token limit so upstreams never reject huge caps.
    const rates = ratesForModel(model);
    const estimatedInput = BigInt(Buffer.byteLength(JSON.stringify(body.messages)) + 256);
    const available = BigInt(account.balance_atomic) - rates.feeAtomic - estimatedInput * rates.inputAtomicPerMillion / 1000000n;
    if (available <= 0n) return res.status(402).json({ error: 'insufficient_credit', ...balance(account) });
    const maxOutput = available * 1000000n / rates.outputAtomicPerMillion;
    const modelCap = BigInt(maxOutputFor(model) ?? 65536);
    const cap = maxOutput < modelCap ? maxOutput : modelCap;
    const requested = rawMax === undefined ? cap : BigInt(rawMax);
    if (requested < 1n || cap < 1n) return res.status(402).json({ error: 'insufficient_credit', ...balance(account) });
    const effectiveMax = Number(requested < cap ? requested : cap);
    const { max_completion_tokens: _dropMaxCompletion, routing_mode: _dropRoutingMode, ...forwardBody } = body;
    const requestId = randomUUID();
    let servedModel = model;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare("UPDATE prepaid_accounts SET state='streaming' WHERE id=? AND state='ready'").run(account.id).changes) throw new Error('raced');
      db.prepare("INSERT INTO prepaid_usage(request_id,account_id,model,state) VALUES(?,?,?,'streaming')").run(requestId, account.id, servedModel);
      db.exec('COMMIT');
    } catch { db.exec('ROLLBACK'); return res.status(409).json({ error: 'Credit is busy' }); }
    let upstream, source, finalUsage, finalRawUsage = null, finalized = false;
    const finish = (usage, state = 'completed', rawUsage = null) => {
      if (finalized) return { charged: 0n, remainder: BigInt(db.prepare('SELECT balance_atomic FROM prepaid_accounts WHERE id=?').get(account.id).balance_atomic), state: 'already_finalized' };
      finalized = true;
      let charged = 0n, remainder = 0n, billingFailed = false;
      if (usage) {
        try {
          charged = BigInt(computeCharge(servedModel, usage, rawUsage));
        } catch {
          charged = 0n;
          state = 'billing_error';
          billingFailed = true;
        }
      }
      let inTx = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTx = true;
        const current = db.prepare('SELECT balance_atomic FROM prepaid_accounts WHERE id=?').get(account.id);
        remainder = BigInt(current.balance_atomic) - charged;
        if (remainder < 0n) { charged += remainder; remainder = 0n; if (!billingFailed) state = 'usage_exceeded_credit'; }
        db.prepare('UPDATE prepaid_accounts SET balance_atomic=?,state=\'ready\' WHERE id=?').run(remainder.toString(), account.id);
        db.prepare('UPDATE prepaid_usage SET model=?,usage=?,atomic=?,balance_atomic=?,state=? WHERE request_id=?').run(servedModel, usage ? JSON.stringify(usage) : null, charged.toString(), remainder.toString(), state, requestId);
        db.exec('COMMIT');
        inTx = false;
      } catch {
        if (inTx) try { db.exec('ROLLBACK'); } catch {}
      }
      return { charged, remainder, state };
    };
    const RETRYABLE = new Set([429, 500, 502, 503, 504]);
    let connected = false;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const route = routeForModel(candidate);
      const actualModel = route.model ?? candidate;
      try {
        if (prepareUpstream) await prepareUpstream(route);
        const shaped = wantStream
          ? shapeBody({ ...forwardBody, model: actualModel, stream: true, stream_options: { ...(forwardBody.stream_options || {}), include_usage: true }, max_tokens: effectiveMax })
          : shapeBody({ ...forwardBody, model: actualModel, stream: false, max_tokens: effectiveMax });
        const payload = route.upstreamModel ? { ...shaped, model: route.upstreamModel } : shaped;
        upstream = await fetch(route.upstreamUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.upstreamKey}` }, body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(600000) });
        if (!upstream.ok || (wantStream && !upstream.body)) {
          const text = await upstream.text();
          noteUpstream?.(actualModel, upstream.status, text);
          if (RETRYABLE.has(upstream.status) && i + 1 < candidates.length) continue;
          break;
        }
        servedModel = actualModel;
        connected = true;
        break;
      } catch {
        noteUpstream?.(actualModel, 502, '');
        if (i + 1 < candidates.length) continue;
      }
    }
    if (!connected) { finish(null, 'upstream_error'); return res.status(502).json({ error: 'Upstream failed; no usage debited', requestId }); }
    const routerHeaders = { 'X-Router-Model': servedModel, ...(servedModel !== requestedModel ? { 'X-Router-Fallback-From': requestedModel } : {}) };
    if (!wantStream) {
      let text, parsed;
      try { text = await upstream.text(); parsed = JSON.parse(text); } catch { noteUpstream?.(servedModel, 502, ''); finish(null, 'upstream_error'); return res.status(502).json({ error: 'Upstream returned invalid JSON; no usage debited', requestId }); }
      let usage = null, rawUsage = null;
      try { if (parsed?.usage) { rawUsage = parsed.usage; usage = readUsage(parsed); } } catch {}
      noteUpstream?.(servedModel, upstream.status, text);
      const result = finish(usage, usage ? 'completed' : 'incomplete', rawUsage);
      res.status(200).set({ 'X-Request-ID': requestId, 'X-Credit-Charged-USDC': formatAtomic(result.charged), 'X-Credit-Balance-USDC': formatAtomic(result.remainder), ...routerHeaders }).type('application/json').send(text);
      return;
    }
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no', 'X-Request-ID': requestId, ...routerHeaders }).flushHeaders();
    source = Readable.fromWeb(upstream.body);
    let buffer = '', done = false, gotData = false;
    const keepAlive = setInterval(() => { if (!gotData && !res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n'); }, 15000);
    keepAlive.unref?.();
    const stopKeepAlive = () => clearInterval(keepAlive);
    source.on('data', chunk => {
      if (!gotData) { gotData = true; stopKeepAlive(); }
      buffer += chunk.toString('utf8');
      const events = buffer.split(/\r?\n\r?\n/); buffer = events.pop();
      for (const event of events) for (const line of event.split(/\r?\n/)) if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data === '[DONE]') done = true;
        else try { const parsed = JSON.parse(data); if (parsed.usage) { finalRawUsage = parsed.usage; finalUsage = readUsage(parsed); } } catch {}
      }
    });
    source.on('error', () => { stopKeepAlive(); finish(finalUsage, finalUsage ? 'interrupted' : 'stream_error', finalRawUsage); if (!res.destroyed) res.destroy(); });
    source.on('end', () => {
      stopKeepAlive();
      const result = finish(finalUsage, done && finalUsage ? 'completed' : 'incomplete', finalRawUsage);
      if (!res.destroyed && !res.writableEnded) { res.write(`event: credit\ndata: ${JSON.stringify({ request_id: requestId, model: servedModel, charged_atomic: result.charged.toString(), charged_usdc: formatAtomic(result.charged), balance_atomic: result.remainder.toString(), balance_usdc: formatAtomic(result.remainder), status: result.state })}\n\n`); res.end(); }
    });
    res.on('close', () => { stopKeepAlive(); if (!source.readableEnded) { source.destroy(); finish(finalUsage, finalUsage ? 'client_disconnected' : 'client_disconnected_no_usage', finalRawUsage); } });
    source.pipe(res);
  }
  app.get('/v1/credits', (req, res) => {
    const credential = auth(req), account = credential && accountFor(credential);
    if (!account) return res.status(401).json({ error: 'Valid credit credential required' });
    res.json(balance(account));
  });
  const purchaseHandler = async (req, res, next) => {
    try { const credential = auth(req); if (credential && accountFor(credential)) return next(); const result = await purchase(req, credential); if (result.account && (req.path === PATH || req.path === AUTO_PATH) && req.body?.stream) return runPrepaid(req, res, result.account); res.status(result.status).set(result.httpHeaders).json(result.error ? { error: result.error, ...result.body } : result.body); }
    catch { res.status(503).json({ error: 'Credit purchase temporarily unavailable; do not pay again' }); }
  };
  app.post('/v1/credits', purchaseHandler);
  app.post([PATH, AUTO_PATH], async (req, res, next) => {
    const credential = auth(req), account = credential && accountFor(credential);
    if (account) return runPrepaid(req, res, account);
    if (!req.body?.stream) return next(); // Existing post-priced non-stream flow remains compatible.
    if (credential?.scheme === 'bearer') return res.status(402).json({ error: 'invalid_credit_credential' });
    return purchaseHandler(req, res, next);
  });
  return { auth, authHeader: value => auth({ get: key => (key.toLowerCase() === 'authorization' ? value : undefined) }), accountFor, balance };
}
const requirementsResource = endpoint => new URL('../credits', endpoint).href;
