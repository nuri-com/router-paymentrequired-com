// Single-user, disposable Vast Serverless endpoint. Never part of public probes or billing.
import express from 'express';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { bearerTokenMatches, readBearerToken } from './credit-health.mjs';

export const ABL_MODEL = 'abliterated/qwen3.8-27b';
const API = 'https://console.vast.ai/api/v0';

export function vastClient(key) {
  return async (path, method = 'GET', body) => {
    const base = path === '/get_endpoint_workers/' ? 'https://run.vast.ai' : API;
    const response = await fetch(base + path, {
      method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    const data = await response.json();
    if (response.status === 404 && method === 'GET' && /^\/instances\/\d+\/\?owner=me$/.test(path) && data.error === 'no_such_instance') return { instances: null };
    if (!response.ok || data.success === false) throw new Error(`Vast ${method} ${path.split('?')[0]} failed (${response.status})`);
    return data;
  };
}

// The public Vast proxy times out cold requests after about 60 seconds. Warm
// using the SDK's routing protocol before sending any user prompt to that proxy.
async function waitForWorker(endpoint, signal) {
  if (typeof endpoint.api_key !== 'string' || !endpoint.api_key) throw new Error('Vast endpoint routing credential is missing');
  let requestIndex = 0;
  let failedPolls = 0;
  while (true) {
    signal.throwIfAborted();
    const response = await fetch('https://run.vast.ai/route/', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { Authorization: `Bearer ${endpoint.api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: endpoint.endpoint_name, api_key: endpoint.api_key, cost: 1, request_idx: requestIndex, replay_timeout: 30 }),
    });
    if (!response.ok) throw new Error(`Vast routing failed (${response.status})`);
    const assignment = await response.json();
    if (assignment.error) throw new Error('Vast refused worker routing');
    if (assignment.url) return;
    failedPolls = /error workers: [1-9]/.test(assignment.status ?? '') ? failedPolls + 1 : 0;
    if (failedPolls >= 3) throw new Error('Vast worker repeatedly failed startup; automatic retries disabled');
    requestIndex = assignment.request_idx ?? 0;
    await delay(10_000, undefined, { signal });
  }
}

export function createAbliterated({ db, config, api, now = Date.now }) {
  if (!/^[a-z0-9-]+$/.test(config.endpointName) || !config.workergroup?.template_hash || !Number.isSafeInteger(config.idleSeconds) || config.idleSeconds < 60) throw new Error('Invalid Abliterated configuration');
  const sessionSeconds = config.maxSessionSeconds ?? 2700;
  const sessionsPerDay = config.maxSessionsPerDay ?? 2;
  if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds < 60 || sessionSeconds > 3600 || !Number.isSafeInteger(sessionsPerDay) || sessionsPerDay < 1 || sessionsPerDay > 24) throw new Error('Invalid GPU session limits');
  db.exec('CREATE TABLE IF NOT EXISTS abliterated_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)');
  const stored = db.prepare('SELECT value FROM abliterated_state WHERE id=1').get();
  const state = stored ? JSON.parse(stored.value) : { enabled: false, endpointId: null, workerIds: [], lastUsed: now(), error: null, needsCleanup: true };
  // ponytail: one router process owns lifecycle state; use a distributed lease before scaling the router.
  let lifecycle = Promise.resolve();
  let busy = false;
  let ready = false;
  let stopping = false;
  const requests = new Set();
  const save = () => db.prepare('INSERT INTO abliterated_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(state));
  const serialize = operation => {
    const result = lifecycle.then(async () => { busy = true; try { return await operation(); } finally { busy = false; } });
    lifecycle = result.catch(() => {});
    return result;
  };
  const listEndpoints = async () => {
    const result = await api('/endptjobs/');
    if (!Array.isArray(result.results)) throw new Error('Invalid Vast endpoint inventory');
    return result.results.filter(row => row.endpoint_name === config.endpointName);
  };
  const fail = (error, phase) => {
    let message = String(error.message);
    for (const secret of [process.env.ABLITERATED_VAST_KEY, process.env.INTERNAL_BEARER]) {
      if (secret) message = message.replaceAll(secret, '[redacted]');
    }
    message = message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1000);
    const failure = { at: now(), phase, message, endpoint_id: state.endpointId };
    state.error = message;
    // Cleanup errors must not overwrite the request that originally failed.
    if (phase !== 'cleanup') state.lastFailure = failure;
    console.error(JSON.stringify({ event: 'abliterated_failure', ...failure }));
    save();
  };

  async function cleanup() {
    ready = false;
    state.needsCleanup = true;
    save(); // Cleanup intent survives a process crash or a provider timeout.
    const endpoints = await listEndpoints();
    const ids = [...new Set([state.endpointId, ...endpoints.map(row => row.id)].filter(id => Number.isSafeInteger(id) && id > 0))];
    for (const id of ids) {
      // A previously confirmed deletion may leave only worker verification pending.
      if (!endpoints.some(row => row.id === id)) continue;
      const inventory = await api('/get_endpoint_workers/', 'POST', { id });
      const workers = Array.isArray(inventory) ? inventory : inventory.workers;
      if (!Array.isArray(workers)) throw new Error('Could not inventory owned workers before deletion');
      state.workerIds = [...new Set([...state.workerIds, ...workers.map(worker => worker.id)])];
      save();
      const result = await api(`/endptjobs/${id}/`, 'DELETE', { client_id: 'me', endptjob_id: id });
      state.workerIds = [...new Set([...state.workerIds, ...(result.deleted_workers ?? []), ...(result.failed_workers ?? [])])];
      save();
      const remaining = await api('/get_endpoint_workers/', 'POST', { id });
      const remainingWorkers = Array.isArray(remaining) ? remaining : remaining.workers;
      if (!Array.isArray(remainingWorkers)) throw new Error('Could not verify worker removal');
      state.workerIds = [...new Set([...state.workerIds, ...remainingWorkers.map(worker => worker.id)])];
      save();
    }
    // Only worker IDs returned for this endpoint may be deleted. Never sweep the account.
    for (const id of state.workerIds) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid owned worker ID');
      const result = await api(`/instances/${id}/?owner=me`);
      if (result.instances) {
        await api(`/instances/${id}/`, 'DELETE', {});
        const check = await api(`/instances/${id}/?owner=me`);
        if (check.instances) throw new Error('Worker deletion is pending; charges may continue');
      }
    }
    if ((await listEndpoints()).length) throw new Error('Endpoint deletion is pending; charges may continue');
    state.endpointId = null;
    state.workerIds = [];
    state.sessionDeadline = null;
    state.needsCleanup = false;
    state.error = null;
    state.verifiedAt = now();
    save();
  }

  async function ensure() {
    if (!state.enabled || stopping) throw new Error('Abliterated is off. Enable it in /abliterated/ first.');
    if (state.sessionDeadline && now() >= state.sessionDeadline) throw new Error('GPU session deadline reached; owner must re-enable it.');
    if (state.needsCleanup && requests.size > 1) throw new Error('Waiting for active requests before cleanup');
    if (state.needsCleanup) await cleanup();
    let endpoints = await listEndpoints();
    if (endpoints.length > 1) throw new Error('Duplicate endpoints; disable and clean up before retrying');
    if (!endpoints.length) {
      state.sessionStarts = (state.sessionStarts ?? []).filter(at => at > now() - 86400000);
      if (state.sessionStarts.length >= sessionsPerDay) throw new Error('GPU session limit reached for the rolling 24-hour window.');
      state.sessionStarts.push(now());
      state.sessionDeadline = now() + sessionSeconds * 1000;
      state.needsCleanup = true; save(); // Reconcile by unique name if creation times out.
      const created = await api('/endptjobs/', 'POST', {
        client_id: 'me', endpoint_name: config.endpointName,
        min_load: 0, min_cold_load: 0, target_util: 0.9, cold_mult: 1,
        cold_workers: 0, max_workers: 1, inactivity_timeout: config.idleSeconds,
        max_queue_time: 900, target_queue_time: 30,
      });
      if (!Number.isSafeInteger(created.result)) throw new Error('Vast did not return an endpoint ID');
      state.endpointId = created.result; save();
      endpoints = await listEndpoints();
    }
    const endpoint = endpoints[0];
    if (!endpoint || endpoint.min_load !== 0 || endpoint.min_cold_load !== 0 || endpoint.cold_workers !== 0 || endpoint.max_workers !== 1 || endpoint.inactivity_timeout !== config.idleSeconds) throw new Error('Unsafe effective Vast scaling configuration');
    state.endpointId = endpoint.id;
    state.sessionDeadline ??= now() + sessionSeconds * 1000;
    save();
    const groups = await api('/autojobs/');
    if (!Array.isArray(groups.results)) throw new Error('Invalid Vast workergroup inventory');
    const owned = groups.results.filter(group => group.endpoint_id === endpoint.id || group.endpoint_name === config.endpointName);
    if (owned.length > 1) throw new Error('Duplicate workergroups; disable and clean up before retrying');
    if (owned.length && owned[0].template_hash !== config.workergroup.template_hash) throw new Error('Vast workergroup does not match the pinned template');
    if (!owned.length) {
      state.needsCleanup = true; save();
      await api('/autojobs/', 'POST', { ...config.workergroup, client_id: 'me', endpoint_id: endpoint.id, endpoint_name: config.endpointName });
    }
    if (!state.enabled || stopping) throw new Error('Abliterated was switched off during startup');
    state.needsCleanup = false; state.error = null; save();
    return endpoint;
  }

  function status() {
    return {
      model: ABL_MODEL, enabled: state.enabled,
      state: stopping || state.needsCleanup ? 'cleanup_pending' : state.error ? 'error' : busy ? 'starting' : state.endpointId ? (ready ? 'ready' : 'on_demand') : state.enabled ? 'armed' : 'off',
      endpoint_id: state.endpointId, active_requests: requests.size,
      idle_seconds: config.idleSeconds, last_used: state.lastUsed, last_cleanup_verified_at: state.verifiedAt ?? null,
      session_deadline: state.sessionDeadline ?? null, max_session_seconds: sessionSeconds,
      sessions_started_last_24h: (state.sessionStarts ?? []).filter(at => at > now() - 86400000).length, max_sessions_per_24h: sessionsPerDay,
      idle_remaining_seconds: state.enabled && state.endpointId && !requests.size ? Math.max(0, Math.ceil(config.idleSeconds - (now() - state.lastUsed) / 1000)) : null,
      zero_resources_verified: !state.endpointId && !state.workerIds.length && !state.needsCleanup,
      error: state.error, last_failure: state.lastFailure ?? null,
      notice: 'Off is confirmed only after endpoint and worker deletion. Loading and idle grace cost money. The router server is billed separately.',
    };
  }

  async function progress() {
    const snapshot = status();
    const result = { phase: snapshot.state, percent: null, scope: null };
    if (!snapshot.endpoint_id || snapshot.state === 'cleanup_pending') return { ...snapshot, progress: result };
    try {
      const inventory = await api('/get_endpoint_workers/', 'POST', { id: snapshot.endpoint_id });
      const workers = Array.isArray(inventory) ? inventory : inventory.workers;
      if (!Array.isArray(workers)) throw new Error('Invalid worker inventory');
      const worker = workers[0];
      const phases = { pending: 'provisioning', creating: 'provisioning', created: 'provisioning', loading: 'loading_image', model_loading: 'loading_model', ready: 'worker_ready', running: 'worker_ready', error: 'worker_error', rebooting: 'restarting', inactive: 'inactive' };
      result.phase = worker ? (phases[worker.status] ?? 'unknown') : 'waiting_for_worker';
      if (worker?.status === 'loading' && Number.isSafeInteger(worker.id)) {
        const details = await api(`/instances/${worker.id}/?owner=me`);
        const match = /download[^\n]*?\b(\d+(?:\.\d+)?)%/i.exec(details.instances?.status_msg ?? '');
        if (match && Number(match[1]) <= 100) Object.assign(result, { percent: Number(match[1]), scope: 'image_download' });
      }
      // This is provider telemetry, not proof of a model answer. The CLI/MCP probe verifies that separately.
      return { ...status(), progress: state.endpointId === snapshot.endpoint_id ? result : { phase: status().state, percent: null, scope: null } };
    } catch { return { ...status(), progress: { phase: 'telemetry_unavailable', percent: null, scope: null } }; }
  }

  function arm() {
    if (stopping) throw new Error('Cleanup is in progress');
    state.enabled = true; save();
    return status();
  }

  async function start() {
    arm();
    state.lastUsed = now(); save();
    try { await serialize(ensure); } catch (error) { state.enabled = false; state.needsCleanup = true; fail(error, 'startup'); throw error; }
    return status();
  }

  async function stop() {
    stopping = true;
    state.enabled = false; state.needsCleanup = true; save();
    for (const request of requests) request.abort();
    try { await serialize(cleanup); } catch (error) { fail(error, 'cleanup'); throw error; }
    finally { stopping = false; }
    return status();
  }

  async function tick() {
    if (busy || stopping) return;
    if (state.sessionDeadline && now() >= state.sessionDeadline) {
      await stop().catch(() => {});
      return;
    }
    if (requests.size) return;
    if (!state.enabled || state.needsCleanup || (state.endpointId && now() - state.lastUsed >= config.idleSeconds * 1000)) {
      try { await serialize(cleanup); } catch (error) { fail(error, 'cleanup'); }
    }
  }

  async function execute(input, key, consume, signal) {
    if (!state.enabled || stopping) throw Object.assign(new Error('Abliterated is off. Only the owner can enable it; requests never override manual Off.'), { status: 409 });
    if (!Array.isArray(input?.messages) || !input.messages.length || (input.stream !== undefined && typeof input.stream !== 'boolean')) throw Object.assign(new Error('messages and a boolean stream are required'), { status: 400 });
    if (requests.size >= 2) throw Object.assign(new Error('Abliterated request capacity reached'), { status: 429 });
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    requests.add(controller);
    const timeout = setTimeout(abort, 30 * 60_000);
    state.lastUsed = now(); save();
    try {
      controller.signal.throwIfAborted();
      const endpoint = await serialize(ensure);
      await waitForWorker(endpoint, controller.signal);
      controller.signal.throwIfAborted();
      const body = { chat_template_kwargs: { enable_thinking: false }, ...input, model: config.servedModel };
      delete body.parallel_tool_calls;
      const response = await fetch(`https://openai.vast.ai/${config.endpointName}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) throw new Error(`Vast inference failed (${response.status})`);
      const result = await consume(response);
      ready = true; state.error = null;
      return result;
    } catch (error) {
      state.enabled = false;
      fail(error, 'inference');
      state.needsCleanup = true;
      throw new Error(state.error);
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', abort);
      requests.delete(controller); state.lastUsed = now(); save();
      if (state.needsCleanup && !requests.size) await tick();
    }
  }
  async function generate(body, key) {
    return execute({ ...body, stream: false }, key, async response => {
      const completion = await response.json();
      if (typeof completion.choices?.[0]?.message?.content !== 'string' || !completion.choices[0].message.content.trim()) throw new Error('Model returned no text');
      return completion;
    });
  }
  async function complete(req, res, key) {
    const cancellation = new AbortController();
    const disconnected = () => { if (!res.writableEnded) cancellation.abort(); };
    res.on?.('close', disconnected);
    try {
      await execute(req.body, key, async response => {
        res.status(response.status).set('Content-Type', response.headers.get('content-type') || 'application/json');
        res.set('Cache-Control', 'no-store'); res.flushHeaders();
        await pipeline(Readable.fromWeb(response.body), res);
      }, cancellation.signal);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error.status ?? 503).json({ error: { message: error.message } });
      else if (!res.destroyed) res.destroy();
    } finally { res.off?.('close', disconnected); }
  }
  return { status, progress, arm, start, stop, tick, complete, generate };
}

export function mountAbliterated(app, { db, internalBearer }) {
  if (!process.env.ABLITERATED_CONFIG) return null;
  const key = process.env.ABLITERATED_VAST_KEY;
  if (!key || !internalBearer) throw new Error('Abliterated requires private Vast and router credentials');
  const config = JSON.parse(readFileSync(process.env.ABLITERATED_CONFIG, 'utf8'));
  const controller = createAbliterated({ db, config, api: vastClient(key) });
  const auth = (req, res, next) => bearerTokenMatches(readBearerToken(req), internalBearer) ? next() : res.status(401).json({ error: 'Unauthorized' });
  app.get('/internal/abliterated', auth, async (req, res) => res.json(req.query.progress === '1' ? await controller.progress() : controller.status()));
  app.post('/internal/abliterated/:action', auth, async (req, res) => {
    if (!['start', 'stop'].includes(req.params.action)) return res.status(404).json({ error: 'Unknown action' });
    try { res.json(await controller[req.params.action]()); }
    catch (error) { res.status(503).json({ ...controller.status(), error: controller.status().error ?? error.message }); }
  });
  const timer = setInterval(() => controller.tick(), 30_000); timer.unref();
  controller.tick();
  return { ...controller, complete: (req, res) => controller.complete(req, res, key), generate: body => controller.generate(body, key), catalog: { id: ABL_MODEL, object: 'model', context_length: config.contextLength, owner_only: true, on_demand: true } };
}
