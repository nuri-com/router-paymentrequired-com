#!/usr/bin/env node
// Local stdio bridge. Only the Circle CLI accesses the operator's wallet session.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ORIGIN = process.env.NURI_ROUTER_ORIGIN ?? 'https://router.paymentrequired.com';
const GATEWAY_PATH = '/v1/gateway/chat/completions';
const WALLET = process.env.CIRCLE_WALLET_ADDRESS;
const CHAIN = process.env.CIRCLE_WALLET_CHAIN ?? 'BASE';
const MAX_USDC = process.env.NURI_ROUTER_MAX_USDC ?? '0.01';
const CIRCLE_BIN = process.env.CIRCLE_BIN ?? 'circle';
const STATE_DIR = process.env.NURI_ROUTER_STATE_DIR ?? join(homedir(), '.local', 'state', 'nuri-router-mcp');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECIMAL = /^\d+(?:\.\d{1,6})?$/;
class PublicError extends Error {}
const requireThat = (condition, message) => { if (!condition) throw new PublicError(message); };
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const outcome = (status, extra = {}) => ({ ...text({ status, ...extra }), ...(status === 'completed' || status === 'recovered' ? {} : { isError: true }) });

// Never expose subprocess stderr, stdout errors, command arguments or fetch errors.
const run = (args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(CIRCLE_BIN, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
    if (error) return reject(new Error('CLI failed'));
    try {
      const parsed = JSON.parse(stdout);
      if (!parsed || parsed.error || parsed.success === false || parsed.ok === false || !parsed.data) throw new Error('CLI failed');
      resolve(parsed.data);
    } catch { reject(new Error('CLI failed')); }
  });
});

function origin(value) {
  const url = new URL(value);
  requireThat((url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'Configure a bare HTTPS origin (HTTP is allowed only on loopback).');
  return url.origin;
}
function wallet() {
  requireThat(typeof WALLET === 'string' && /^0x[0-9a-f]{40}$/i.test(WALLET), 'Set CIRCLE_WALLET_ADDRESS to the funding wallet address.');
  return WALLET;
}
function requestId(value) {
  requireThat(typeof value === 'string' && UUID.test(value), 'request_id must be a private random UUIDv4. Reuse it for the same request.');
  return value.toLowerCase();
}
function bodyOf(args) {
  requireThat(typeof args.prompt === 'string' && args.prompt.trim().length > 0, 'prompt is required.');
  requireThat(args.system === undefined || typeof args.system === 'string', 'system must be text.');
  requireThat(args.model === undefined || (typeof args.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(args.model)), 'model must be a model id.');
  requireThat(args.max_tokens === undefined || (Number.isInteger(args.max_tokens) && args.max_tokens >= 1 && args.max_tokens <= 128), 'max_tokens must be an integer from 1 to 128.');
  const messages = [];
  if (args.system) messages.push({ role: 'system', content: args.system });
  messages.push({ role: 'user', content: args.prompt });
  const body = JSON.stringify({ model: args.model ?? 'subs/gpt-6-astra', messages, max_tokens: args.max_tokens ?? 64 });
  requireThat(Buffer.byteLength(body) <= 16384, 'Request body exceeds 16384 bytes.');
  return body;
}

function privateFile(stat, directory = false) {
  requireThat((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) && stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'Journal must be owned by this user with directory mode 0700 and file mode 0600.');
}
function journalPath(id) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  privateFile(lstatSync(STATE_DIR), true);
  return join(STATE_DIR, `${createHash('sha256').update(id).digest('hex')}.json`);
}
function readJournal(path, id) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    privateFile(fstatSync(fd));
    const record = JSON.parse(readFileSync(fd, 'utf8'));
    requireThat(record.version === 1 && record.request_id === id && typeof record.body === 'string' && origin(record.origin) === record.origin, 'Journal is invalid; reconcile it manually. No payment was started.');
    return record;
  } finally { closeSync(fd); }
}
function claimJournal(path, record) {
  let fd;
  try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  const directory = openSync(STATE_DIR, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
  // An immutable claim survives crashes, including a crash before CLI startup.
  // Once claimed, this ID can only use unsigned HTTP recovery, never another pay.
  return true;
}

const atomicOf = value => {
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw new Error('Invalid amount');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
};
const decimalOf = amount => `${amount / 1000000n}.${String(amount % 1000000n).padStart(6, '0')}`;
function answerOf(response, encodedReceipt, paymentAmount, recovery) {
  if (!recovery && typeof paymentAmount !== 'string') throw new Error('Missing payment amount');
  const receipt = JSON.parse(Buffer.from(encodedReceipt, 'base64').toString('utf8'));
  const info = response?.x402;
  const answer = response?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string' || !answer.length || response.error || !info || info.settled !== true ||
      receipt.success !== true || typeof receipt.transaction !== 'string' || !receipt.transaction ||
      receipt.transaction !== info.transaction || typeof info.payer !== 'string' || typeof info.network !== 'string' ||
      (receipt.payer !== undefined && receipt.payer.toLowerCase() !== info.payer.toLowerCase()) ||
      (receipt.network !== undefined && receipt.network !== info.network)) throw new Error('Invalid receipt or answer');
  if (typeof info.amount_atomic !== 'string' || !/^\d+$/.test(info.amount_atomic)) throw new Error('Invalid amount');
  const amount = BigInt(info.amount_atomic);
  if (amount <= 0n || (receipt.amount !== undefined && receipt.amount !== info.amount_atomic) || (paymentAmount !== undefined && atomicOf(paymentAmount) !== amount)) throw new Error('Invalid amount');
  if (recovery ? info.replayed !== true || atomicOf(info.charged_usdc) !== 0n : info.replayed !== false || atomicOf(info.charged_usdc) !== amount) throw new Error('Invalid charge');
  return { answer, model: response.model, usage: response.usage, paid_usdc: recovery ? '0.000000' : decimalOf(amount), original_paid_usdc: decimalOf(amount), rail: 'circle-gateway', transaction: receipt.transaction };
}

async function recover(record) {
  try {
    const res = await fetch(record.origin + GATEWAY_PATH, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': record.request_id },
      body: record.body, redirect: 'error', signal: AbortSignal.timeout(90000),
    });
    if (res.status === 200) return outcome('recovered', answerOf(await res.json(), res.headers.get('payment-response'), undefined, true));
    if (res.status === 402) return outcome('not_recoverable', { message: 'No cached answer was returned. This does not prove no payment occurred. Reconcile before creating a new request_id.' });
    const data = await res.json().catch(() => null);
    if (res.status === 400 && data?.error === 'idempotency_key_reused') return outcome('request_conflict');
    if (res.status === 502 && data?.error === 'upstream_failed') return outcome('unpaid_error', { message: 'The gateway reports no payment was submitted. This request_id remains recovery-only.' });
    return outcome('recovery_required', { http_status: res.status, message: 'The request is pending, expired, or needs reconciliation. No new payment was attempted.' });
  } catch {
    return outcome('recovery_required', { message: 'Recovery failed or returned an invalid answer/receipt. No new payment was attempted.' });
  }
}

const server = new Server({ name: 'NuriRouter', version: '1.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  {
    name: 'router_models', description: 'Free, no wallet required. List router catalog model ids and published pricing. The catalog may include models unavailable on the Gateway route.',
    inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Case-insensitive substring of model ids.' } } },
  },
  {
    name: 'router_balance', description: 'Read-only Circle Gateway and on-chain USDC balances. Requires CIRCLE_WALLET_ADDRESS.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'router_chat', description: `PAID, REAL MONEY. Requires a configured wallet. A new private request_id may spend up to ${MAX_USDC} USDC through Circle Gateway. Save and reuse that UUIDv4 for retries; existing IDs use zero-payment recovery only. Never create a new ID automatically after an ambiguous failure. Text only, 1-128 output tokens.`,
    inputSchema: { type: 'object', required: ['request_id', 'prompt'], properties: {
      request_id: { type: 'string', format: 'uuid', description: 'Caller-generated private random UUIDv4. Save before calling; reuse for this exact request. It is the private recovery capability, not the public server request ID.' },
      prompt: { type: 'string' }, model: { type: 'string', description: 'Gateway-supported model id. Default subs/gpt-6-astra.' },
      system: { type: 'string' }, max_tokens: { type: 'integer', minimum: 1, maximum: 128, default: 64 },
    } },
  },
  {
    name: 'router_recover', description: 'Zero-payment recovery using a journaled private request_id and its original body and origin. Sends unsigned HTTP with Idempotency-Key, never calls Circle or sends PAYMENT-SIGNATURE. No wallet configuration required. Recovery may be pending, unavailable, or expired (server cache is 24 hours).',
    inputSchema: { type: 'object', required: ['request_id'], properties: { request_id: { type: 'string', format: 'uuid' } } },
  },
] }));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args = {} } = request.params;
  try {
    if (name === 'router_models') {
      requireThat(args.filter === undefined || typeof args.filter === 'string', 'filter must be text.');
      const res = await fetch(origin(ORIGIN) + '/v1/models', { redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('Catalog unavailable');
      const catalog = await res.json();
      const ids = catalog.data.map(model => model.id);
      if (!ids.every(id => typeof id === 'string')) throw new Error('Invalid catalog');
      const models = ids.filter(id => id.toLowerCase().includes((args.filter ?? '').toLowerCase()));
      return text({ origin: origin(ORIGIN), total: ids.length, matched: models.length, models, tariff: catalog.pricing });
    }
    if (name === 'router_balance') {
      const address = wallet();
      const [gateway, vanilla] = await Promise.all([
        run(['gateway', 'balance', '--address', address, '--chain', CHAIN, '--output', 'json'], 60000),
        run(['wallet', 'balance', '--address', address, '--chain', CHAIN, '--output', 'json'], 60000),
      ]);
      atomicOf(gateway.total);
      if (!Array.isArray(vanilla.balances)) throw new Error('Invalid balances');
      const usdc = vanilla.balances.find(balance => balance.token?.symbol === 'USDC')?.amount ?? '0';
      atomicOf(usdc);
      return text({ wallet: address, chain: CHAIN, gateway_usdc: gateway.total, vanilla_usdc: usdc });
    }
    if (name === 'router_chat' || name === 'router_recover') {
      const id = requestId(args.request_id);
      const body = name === 'router_chat' ? bodyOf(args) : undefined;
      const path = journalPath(id);
      const previous = readJournal(path, id);
      if (previous) {
        if (body !== undefined && (previous.body !== body || previous.origin !== origin(ORIGIN))) return outcome('request_conflict', { message: 'This request_id belongs to a different body or origin. No payment was attempted.' });
        return await recover(previous);
      }
      if (name === 'router_recover') return outcome('unknown_request', { message: 'No local journal exists for this request_id. No payment was attempted.' });
      const address = wallet();
      requireThat(DECIMAL.test(MAX_USDC) && atomicOf(MAX_USDC) > 0n, 'NURI_ROUTER_MAX_USDC must be a positive USDC amount with at most six decimals.');
      const record = { version: 1, request_id: id, origin: origin(ORIGIN), body, wallet: address, chain: CHAIN };
      if (!claimJournal(path, record)) {
        const winner = readJournal(path, id);
        if (!winner || winner.body !== body || winner.origin !== record.origin) return outcome('request_conflict');
        return await recover(winner);
      }
      try {
        const data = await run([
          'services', 'pay', record.origin + GATEWAY_PATH, '-X', 'POST', '--address', address, '--chain', CHAIN,
          '--max-amount', MAX_USDC, '--header', `Idempotency-Key: ${id}`, '--timeout', '120', '--data', body, '--output', 'json',
        ], 300000);
        return outcome('completed', answerOf(data.response, data.payment?.receipt, data.payment?.amount, false));
      } catch {
        return outcome('recovery_required', { message: 'Payment or delivery is unconfirmed. Use router_recover with the same request_id. Never automatically create a new ID or pay again.' });
      }
    }
    throw new PublicError('Unknown tool.');
  } catch (error) {
    return outcome('error', { message: error instanceof PublicError ? error.message : 'Operation failed. No automatic retry was made. If this was a paid request, use router_recover with the original request_id.' });
  }
});
await server.connect(new StdioServerTransport());
