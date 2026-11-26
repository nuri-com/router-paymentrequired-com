// Pure-402 durable recurring jobs (`/v1/jobs`) billed per run from `prepaid_accounts`.
//
// Auth reuses the caller's existing prepaid credit (`Bearer <48-hex credit_key>` or
// `L402 <token>:<preimage>` / `Payment ...`), with optional EOA / Safe `isOwner` /
// ERC-1271 `owner_address` signature support for listing, inspecting runs, deleting,
// and rebinding a job to a fresh `$1` credit when paused for insufficient balance.
import { createHash, randomUUID } from 'node:crypto';
import { createPublicClient, getAddress, http, isAddress, parseAbi, recoverMessageAddress } from 'viem';
import { base } from 'viem/chains';
import { formatAtomic, readUsage } from './metering.mjs';
import { billUsageForModel, ratesForModel, usdcToAtomic } from './tariff.mjs';

const SAFE_IS_OWNER_ABI = parseAbi([
  'function isOwner(address owner) view returns (bool)',
  'function getThreshold() view returns (uint256)',
]);
const HEX_SIG = /^0x[0-9a-fA-F]{130,}$/;
const OWNER_SKEW_MS = 300_000;
const LEASE_MS = 180_000;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function parseCronField(token, min, max, { wrapSeven = false } = {}) {
  const allowed = new Set();
  for (const part of String(token).split(',')) {
    const [rangeRaw, stepRaw] = part.split('/');
    if (!part || stepRaw === '' || part.split('/').length > 2) throw new Error(`Invalid cron field: ${token}`);
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step: ${token}`);
    let start = min, end = max;
    if (rangeRaw !== '*') {
      const bounds = rangeRaw.split('-');
      if (bounds.length > 2 || bounds.some(b => !/^\d+$/.test(b))) throw new Error(`Invalid cron range: ${token}`);
      start = Number(bounds[0]);
      end = bounds.length === 2 ? Number(bounds[1]) : start;
      if (start < min || end > max || start > end) throw new Error(`Cron value out of range ${min}-${max}: ${token}`);
    }
    for (let v = start; v <= end; v += step) allowed.add(wrapSeven && v === 7 ? 0 : v);
  }
  return allowed;
}

/** Parses and validates a standard 5-field UTC cron expression (`min hour dom month dow`). */
export function parseCron(expr) {
  if (typeof expr !== 'string') throw new Error('schedule_cron string required');
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('schedule_cron must have 5 fields (min hour dom month dow)');
  return {
    minute: parseCronField(fields[0], 0, 59),
    hour: parseCronField(fields[1], 0, 23),
    dom: parseCronField(fields[2], 1, 31),
    month: parseCronField(fields[3], 1, 12),
    dow: parseCronField(fields[4], 0, 7, { wrapSeven: true }),
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  };
}

/** Computes the next UTC epoch ms strictly after `afterMs` matching `expr`. */
export function nextCronTime(expr, afterMs = Date.now()) {
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  const cursor = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    const domMatch = parsed.dom.has(cursor.getUTCDate());
    const dowMatch = parsed.dow.has(cursor.getUTCDay());
    const dayOk = (parsed.domWildcard || parsed.dowWildcard) ? (domMatch && dowMatch) : (domMatch || dowMatch);
    if (dayOk && parsed.month.has(cursor.getUTCMonth() + 1) && parsed.hour.has(cursor.getUTCHours()) && parsed.minute.has(cursor.getUTCMinutes())) {
      return cursor.getTime();
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  throw new Error('schedule_cron has no occurrence within 1 year');
}

function createDefaultVerifier(publicClient) {
  const client = publicClient ?? createPublicClient({
    chain: base,
    transport: http(process.env.BASE_RPC_URL || 'https://mainnet.base.org'),
  });
  return async ({ address, message, signature }) => {
    try {
      if (await client.verifyMessage({ address, message, signature })) return true;
    } catch { /* fall through to Safe 1-of-N owner check */ }
    try {
      const signer = await recoverMessageAddress({ message, signature });
      const code = await client.getCode({ address });
      if (!code || code === '0x') return false;
      const [isOwner, threshold] = await Promise.all([
        client.readContract({ address, abi: SAFE_IS_OWNER_ABI, functionName: 'isOwner', args: [signer] }),
        client.readContract({ address, abi: SAFE_IS_OWNER_ABI, functionName: 'getThreshold' }),
      ]);
      return Boolean(isOwner) && threshold === 1n;
    } catch {
      return false;
    }
  };
}

function serializeJob(row) {
  let payload;
  try { payload = JSON.parse(row.payload); } catch { payload = {}; }
  return {
    id: row.id,
    account_id: row.account_id,
    owner_address: row.owner_address ?? null,
    name: row.name ?? null,
    kind: row.kind,
    schedule_cron: row.schedule_cron,
    model: payload.model ?? null,
    max_cost_usdc: row.max_cost_atomic ? formatAtomic(row.max_cost_atomic) : null,
    state: row.state,
    pause_reason: row.pause_reason ?? null,
    next_run_at: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
    last_run_at: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
    failure_streak: row.failure_streak,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeRun(row) {
  let usage = null;
  if (row.usage) { try { usage = JSON.parse(row.usage); } catch {} }
  return {
    id: row.id,
    job_id: row.job_id,
    scheduled_for: new Date(row.scheduled_for).toISOString(),
    started_at: new Date(row.started_at).toISOString(),
    finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    state: row.state,
    model: row.model ?? null,
    usage,
    charged_usdc: formatAtomic(row.charged_atomic ?? '0'),
    balance_usdc: row.balance_atomic != null ? formatAtomic(row.balance_atomic) : null,
    output: row.output ?? null,
    error: row.error ?? null,
  };
}

/**
 * Mounts pure-402 recurring `/v1/jobs` routes and durable scheduler backed by `prepaid_accounts`.
 */
export function mountJobs({
  app,
  db,
  prepaid,
  modelIds,
  isBlockedModel = () => false,
  routeForModel,
  shapeBody = body => body,
  maxOutputFor = () => 65536,
  noteUpstream,
  health,
  publicClient,
  verifyOwnerSignature,
  fetchImpl = globalThis.fetch,
  tickIntervalMs = 0,
}) {
  if (!db || !prepaid || !Array.isArray(modelIds) || typeof routeForModel !== 'function') {
    throw new Error('mountJobs requires db, prepaid, modelIds, and routeForModel');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      owner_cred_hash TEXT NOT NULL,
      owner_address TEXT,
      name TEXT,
      kind TEXT NOT NULL DEFAULT 'chat',
      schedule_cron TEXT NOT NULL,
      payload TEXT NOT NULL,
      max_cost_atomic TEXT,
      state TEXT NOT NULL DEFAULT 'active',
      pause_reason TEXT,
      next_run_at INTEGER NOT NULL,
      last_run_at INTEGER,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      failure_streak INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state, next_run_at);
    CREATE INDEX IF NOT EXISTS jobs_account ON jobs(account_id, state);
    CREATE INDEX IF NOT EXISTS jobs_owner_addr ON jobs(owner_address) WHERE owner_address IS NOT NULL;

    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      scheduled_for INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      state TEXT NOT NULL,
      model TEXT,
      usage TEXT,
      charged_atomic TEXT NOT NULL DEFAULT '0',
      balance_atomic TEXT,
      output TEXT,
      error TEXT,
      UNIQUE(job_id, scheduled_for)
    );
    CREATE INDEX IF NOT EXISTS job_runs_job ON job_runs(job_id, started_at DESC);
  `);

  const verifySig = verifyOwnerSignature ?? createDefaultVerifier(publicClient);
  const instanceId = `sched-${randomUUID()}`;
  const getJobStmt = db.prepare("SELECT * FROM jobs WHERE id=? AND state != 'deleted'");
  const getAccountStmt = db.prepare('SELECT * FROM prepaid_accounts WHERE id=?');

  async function resolveOwnerAddressHeader(req, bodyText = '') {
    const rawAddr = req.get('X-Owner-Address');
    const rawTs = req.get('X-Owner-Timestamp');
    const sig = req.get('X-Owner-Signature');
    if (!rawAddr && !rawTs && !sig) return null;
    if (!rawAddr || !rawTs || !sig || !isAddress(rawAddr) || !HEX_SIG.test(sig)) {
      throw Object.assign(new Error('Invalid X-Owner-Address, X-Owner-Timestamp, or X-Owner-Signature header'), { status: 401 });
    }
    const ts = Number(rawTs);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > OWNER_SKEW_MS) {
      throw Object.assign(new Error('X-Owner-Timestamp expired or invalid'), { status: 401 });
    }
    const address = getAddress(rawAddr);
    const message = `router.paymentrequired.com/v1/jobs:${req.method}:${req.path}:${rawTs}:${sha256(bodyText)}`;
    const ok = await verifySig({ address, message, signature: sig });
    if (!ok) throw Object.assign(new Error('Owner signature verification failed'), { status: 403 });
    return address;
  }

  async function authenticateCaller(req, bodyText = '') {
    const cred = prepaid.auth(req);
    const account = cred ? prepaid.accountFor(cred) : null;
    if (account) return { account, ownerAddress: null, cred };
    const ownerAddress = await resolveOwnerAddressHeader(req, bodyText);
    if (ownerAddress) return { account: null, ownerAddress, cred: null };
    return null;
  }

  const ownsJob = (job, caller) => Boolean(
    job && caller && (
      (caller.account && job.account_id === caller.account.id) ||
      (caller.ownerAddress && job.owner_address && job.owner_address.toLowerCase() === caller.ownerAddress.toLowerCase())
    )
  );

  function createJob({ account, credHash, body, now = Date.now() }) {
    if (!account) return { status: 401, body: { error: 'Valid prepaid credit credential required to create a recurring job' } };
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'JSON object required' } };
    const cron = typeof body.schedule_cron === 'string' ? body.schedule_cron.trim() : '';
    try { parseCron(cron); } catch (err) { return { status: 400, body: { error: err.message } }; }
    const payload = body.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 400, body: { error: 'payload object required' } };
    const rawModel = String(payload.model ?? '').toLowerCase();
    const model = modelIds.find(id => id.toLowerCase() === rawModel);
    if (!model || isBlockedModel(model)) return { status: 400, body: { error: 'Supply a valid concrete non-blockrun model in payload.model' } };
    if (!Array.isArray(payload.messages) || payload.messages.length < 1) return { status: 400, body: { error: 'Supply at least one message in payload.messages' } };

    let ownerAddress = null;
    if (body.owner_address !== undefined && body.owner_address !== null) {
      if (!isAddress(body.owner_address)) return { status: 400, body: { error: 'Invalid owner_address' } };
      ownerAddress = getAddress(body.owner_address);
    }

    let maxCostAtomic = null;
    if (body.max_cost_usdc !== undefined && body.max_cost_usdc !== null) {
      try {
        const atomic = usdcToAtomic(String(body.max_cost_usdc));
        if (atomic <= 0n) return { status: 400, body: { error: 'max_cost_usdc must be positive' } };
        maxCostAtomic = atomic.toString();
      } catch {
        return { status: 400, body: { error: 'Invalid max_cost_usdc' } };
      }
    }

    const rates = ratesForModel(model);
    if (BigInt(account.balance_atomic) <= rates.feeAtomic) {
      return { status: 402, body: { error: 'insufficient_credit', balance_usdc: formatAtomic(account.balance_atomic) } };
    }

    const id = `job-${randomUUID()}`;
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : null;
    const nextRunAt = nextCronTime(cron, now);
    const cleanPayload = { ...payload, model, stream: false };
    db.prepare(`
      INSERT INTO jobs(id, account_id, owner_cred_hash, owner_address, name, kind, schedule_cron, payload, max_cost_atomic, state, next_run_at)
      VALUES(?,?,?,?,?,'chat',?,?,?,'active',?)
    `).run(id, account.id, credHash, ownerAddress, name, cron, JSON.stringify(cleanPayload), maxCostAtomic, nextRunAt);

    return { status: 201, body: serializeJob(getJobStmt.get(id)) };
  }

  function listJobs(caller) {
    if (!caller) return { status: 401, body: { error: 'Valid prepaid credit or owner signature required' } };
    const rows = caller.account
      ? db.prepare("SELECT * FROM jobs WHERE account_id=? AND state != 'deleted' ORDER BY created_at DESC").all(caller.account.id)
      : db.prepare("SELECT * FROM jobs WHERE lower(owner_address)=lower(?) AND state != 'deleted' ORDER BY created_at DESC").all(caller.ownerAddress);
    return { status: 200, body: { object: 'list', data: rows.map(serializeJob) } };
  }

  function getJobRuns(jobId, caller) {
    if (!caller) return { status: 401, body: { error: 'Valid prepaid credit or owner signature required' } };
    const job = getJobStmt.get(jobId);
    if (!ownsJob(job, caller)) return { status: 404, body: { error: 'Job not found' } };
    const runs = db.prepare('SELECT * FROM job_runs WHERE job_id=? ORDER BY started_at DESC LIMIT 50').all(job.id);
    return { status: 200, body: { object: 'list', job: serializeJob(job), data: runs.map(serializeRun) } };
  }

  function rebindJob(jobId, caller, newCreditHeader, now = Date.now()) {
    if (!caller) return { status: 401, body: { error: 'Valid prepaid credit or owner signature required' } };
    const job = getJobStmt.get(jobId);
    if (!ownsJob(job, caller)) return { status: 404, body: { error: 'Job not found' } };
    const newCred = prepaid.authHeader?.(newCreditHeader);
    const newAccount = newCred ? prepaid.accountFor(newCred) : null;
    if (!newAccount) return { status: 401, body: { error: 'Valid new prepaid credit credential required to rebind' } };

    const payload = JSON.parse(job.payload);
    const rates = ratesForModel(payload.model);
    if (BigInt(newAccount.balance_atomic) <= rates.feeAtomic) {
      return { status: 402, body: { error: 'insufficient_credit', balance_usdc: formatAtomic(newAccount.balance_atomic) } };
    }
    const nextRunAt = job.next_run_at > now ? job.next_run_at : nextCronTime(job.schedule_cron, now);
    db.prepare(`
      UPDATE jobs SET account_id=?, owner_cred_hash=?, state='active', pause_reason=NULL, next_run_at=?, failure_streak=0, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND state != 'deleted'
    `).run(newAccount.id, newCred.hash, nextRunAt, job.id);
    return { status: 200, body: serializeJob(getJobStmt.get(job.id)) };
  }

  function deleteJob(jobId, caller) {
    if (!caller) return { status: 401, body: { error: 'Valid prepaid credit or owner signature required' } };
    const job = getJobStmt.get(jobId);
    if (!ownsJob(job, caller)) return { status: 404, body: { error: 'Job not found' } };
    db.prepare("UPDATE jobs SET state='deleted', lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(job.id);
    return { status: 200, body: { deleted: true, id: job.id } };
  }

  async function executeSingleJob(job, runId, scheduledFor, now) {
    const payload = JSON.parse(job.payload);
    const model = payload.model;
    const rates = ratesForModel(model);
    const estimatedInput = BigInt(Buffer.byteLength(JSON.stringify(payload.messages)) + 256);

    let effectiveMax = null;
    let skipReason = null;
    let pauseReason = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const account = getAccountStmt.get(job.account_id);
      if (!account) {
        pauseReason = 'account_missing';
      } else if (account.state !== 'ready') {
        skipReason = 'skipped_busy';
      } else {
        let budget = BigInt(account.balance_atomic);
        if (job.max_cost_atomic && BigInt(job.max_cost_atomic) < budget) budget = BigInt(job.max_cost_atomic);
        const available = budget - rates.feeAtomic - estimatedInput * rates.inputAtomicPerMillion / 1_000_000n;
        if (BigInt(account.balance_atomic) <= rates.feeAtomic || available <= 0n) {
          pauseReason = 'insufficient_credit';
        } else {
          const maxOut = available * 1_000_000n / rates.outputAtomicPerMillion;
          const modelCap = BigInt(maxOutputFor(model) ?? 65536);
          const cap = maxOut < modelCap ? maxOut : modelCap;
          const requested = Number.isInteger(payload.max_tokens) && payload.max_tokens > 0 ? BigInt(payload.max_tokens) : cap;
          const chosen = requested < cap ? requested : cap;
          if (chosen < 1n) {
            pauseReason = 'insufficient_credit';
          } else if (!db.prepare("UPDATE prepaid_accounts SET state='streaming' WHERE id=? AND state='ready'").run(account.id).changes) {
            skipReason = 'skipped_busy';
          } else {
            effectiveMax = Number(chosen);
            db.prepare("INSERT INTO prepaid_usage(request_id,account_id,model,state) VALUES(?,?,?,'streaming')").run(runId, account.id, model);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (skipReason) {
      const nextAt = nextCronTime(job.schedule_cron, now);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE job_runs SET state=?, finished_at=? WHERE id=?').run(skipReason, Date.now(), runId);
        db.prepare("UPDATE jobs SET next_run_at=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='active'").run(nextAt, job.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { id: job.id, state: skipReason };
    }

    if (pauseReason) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE job_runs SET state='insufficient_credit', finished_at=?, error=? WHERE id=?").run(Date.now(), pauseReason, runId);
        db.prepare("UPDATE jobs SET state='paused_insufficient_credit', pause_reason=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='active'").run(pauseReason, job.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { id: job.id, state: 'paused_insufficient_credit' };
    }

    if (health?.servable && health.servable([model]).length === 0) {
      const nextAt = nextCronTime(job.schedule_cron, now);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE prepaid_accounts SET state='ready' WHERE id=?").run(job.account_id);
        db.prepare("UPDATE prepaid_usage SET state='upstream_unavailable' WHERE request_id=?").run(runId);
        db.prepare("UPDATE job_runs SET state='failed', finished_at=?, error='model_unavailable' WHERE id=?").run(Date.now(), runId);
        db.prepare("UPDATE jobs SET next_run_at=?, last_run_at=?, failure_streak=failure_streak+1, lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='active'").run(nextAt, Date.now(), job.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { id: job.id, state: 'failed' };
    }

    const route = routeForModel(model);
    const upstreamModel = route.model ?? model;
    const reqPayload = shapeBody({ ...payload, model: upstreamModel, stream: false, max_tokens: effectiveMax });

    let usage = null, output = null, runErr = null, runState = 'failed';
    try {
      const upstream = await fetchImpl(route.upstreamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.upstreamKey}` },
        body: JSON.stringify(reqPayload),
        redirect: 'error',
        signal: AbortSignal.timeout(120_000),
      });
      const text = await upstream.text();
      noteUpstream?.(upstreamModel, upstream.status, text);
      if (!upstream.ok) {
        runErr = `upstream_http_${upstream.status}`;
      } else {
        const parsed = JSON.parse(text);
        if (parsed?.usage) usage = readUsage(parsed);
        const msg = parsed?.choices?.[0]?.message;
        output = typeof msg?.content === 'string' && msg.content.length ? msg.content : (msg?.reasoning_content || null);
        runState = usage ? 'completed' : 'incomplete';
      }
    } catch (err) {
      noteUpstream?.(upstreamModel, 502, '');
      runErr = err?.message?.slice(0, 200) || 'upstream_error';
    }

    let charged = usage ? billUsageForModel(model, usage) : 0n;
    const nextAt = nextCronTime(job.schedule_cron, now);
    const finishedAt = Date.now();

    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getAccountStmt.get(job.account_id);
      let remainder = BigInt(current.balance_atomic) - charged;
      let usageState = runState === 'completed' ? 'completed' : 'upstream_error';
      if (remainder < 0n) { charged += remainder; remainder = 0n; usageState = 'usage_exceeded_credit'; }
      db.prepare("UPDATE prepaid_accounts SET balance_atomic=?, state='ready' WHERE id=?").run(remainder.toString(), job.account_id);
      db.prepare('UPDATE prepaid_usage SET model=?, usage=?, atomic=?, balance_atomic=?, state=? WHERE request_id=?')
        .run(model, usage ? JSON.stringify(usage) : null, charged.toString(), remainder.toString(), usageState, runId);
      db.prepare('UPDATE job_runs SET finished_at=?, state=?, model=?, usage=?, charged_atomic=?, balance_atomic=?, output=?, error=? WHERE id=?')
        .run(finishedAt, runState, model, usage ? JSON.stringify(usage) : null, charged.toString(), remainder.toString(), output, runErr, runId);

      const lowBalance = remainder <= rates.feeAtomic;
      db.prepare(`
        UPDATE jobs SET state=CASE WHEN state='active' AND ? THEN 'paused_insufficient_credit' ELSE state END,
          pause_reason=CASE WHEN state='active' AND ? THEN 'insufficient_credit' ELSE pause_reason END,
          next_run_at=?, last_run_at=?, failure_streak=CASE WHEN ?='completed' THEN 0 ELSE failure_streak+1 END,
          lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND state != 'deleted'
      `).run(lowBalance ? 1 : 0, lowBalance ? 1 : 0, nextAt, finishedAt, runState, job.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }

    return { id: job.id, state: runState, charged_atomic: charged.toString() };
  }

  let running = false;
  async function runDueJobs({ now = Date.now(), limit = 10 } = {}) {
    if (running) return [];
    running = true;
    const results = [];
    try {
      const claimed = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE jobs SET lease_owner=NULL, lease_expires_at=NULL WHERE state='active' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?").run(now);
        const due = db.prepare("SELECT * FROM jobs WHERE state='active' AND next_run_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at < ?) ORDER BY next_run_at ASC LIMIT ?")
          .all(now, now, limit);
        for (const job of due) {
          const leaseRes = db.prepare("UPDATE jobs SET lease_owner=?, lease_expires_at=? WHERE id=? AND state='active' AND (lease_expires_at IS NULL OR lease_expires_at < ?)")
            .run(instanceId, now + LEASE_MS, job.id, now);
          if (!leaseRes.changes) continue;
          const runId = `run-${randomUUID()}`;
          const insertRun = db.prepare("INSERT OR IGNORE INTO job_runs(id, job_id, account_id, scheduled_for, started_at, state, model) VALUES(?,?,?,?,?,'running',?)")
            .run(runId, job.id, job.account_id, job.next_run_at, now, JSON.parse(job.payload).model);
          if (!insertRun.changes) {
            const nextAt = nextCronTime(job.schedule_cron, Math.max(now, job.next_run_at));
            db.prepare('UPDATE jobs SET next_run_at=?, lease_owner=NULL, lease_expires_at=NULL WHERE id=?').run(nextAt, job.id);
            continue;
          }
          claimed.push({ job, runId, scheduledFor: job.next_run_at });
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }

      for (const item of claimed) {
        results.push(await executeSingleJob(item.job, item.runId, item.scheduledFor, now));
      }
    } finally {
      running = false;
    }
    return results;
  }

  if (app) {
    const authWrap = fn => async (req, res) => {
      try {
        const rawBody = req.body && typeof req.body === 'object' ? JSON.stringify(req.body) : '';
        const caller = await authenticateCaller(req, rawBody);
        const out = await fn(req, caller);
        return res.status(out.status).json(out.body);
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
      }
    };
    app.post('/v1/jobs', authWrap((req, caller) => createJob({ account: caller?.account, credHash: caller?.cred?.hash, body: req.body })));
    app.get('/v1/jobs', authWrap((_req, caller) => listJobs(caller)));
    app.get('/v1/jobs/:id/runs', authWrap((req, caller) => getJobRuns(req.params.id, caller)));
    app.post('/v1/jobs/:id/rebind', authWrap((req, caller) => {
      const credHeader = req.get('X-Credit-Authorization') || req.body?.credit_authorization;
      return rebindJob(req.params.id, caller, credHeader);
    }));
    app.delete('/v1/jobs/:id', authWrap((req, caller) => deleteJob(req.params.id, caller)));
  }

  let timer = null;
  if (Number.isFinite(tickIntervalMs) && tickIntervalMs > 0) {
    timer = setInterval(() => { runDueJobs().catch(() => {}); }, tickIntervalMs);
    timer.unref?.();
  }
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };

  return { createJob, listJobs, getJobRuns, rebindJob, deleteJob, runDueJobs, stop };
}
