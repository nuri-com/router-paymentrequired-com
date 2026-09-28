import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, symlinkSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createGpuClient, createGpuMcp, formatStatus } from './abliterated.mjs';

test('installed symlink executes the CLI entry point', () => {
  const directory = mkdtempSync(join(tmpdir(), 'gpu-cli-'));
  const link = join(directory, 'abliterated');
  try {
    symlinkSync(new URL('./abliterated.mjs', import.meta.url).pathname, link);
    const result = spawnSync(process.execPath, [link], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  } finally { unlinkSync(link); rmdirSync(directory); }
});

test('failed startup keeps the router diagnosis visible after automatic cleanup', async t => {
  const key = 'fixture-private-key';
  let enabled = false, probes = 0, stops = 0;
  const fixture = createServer((request, response) => {
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    if (request.url.endsWith('/start')) enabled = true;
    if (request.url.endsWith('/stop')) { enabled = false; stops++; }
    if (request.url === '/v1/internal/chat/completions') {
      probes++;
      return response.writeHead(503).end(JSON.stringify({ error: { message: `Vast routing failed (503); credential=${key}` } }));
    }
    response.end(JSON.stringify({ enabled, state: enabled ? 'on_demand' : 'off', zero_resources_verified: !enabled }));
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const gpu = createGpuClient({ key, origin: `http://127.0.0.1:${fixture.address().port}` });
  t.after(() => gpu.close());
  await gpu.start(true);
  await assert.rejects(gpu.wait(), error => /Vast routing failed/.test(error.message) && !error.message.includes(key));
  const state = await gpu.status();
  assert.equal(state.zero_resources_verified, true);
  assert.equal(state.boot_check.state, 'failed');
  assert.match(state.boot_check.error, /Vast routing failed/);
  assert(!state.boot_check.error.includes(key));
  assert.equal(probes, 1); assert.equal(stops, 1);
  assert.match(formatStatus(state), /Entfernung bestätigt.*Letzter Fehler:.*Vast routing failed/);
  assert.match(formatStatus({ enabled: false, zero_resources_verified: true, last_failure: { message: 'Historical startup failure' } }), /Letzter Fehler: Historical startup failure/);
});

test('CLI/MCP share authenticated controls; only approved start probes; stop verifies deletion', async t => {
  let enabled = false, ready = false, probes = 0, redirect = false;
  const writes = [];
  const fixture = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-private-key');
    assert(!request.url.startsWith('/v1/chat'));
    if (redirect) return response.writeHead(302, { Location: 'https://must-not-receive-credential.invalid' }).end();
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.method === 'POST') writes.push(request.url);
    if (request.url.endsWith('/start')) enabled = true;
    if (request.url.endsWith('/stop')) { enabled = false; ready = false; }
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1/internal/chat/completions') {
      probes++;
      const body = JSON.parse(raw);
      assert.equal(body.model, 'abliterated/qwen3.8-27b');
      assert.equal(body.max_tokens, 32);
      assert.equal(body.stream, false);
      ready = true;
      return response.end(JSON.stringify({ choices: [{ message: { content: 'GPU_OK' } }] }));
    }
    response.end(JSON.stringify({ enabled, state: !enabled ? 'off' : ready ? 'ready' : 'on_demand', zero_resources_verified: !enabled, idle_seconds: 1260 }));
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const gpu = createGpuClient({ key: 'fixture-private-key', origin: `http://127.0.0.1:${fixture.address().port}` });
  await assert.rejects(gpu.start(false), /approval/);
  await assert.rejects(gpu.stop(false), /Confirm deletion/);
  assert.equal((await gpu.status()).enabled, false);
  assert.equal(writes.length, 0);
  assert.match(formatStatus({ enabled: false, zero_resources_verified: true }), /Entfernung bestätigt/);
  assert.match(formatStatus({ enabled: true, state: 'on_demand', progress: { phase: 'loading_model', percent: null } }), /Prozent nicht messbar/);
  const server = createGpuMcp(gpu);
  const client = new Client({ name: 'gpu-fixture', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left); await client.connect(right);
  t.after(async () => { await client.close(); await server.close(); });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['gpu_status', 'gpu_start', 'gpu_stop']);
  assert.equal((await client.callTool({ name: 'gpu_start', arguments: { confirm_paid: false } })).isError, true);
  assert.equal(writes.length, 0);
  await client.callTool({ name: 'gpu_start', arguments: { confirm_paid: true } });
  const verified = await gpu.wait();
  assert.equal(verified.boot_check.percent, 100);
  assert.equal(probes, 1);
  const before = writes.length;
  await client.callTool({ name: 'gpu_status', arguments: {} });
  assert.equal(writes.length, before);
  const stopped = await client.callTool({ name: 'gpu_stop', arguments: { confirm_delete: true } });
  assert.equal(JSON.parse(stopped.content[0].text).zero_resources_verified, true);
  redirect = true;
  await assert.rejects(gpu.status(), /HTTP 302/);
  assert.throws(() => createGpuClient({ key: 'fixture', origin: 'https://unapproved.invalid' }), /Unsupported/);
});
