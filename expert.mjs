// One question, one bounded expert answer. Route choices survive retries/restarts.
import { createHash, randomUUID } from 'node:crypto';
import { decodePaymentSignatureHeader } from '@x402/core/http';

const hash = value => createHash('sha256').update(value).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (status, error) => ({ status, headers: {}, body: { error } });
const requestBody = (question, model) => ({ model, messages: [{ role: 'user', content: question }], stream: false, max_tokens: 2048 });

export function createExpert({ db, modelIds, health, executePaid, executeFree, mcpEndpoint, endpoint, background = false, maxRequestsPerDay = 16 }) {
  if (background && (!Number.isSafeInteger(maxRequestsPerDay) || maxRequestsPerDay < 1 || maxRequestsPerDay > 100)) throw new Error('Invalid background request limit');
  const modelScope = modelIds.map(() => '?').join(',') || 'NULL';
  const keyPrefix = background ? 'gpu.' : '';
  db.exec(`CREATE TABLE IF NOT EXISTS expert_requests (
    key_hash TEXT PRIMARY KEY, request_id TEXT NOT NULL, question_hash TEXT NOT NULL,
    model TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, response TEXT,
    created_at INTEGER NOT NULL
  )`);
  const byKey = db.prepare('SELECT * FROM expert_requests WHERE key_hash=?');
  const insert = db.prepare('INSERT INTO expert_requests(key_hash,request_id,question_hash,model,mode,state,created_at) VALUES(?,?,?,?,?,?,?)');
  const invoiceByKey = db.prepare('SELECT model FROM postpriced_invoices WHERE key_hash=? LIMIT 1');
  const invoiceByToken = db.prepare('SELECT key_hash FROM postpriced_invoices WHERE token_hash=?');
  const updateModel = db.prepare('UPDATE expert_requests SET model=? WHERE key_hash=?');
  const updateState = db.prepare('UPDATE expert_requests SET state=?,response=? WHERE key_hash=?');
  // ponytail: this service has one process; use durable leases before adding workers.
  const pending = new Map();
  let freeRunning = 0;

  return async function askExpert({ question, requestId, paymentHeader, tokenAccess = false, resourceUrl = mcpEndpoint }) {
    if (typeof question !== 'string' || !question.trim() || question.length > 32768) return fail(400, 'Supply a question of 1–32768 characters; include relevant context, never credentials.');
    if (background && Buffer.byteLength(question) > 16384) return fail(400, 'GPU questions are limited to 16 KiB.');
    if (requestId !== undefined && (typeof requestId !== 'string' || !UUID.test(requestId))) return fail(400, 'request_id must be a private UUIDv4');
    if (tokenAccess && paymentHeader) return fail(400, 'Choose token access or x402, not both. No payment submitted.');
    const isNewRequest = requestId === undefined && !paymentHeader;
    const mode = tokenAccess ? 'token' : 'x402';
    const questionHash = hash(question);
    let row;
    if (paymentHeader) {
      try {
        if (typeof paymentHeader !== 'string' || paymentHeader.length > 8192) throw new Error();
        const payment = decodePaymentSignatureHeader(paymentHeader);
        const url = new URL(payment.resource.url);
        if (![endpoint, mcpEndpoint].some(base => url.href.startsWith(base + '?')) || url.searchParams.size !== 1 || !/^[a-f0-9]{48}$/.test(url.searchParams.get('invoice') ?? '')) throw new Error();
        const invoice = invoiceByToken.get(hash(url.searchParams.get('invoice')));
        row = invoice?.key_hash ? byKey.get(invoice.key_hash) : null;
        if (!row || (requestId && hash(keyPrefix + requestId) !== row.key_hash)) throw new Error();
        requestId = row.request_id;
      } catch { return fail(400, 'Unknown expert invoice; retain the original request and payment.'); }
    }
    requestId ??= randomUUID();
    const idempotencyKey = keyPrefix + requestId;
    const keyHash = hash(idempotencyKey);
    row ??= byKey.get(keyHash);
    if (row && row.key_hash !== keyHash) return fail(409, 'This request_id belongs to another service.');
    if (row && (row.question_hash !== questionHash || row.mode !== mode)) return fail(409, 'This request_id belongs to a different question or access mode. Do not pay again.');
    if (!row) {
      if (background && !isNewRequest) return fail(404, 'Unknown GPU request_id; omit it only for a new request.');
      if (background && pending.size >= 2) return fail(429, 'GPU request capacity reached. No new request was created.');
      if (background && db.prepare(`SELECT count(*) AS n FROM expert_requests WHERE model IN (${modelScope}) AND created_at>?`).get(...modelIds, Date.now() - 86400000).n >= maxRequestsPerDay) return fail(429, 'GPU request limit reached for the rolling 24-hour window.');
      if (mode === 'x402') {
        // Failed preparations leave no billable state. Bound crash-orphaned route
        // reservations too, so unsigned requests cannot grow this table forever.
        db.prepare(`DELETE FROM expert_requests WHERE mode='x402' AND model IN (${modelScope}) AND created_at<? AND key_hash NOT IN (SELECT key_hash FROM postpriced_invoices WHERE key_hash IS NOT NULL)`).run(...modelIds, Date.now() - (background ? 86400000 : 3_600_000));
        const unused = db.prepare(`SELECT count(*) AS n FROM expert_requests WHERE mode='x402' AND model IN (${modelScope}) AND state IN ('ready','running') AND key_hash NOT IN (SELECT key_hash FROM postpriced_invoices WHERE key_hash IS NOT NULL)`).get(...modelIds).n;
        if (unused >= 8) return fail(429, 'Expert preparation capacity reached. Retry later without a new payment.');
      }
      const selected = health.servable(modelIds)[0];
      if (!selected) return fail(503, background ? 'GPU is Off. Only the owner can enable automatic startup; no payment submitted.' : 'No expert has fresh availability evidence. Check the live model table and retry later. No payment submitted.');
      insert.run(keyHash, requestId, questionHash, selected, mode, 'ready', Date.now());
      row = byKey.get(keyHash);
    }
    const queued = () => ({ status: 202, headers: { 'X-Expert-Request-ID': requestId }, body: { state: 'running', request_id: requestId, model: row.model, retry_after_seconds: 15, payment_mode: mode } });
    if (pending.has(keyHash)) return background ? queued() : fail(409, 'This expert request is running. Retry with the same request_id, without a new payment.');
    if (background && row.state === 'failed' && row.response) return JSON.parse(row.response);
    if (background && row.state === 'quoted' && !invoiceByKey.get(keyHash)) return fail(409, 'GPU invoice expired. This request will not generate another answer.');
    if (background && row.state === 'running' && !invoiceByKey.get(keyHash)) return fail(503, 'GPU request was interrupted. No automatic retry; ask the owner to inspect it.');
    if (mode === 'token' && row.response) {
      const result = JSON.parse(row.response);
      result.body.replayed = true;
      return result;
    }
    if (mode === 'token' && row.state === 'running') return fail(503, 'Previous expert request was interrupted. No customer payment was made; do not automatically repeat provider work.');
    if (mode === 'token' && freeRunning >= 2) return fail(429, 'Expert capacity reached. Retry the same request_id later.');
    const deferred = background && !paymentHeader && !invoiceByKey.get(keyHash);
    if (deferred && pending.size >= 2) return fail(429, 'GPU request capacity reached. Retry the same request_id later.');
    pending.set(keyHash, true);
    if (mode === 'token') freeRunning++;
    const work = (async () => {
    try {
      if (mode === 'token' || deferred) updateState.run('running', null, keyHash);
      let model = row.model;
      let result = mode === 'token'
        ? await executeFree(requestBody(question, model))
        : await executePaid({ body: requestBody(question, model), paymentHeader, resourceUrl, idempotencyKey, allowGeneration: !background || deferred });
      // Fall back only before an invoice/payment exists. Never change the model
      // for an issued invoice, paid retry, or ambiguous settlement.
      if (!paymentHeader && result.status === 502 && !invoiceByKey.get(keyHash)) {
        const fallback = health.servable(modelIds).find(id => id !== model);
        if (fallback) {
          model = fallback;
          updateModel.run(model, keyHash);
          result = mode === 'token'
            ? await executeFree(requestBody(question, model))
            : await executePaid({ body: requestBody(question, model), resourceUrl, idempotencyKey });
        }
      }
      if (result.status === 200) {
        const completion = typeof result.body === 'string' ? JSON.parse(result.body) : result.body;
        const answer = completion?.choices?.[0]?.message?.content;
        if (typeof answer !== 'string' || !answer.trim()) {
          const invalid = fail(502, 'No usable expert answer. Retain the request_id; do not pay again.');
          if (background) updateState.run('failed', JSON.stringify(invalid), keyHash);
          return invalid;
        }
        result = { ...result, body: { answer, model, payment_mode: mode, charged_usdc: mode === 'token' ? '0' : result.headers?.['X-Charged-USDC'], request_id: requestId, replayed: completion.x402?.replayed ?? false } };
        if (mode === 'token') updateState.run('completed', JSON.stringify(result), keyHash);
      } else if (background && !paymentHeader && !invoiceByKey.get(keyHash)) {
        updateState.run('failed', JSON.stringify(result), keyHash);
      } else if (background && result.status === 402) {
        updateState.run('quoted', null, keyHash);
      } else if (mode === 'token') {
        updateState.run('failed', null, keyHash);
      } else if (!paymentHeader && !invoiceByKey.get(keyHash)) {
        db.prepare('DELETE FROM expert_requests WHERE key_hash=?').run(keyHash);
      }
      return { ...result, headers: { ...result.headers, 'X-Expert-Request-ID': requestId } };
    } catch (error) {
      if (!background) throw error;
      const result = fail(503, 'GPU request failed; retain request_id and inspect gpu_status. No automatic retry.');
      updateState.run('failed', JSON.stringify(result), keyHash);
      return result;
    } finally {
      pending.delete(keyHash);
      if (mode === 'token') freeRunning--;
    }
    })();
    if (deferred) { void work.catch(() => {}); return queued(); }
    return work;
  };
}
