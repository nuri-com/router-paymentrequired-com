// Reproduce the three documented risks using local fixtures only.
// Exit 0 means those findings were reproduced, NOT that the application is secure.
// No provider, production endpoint or wallet is contacted.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server.mjs';
import { createAbliterated } from '../abliterated.mjs';
delete process.env.ABLITERATED_CONFIG;
delete process.env.ABLITERATED_VAST_KEY;
delete process.env.CREDIT_PROBE_INTERVAL_MS;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  assert.equal(new URL(input).hostname, '127.0.0.1', 'External requests forbidden');
  return realFetch(input, options);
};
let generations = 0, payments = 0;
const upstream = createServer(async (request, response) => {
  let body = ''; for await (const chunk of request) body += chunk;
  assert.equal(JSON.parse(body).max_tokens, 2000000); generations++;
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { content: 'fixture answer' } }], usage: { prompt_tokens: 2000000, completion_tokens: 1 } }));
});
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
let core, server;
const gpuDb = new DatabaseSync(':memory:');
try {
  core = await createApp({ paymentMode: 'exact-after-answer', network: 'eip155:8453', dbPath: ':memory:',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions', sellerAddress: '0xb36322bF12b2d0260d2700fdDf7328774f88722E',
    upstreamUrl: `http://127.0.0.1:${upstream.address().port}/v1/chat/completions`, upstreamKey: 'fixture-upstream',
    internalBearer: 'fixture-internal-access-key', modelIds: ['fixture-model'],
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
      verify: async () => { payments++; throw new Error('No payment allowed'); }, settle: async () => { payments++; throw new Error('No payment allowed'); } } });
  for (let i = 0; i < 2; i++) {
    const result = await core.executePaid({ body: { model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 2000000 } });
    assert.equal(result.status, 502); assert.match(result.body.error, /above the.*ceiling/);
  }
  assert.equal(generations, 2); assert.equal(payments, 0);
  const invoices = core.db.prepare('SELECT count(*) AS n FROM postpriced_invoices').get().n; assert.equal(invoices, 0);
  server = core.app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const malformed = await fetch(`http://127.0.0.1:${server.address().port}/v1/internal/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400); await malformed.text();
  gpuDb.exec('CREATE TABLE abliterated_state(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
  gpuDb.prepare('INSERT INTO abliterated_state VALUES(1,?)').run(JSON.stringify({ enabled: true, endpointId: 1, workerIds: [], needsCleanup: false, lastUsed: Date.now(), error: null }));
  let reads = 0;
  const gpu = createAbliterated({ db: gpuDb, config: { endpointName: 'fixture-endpoint', workergroup: { template_hash: 'fixture-template' }, idleSeconds: 1260 },
    api: async path => { assert.equal(path, '/get_endpoint_workers/'); reads++; return [{ id: 2, status: 'ready' }]; } });
  await Promise.all(Array.from({ length: 20 }, () => gpu.progress())); assert.equal(reads, 20);
  console.log(JSON.stringify({ result: 'known_risks_reproduced', security_clearance: false, external_network_calls: 0, over_ceiling_unpaid_generations: generations, invoices_created: invoices, facilitator_calls: payments,
    unauthenticated_malformed_internal_body_status: malformed.status, status_calls: 20, provider_inventory_calls: reads,
    findings: ['Invoice ceiling is checked after provider work and does not cap operator expenditure.', 'Internal JSON parsing happens before bearer rejection.', 'GPU status requests fan out to provider inventory without coalescing.'] }, null, 2));
} finally {
  gpuDb.close(); core?.db.close();
  for (const s of [server, upstream]) if (s) { s.closeAllConnections(); await new Promise(resolve => s.close(resolve)); }
}
