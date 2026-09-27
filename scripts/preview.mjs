// Local layout preview backed by production metadata. No fixture statuses or inference.
import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function createPreview(fetcher = globalThis.fetch) {
  const app = express();
  app.get(['/healthz', '/v1/models', '/v1/model-tests'], async (req, res) => {
    try {
      const response = await fetcher('https://router.paymentrequired.com' + req.path, {
        redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' },
      });
      res.status(response.status).set('Cache-Control', 'no-store').json(await response.json());
    } catch {
      res.status(502).set('Cache-Control', 'no-store').json({ error: 'Live metadata unavailable; no simulated status is supplied' });
    }
  });
  app.post('/v1/model-tests', (_req, res) => res.status(405).json({ error: 'This preview is read-only. Run model tests on https://router.paymentrequired.com/' }));
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8405);
  createPreview().listen(port, '127.0.0.1', () => console.log(`Layout preview: http://127.0.0.1:${port} (live metadata, read-only; no payments)`));
}
