#!/usr/bin/env node
// NuriRouter — local MCP bridge to https://router.paymentrequired.com
//
// Why this exists: an ordinary MCP client cannot sign an x402 payment, so the
// remote `chat` tool can only be *discovered* by one, never paid. This stdio
// server sits next to the agent, exposes the same surface, and pays the paid
// call from the operator's own Circle agent wallet through the `circle` CLI.
//
// Free tools (no money, no wallet): list_models, quote.
// Paid tool (real USDC): chat — one Gateway-rail payment per answer, capped.
//
// The wallet is addressed by ADDRESS only; no key material is read, held or
// passed here. The CLI signs remotely under the operator's own session.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { execFile } from 'node:child_process';

const ORIGIN = process.env.NURI_ROUTER_ORIGIN ?? 'https://router.paymentrequired.com';
const GATEWAY_PATH = '/v1/gateway/chat/completions';
const WALLET = process.env.CIRCLE_WALLET_ADDRESS ?? '0x6f3aeb141dada22a3f84263fe66b60c019355be2';
const CHAIN = process.env.CIRCLE_WALLET_CHAIN ?? 'BASE';
// Hard per-call ceiling. The Gateway rail is a fixed 0.01 USDC per answer; this
// cap is the operator's own guard, not the price.
const MAX_USDC = process.env.NURI_ROUTER_MAX_USDC ?? '0.01';
const CIRCLE_BIN = process.env.CIRCLE_BIN ?? 'circle';

const run = (bin, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && !stdout) return reject(new Error(`${bin} failed: ${(stderr || error.message).slice(0, 400)}`));
    resolve(stdout);
  });
});

const getJson = async path => {
  const res = await fetch(ORIGIN + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
};

const text = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

const server = new Server({ name: 'NuriRouter', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'router_models',
      description: 'Free. List every model the paymentrequired.com router sells, with its tariff and limits. No payment, no wallet.',
      inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Optional substring to narrow the model ids (e.g. "claude", "kimi", "gpt-5").' } } },
    },
    {
      name: 'router_balance',
      description: 'Free. The operator wallet balances that would fund a paid call: Circle Gateway balance (used by router_chat) and vanilla on-chain USDC. Reads only.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'router_chat',
      description: `PAID, REAL MONEY. Ask a model through the router and pay ${MAX_USDC} USDC max from the operator's own Circle agent wallet (Gateway rail, fixed 0.01 USDC per answer). Text only, max_tokens 1-128. Each call settles once; there is no free retry.`,
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', description: 'The question or instruction for the model.' },
          model: { type: 'string', description: 'Model id from router_models. Defaults to subs/gpt-6-astra.' },
          system: { type: 'string', description: 'Optional system instruction.' },
          max_tokens: { type: 'integer', minimum: 1, maximum: 128, description: 'Requested output tokens, 1-128 (Gateway rail limit). Default 64.' },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args = {} } = request.params;
  try {
    if (name === 'router_models') {
      const catalog = await getJson('/v1/models');
      let ids = catalog.data.map(m => m.id);
      if (typeof args.filter === 'string' && args.filter.length) {
        const needle = args.filter.toLowerCase();
        ids = ids.filter(id => id.toLowerCase().includes(needle));
      }
      return text({ origin: ORIGIN, total: catalog.data.length, matched: ids.length, models: ids, tariff: catalog.pricing, gateway_fixed_price_usdc: '0.010000' });
    }

    if (name === 'router_balance') {
      const [gw, vanilla] = await Promise.all([
        run(CIRCLE_BIN, ['gateway', 'balance', '--address', WALLET, '--chain', CHAIN, '--output', 'json'], 60000),
        run(CIRCLE_BIN, ['wallet', 'balance', '--address', WALLET, '--chain', CHAIN, '--output', 'json'], 60000),
      ]);
      const gwData = JSON.parse(gw).data;
      const usdc = (JSON.parse(vanilla).data.balances ?? []).find(b => b.token?.symbol === 'USDC');
      return text({
        wallet: WALLET, chain: CHAIN,
        gateway_usdc: gwData.total,
        gateway_calls_left_at_1_cent: Math.floor(Number(gwData.total) / 0.01),
        vanilla_usdc: usdc?.amount ?? '0',
      });
    }

    if (name === 'router_chat') {
      const prompt = args.prompt;
      if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
      const messages = [];
      if (typeof args.system === 'string' && args.system.length) messages.push({ role: 'system', content: args.system });
      messages.push({ role: 'user', content: prompt });
      const body = {
        model: typeof args.model === 'string' && args.model.length ? args.model : 'subs/gpt-6-astra',
        messages,
        max_tokens: Number.isInteger(args.max_tokens) ? Math.min(Math.max(args.max_tokens, 1), 128) : 64,
      };
      const out = await run(CIRCLE_BIN, [
        'services', 'pay', ORIGIN + GATEWAY_PATH,
        '-X', 'POST',
        '--address', WALLET,
        '--chain', CHAIN,
        '--max-amount', MAX_USDC,
        '--data', JSON.stringify(body),
        '--output', 'json',
      ], 300000);
      const parsed = JSON.parse(out);
      if (parsed.error) throw new Error(`payment or call failed: ${JSON.stringify(parsed.error).slice(0, 400)}`);
      const response = parsed.data?.response ?? parsed.data;
      const answer = response?.choices?.[0]?.message?.content;
      if (typeof answer !== 'string') throw new Error('paid call returned no answer; inspect ~/.circle-cli/payments before retrying');
      return text({
        answer,
        model: response.model,
        usage: response.usage,
        paid_usdc: '0.010000',
        rail: 'circle-gateway',
        wallet: WALLET,
        payment: parsed.data?.payment ?? null,
      });
    }

    throw new Error(`unknown tool ${name}`);
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: String(error.message ?? error).slice(0, 600) }] };
  }
});

await server.connect(new StdioServerTransport());
