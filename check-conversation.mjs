// Explicit live proof: three sequential turns, no automatic payment retry.
// Exact EIP-3009 invoices: this script never approves tokens or funds a Gateway.
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { attachPaymentToMeta, extractPaymentResponseFromMeta } from '@x402/mcp';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { createPublicClient, http, parseAbi, parseEventLogs, formatUnits, getAddress } from 'viem';
import { createCircleSigner, BASE_USDC, SELLER } from './circle-signer.mjs';

const ORIGIN = 'https://x402-direct.46-225-27-102.sslip.io';
const WALLET = '0x6f3aeb141dada22a3f84263fe66b60c019355be2';
const MODEL_BUDGET = 30000n; // 0.03 USDC plus separately measured setup gas, within the 0.05 total target.
const PAY = process.argv.includes('--pay');
const run = process.env.POC_RUN ?? 'circle-conversation';
assert.match(run, /^[a-z0-9-]{1,64}$/);
const dir = new URL(`./proofs/${run}/`, import.meta.url);
process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = name => new URL(name, dir);
const save = (name, value, once = false) => writeFileSync(file(name), JSON.stringify(value, (_k,v) => typeof v === 'bigint' ? v.toString() : v, 2), { mode: 0o600, flag: once ? 'wx' : 'w' });
const chain = createPublicClient({ transport: http('https://mainnet.base.org', { timeout: 20000, retryCount: 0 }) });
const mcp = new Client({ name: 'circle-wallet-paid-conversation-proof', version: '1.0.0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`)));
const catalog = (await mcp.callTool({ name: 'list_models', arguments: {} })).structuredContent;
assert.ok(catalog?.data?.length > 0);
assert.deepEqual(catalog.pricing, { currency: 'USDC', input_per_million: '1', output_per_million: '3', request_fee: '0.002', max_authorized_usdc: '0.01', version: 'beta-1' });
for (const model of catalog.data) {
  assert.equal(model.payment.network, 'eip155:8453');
  assert.equal(model.payment.gatewayDepositRequired, false);
  assert.equal(model.payment.restrictedPayer, false);
  assert.equal(model.payment.scheme, 'exact');
}
console.log(JSON.stringify({ endpoint: `${ORIGIN}/mcp`, models: catalog.data.map(m => m.id), mode: PAY ? 'live_paid_three_turns' : 'discovery_only' }));
if (!PAY) { await mcp.close(); process.exit(0); }
assert.equal(existsSync(file('intent.json')), false, 'An earlier run exists. Reconcile its exact rows/transactions before anything is signed again.');
// EIP-3009 exact payments need no token approval or Gateway deposit.
save('intent.json', { state: 'three_turn_test_in_progress_no_blind_retries', wallet: WALLET, modelBudgetAtomic: MODEL_BUDGET, createdAt: new Date().toISOString() }, true);
const prompts = [
  'We are building an agent-first LLM router. Bring your wallet, choose a model, pay actual input/output usage using x402. No router account, API key, subscription or Gateway topup. Text-only chat; Base USDC; native MCP and OpenAI-style HTTP. Suggest ONE short English headline and ONE plain subheading for the project landing page. CTA is Connect your agent. No invented users or untested capabilities. Keep under 60 words.',
  'Continue from your suggested headline. Write three short getting-started steps. The router first prepares the answer privately and calculates the real input/output token invoice. A compatible agent signs that exact Base USDC amount within its budget; payment releases the answer. Beta tariff: 1 USDC per million input tokens, 3 per million output tokens, plus 0.002 USDC per completed request. Mention the tariff plainly. Under 90 words.',
  'Review our pitch from this conversation. Return four short bullets: the useful benefit, one wallet/payment compatibility limitation to disclose, one measurable check before advertising, and a truthful final CTA. Do not invent test results. Under 100 words.',
];
const messages = [];
const results = [];
let spent = 0n;
try {
  for (let index = 0; index < prompts.length; index++) {
    const model = catalog.data[index === 2 ? catalog.data.length - 1 : 0].id;
    messages.push({ role: 'user', content: prompts[index] });
    const body = { model, messages: structuredClone(messages), max_tokens: 192, stream: false };
    const recovery = randomUUID();
    const args = { model, messages: body.messages, max_tokens: body.max_tokens, request_id: recovery };
    const via = index === 1 ? 'http' : 'mcp';
    const resourceUrl = `${ORIGIN}${via === 'http' ? '/v1/chat/completions' : '/mcp'}`;
    let required;
    if (via === 'mcp') {
      const r = await mcp.callTool({ name: 'chat', arguments: args }, undefined, { timeout: 240000 });
      assert.equal(r.isError, true);
      required = r.structuredContent;
    } else {
      const r = await fetch(resourceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': recovery }, body: JSON.stringify(body) });
      assert.equal(r.status, 402);
      required = decodePaymentRequiredHeader(r.headers.get('PAYMENT-REQUIRED'));
    }
    assert.equal(required.x402Version, 2);
    const invoiceUrl = new URL(required.resource.url);
    assert.equal(invoiceUrl.origin, ORIGIN);
    assert.equal(invoiceUrl.pathname, new URL(resourceUrl).pathname);
    assert.ok(invoiceUrl.searchParams.get('invoice'), 'Private invoice capability required');
    const accepted = required.accepts.find(a => a.scheme === 'exact' && a.network === 'eip155:8453');
    assert.ok(accepted, 'An exact invoice for completed token usage is required');
    assert.equal(getAddress(accepted.asset), getAddress(BASE_USDC));
    assert.equal(getAddress(accepted.payTo), getAddress(SELLER));
    assert.equal(accepted.extra.name, 'USD Coin');
    assert.equal(accepted.extra.version, '2');
    assert.ok(BigInt(accepted.amount) <= 10000n && spent + BigInt(accepted.amount) <= MODEL_BUDGET);
    const prefix = `round-${index + 1}`;
    const signer = createCircleSigner({ address: WALLET, maxAtomic: accepted.amount, scheme: 'exact', onBeforeSign: value => save(`${prefix}-intent.json`, { state: 'about_to_sign_once', model, via, ...value }, true) });
    const partial = await new ExactEvmScheme(signer).createPaymentPayload(2, accepted);
    const payment = { ...partial, accepted, resource: required.resource };
    save(`${prefix}-private.json`, { state: 'about_to_submit_once', payment, args, body, resourceUrl, recovery });
    const invoke = async () => {
      if (via === 'mcp') {
        const result = await mcp.callTool(attachPaymentToMeta({ name: 'chat', arguments: args }, payment), undefined, { timeout: 240000 });
        assert.notEqual(result.isError, true, result.structuredContent?.error ?? 'MCP returned an error; inspect the private request journal');
        return { completion: result.structuredContent, receipt: extractPaymentResponseFromMeta(result), billedNow: result._meta?.['x402/billing']?.chargedUSDC };
      }
      const response = await fetch(resourceUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': recovery, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payment) }, body: JSON.stringify(body), signal: AbortSignal.timeout(240000) });
      const completion = await response.json();
      assert.equal(response.status, 200, typeof completion.error === 'string' ? completion.error : 'Paid HTTP request failed; inspect private journal');
      return { completion, receipt: decodePaymentResponseHeader(response.headers.get('PAYMENT-RESPONSE')), billedNow: response.headers.get('X-Charged-USDC') };
    };
    const answer = await invoke();
    save(`${prefix}-answer.json`, answer);
    assert.equal(answer.receipt?.success, true);
    assert.equal(answer.receipt.network, 'eip155:8453');
    assert.match(answer.receipt.transaction, /^0x[0-9a-fA-F]{64}$/);
    const usage = answer.completion.usage;
    const input = usage?.prompt_tokens ?? usage?.input_tokens;
    const output = usage?.completion_tokens ?? usage?.output_tokens;
    assert.ok(Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0, 'Actual split provider usage required');
    const expected = 2000n + BigInt(input) + 3n * BigInt(output);
    assert.equal(expected, BigInt(accepted.amount), 'Exact invoice must equal actual token usage');
    const tx = await chain.getTransactionReceipt({ hash: answer.receipt.transaction });
    assert.equal(tx.status, 'success');
    const transfers = parseEventLogs({ abi: parseAbi(['event Transfer(address indexed from,address indexed to,uint256 value)']), logs: tx.logs.filter(l => getAddress(l.address) === getAddress(BASE_USDC)), strict: false });
    const debit = transfers.filter(t => getAddress(t.args.from) === getAddress(WALLET)).reduce((s,t) => s + t.args.value, 0n);
    const received = transfers.filter(t => getAddress(t.args.to) === getAddress(SELLER)).reduce((s,t) => s + t.args.value, 0n);
    assert.equal(debit, expected, 'On-chain wallet debit must equal the actual token invoice, not its ceiling');
    assert.ok(received > 0n && received <= debit);
    assert.equal(new Set(results.map(r => r.transaction)).has(answer.receipt.transaction), false);
    spent += debit;
    assert.ok(spent <= MODEL_BUDGET);
    const replay = await invoke(); // Known confirmed payment only; never signs again.
    assert.equal(replay.receipt.transaction, answer.receipt.transaction);
    assert.equal(replay.completion.choices[0].message.content, answer.completion.choices[0].message.content);
    assert.equal(replay.billedNow, '0', 'Recovery must explicitly report zero new charge');
    const text = answer.completion.choices[0].message.content;
    messages.push({ role: 'assistant', content: text });
    results.push({ turn: index + 1, interface: via, model, network: answer.receipt.network, returned_model: answer.completion.model, input_tokens: input, output_tokens: output, billed_usdc: formatUnits(debit, 6), seller_received_usdc: formatUnits(received, 6), authorized_usdc: formatUnits(BigInt(accepted.amount),6), client_budget_usdc: '0.01', transaction: answer.receipt.transaction, block: tx.blockNumber.toString(), answer: text, replay_cost_usdc: '0' });
    save('results.json', { results, total_usdc: formatUnits(spent,6) });
    console.log(JSON.stringify(results.at(-1)));
  }
  assert.equal(results.length, 3);
  save('public-proof.json', { status: 'verified', protocol: 'x402-v2-exact-after-answer', network: 'eip155:8453', gateway_deposit: false, results, total_usdc: formatUnits(spent,6) });
  console.log(JSON.stringify({ completed: results.length, unique_payments: new Set(results.map(r=>r.transaction)).size, total_usdc: formatUnits(spent,6), proof: file('public-proof.json').pathname }));
} catch (error) {
  save('stopped.json', { error: error.message, completed: results.length, verifiedSpentAtomic: spent, action: 'Reconcile exact signed request and on-chain transaction before any new payment. Do not rerun --pay.' });
  throw error;
} finally { await mcp.close(); }
