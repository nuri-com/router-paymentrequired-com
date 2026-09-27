import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, statSync, chmodSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { attachPaymentResponseToMeta } from '@x402/mcp';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';
import { startBridge } from './ask-expert.mjs';

const NETWORK = 'eip155:8453';
const ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
const error = text => ({ isError: true, content: [{ type: 'text', text }] });

if (process.argv.includes('--bridge-fixture')) {
  await startBridge({ endpoint: process.env.FIXTURE_ENDPOINT, timeoutMs: Number(process.env.FIXTURE_TIMEOUT ?? 400000) });
} else {
  async function fixture(t, settings = {}) {
    // Random, unfunded test signer; its key never goes to stdout, disk, or a provider.
    const key = generatePrivateKey();
    const payer = privateKeyToAccount(key).address;
    const state = { calls: [], signed: 0, completed: new Map(), available: true, headers: [] };
    const directory = mkdtempSync(join(tmpdir(), 'ask-expert-test-'));
    chmodSync(directory, 0o700);
    const app = express();
    app.use(express.json());
    let endpoint;
    app.post('/mcp/expert', async (req, res) => {
      state.headers.push(req.headers.authorization);
      if (settings.authReject) return res.status(401).json({ error: 'Do not expose provider credentials' });
      const server = new Server({ name: 'fake-expert', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ask_expert', inputSchema: { type: 'object' } }] }));
      server.setRequestHandler(CallToolRequestSchema, async request => {
        const args = request.params.arguments;
        const payment = request.params._meta?.['x402/payment'];
        assert.deepEqual(Object.keys(args).sort(), ['question', 'request_id']);
        assert.match(args.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        const journal = JSON.parse(readFileSync(join(directory, 'journal.json'), 'utf8'));
        const row = Object.values(journal.requests).find(r => r.request_id === args.request_id);
        assert.equal(row.question, args.question, 'Identity persisted before network call');
        state.calls.push({ ...args, paid: !!payment });
        const amount = settings.amount ?? '1000';
        if (payment) {
          assert.equal(row.status, 'reserved');
          assert.equal(row.reservation, amount, 'Reservation persisted before signing/sending');
          assert.equal(req.headers.authorization, undefined);
          state.signed++;
          const auth = payment.payload.authorization;
          assert.equal(payment.accepted.network, NETWORK);
          assert.equal(auth.to.toLowerCase(), SELLER.toLowerCase());
          assert.equal(auth.value, amount);
          const recovered = await recoverTypedDataAddress({
            domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: ASSET },
            types: { TransferWithAuthorization: [
              { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
              { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
            ] }, primaryType: 'TransferWithAuthorization', message: auth, signature: payment.payload.signature,
          });
          assert.equal(recovered.toLowerCase(), payer.toLowerCase(), 'Official SDK creates a valid offline EIP-3009 signature');
        }
        if (settings.hang) await new Promise(resolve => setTimeout(resolve, 1000));
        if (settings.token || payment || (state.available && state.completed.has(args.request_id))) {
          if (settings.delay || (payment && settings.paidDelay)) await new Promise(resolve => setTimeout(resolve, settings.paidDelay ?? settings.delay));
          const replayed = !payment && state.completed.has(args.request_id);
          const structuredContent = { answer: `Expert: ${args.question}`, model: 'fixture-model', payment_mode: settings.token ? 'token' : 'x402',
            charged_usdc: settings.token || replayed ? '0' : '0.001', request_id: args.request_id, replayed };
          let result = { content: [{ type: 'text', text: structuredContent.answer }], structuredContent };
          if (!settings.token) result = attachPaymentResponseToMeta(result, { success: true, transaction: `0x${'a'.repeat(64)}`, network: NETWORK, payer, amount });
          if (settings.badReceipt && !settings.token) result._meta['x402/payment-response'].payer = SELLER;
          if (settings.badCharge) result.structuredContent.charged_usdc = '0.002';
          if (settings.badRequest) result.structuredContent.request_id = '00000000-0000-4000-8000-000000000000';
          state.completed.set(args.request_id, result);
          if (payment && settings.pending) { state.available = false; return error('Settlement pending'); }
          if (payment && settings.losePaid) { res.destroy(); return result; }
          return result;
        }
        if (state.completed.has(args.request_id)) return error('Pending; do not repay');
        const challenge = { x402Version: 2, resource: { url: endpoint.replace('/mcp/expert', '/mcp') + '?invoice=' + 'b'.repeat(48) }, model: 'fixture-model',
          accepts: [{ scheme: 'exact', network: NETWORK, asset: ASSET, payTo: SELLER, amount, maxTimeoutSeconds: 600,
            extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' } }] };
        settings.mutate?.(challenge);
        return { ...error('Payment required'), structuredContent: challenge };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    app.all('/mcp/expert', (_req, res) => res.sendStatus(405));
    const http = await new Promise((resolve, reject) => { const h = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve(h)); });
    endpoint = `http://127.0.0.1:${http.address().port}/mcp/expert`;
    t.after(() => { http.closeAllConnections(); http.close(); });
    const start = async (overrides = {}) => {
      const client = new Client({ name: 'fixture-tiny-model', version: '1' });
      const transport = new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(import.meta.url), '--bridge-fixture'], stderr: 'pipe',
        env: { FIXTURE_ENDPOINT: endpoint, ASK_EXPERT_STATE_DIR: directory,
          ...(settings.token ? { ASK_EXPERT_TOKEN: 'fixture-token' } : { ASK_EXPERT_PRIVATE_KEY: key, ASK_EXPERT_MAX_USDC: '0.01', ASK_EXPERT_TOTAL_USDC: settings.total ?? '0.02' }), ...overrides },
      });
      let stderr = '';
      transport.stderr?.on('data', chunk => { stderr += chunk; });
      await client.connect(transport);
      t.after(async () => { await client.close(); assert.ok(!stderr.includes(key), 'No private key in stderr'); });
      return { client, pid: transport.pid, close: () => client.close(), call: question => client.callTool({ name: 'ask_expert', arguments: { question } }, undefined, { timeout: 10000 }) };
    };
    return { start, state, directory };
  }

  test('stdio exposes one question-only tool; token happy path and private cache', async t => {
    const f = await fixture(t, { token: true });
    const c = await f.start();
    const { tools } = await c.client.listTools();
    assert.deepEqual(tools.map(x => x.name), ['ask_expert']);
    assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['question']);
    assert.equal(tools[0].inputSchema.additionalProperties, false);
    const first = await c.call('Check this solution');
    assert.equal(first.content[0].text, 'Expert: Check this solution');
    assert.deepEqual(await c.call('Check this solution'), first);
    assert.equal(f.state.calls.length, 1);
    assert.equal(f.state.signed, 0);
    assert.ok(f.state.headers.every(value => value === 'Bearer fixture-token'));
    assert.equal(statSync(f.directory).mode & 0o777, 0o700);
    assert.equal(statSync(join(f.directory, 'journal.json')).mode & 0o777, 0o600);
    const bad = await c.client.callTool({ name: 'ask_expert', arguments: { question: 'Q', model: 'no' } });
    assert.equal(bad.isError, true);
  });

  test('paid happy path signs once with official SDK, same UUID throughout', async t => {
    const f = await fixture(t);
    const c = await f.start();
    assert.equal((await c.call('Paid question')).content[0].text, 'Expert: Paid question');
    assert.equal(f.state.signed, 1);
    assert.equal(new Set(f.state.calls.map(x => x.request_id)).size, 1);
    assert.deepEqual(f.state.calls.map(x => x.paid), [false, true]);
  });

  test('per-call and cumulative budget reject before signing', async t => {
    const expensive = await fixture(t, { amount: '20000' });
    assert.equal((await (await expensive.start()).call('Expensive')).isError, true);
    assert.equal(expensive.state.signed, 0);
    const f = await fixture(t, { total: '0.001' });
    const c = await f.start();
    assert.ok(!(await c.call('First')).isError);
    assert.match((await c.call('Second')).content[0].text, /Total USDC budget/);
    assert.equal(f.state.signed, 1);
  });

  test('401 rejects token without paid fallback', async t => {
    const f = await fixture(t, { token: true, authReject: true });
    const result = await (await f.start()).call('Question');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /401/);
    assert.equal(f.state.signed, 0);
    assert.equal(f.state.calls.length, 0);
    assert.ok(f.state.headers.every(h => h === 'Bearer fixture-token'));
  });

  test('lost paid HTTP response recovers unsigned with original UUID', async t => {
    const f = await fixture(t, { losePaid: true });
    const result = await (await f.start()).call('Lost response');
    assert.equal(result.content[0].text, 'Expert: Lost response');
    assert.equal(f.state.signed, 1);
    assert.deepEqual(f.state.calls.map(x => x.paid), [false, true, false]);
    assert.equal(new Set(f.state.calls.map(x => x.request_id)).size, 1);
  });

  test('restart retains ambiguity, counts reserved budget, never repays', async t => {
    const f = await fixture(t, { pending: true, total: '0.001' });
    let c = await f.start();
    assert.equal((await c.call('Pending')).isError, true);
    await c.close();
    c = await f.start();
    assert.equal((await c.call('Pending')).isError, true);
    assert.match((await c.call('Different')).content[0].text, /Total USDC budget/);
    f.state.available = true;
    assert.equal((await c.call('Pending')).content[0].text, 'Expert: Pending');
    assert.equal(f.state.signed, 1);
    assert.equal(new Set(f.state.calls.filter(x => x.question === 'Pending').map(x => x.request_id)).size, 1);
    await c.close();
    c = await f.start();
    const count = f.state.calls.length;
    assert.equal((await c.call('Pending')).content[0].text, 'Expert: Pending');
    assert.equal(f.state.calls.length, count);
  });

  test('concurrent identical questions coalesce; shared processes cannot race payment', async t => {
    const f = await fixture(t, { delay: 150 });
    const c = await f.start();
    const results = await Promise.all([c.call('Concurrent'), c.call('Concurrent')]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(f.state.signed, 1);
    const second = await f.start();
    const raced = await Promise.all([c.call('Shared'), second.call('Shared')]);
    assert.equal(raced.filter(r => !r.isError).length, 1);
    assert.match(raced.find(r => r.isError).content[0].text, /locked/);
    assert.equal((await second.call('Shared')).content[0].text, 'Expert: Shared');
    assert.equal(f.state.signed, 2);
  });

  test('hard crash leaves a blocking lock; owner removes only the stale lock, then recovers unsigned', async t => {
    const f = await fixture(t, { paidDelay: 250 });
    let c = await f.start();
    const pending = c.call('Crash').catch(() => null);
    const deadline = Date.now() + 5000;
    while (!f.state.signed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.state.signed, 1);
    process.kill(c.pid, 'SIGKILL');
    await pending;
    await c.close();
    c = await f.start();
    assert.match((await c.call('Crash')).content[0].text, /locked/);
    assert.throws(() => process.kill(Number(readFileSync(join(f.directory, 'lock'), 'utf8')), 0), { code: 'ESRCH' });
    // Explicit owner reconciliation in this fixture, never automatic lock stealing.
    unlinkSync(join(f.directory, 'lock'));
    while (!f.state.completed.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await c.call('Crash')).content[0].text, 'Expert: Crash');
    assert.equal(f.state.signed, 1);
    assert.equal(new Set(f.state.calls.map(x => x.request_id)).size, 1);
  });

  test('changed invoice policy is rejected before signing', async t => {
    for (const mutate of [
      p => { p.resource.url = 'https://evil.invalid/mcp?invoice=' + 'b'.repeat(48); },
      p => { p.resource.url = p.resource.url.replace('/mcp?', '/other?'); },
      p => { p.accepts[0].asset = SELLER; },
      p => { p.accepts[0].network = 'eip155:1'; },
      p => { p.accepts[0].scheme = 'upto'; },
      p => { p.accepts[0].payTo = ASSET; },
      p => { p.accepts[0].extra.assetTransferMethod = 'permit2'; },
    ]) {
      const f = await fixture(t, { mutate });
      const c = await f.start();
      assert.equal((await c.call('Unsafe invoice')).isError, true);
      assert.equal(f.state.signed, 0);
      await c.close();
    }
  });

  test('invalid receipt, charge, or request binding cannot become success or trigger repayment', async t => {
    for (const setting of ['badReceipt', 'badCharge', 'badRequest']) {
      const f = await fixture(t, { [setting]: true });
      const c = await f.start();
      assert.equal((await c.call('Untrusted response')).isError, true);
      assert.equal((await c.call('Untrusted response')).isError, true);
      assert.equal(f.state.signed, 1);
      await c.close();
    }
  });

  test('bounded timeout returns a safe tool error; insecure journal fails closed', async t => {
    const f = await fixture(t, { token: true, hang: true });
    const c = await f.start({ FIXTURE_TIMEOUT: '150' });
    const started = Date.now();
    assert.equal((await c.call('Slow')).isError, true);
    assert.ok(Date.now() - started < 2000);
    chmodSync(join(f.directory, 'journal.json'), 0o644);
    assert.match((await c.call('Slow')).content[0].text, /0600/);
    // The fixture journal is deliberately kept private after the negative check.
    chmodSync(join(f.directory, 'journal.json'), 0o600);
  });
}
