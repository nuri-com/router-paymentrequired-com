// Public, fixed-prompt checks. The durable rolling budget is shared by all visitors.
import express from 'express';
import { probeModel, publicAvailability } from './credit-health.mjs';

export function mountPublicModelTests(app, { db, models, displayModels = models, health, routeForModel, adaptiveThinking, answerable, origin }) {
  const path = '/v1/model-tests';
  const hour = 3_600_000;
  const cacheMs = 60_000;
  db.exec('CREATE TABLE IF NOT EXISTS public_model_tests (id INTEGER PRIMARY KEY, model TEXT NOT NULL, started_at INTEGER NOT NULL, result TEXT)');
  const recent = db.prepare('SELECT result FROM public_model_tests WHERE model=? AND started_at>? AND result IS NOT NULL ORDER BY id DESC LIMIT 1');
  const count = db.prepare('SELECT count(*) AS count, min(started_at) AS oldest FROM public_model_tests WHERE started_at>?');
  const insert = db.prepare('INSERT INTO public_model_tests (model,started_at) VALUES (?,?)');
  const save = db.prepare('UPDATE public_model_tests SET result=? WHERE id=?');
  const prune = db.prepare('DELETE FROM public_model_tests WHERE started_at<=?');
  const pending = new Map();
  // Display-only entries do not expand the public test allowlist.
  const known = new Set(models.data.map(model => model.id));

  app.get(path, (_req, res) => res.set('Cache-Control', 'no-store').json({ ...displayModels, data: displayModels.data.map(model => {
    const entry = health.get(model.id);
    return { ...model, availability: publicAvailability(entry) };
  }) }));
  app.post(path, express.json({ limit: '1kb', strict: true }), async (req, res) => {
    // Browsers may only initiate checks from this site. The global budget also
    // bounds non-browser callers; an Origin header is not an authentication gate.
    if ((req.get('Origin') && req.get('Origin') !== origin) || req.get('Sec-Fetch-Site') === 'cross-site') return res.status(403).json({ error: 'cross_origin_test' });
    const body = req.body;
    if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || !known.has(body.model)) return res.status(400).json({ error: 'Supply only a configured model ID' });
    const model = body.model;
    const cached = recent.get(model, Date.now() - cacheMs);
    if (cached) return res.json({ ...JSON.parse(cached.result), cached: true });
    if (pending.has(model)) return res.json({ ...await pending.get(model), cached: true });
    if (pending.size >= 2) return res.status(429).set('Retry-After', '5').json({ error: 'tests_busy', retry_after_seconds: 5 });
    let id;
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      prune.run(now - hour);
      const budget = count.get(now - hour);
      if (budget.count >= 20) {
        db.exec('ROLLBACK');
        const seconds = Math.max(1, Math.ceil((budget.oldest + hour - now) / 1000));
        return res.status(429).set('Retry-After', String(seconds)).json({ error: 'test_budget_exhausted', retry_after_seconds: seconds });
      }
      id = insert.run(model, now).lastInsertRowid;
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const previousSeq = health.get(model)?.probe_seq;
    const run = Promise.resolve().then(async () => {
      const result = await probeModel({ model, ...routeForModel(model), timeoutMs: 20_000, adaptiveThinking: adaptiveThinking.has(model.toLowerCase()), answerable, replyCheck: true });
      const content = result.payload?.choices?.[0]?.message?.content;
      const answered = result.status === 'healthy' && typeof content === 'string' && !!content.trim();
      const status = result.status === 'healthy' && !answered ? 'no_answer' : result.status;
      // A small reasoning budget may produce no text; do not call that an answer
      // or erase newer real-request health feedback with this probe's success.
      if (status !== 'no_answer' && (status !== 'healthy' || health.get(model)?.probe_seq === previousSeq)) health.record(result);
      const response = { model, status, answered, answer: answered ? content.trim().slice(0, 256) : null, checked_at: Date.now(), latency_ms: result.latency_ms, cached: false };
      save.run(JSON.stringify(response), id);
      return response;
    }).finally(() => pending.delete(model));
    pending.set(model, run);
    res.json(await run);
  });
}
