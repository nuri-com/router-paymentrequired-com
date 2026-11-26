import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mountPrepaidStreaming, CREDIT_ATOMIC } from './prepaid-streaming.mjs';
import { mountJobs, parseCron, nextCronTime } from './jobs.mjs';
import { mountMcp } from './mcp.mjs';

const SELLER = '0xd353663587c3eFbeF566cbA5527D755D624E0205';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const sha256 = v => createHash('sha256').update(v).digest('hex');

async function listen(app) {
  const srv = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r)) };
}

function seedCredit(db, { balanceAtomic = '1000000', scheme = 'bearer', token, preimage } = {}) {
  const tok = token ?? randomBytes(24).toString('hex');
  const id = `acc-${randomBytes(8).toString('hex')}`;
  if (scheme === 'l402') {
    const pre = preimage ?? randomBytes(32).toString('hex');
    const ph = sha256(Buffer.from(pre, 'hex'));
    const secretHash = sha256(`l402:${tok}:${pre}`);
    db.prepare('INSERT INTO prepaid_accounts(id,secret_hash,balance_atomic) VALUES(?,?,?)').run(id, secretHash, balanceAtomic);
    db.prepare("INSERT INTO prepaid_l402(token,payment_hash,bolt11,amount_sats,expires_at,account_id,state) VALUES(?,?,?,1000,?,?, 'completed')")
      .run(tok, ph, 'lnbc10u1ptest', Date.now() + 600_000, id);
    return { id, header: `L402 ${tok}:${pre}` };
  }
  const secretHash = sha256(`bearer:${tok}:`);
  db.prepare('INSERT INTO prepaid_accounts(id,secret_hash,balance_atomic) VALUES(?,?,?)').run(id, secretHash, balanceAtomic);
  return { id, header: `Bearer ${tok}` };
}

function setupHarness(t, { balanceAtomic = '1000000', verifyOwnerSignature } = {}) {
  const app = express();
  app.use(express.json());
  const db = new DatabaseSync(':memory:');
  const upstreamCalls = [];
  let accountState = 'ready';

  const facilitator = {
    async verify() { return { isValid: true }; },
    async settle() { return { success: true, network: 'eip155:8453', transaction: '0xtx' }; },
  };
  const prepaid = mountPrepaidStreaming({
    app,
    db,
    facilitator,
    sellerAddress: SELLER,
    endpoint: 'https://router.example/v1/chat/completions',
    modelIds: ['gemini-3-flash', 'claude-opus-5-5-high'],
    routeForModel: model => ({ upstreamUrl: 'http://127.0.0.1:1/v1/chat/completions', upstreamKey: 'k', model }),
  });

  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    upstreamCalls.push(body);
    return new Response(JSON.stringify({
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: `JOB_OK:${body.model}` } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const jobs = mountJobs({
    app,
    db,
    prepaid,
    modelIds: ['gemini-3-flash', 'claude-opus-5-5-high', 'blockrun/openai/gpt-5'],
    isBlockedModel: id => id.startsWith('blockrun/'),
    routeForModel: model => ({ upstreamUrl: 'http://127.0.0.1:9999/v1/chat/completions', upstreamKey: 'uk', model }),
    verifyOwnerSignature,
    fetchImpl: fakeFetch,
  });

  const core = {
    models: {
      data: [{ id: 'gemini-3-flash' }, { id: 'claude-opus-5-5-high' }],
      pricing: { currency: 'USDC', input_per_million: '0.2', output_per_million: '0.6', request_fee: '0.001', max_authorized_usdc: '1' },
    },
    mcpEndpoint: 'https://router.example/mcp',
    prepaid,
    jobs,
    getPaymentRequired: url => ({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: '1000', payTo: SELLER, maxTimeoutSeconds: 60 }] }),
    executePaid: async () => ({ status: 402, headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: 'https://router.example/mcp' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: '1000', payTo: SELLER, maxTimeoutSeconds: 60 }] })).toString('base64') }, body: {} }),
  };
  mountMcp(app, core);

  return { app, db, prepaid, jobs, upstreamCalls, accountState };
}

test('parseCron and nextCronTime handle standard 5-field UTC expressions cleanly', () => {
  const p = parseCron('*/15 2-4 1,15 * 1-5');
  assert.deepEqual([...p.minute], [0, 15, 30, 45]);
  assert.deepEqual([...p.hour], [2, 3, 4]);
  const baseMs = Date.UTC(2026, 10, 26, 1, 50, 10);
  const next = nextCronTime('*/15 * * * *', baseMs);
  assert.equal(new Date(next).toISOString(), '2026-11-26T02:00:00.000Z');
  const sun = parseCron('0 12 * * 7');
  assert.ok(sun.dow.has(0));
  assert.throws(() => parseCron('*/0 * * * *'));
  assert.throws(() => parseCron('60 * * * *'));
  assert.throws(() => nextCronTime('0 0 30 2 *'));
});

test('pure-402 recurring jobs create, run, bill prepaid credit, skip busy, and auto-pause on low balance', async t => {
  const h = setupHarness(t);
  const srv = await listen(h.app);
  t.after(srv.close);

  const bearerCred = seedCredit(h.db, { balanceAtomic: '5000' }); // $0.005 USDC
  const l402Cred = seedCredit(h.db, { balanceAtomic: '1000000', scheme: 'l402' });

  // Unauthenticated / invalid rejected
  assert.equal((await fetch(`${srv.base}/v1/jobs`)).status, 401);
  // Blocked blockrun model rejected
  const bad = await fetch(`${srv.base}/v1/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: bearerCred.header },
    body: JSON.stringify({ schedule_cron: '* * * * *', payload: { model: 'blockrun/openai/gpt-5', messages: [{ role: 'user', content: 'hi' }] } }),
  });
  assert.equal(bad.status, 400);

  // Create job with bearer credit
  const createRes = await fetch(`${srv.base}/v1/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: bearerCred.header },
    body: JSON.stringify({ name: 'hourly-check', schedule_cron: '* * * * *', max_cost_usdc: '0.01', payload: { model: 'gemini-3-flash', messages: [{ role: 'user', content: 'ping' }] } }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.state, 'active');

  // Create job with L402 prepaid credit too
  const l402Res = await fetch(`${srv.base}/v1/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: l402Cred.header },
    body: JSON.stringify({ schedule_cron: '0 * * * *', payload: { model: 'gemini-3-flash', messages: [{ role: 'user', content: 'hi l402' }] } }),
  });
  assert.equal(l402Res.status, 201);
  const l402Job = await l402Res.json();

  // Isolation: bearer cannot see L402 job
  const listBearer = await (await fetch(`${srv.base}/v1/jobs`, { headers: { Authorization: bearerCred.header } })).json();
  assert.equal(listBearer.data.length, 1);
  assert.equal(listBearer.data[0].id, created.id);
  assert.equal((await fetch(`${srv.base}/v1/jobs/${l402Job.id}/runs`, { headers: { Authorization: bearerCred.header } })).status, 404);

  // Busy credit skips cleanly without pausing
  const dueAt = new Date(created.next_run_at).getTime();
  h.db.prepare("UPDATE prepaid_accounts SET state='streaming' WHERE id=?").run(bearerCred.id);
  const skipOut = await h.jobs.runDueJobs({ now: dueAt + 1000 });
  assert.equal(skipOut[0].state, 'skipped_busy');
  assert.equal((await (await fetch(`${srv.base}/v1/jobs/${created.id}/runs`, { headers: { Authorization: bearerCred.header } })).json()).data[0].state, 'skipped_busy');
  h.db.prepare("UPDATE prepaid_accounts SET state='ready' WHERE id=?").run(bearerCred.id);

  // Re-running exact same scheduled_for minute does not double-fire
  h.db.prepare('UPDATE jobs SET next_run_at=? WHERE id=?').run(dueAt, created.id);
  const dupGuard = await h.jobs.runDueJobs({ now: dueAt + 1000 });
  assert.equal(dupGuard.length, 0);

  // Advance job to next cron minute -> runs, bills 0.001 + 100*0.2/1e6 + 50*0.6/1e6 = 1050 atomic -> 3950 left
  const dueAt2 = dueAt + 60_000;
  h.db.prepare('UPDATE jobs SET next_run_at=? WHERE id=?').run(dueAt2, created.id);
  const run1 = await h.jobs.runDueJobs({ now: dueAt2 + 1000 });
  assert.equal(run1[0].state, 'completed');
  assert.equal(run1[0].charged_atomic, '1050');

  // Drain balance down to fee threshold -> next tick auto-pauses with insufficient_credit
  h.db.prepare('UPDATE prepaid_accounts SET balance_atomic=? WHERE id=?').run('900', bearerCred.id);
  const nextDue = new Date((await (await fetch(`${srv.base}/v1/jobs`, { headers: { Authorization: bearerCred.header } })).json()).data[0].next_run_at).getTime();
  const pausedOut = await h.jobs.runDueJobs({ now: nextDue + 1000 });
  assert.equal(pausedOut[0].state, 'paused_insufficient_credit');
  assert.equal(h.upstreamCalls.length, 1, 'must skip upstream completely when credit insufficient');

  const runs = await (await fetch(`${srv.base}/v1/jobs/${created.id}/runs`, { headers: { Authorization: bearerCred.header } })).json();
  assert.equal(runs.job.state, 'paused_insufficient_credit');
  assert.equal(runs.data[0].state, 'insufficient_credit');

  // Delete job
  const del = await fetch(`${srv.base}/v1/jobs/${created.id}`, { method: 'DELETE', headers: { Authorization: bearerCred.header } });
  assert.equal(del.status, 200);
  const afterDel = await (await fetch(`${srv.base}/v1/jobs`, { headers: { Authorization: bearerCred.header } })).json();
  assert.equal(afterDel.data.length, 0);
});

test('EOA / Safe owner_address signature can list, inspect runs, rebind paused job to fresh credit, and MCP job tools work', async t => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const h = setupHarness(t);
  const srv = await listen(h.app);
  t.after(srv.close);

  const lowCred = seedCredit(h.db, { balanceAtomic: '2000' });
  const freshCred = seedCredit(h.db, { balanceAtomic: CREDIT_ATOMIC.toString() });

  // Create job bound to wallet.address
  const createRes = await fetch(`${srv.base}/v1/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: lowCred.header },
    body: JSON.stringify({ name: 'wallet-owned', schedule_cron: '*/5 * * * *', owner_address: wallet.address, payload: { model: 'gemini-3-flash', messages: [{ role: 'user', content: 'hi' }] } }),
  });
  assert.equal(createRes.status, 201);
  const job = await createRes.json();

  // Pause due to insufficient credit
  h.db.prepare('UPDATE prepaid_accounts SET balance_atomic=? WHERE id=?').run('500', lowCred.id);
  await h.jobs.runDueJobs({ now: new Date(job.next_run_at).getTime() + 1000 });

  const signOwner = async (method, path, bodyObj = null) => {
    const ts = String(Date.now());
    const bodyText = bodyObj ? JSON.stringify(bodyObj) : '';
    const msg = `router.paymentrequired.com/v1/jobs:${method}:${path}:${ts}:${sha256(bodyText)}`;
    const sig = await wallet.signMessage({ message: msg });
    return { 'X-Owner-Address': wallet.address, 'X-Owner-Timestamp': ts, 'X-Owner-Signature': sig };
  };

  // List via real viem EOA signature
  const listRes = await fetch(`${srv.base}/v1/jobs`, { headers: await signOwner('GET', '/v1/jobs') });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].state, 'paused_insufficient_credit');

  // Reject wrong signature
  const badHeaders = await signOwner('GET', '/v1/jobs');
  badHeaders['X-Owner-Signature'] = '0x' + '11'.repeat(65);
  assert.equal((await fetch(`${srv.base}/v1/jobs`, { headers: badHeaders })).status, 403);

  // Rebind paused job onto fresh $1 credit via EOA signature -> active!
  const rebindBody = { credit_authorization: freshCred.header };
  const rebindRes = await fetch(`${srv.base}/v1/jobs/${job.id}/rebind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await signOwner('POST', `/v1/jobs/${job.id}/rebind`, rebindBody)) },
    body: JSON.stringify(rebindBody),
  });
  assert.equal(rebindRes.status, 200);
  const rebound = await rebindRes.json();
  assert.equal(rebound.state, 'active');
  assert.equal(rebound.account_id, freshCred.id);

  // MCP create_job & list_jobs work with fresh prepaid credit, while MCP chat stays gated (402)
  const mcpCreate = await fetch(`${srv.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: freshCred.header },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_job', arguments: { schedule_cron: '0 0 * * *', payload: { model: 'gemini-3-flash', messages: [{ role: 'user', content: 'mcp cron' }] } } } }),
  });
  assert.equal(mcpCreate.status, 200);
  const mcpCreatedJson = await mcpCreate.json();
  assert.equal(mcpCreatedJson.result.structuredContent.state, 'active');

  const mcpChatUnpaid = await fetch(`${srv.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: freshCred.header },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'chat', arguments: { model: 'gemini-3-flash', messages: [{ role: 'user', content: 'must still charge' }] } } }),
  });
  const mcpChatJson = await mcpChatUnpaid.json();
  assert.equal(mcpChatJson.result.isError, true, 'prepaid job auth must NOT grant free MCP chat');
});
