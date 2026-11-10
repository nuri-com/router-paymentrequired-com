// Official MCP Inspector smoke test. Loopback fixtures only: no wallet or real payment.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createApp } from '../server.mjs';

const listen = async app => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};
const counters = { inference: 0, verify: 0, settle: 0 };
const model = 'gemini-4-argon-high'; // A still-live paid id; the Claude family is retired.
const payer = privateKeyToAccount(generatePrivateKey()); // Ephemeral, unfunded fixture signer.
const upstream = express();
upstream.use(express.json());
upstream.post('/v1/chat/completions', (req, res) => {
  counters.inference++;
  res.json({ model: req.body.model, choices: [{ message: { role: 'assistant', content: 'Inspector fixture answer.' } }], usage: { prompt_tokens: 10, completion_tokens: 8 } });
});
const provider = await listen(upstream);
let core, host;
try {
  core = await createApp({
    paymentMode: 'exact-after-answer', network: 'eip155:8453',
    endpoint: 'https://inspector.invalid/v1/chat/completions',
    sellerAddress: privateKeyToAccount(generatePrivateKey()).address,
    upstreamKey: 'inspector-fixture', upstreamUrl: `${provider.url}/v1/chat/completions`,
    dbPath: ':memory:', modelIds: [model], expertModelIds: [model],
    facilitator: {
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }),
      verify: async payment => { counters.verify++; return { isValid: true, payer: payment.payload.authorization.from }; },
      settle: async payment => { counters.settle++; return { success: true, network: 'eip155:8453', payer: payment.payload.authorization.from, transaction: 'inspector-fixture-not-a-chain-transaction' }; },
    },
  });
  core.health.record({ model, status: 'healthy' });
  host = await listen(core.app);
  const inspect = (method, extra = [], expectedCode = 0, path = '/mcp') => new Promise((resolve, reject) => {
    const args = ['--yes', '@modelcontextprotocol/inspector@2.8.0', '--cli', `${host.url}${path}`, '--transport', 'http', '--stored-auth-only', '--method', method, ...extra, '--format', 'json'];
    execFile('npx', args, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      try {
        assert.equal(error?.code ?? 0, expectedCode, `${method}: ${stderr}`);
        const envelope = JSON.parse(stdout);
        assert.ok(envelope.result, `${method} returned no result`);
        resolve(envelope.result);
      } catch (failure) { reject(failure); }
    });
  });
  const initialized = await inspect('initialize');
  assert.ok(initialized.capabilities.tools);
  const tools = await inspect('tools/list', ['--strict']);
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['ask_expert', 'chat', 'list_models', 'quote']);
  const expertTools = await inspect('tools/list', ['--strict'], 0, '/mcp/expert');
  assert.deepEqual(expertTools.tools.map(tool => tool.name), ['ask_expert']);
  assert.deepEqual(expertTools.tools[0].inputSchema.required, ['question']);
  const models = await inspect('tools/call', ['--tool-name', 'list_models']);
  assert.deepEqual(models.structuredContent.data.map(entry => entry.id), [model]);
  const quote = await inspect('tools/call', ['--tool-name', 'quote', '--tool-args-json', JSON.stringify({ model })]);
  assert.equal(quote.structuredContent.payable, false);
  assert.deepEqual(counters, { inference: 0, verify: 0, settle: 0 });

  const input = { model, messages: [{ role: 'user', content: 'Fixture only.' }], max_tokens: 8, request_id: randomUUID() };
  const call = ['--tool-name', 'chat', '--tool-args-json', JSON.stringify(input)];
  const unpaid = await inspect('tools/call', call, 5);
  assert.equal(unpaid.isError, true);
  const required = unpaid.structuredContent;
  assert.equal(required.accepts[0].scheme, 'exact');
  assert.equal(counters.inference, 1);
  assert.equal(counters.settle, 0);
  const accepted = required.accepts[0];
  const signed = await new ExactEvmScheme(payer).createPaymentPayload(2, accepted);
  const payment = { x402Version: 2, ...signed, accepted, resource: required.resource };
  const paid = await inspect('tools/call', [...call, '--tool-metadata', `x402/payment=${JSON.stringify(payment)}`]);
  assert.equal(paid.structuredContent.choices[0].message.content, 'Inspector fixture answer.');
  assert.equal(paid.structuredContent.x402.replayed, false);
  const recovered = await inspect('tools/call', call);
  assert.equal(recovered.structuredContent.x402.charged_usdc, '0');
  assert.equal(recovered.structuredContent.x402.replayed, true);
  const rejected = await inspect('tools/call', ['--tool-name', 'chat', '--tool-args-json', JSON.stringify({ ...input, model: 'not-configured' })], 5);
  assert.equal(rejected.isError, true);
  assert.deepEqual(counters, { inference: 1, verify: 1, settle: 1 });
  console.log('Inspector 2.8.0: initialize, strict schemas, one-tool expert endpoint, models, model quote, unpaid challenge, fixture payment, free recovery, invalid model: PASS');
  console.log('All inference and settlement are local fixtures. No real payment was made.');
} finally {
  if (host) await new Promise(resolve => host.server.close(resolve));
  await new Promise(resolve => provider.server.close(resolve));
  core?.db.close();
}
