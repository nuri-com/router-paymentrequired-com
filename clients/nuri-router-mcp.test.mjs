import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, readdir, stat, chmod, symlink, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bridge = fileURLToPath(new URL('./nuri-router-mcp.mjs', import.meta.url));
const address = `0x${'1'.repeat(40)}`;
const receipt = { success: true, transaction: 'fixture-transaction', payer: address, network: 'eip155:8453', amount: '7000' };
const encodedReceipt = Buffer.from(JSON.stringify(receipt)).toString('base64');
const completion = replayed => ({
  choices: [{ message: { content: 'Fixture answer' } }], model: 'subs/gpt-6-astra', usage: { completion_tokens: 3 },
  x402: { settled: true, replayed, transaction: receipt.transaction, payer: address, network: receipt.network, amount_atomic: '7000', charged_usdc: replayed ? '0' : '0.007' },
});
const paid = () => ({ data: { response: completion(false), payment: { amount: '0.007', receipt: encodedReceipt } } });

async function fixture(t, { configured = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nuri-router-mcp-test-'));
  const stateDir = join(root, 'state');
  const scenario = join(root, 'scenario.json');
  const callsFile = join(root, 'calls.jsonl');
  const executable = join(root, 'fake-circle');
  const requests = [];
  let recovery = { status: 200, body: completion(true), receipt: encodedReceipt };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'subs/gpt-6-astra' }, { id: 'vendor/KIMI' }], pricing: { fixture: true } }));
    res.statusCode = recovery.status;
    if (recovery.receipt) res.setHeader('payment-response', recovery.receipt);
    if (recovery.location) res.setHeader('location', recovery.location);
    res.end(JSON.stringify(recovery.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await writeFile(executable, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + '\\n');
const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
if (scenario.delay) await new Promise(resolve => setTimeout(resolve, scenario.delay));
if (scenario.stderr) process.stderr.write(scenario.stderr);
process.stdout.write(typeof scenario.output === 'string' ? scenario.output : JSON.stringify(scenario.output));
process.exitCode = scenario.code ?? 0;
`, { mode: 0o700 });
  const clients = [];
  const env = {
    PATH: process.env.PATH, HOME: root, CIRCLE_BIN: executable, NURI_ROUTER_ORIGIN: origin,
    NURI_ROUTER_STATE_DIR: stateDir, FAKE_SCENARIO: scenario, FAKE_CALLS: callsFile,
    ...(configured ? { CIRCLE_WALLET_ADDRESS: address } : {}),
  };
  async function connect(overrides = {}, nodeArgs = []) {
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [...nodeArgs, bridge], env: { ...env, ...overrides }, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr += chunk; });
    await client.connect(transport);
    clients.push(client);
    return { client, stderr: () => stderr };
  }
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(scenario, JSON.stringify({ output: paid() }));
  const connection = await connect();
  return {
    ...connection, connect, root, stateDir, requests, origin,
    recovery(value) { recovery = value; },
    scenario(value) { return writeFile(scenario, JSON.stringify(value)); },
    async calls() { return (await readFile(callsFile, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    async journal(id) { return JSON.parse(await readFile(join(stateDir, `${createHash('sha256').update(id).digest('hex')}.json`), 'utf8')); },
  };
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { ...JSON.parse(result.content[0].text), isError: result.isError === true };
}
const chat = (client, id = randomUUID(), extra = {}) => call(client, 'router_chat', { request_id: id, prompt: 'Fixture prompt', ...extra });

test('stdio discovery and filtering work without a configured wallet', async t => {
  const f = await fixture(t, { configured: false });
  const tools = (await f.client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name), ['router_models', 'router_balance', 'router_chat', 'router_recover']);
  assert.ok(tools.find(tool => tool.name === 'router_chat').inputSchema.required.includes('request_id'));
  assert.match(tools.find(tool => tool.name === 'router_recover').description, /Zero-payment/);
  const models = await call(f.client, 'router_models', { filter: 'KiMi' });
  assert.deepEqual(models.models, ['vendor/KIMI']);
  assert.equal(models.total, 2);
  assert.equal(models.matched, 1);
  assert.equal((await call(f.client, 'router_models', { filter: 'absent' })).matched, 0);
  for (const result of [await chat(f.client), await call(f.client, 'router_balance')]) {
    assert.equal(result.isError, true);
    assert.match(result.message, /CIRCLE_WALLET_ADDRESS/);
  }
  assert.deepEqual(await f.calls(), []);
});

test('paid stdio call persists a private claim and passes the key, body, cap and explicit timeout', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const result = await chat(f.client, id, { system: 'Fixture system' });
  assert.equal(result.status, 'completed');
  assert.equal(result.paid_usdc, '0.007000');
  assert.equal(result.answer, 'Fixture answer');
  const [args] = await f.calls();
  const flag = name => args[args.indexOf(name) + 1];
  assert.equal(flag('--header'), `Idempotency-Key: ${id}`);
  assert.equal(flag('--timeout'), '120');
  assert.equal(flag('--max-amount'), '0.01');
  const journal = await f.journal(id);
  assert.equal(journal.body, flag('--data'));
  assert.equal(journal.origin, f.origin);
  assert.equal((await stat(f.stateDir)).mode & 0o777, 0o700);
  const files = await readdir(f.stateDir);
  assert.equal(files.length, 1);
  assert.equal((await stat(join(f.stateDir, files[0]))).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(journal).sort(), ['body', 'chain', 'origin', 'request_id', 'version', 'wallet']);
  assert.equal(f.stderr(), '');
});

test('lost result survives restart; retries and explicit recovery never invoke Circle again', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  await f.scenario({ output: paid(), code: 1, stderr: 'secret-token private-key-sensitive' });
  const failed = await chat(f.client, id);
  assert.equal(failed.status, 'recovery_required');
  assert.equal(failed.paid_usdc, undefined);
  assert.doesNotMatch(JSON.stringify(failed), /secret-token|private-key-sensitive/);
  await f.client.close();
  const restart = await f.connect({ CIRCLE_WALLET_ADDRESS: '' });
  for (const result of [await chat(restart.client, id), await call(restart.client, 'router_recover', { request_id: id.toUpperCase() })]) {
    assert.equal(result.status, 'recovered');
    assert.equal(result.paid_usdc, '0.000000');
    assert.equal(result.original_paid_usdc, '0.007000');
  }
  assert.equal((await f.calls()).length, 1);
  const journal = await f.journal(id);
  for (const req of f.requests) {
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/v1/gateway/chat/completions');
    assert.equal(req.headers['idempotency-key'], id);
    assert.equal(req.headers['payment-signature'], undefined);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.body, journal.body);
  }
  assert.equal(restart.stderr(), '');
});

test('changed bodies and origins conflict; unknown recovery IDs cannot pay', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  await chat(f.client, id);
  assert.equal((await chat(f.client, id, { prompt: 'Different prompt' })).status, 'request_conflict');
  const other = await f.connect({ NURI_ROUTER_ORIGIN: 'http://127.0.0.1:1' });
  assert.equal((await chat(other.client, id)).status, 'request_conflict');
  // Explicit recovery uses the recorded origin even if the current configuration changed.
  assert.equal((await call(other.client, 'router_recover', { request_id: id })).status, 'recovered');
  assert.equal((await call(f.client, 'router_recover', { request_id: randomUUID() })).status, 'unknown_request');
  assert.equal((await f.calls()).length, 1);
});

test('concurrent processes claim one payment at most', async t => {
  const f = await fixture(t);
  await f.scenario({ output: paid(), delay: 100 });
  const second = await f.connect();
  const id = randomUUID();
  f.recovery({ status: 409, body: { error: 'request_in_flight' } });
  const results = await Promise.all([chat(f.client, id), chat(second.client, id)]);
  assert.equal(results.filter(result => result.status === 'completed').length, 1);
  assert.equal(results.filter(result => result.status === 'recovery_required').length, 1);
  assert.equal((await f.calls()).length, 1);
});

test('malformed paid outputs and CLI error envelopes never fabricate paid success', async t => {
  const f = await fixture(t);
  const malformedReceipt = paid();
  malformedReceipt.data.payment.receipt = Buffer.from(JSON.stringify({ ...receipt, success: false })).toString('base64');
  const wrongAmount = paid();
  wrongAmount.data.payment.amount = '0.01';
  const noAnswer = paid();
  noAnswer.data.response.choices = [];
  const missingAmount = paid();
  delete missingAmount.data.payment.amount;
  const wrongReceiptAmount = paid();
  wrongReceiptAmount.data.payment.receipt = Buffer.from(JSON.stringify({ ...receipt, amount: '9999' })).toString('base64');
  for (const output of ['not JSON secret-token', { error: { message: 'secret-token' } }, { success: false, ...paid() }, { data: {} }, malformedReceipt, wrongAmount, noAnswer, missingAmount, wrongReceiptAmount]) {
    await f.scenario({ output });
    const result = await chat(f.client);
    assert.equal(result.status, 'recovery_required');
    assert.equal(result.isError, true);
    assert.equal(result.paid_usdc, undefined);
    assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  }
});

test('subprocess timeout remains bounded and a killed payment can only recover', async t => {
  const f = await fixture(t);
  const preload = join(f.root, 'timeout-preload.mjs');
  const observed = join(f.root, 'exec-options.json');
  // Shorten only the test's child-process timer while observing production options.
  await writeFile(preload, `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
const original = childProcess.execFile;
childProcess.execFile = (bin, args, options, callback) => {
  writeFileSync(process.env.TEST_EXEC_OPTIONS, JSON.stringify(options));
  return original(bin, args, { ...options, timeout: 100 }, callback);
};
syncBuiltinESMExports();
`);
  await f.scenario({ output: paid(), delay: 10000 });
  const accelerated = await f.connect({ TEST_EXEC_OPTIONS: observed }, ['--import', preload]);
  const id = randomUUID();
  assert.equal((await chat(accelerated.client, id)).status, 'recovery_required');
  const options = JSON.parse(await readFile(observed, 'utf8'));
  assert.equal(options.timeout, 300000);
  assert.equal(options.killSignal, 'SIGKILL');
  const callsBeforeRecovery = await f.calls();
  assert.equal((await call(accelerated.client, 'router_recover', { request_id: id })).status, 'recovered');
  assert.deepEqual(await f.calls(), callsBeforeRecovery);
});

test('a receipt without an optional amount uses validated gateway settlement metadata', async t => {
  const f = await fixture(t);
  const output = paid();
  const { amount, ...withoutAmount } = receipt;
  output.data.payment.receipt = Buffer.from(JSON.stringify(withoutAmount)).toString('base64');
  await f.scenario({ output });
  const result = await chat(f.client);
  assert.equal(result.status, 'completed');
  assert.equal(result.paid_usdc, '0.007000');
});

test('recovery reports 402, pending, unpaid, malformed and unavailable states without payments', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  await chat(f.client, id);
  for (const [response, expected] of [
    [{ status: 402, body: {} }, 'not_recoverable'],
    [{ status: 409, body: { error: 'request_in_flight' } }, 'recovery_required'],
    [{ status: 503, body: { error: 'settlement_unknown', message: 'secret-token' } }, 'recovery_required'],
    [{ status: 502, body: { error: 'upstream_failed' } }, 'unpaid_error'],
    [{ status: 400, body: { error: 'idempotency_key_reused' } }, 'request_conflict'],
    [{ status: 200, body: completion(true) }, 'recovery_required'],
    [{ status: 200, body: completion(false), receipt: encodedReceipt }, 'recovery_required'],
    [{ status: 302, location: `${f.origin}/redirected`, body: {} }, 'recovery_required'],
  ]) {
    f.recovery(response);
    const result = await call(f.client, 'router_recover', { request_id: id });
    assert.equal(result.status, expected);
    assert.equal(result.paid_usdc, undefined);
    assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  }
  assert.equal(f.requests.some(req => req.path === '/redirected'), false);
  assert.equal((await f.calls()).length, 1);
});

test('invalid inputs never reach Circle', async t => {
  const f = await fixture(t);
  for (const args of [
    { prompt: 'hello' }, { request_id: '../escape', prompt: 'hello' },
    { request_id: randomUUID(), prompt: '' }, { request_id: randomUUID(), prompt: 'x', max_tokens: 129 },
    { request_id: randomUUID(), prompt: 'x', max_tokens: 1.5 }, { request_id: randomUUID(), prompt: 'x'.repeat(17000) },
  ]) assert.equal((await call(f.client, 'router_chat', args)).isError, true);
  assert.deepEqual(await f.calls(), []);
});

test('corrupt, permissive and symlink journals fail closed without a new payment', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  await chat(f.client, id);
  const path = join(f.stateDir, (await readdir(f.stateDir))[0]);
  await writeFile(path, '');
  assert.equal((await chat(f.client, id)).isError, true);
  await chmod(f.stateDir, 0o755);
  assert.equal((await chat(f.client)).isError, true);
  await chmod(f.stateDir, 0o700);
  const linkedDir = join(f.root, 'link');
  await symlink(f.stateDir, linkedDir);
  const linked = await f.connect({ NURI_ROUTER_STATE_DIR: linkedDir });
  assert.equal((await chat(linked.client)).isError, true);
  assert.equal((await f.calls()).length, 1);
});

test('balance errors with stdout are rejected and do not leak CLI details', async t => {
  const f = await fixture(t);
  await f.scenario({ output: { data: { total: '1', balances: [] } }, code: 1, stderr: 'secret-token' });
  const result = await call(f.client, 'router_balance');
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /secret-token/);
});
