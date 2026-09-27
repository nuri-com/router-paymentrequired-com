import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createPreview } from './preview.mjs';

test('preview relays live metadata without probe parameters, fabrication or inference', async t => {
  const calls = [];
  let offline = false;
  const payload = { data: [{ id: 'fixture', availability: { status: 'healthy', checked_at: 123, stale: false } }] };
  const app = createPreview(async (url, options) => {
    calls.push(url);
    assert.equal(options.method, undefined);
    assert.equal(options.redirect, 'error');
    if (offline) throw new Error('fixture unavailable');
    return Response.json(payload);
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await (await fetch(origin + '/v1/model-tests?probe=1')).json(), payload);
  assert.deepEqual(calls, ['https://router.paymentrequired.com/v1/model-tests']);
  assert.equal((await fetch(origin + '/v1/model-tests', { method: 'POST' })).status, 405);
  assert.equal(calls.length, 1);
  offline = true;
  const response = await fetch(origin + '/v1/model-tests');
  assert.equal(response.status, 502);
  assert.equal((await response.json()).data, undefined);
});
