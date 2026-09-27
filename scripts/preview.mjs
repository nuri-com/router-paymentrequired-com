// Local design preview. Discovery fixtures only; no inference or payment endpoints.
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tariffForModel } from '../tariff.mjs';
const config = JSON.parse(readFileSync(new URL('../deployment-direct.json', import.meta.url), 'utf8'));
const observedAt = Date.now();
const statuses = ['healthy', 'quota_subscription', 'quota_cooldown', 'payment_required', 'upstream_error', 'never_probed'];
const models = [
  ...config.modelIds.map(id => ({ id, payment: { scheme: 'exact', network: config.network, pricing: tariffForModel(id), billing: 'actual_tokens_exact_after_answer' } })),
  ...config.openrouterFreeModelIds.map(id => ({ id, free: true })),
];
const app = express();
app.get('/healthz', (_req, res) => res.json({ status: 'ok', revision: 'local-preview-fixture', mode: 'exact-after-answer', network: config.network }));
app.get(['/v1/models', '/v1/model-tests'], (_req, res) => res.set('Cache-Control', 'no-store').json({ object: 'list', data: models.map((model, index) => ({
  ...model, object: 'model',
  availability: {
    status: statuses[index % statuses.length], checked_at: index % 6 === 5 ? null : observedAt,
    stale: index % 6 === 5 || Date.now() - observedAt > 300000,
    resets_at_ms: index % 6 === 1 ? observedAt + 3600000 : index % 6 === 2 ? observedAt - 60000 : null,
  },
})) }));
app.post('/v1/model-tests', express.json(), (req, res) => res.json({ model: req.body.model, status: 'healthy', answered: true, answer: 'OK (local fixture; no provider called)', cached: false, checked_at: Date.now(), latency_ms: 0 }));
app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));
app.listen(Number(process.env.PORT || 8405), '127.0.0.1', () => console.log('Local fixture preview: http://127.0.0.1:' + (process.env.PORT || 8405) + ' (no payments)'));
