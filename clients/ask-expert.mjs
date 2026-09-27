#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { attachPaymentToMeta, extractPaymentResponseFromMeta } from '@x402/mcp';
import { privateKeyToAccount } from 'viem/accounts';
import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENDPOINT = 'https://router.paymentrequired.com/mcp/expert';
const NETWORK = 'eip155:8453';
const ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
// Public seller from deployment-direct.json; changing deployment must require code review.
const SELLER = '0xb36322bF12b2d0260d2700fdDf7328774f88722E';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash = value => createHash('sha256').update(value).digest('hex');
const sameAddress = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
class SafeError extends Error {}
const check = (ok, message) => { if (!ok) throw new SafeError(message); };
const errorResult = message => ({ isError: true, content: [{ type: 'text', text: message }] });
const RECOVER = 'Answer or payment is unconfirmed. Repeat the identical question for unsigned recovery. No new payment will be signed; keep the journal for reconciliation.';
function atomic(value) {
  check(typeof value === 'string' && /^\d{1,12}(?:\.\d{1,6})?$/.test(value), 'Use USDC amounts with at most six decimals.');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
}
function privateStat(stat, directory = false) {
  check((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    'Journal must be owned by this user, with directory mode 0700 and file mode 0600.');
}
function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function readPrivate(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try { privateStat(fstatSync(fd)); return JSON.parse(readFileSync(fd, 'utf8')); }
  finally { closeSync(fd); }
}
function save(directory, state) {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, join(directory, 'journal.json'));
  syncDirectory(directory);
}
// ponytail: one journal lock serializes independent questions; use transactional storage for parallel owners.
function lock(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  privateStat(lstatSync(directory), true);
  const path = join(directory, 'lock');
  let fd;
  try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new SafeError('Journal is locked by another call or interrupted process. Retry later; the owner must reconcile stale locks.');
    throw error;
  }
  try { writeFileSync(fd, String(process.pid)); fsyncSync(fd); syncDirectory(directory); }
  catch (error) { closeSync(fd); throw error; }
  return () => { closeSync(fd); unlinkSync(path); syncDirectory(directory); };
}

function paymentTerms(result, endpoint, cap) {
  const p = result?.structuredContent;
  check(result?.isError === true && p?.x402Version === 2 && p.accepts?.length === 1 && !p.extensions,
    'The expert did not return an approved direct-USDC payment request.');
  const url = new URL(p.resource?.url);
  const base = new URL(endpoint);
  check(url.origin === base.origin && ['/mcp', '/mcp/expert'].includes(url.pathname) && !url.username && !url.password && !url.hash &&
    url.searchParams.size === 1 && /^[a-f0-9]{48}$/.test(url.searchParams.get('invoice') ?? ''), 'Payment invoice origin or endpoint changed.');
  const r = p.accepts[0];
  check(r.scheme === 'exact' && r.network === NETWORK && sameAddress(r.asset, ASSET) && sameAddress(r.payTo, SELLER) &&
    /^\d{1,12}$/.test(r.amount) && typeof r.amount === 'string' && BigInt(r.amount) > 0n && BigInt(r.amount) <= cap && BigInt(r.amount) <= 1000000n &&
    Number.isInteger(r.maxTimeoutSeconds) && r.maxTimeoutSeconds > 0 && r.maxTimeoutSeconds <= 600 &&
    r.extra?.name === 'USD Coin' && r.extra?.version === '2' && (r.extra.assetTransferMethod === undefined || r.extra.assetTransferMethod === 'eip3009'),
  'Payment policy rejected the seller, asset, network, scheme, signing domain, timeout, or per-call amount.');
  // Pass only reviewed fields to the signer; do not activate server-supplied extensions.
  return { x402Version: 2, resource: { url: url.href }, accepts: [{ scheme: 'exact', network: NETWORK, asset: ASSET,
    payTo: SELLER, amount: r.amount, maxTimeoutSeconds: r.maxTimeoutSeconds, extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' } }],
  ...(typeof p.model === 'string' ? { model: p.model } : {}) };
}
function verifiedResult(result, row, mode, recovery) {
  const s = result?.structuredContent;
  check(!result?.isError && typeof s?.answer === 'string' && s.answer.trim() && typeof s.model === 'string' && s.model &&
    s.request_id === row.request_id && s.payment_mode === mode && result.content?.[0]?.type === 'text' && result.content[0].text === s.answer, RECOVER);
  const charge = atomic(s.charged_usdc);
  if (mode === 'token') check(charge === 0n, 'Token access returned an unexpected charge. No paid fallback was attempted.');
  else {
    const receipt = extractPaymentResponseFromMeta(result);
    check(row.reservation && receipt?.success === true && receipt.network === NETWORK && sameAddress(receipt.payer, row.payer) &&
      /^0x[0-9a-f]{64}$/i.test(receipt.transaction) &&
      (receipt.amount === undefined || receipt.amount === row.reservation) &&
      (!row.model || row.model === s.model) && charge === (recovery ? 0n : BigInt(row.reservation)) &&
      (!recovery || s.replayed === true), RECOVER);
    const billing = result._meta?.['x402/billing'];
    check(!billing || atomic(billing.chargedUSDC) === charge, RECOVER);
  }
  // Keep receipt and recovery capabilities private; the tiny model needs the answer only.
  return { content: [{ type: 'text', text: s.answer }] };
}

// The optional endpoint is an import-only loopback fixture seam. CLI always uses production.
export async function startBridge({ endpoint = ENDPOINT, timeoutMs = 400000 } = {}) {
  const url = new URL(endpoint);
  check(endpoint === ENDPOINT || (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/mcp/expert' && !url.search && !url.hash && !url.username && !url.password), 'Unsupported expert endpoint.');
  const token = process.env.ASK_EXPERT_TOKEN;
  let key = process.env.ASK_EXPERT_PRIVATE_KEY;
  delete process.env.ASK_EXPERT_PRIVATE_KEY;
  delete process.env.ASK_EXPERT_TOKEN;
  check(Boolean(token) !== Boolean(key), 'Configure exactly one of ASK_EXPERT_TOKEN or ASK_EXPERT_PRIVATE_KEY.');
  const mode = token ? 'token' : 'x402';
  let account, paymentClient, cap, total;
  if (mode === 'x402') {
    cap = atomic(process.env.ASK_EXPERT_MAX_USDC);
    total = atomic(process.env.ASK_EXPERT_TOTAL_USDC);
    check(cap > 0n && total > 0n, 'Paid mode requires explicit positive per-call and total USDC caps.');
    account = privateKeyToAccount(key);
    key = undefined;
    paymentClient = new x402Client().register(NETWORK, new ExactEvmScheme(account));
  }
  const scope = hash(`${endpoint}\n${mode}\n${token ?? account.address.toLowerCase()}`);
  const directory = resolve(process.env.ASK_EXPERT_STATE_DIR ?? join(homedir(), '.local', 'state', 'ask-expert'));
  const inFlight = new Map();

  async function ask(question) {
    const deadline = Date.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const release = lock(directory);
    let remote;
    try {
      const state = readPrivate(join(directory, 'journal.json')) ?? { version: 1, scope, requests: {} };
      check(state.version === 1 && state.scope === scope && state.requests && typeof state.requests === 'object' && !Array.isArray(state.requests), 'Journal configuration changed or is invalid. Retain it for reconciliation.');
      let spent = 0n;
      for (const [id, record] of Object.entries(state.requests)) {
        check(hash(record.question) === id && UUID.test(record.request_id) && ['ready', 'reserved', 'completed'].includes(record.status) &&
          (record.status !== 'reserved' || record.reservation !== undefined), 'Journal is invalid; reconcile it before continuing.');
        if (record.reservation !== undefined) {
          check(typeof record.reservation === 'string' && /^[1-9]\d{0,11}$/.test(record.reservation), 'Journal reservation is invalid.');
          spent += BigInt(record.reservation);
        }
      }
      const id = hash(question);
      let row = state.requests[id];
      if (row?.status === 'completed') {
        return verifiedResult(row.result, row, mode, row.recovered);
      }
      if (!row) {
        row = state.requests[id] = { question, request_id: randomUUID(), status: 'ready' };
        save(directory, state); // Durable identity before any upstream request.
      }
      const options = () => {
        check(!signal.aborted && Date.now() < deadline, RECOVER);
        return { signal, timeout: Math.max(1, deadline - Date.now()), maxTotalTimeout: Math.max(1, deadline - Date.now()) };
      };
      const connect = async () => {
        await remote?.close().catch(() => {});
        remote = new Client({ name: 'ask-expert-bridge', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(url, {
          requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} },
          reconnectionOptions: { maxRetries: 0 },
          fetch: async (input, init) => {
            check(new URL(input).href === endpoint, 'Unexpected upstream endpoint.');
            const response = await fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]) });
            if (response.status === 401) throw new SafeError('Access token rejected (401). No paid fallback was attempted.');
            return response;
          },
        });
        await remote.connect(transport, options());
      };
      const call = payment => remote.callTool(payment ? attachPaymentToMeta({ name: 'ask_expert', arguments: { question, request_id: row.request_id } }, payment)
        : { name: 'ask_expert', arguments: { question, request_id: row.request_id } }, undefined, options());
      const finish = (result, recovered) => {
        const answer = verifiedResult(result, row, mode, recovered);
        row.status = 'completed'; row.result = result; row.recovered = recovered;
        save(directory, state);
        return answer;
      };
      await connect();
      try {
        const first = await call();
        if (!first.isError) return finish(first, !!row.reservation);
        if (row.reservation) throw new SafeError(RECOVER);
        check(mode === 'x402', 'Token request rejected. No paid fallback was attempted.');
        const terms = paymentTerms(first, endpoint, cap);
        const amount = terms.accepts[0].amount;
        check(spent + BigInt(amount) <= total, 'Total USDC budget exceeded, including unconfirmed reservations. No payment was signed.');
        Object.assign(row, { status: 'reserved', reservation: amount, payer: account.address, invoice: terms.resource.url, model: terms.model });
        save(directory, state); // Never sign again once this reservation exists, even after a crash.
        options();
        const payload = await paymentClient.createPaymentPayload(terms);
        return finish(await call(payload), false);
      } catch (error) {
        if (error instanceof SafeError && !row.reservation) throw error;
        if (signal.aborted || /401/.test(error?.message ?? '')) throw error;
        // Only an unsigned call may recover an ambiguous paid delivery.
        await connect();
        return finish(await call(), !!row.reservation);
      }
    } finally {
      await remote?.close().catch(() => {});
      release();
    }
  }

  const server = new Server({ name: 'ask-expert', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ask_expert',
    description: 'Ask a stronger LLM when uncertain or stuck. Include relevant context, never credentials. Identical questions reuse the saved answer or recover the existing request.',
    inputSchema: { type: 'object', required: ['question'], additionalProperties: false, properties: { question: { type: 'string', minLength: 1, maxLength: 32768 } } },
  }] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const args = request.params.arguments;
      check(request.params.name === 'ask_expert' && args && Object.keys(args).length === 1 && typeof args.question === 'string' && args.question.trim() && args.question.length <= 32768,
        'ask_expert accepts only question: nonempty text up to 32768 characters.');
      const id = hash(args.question);
      if (!inFlight.has(id)) inFlight.set(id, ask(args.question).finally(() => inFlight.delete(id)));
      return await inFlight.get(id);
    } catch (error) { return errorResult(error instanceof SafeError ? error.message : RECOVER); }
  });
  await server.connect(new StdioServerTransport());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startBridge().catch(() => {
    process.stderr.write('Expert bridge could not start. Check the exclusive token/wallet configuration, positive spending caps, and private journal permissions.\n');
    process.exitCode = 1;
  });
}
