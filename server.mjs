import express from 'express';
import { BatchFacilitatorClient } from '@circle-fin/x402-batching/server';
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { isAddress } from 'viem';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const NETWORK = 'eip155:84532';
export const FACILITATOR = 'https://gateway-api-testnet.circle.com';
export const MODEL = 'subs/gpt-6-astra';
export const AMOUNT = '1000'; // 0.001 USDC per bounded canary request, not token-based pricing.
const PATH = '/v1/chat/completions';
export const NETWORK_POLICIES = {
  'eip155:84532': { testnet: true, port: 8402, facilitatorUrl: FACILITATOR, asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', contract: '0x0077777d7eba4688bdef3e311b846f25870a19b9' },
  'eip155:137': { testnet: false, port: 8403, facilitatorUrl: 'https://gateway-api.circle.com', asset: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', contract: '0x77777777dcc4d5a8b6e418fd04d8997ef11000ee' },
};
const sameAddress = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

export function validateBody(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('JSON object required');
  if (Object.keys(body).some(k => !['model', 'messages', 'max_tokens', 'stream'].includes(k))) throw new Error('Unsupported request field');
  if (body.model !== MODEL) throw new Error(`Only ${MODEL} is priced in this testnet canary`);
  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 16) throw new Error('Supply 1–16 text messages');
  for (const m of body.messages) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || Object.keys(m).some(k => !['role', 'content'].includes(k))) throw new Error('Only text messages with role/content are supported');
  }
  const max_tokens = body.max_tokens ?? 64;
  if (!Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 512) throw new Error('max_tokens must be 1–512');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new Error('stream must be boolean');
  if (Buffer.byteLength(JSON.stringify(body)) > 16384) throw new Error('Request exceeds 16384 bytes');
  return { model: MODEL, messages: body.messages, max_tokens, stream: body.stream ?? false };
}

export async function createApp({ sellerAddress, testPayer, endpoint, upstreamKey, upstreamUrl = 'http://127.0.0.1:4001/v1/chat/completions', dbPath = '.state/payments.sqlite', network: requestedNetwork = NETWORK, facilitatorUrl, facilitator, revision = 'development' }) {
  const policy = NETWORK_POLICIES[requestedNetwork];
  if (!policy || (facilitatorUrl !== undefined && facilitatorUrl !== policy.facilitatorUrl)) throw new Error('Unsupported or mismatched payment-network policy');
  const NETWORK = requestedNetwork;
  const ASSET = policy.asset;
  const CONTRACT = policy.contract;
  facilitator ??= new BatchFacilitatorClient({ url: policy.facilitatorUrl });
  if (!isAddress(sellerAddress) || !isAddress(testPayer) || !upstreamKey) throw new Error('Seller, test payer and private upstream key required');
  const publicUrl = new URL(endpoint);
  if (publicUrl.protocol !== 'https:' || publicUrl.pathname !== PATH || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('Canonical HTTPS inference endpoint required');
  const upstream = new URL(upstreamUrl);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.pathname !== PATH) throw new Error('Upstream must be loopback inference endpoint');
  const supported = await facilitator.getSupported();
  const kind = supported.kinds.find(k => k.x402Version === 2 && k.scheme === 'exact' && k.network === NETWORK && k.extra?.name === 'GatewayWalletBatched');
  const asset = kind?.extra?.assets?.find(a => a.symbol === 'USDC' && a.decimals === 6 && sameAddress(a.address, ASSET));
  if (!asset || kind.extra.version !== '1' || !sameAddress(kind.extra.verifyingContract, CONTRACT)) throw new Error('Expected Gateway payment kind unavailable');
  const requirements = {
    scheme: 'exact', network: NETWORK, asset: asset.address, amount: AMOUNT,
    payTo: sellerAddress, maxTimeoutSeconds: 604900,
    extra: { name: kind.extra.name, version: kind.extra.version, verifyingContract: kind.extra.verifyingContract },
  };
  const resource = { url: endpoint, description: `Private-payer ${policy.testnet ? 'testnet' : 'mainnet'} LLM canary; up to 16 KiB input and 512 output tokens; 0.001 ${policy.testnet ? 'test ' : ''}USDC per request`, mimeType: 'application/json' };
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS payments (nonce TEXT PRIMARY KEY, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  const reserve = db.prepare("INSERT OR IGNORE INTO payments(nonce,request_id,request_hash,state) VALUES(?,?,?,'settlement_unknown')");
  const update = db.prepare('UPDATE payments SET state=?, receipt=? WHERE nonce=?');
  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '20kb', strict: true }));
  const challenge = (res, error = 'payment_required') => res.status(402).set('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ x402Version: 2, resource, accepts: [requirements] })).json({ error });
  app.get('/healthz', (_req, res) => res.json({ status: 'ok', revision, network: NETWORK, mode: policy.testnet ? 'testnet-canary' : 'mainnet-canary' }));
  app.get('/v1/models', (_req, res) => res.json({ object: 'list', data: [{ id: MODEL, object: 'model', payment: { protocol: 'x402-v2', scheme: 'GatewayWalletBatched', network: NETWORK, amount: AMOUNT, asset: ASSET, restrictedTestnet: policy.testnet, restrictedPayer: true }, limits: { requestBytes: 16384, outputTokens: 512, messages: 16 } }] }));
  app.post(PATH, async (req, res) => {
    let body;
    try { body = validateBody(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
    const header = req.get('PAYMENT-SIGNATURE');
    if (!header) return challenge(res);
    let payment, auth;
    try {
      if (header.length > 8192) throw new Error('Oversized payment');
      payment = decodePaymentSignatureHeader(header);
      auth = payment.payload?.authorization;
      if (payment.x402Version !== 2 || payment.resource?.url !== endpoint || payment.accepted?.network !== NETWORK || payment.accepted?.scheme !== 'exact' || payment.accepted?.amount !== AMOUNT || !sameAddress(payment.accepted?.payTo, sellerAddress) || !sameAddress(payment.accepted?.asset, ASSET) || !auth || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce) || !/^0x[0-9a-fA-F]{130}$/.test(payment.payload.signature)) throw new Error('Invalid payment envelope');
      if (!sameAddress(auth.from, testPayer)) return res.status(403).json({ error: 'Canary is restricted to its configured payer; no payment submitted' });
      if (!sameAddress(auth.to, sellerAddress) || auth.value !== AMOUNT) throw new Error('Payment does not match quoted recipient/amount');
    } catch { return challenge(res, 'invalid_payment'); }
    const nonce = `${NETWORK}:${testPayer.toLowerCase()}:${auth.nonce.toLowerCase()}`;
    const previous = db.prepare('SELECT request_id FROM payments WHERE nonce=?').get(nonce);
    if (previous) return res.status(409).json({ error: 'Payment already submitted; do not pay again automatically', requestId: previous.request_id });
    // Verify before a durable reservation: forged envelopes must not poison the journal.
    let verification;
    try { verification = await facilitator.verify(payment, requirements); }
    catch { return res.status(503).json({ error: 'Payment verification unavailable; no settlement submitted' }); }
    if (verification.isValid !== true) return challenge(res, verification.invalidReason || 'invalid_payment');
    // A successful verification authenticates authorization.from even if payer metadata is omitted.
    const verifiedPayer = verification.payer ?? auth.from;
    if (!sameAddress(verifiedPayer, testPayer)) return challenge(res, 'unexpected_verified_payer');
    const requestId = randomUUID();
    const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    if (!reserve.run(nonce, requestId, requestHash).changes) return res.status(409).json({ error: 'Payment already submitted; do not pay again automatically', requestId: db.prepare('SELECT request_id FROM payments WHERE nonce=?').get(nonce).request_id });
    res.set('X-Request-ID', requestId);
    let settlement;
    try { settlement = await facilitator.settle(payment, requirements); }
    catch { return res.status(503).json({ error: 'Settlement outcome unknown; retained for reconciliation, no inference executed', requestId }); }
    if (settlement.success !== true) {
      db.prepare('DELETE FROM payments WHERE nonce=?').run(nonce);
      return challenge(res, settlement.errorReason || 'payment_rejected');
    }
    settlement = { ...settlement, payer: settlement.payer ?? verifiedPayer };
    update.run('paid', JSON.stringify(settlement), nonce);
    res.set('PAYMENT-RESPONSE', encodePaymentResponseHeader(settlement));
    if (!sameAddress(settlement.payer, testPayer)) return res.status(502).json({ error: 'Unexpected settlement payer', requestId });
    try {
      const response = await fetch(upstream, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(180000) });
      if (!response.ok || !response.body) {
        update.run('upstream_error', JSON.stringify(settlement), nonce);
        await response.body?.cancel();
        return res.status(502).json({ error: 'Payment accepted but upstream failed; do not pay again automatically', upstreamStatus: response.status, requestId });
      }
      res.status(200).set('Content-Type', body.stream ? 'text/event-stream' : 'application/json');
      if (body.stream) res.set('X-Accel-Buffering', 'no');
      await pipeline(Readable.fromWeb(response.body), res);
      update.run('completed', JSON.stringify(settlement), nonce);
    } catch {
      update.run('upstream_error', JSON.stringify(settlement), nonce);
      if (!res.headersSent) res.status(502).json({ error: 'Paid request interrupted; do not pay again automatically', requestId });
      else res.destroy();
    }
  });
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, _req, res, _next) => res.status(Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : error instanceof SyntaxError ? 400 : 500).json({ error: 'Request rejected' }));
  return { app, db, requirements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(new URL(process.env.CONFIG_FILE || './deployment.json', import.meta.url)));
  if (!NETWORK_POLICIES[config.network] || config.facilitatorUrl !== NETWORK_POLICIES[config.network].facilitatorUrl || config.priceAtomic !== AMOUNT) throw new Error('Payment policy mismatch');
  const { app } = await createApp({ ...config, upstreamKey: process.env.UPSTREAM_KEY, dbPath: process.env.DB_PATH || '.state/payments.sqlite', revision: process.env.BUILD_SHA || 'development' });
  const port = NETWORK_POLICIES[config.network].port;
  const server = app.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ listening: `127.0.0.1:${port}`, network: config.network })));
  server.requestTimeout = 200000;
  server.headersTimeout = 10000;
}
