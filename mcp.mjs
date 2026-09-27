// Native paid MCP surface for the x402 LLM router.
//
// Free: initialize, notifications/initialized, tools/list (MCP SDK), plus the
// `list_models` and `quote` tools.
// Paid: `chat`. The payment travels in tools/call params._meta["x402/payment"]
// and is handed to the SAME core.executePaid() the HTTP endpoint uses, through
// the identical base64 envelope the HTTP path already speaks. This module never
// verifies, signs or settles anything itself (no createPaymentWrapper): it only
// translates wire formats, so there is exactly one settlement path.
//
// Streamable HTTP in stateless mode: a fresh McpServer + transport per request,
// JSON responses only (no SSE) and no `stream: true` upstream requests, so the
// buffered OpenAI JSON body cannot fail to parse after a settlement.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { attachPaymentResponseToMeta, createToolResourceUrl, extractPaymentFromMeta } from '@x402/mcp';
import { z } from 'zod';

export const MCP_PATH = '/mcp';
export const PAID_TOOL = 'chat';
export const FREE_TOOLS = ['list_models', 'quote'];
export const TOOL_NAMES = [...FREE_TOOLS, PAID_TOOL];

const FALLBACK_LIMITS = { messages: 16, outputTokens: 512, requestBytes: 16384 };
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;
const JSONRPC = { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null };

// Output schema for the priced answer: the buffered OpenAI completion body is
// the structuredContent, and content[0].text repeats the model answer.
const completionChoices = z.array(z.object({
  message: z.object({ role: z.string().optional(), content: z.string().min(1) }).passthrough(),
}).passthrough()).min(1);

// Output schema for the free quote / native 402 payload.
const acceptSchema = z.object({
  scheme: z.string(), network: z.string(), asset: z.string(), amount: z.string(),
  payTo: z.string(), maxTimeoutSeconds: z.number().int(),
}).passthrough();
const paymentRequiredSchema = z.object({
  x402Version: z.number().int(),
  resource: z.object({ url: z.string().url() }).passthrough(),
  accepts: z.array(acceptSchema).min(1),
}).passthrough();
// The L402 (Lightning) challenge travels in the same 402 as the x402 one when the
// rail is enabled: an opaque 48-hex macaroon token plus a BOLT11 invoice for the
// metered answer. Paying it and retrying with the preimage is the whole protocol.
const l402Schema = z.object({
  protocol: z.string().optional(), scheme: z.string().optional(), unit: z.string().optional(),
  macaroon: z.string().optional(), invoice: z.string().optional(), payment_hash: z.string().optional(),
  amount_sats: z.number().int().optional(), amount_usdc: z.string().optional(), settle_mode: z.string().optional(),
}).passthrough();

// The free `quote` tool may return either a payable PaymentRequired (legacy) or a
// non-payable estimate (exact-after-answer, which has no `accepts` until the answer
// exists). One generic object schema admits both; every field is optional.
const quoteOutputSchema = z.object({
  x402Version: z.number().int().optional(),
  resource: paymentRequiredSchema.shape.resource.optional(),
  accepts: z.array(acceptSchema).optional(),
  model: z.string().optional(),
  pricing: z.object({}).passthrough().optional(),
  max_cost_usdc: z.string().optional(),
  flow: z.string().optional(),
  l402: l402Schema.optional(),
}).passthrough();

// A tool that can return structuredContent MUST declare an outputSchema that
// admits every structuredContent it returns: the MCP SDK client validates the
// structured content against the declared schema even when isError is true, and
// it silently drops any outputSchema that is not a plain object schema (so
// z.union cannot be used here). The two payloads chat can return are therefore
// both optional branches of one object schema; the handler always sets exactly
// one of them.
const paidOutputSchema = z.object({
  choices: completionChoices.optional(),
  x402Version: paymentRequiredSchema.shape.x402Version.optional(),
  resource: paymentRequiredSchema.shape.resource.optional(),
  accepts: paymentRequiredSchema.shape.accepts.optional(),
  l402: l402Schema.optional(),
}).passthrough();

const modelListSchema = z.object({
  object: z.literal('list'),
  data: z.array(z.object({ id: z.string().min(1) }).passthrough()).min(1),
}).passthrough();

const errorResult = text => ({ content: [{ type: 'text', text }], isError: true });
const jsonText = value => [{ type: 'text', text: JSON.stringify(value) }];

/**
 * Builds the MCP server exposing exactly three tools: list_models (free),
 * quote (free) and chat (paid through core.executePaid, never settled twice).
 * Arguments are validated against the declared schemas by the SDK before the
 * handler runs, so an invalid call can never reach a settlement.
 */
export function createMcpServer(core) {
  for (const member of ['executePaid', 'getPaymentRequired', 'models', 'mcpEndpoint']) {
    if (!core?.[member]) throw new Error(`createMcpServer requires core.${member}`);
  }
  const priced = core.models.data?.[0];
  if (!priced?.id) throw new Error('createMcpServer requires core.models with one priced model');
  // Every configured model id is selectable; the SDK schema rejects an unpriced
  // model before the handler can reach a payment or a settlement.
  const pricedModels = core.models.data.map(model => model.id).filter(id => typeof id === 'string' && id.length);
  const modelSchema = z.enum(pricedModels);
  const limits = { ...FALLBACK_LIMITS, ...(priced.limits ?? {}) };
  const pricing = core.models.pricing;
  const priceText = pricing
    ? `metered ${pricing.input_per_million} USDC per million input tokens + ${pricing.output_per_million} USDC per million output tokens + ${pricing.request_fee} USDC per request, charged after the answer from the provider's reported usage (the signed ${pricing.max_authorized_usdc} USDC ceiling is an authorization limit, not a price)`
    : `${priced.payment?.priceUSDC ?? 'the quoted'} USDC per completed response`;
  // One paid resource URL, shared verbatim with the HTTP path: the core binds a
  // payment to it and rejects any envelope signed for a different resource.
  try { new URL(core.mcpEndpoint); } catch { throw new Error('createMcpServer requires an absolute core.mcpEndpoint'); }
  const resourceUrl = createToolResourceUrl(PAID_TOOL, core.mcpEndpoint);

  const l402Text = core.l402
    ? ' Select payment_rail="l402" before generating an answer to receive only a Lightning challenge. Pay its BOLT11 invoice, then repeat the identical call with _meta["l402/authorization"] = "<macaroon>:<preimage>" (the "L402 " prefix is optional here). Omit payment_rail for x402. Never switch rails for an issued invoice.'
    : '';
  const chatInputSchema = z.object({
    model: modelSchema.optional(),
    messages: z.array(z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string().min(1).max(limits.requestBytes),
    }).strict()).min(1).max(limits.messages),
    max_tokens: z.number().int().min(1).max(limits.outputTokens).optional(),
    request_id: z.string().regex(IDEMPOTENCY_KEY).optional(),
    payment_rail: z.enum(['x402', 'l402']).optional(),
  }).strict();

  const server = new McpServer(
    { name: 'llm-x402-router', version: '0.1.0' },
    { instructions: `Paid completion over x402. Priced models: ${pricedModels.join(', ')} (pass model to choose one; it defaults to ${priced.id}). Free tools: ${FREE_TOOLS.join(', ')}. Call ${PAID_TOOL} without _meta["x402/payment"] to get the PaymentRequired quote as an isError result, then repeat the identical call with _meta["x402/payment"] = PaymentPayload.` },
  );

  server.registerTool('list_models', {
    title: 'List priced models',
    description: 'Free. The models this router prices, with payment requirements and request limits.',
    outputSchema: modelListSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => ({ content: jsonText(core.models), structuredContent: core.models }));

  server.registerTool('quote', {
    title: 'Free payment quote',
    description: `Free. The exact PaymentRequired (network, asset, amount, payTo, timeout) for the paid chat tool, for the selected model (default ${priced.id}). In the exact-after-answer mode this returns a non-payable estimate instead: the exact amount can only be quoted after the answer has been generated and metered. Calling this never charges anything.`,
    inputSchema: z.object({ model: modelSchema.optional() }).strict(),
    outputSchema: quoteOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => {
    const quote = core.estimateQuote ? core.estimateQuote(args.model ?? priced.id) : core.getPaymentRequired(resourceUrl, args.model ?? priced.id);
    return { content: jsonText(quote), structuredContent: quote };
  });

  server.registerTool(PAID_TOOL, {
    title: 'Paid chat completion',
    description: `Paid: ${priceText} for the selected model (default ${priced.id}). Text-only messages (${limits.messages} max), ${limits.outputTokens} output tokens max, ${limits.requestBytes} input bytes max, no streaming. Call with no _meta["x402/payment"] to receive the PaymentRequired quote as an isError result; repeat the identical call with _meta["x402/payment"] = PaymentPayload.${l402Text} Pass request_id to make retries idempotent: the same request_id returns the same answer and receipt with X-Charged-USDC 0 and no second settlement.`,
    inputSchema: chatInputSchema,
    outputSchema: paidOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args, extra) => {
    const model = args.model ?? priced.id;
    const body = { model, messages: args.messages, stream: false, ...(args.max_tokens === undefined ? {} : { max_tokens: args.max_tokens }) };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > limits.requestBytes) return errorResult(`Request is ${bytes} bytes; the priced limit is ${limits.requestBytes} bytes. No payment was settled.`);
    const payment = extractPaymentFromMeta(extra);
    // The Lightning proof rides in its own _meta key: `L402 <token>:<preimage>`, or
    // the bare `<token>:<preimage>` (normalized to the header form the core speaks).
    const rawL402 = extra?._meta?.['l402/authorization'];
    const l402Header = typeof rawL402 === 'string' && rawL402.trim().length
      ? (/^L402(?:\s|$)/i.test(rawL402.trim()) ? rawL402.trim() : `L402 ${rawL402.trim()}`)
      : undefined;
    // Always delegate to the shared core. With no payment it returns the native
    // PaymentRequired (plus the L402 challenge when that rail is enabled); in the
    // exact-after-answer mode that call also prepares the bounded answer and quotes
    // the ACTUAL metered amount, so the retry below must carry the private invoice
    // URL or the L402 macaroon the challenge returned. With a payment it goes
    // through the one settlement path and can never settle twice.
    const result = await core.executePaid({
      body,
      paymentHeader: payment ? encodePaymentSignatureHeader(payment) : undefined,
      l402Header,
      resourceUrl,
      idempotencyKey: args.request_id,
      paymentRail: args.payment_rail,
    });
    return toToolResult(result);
  });

  return server;
}

/**
 * Mounts POST /mcp on an express app. Must be registered BEFORE the app's
 * 404 catch-all. Stateless: one fresh server + transport per request.
 */
export function mountMcp(app, core) {
  const handler = async (req, res) => {
    const server = createMcpServer(core);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json(JSONRPC);
      await transport.close().catch(() => {});
    }
  };
  app.post(MCP_PATH, handler);
  app.all(MCP_PATH, (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32600, message: 'MCP streamable HTTP endpoint accepts POST only' }, id: null }));
  return app;
}

// A native 402: a payment WAS requested, so it is an isError result carrying the
// PaymentRequired as both structuredContent and JSON text (no protocol error).
function paymentRequiredResult(paymentRequired) {
  return { content: jsonText(paymentRequired), structuredContent: paymentRequired, isError: true };
}

// Maps the shared core's HTTP-style result onto MCP. Never calls the core twice,
// so a failure here can never create a second payment.
function toToolResult(result) {
  const { status, headers = {}, body } = result ?? {};
  if (status === 200) return settledResult(headers, body);
  if (status === 402 && body?.l402 && !headers['PAYMENT-REQUIRED']) {
    return paymentRequiredResult({ l402: body.l402, payment_rail: 'l402' });
  }
  if (status === 402 && headers['PAYMENT-REQUIRED']) {
    const decoded = decodePaymentRequiredHeader(headers['PAYMENT-REQUIRED']);
    const record = typeof body === 'object' && body !== null ? body : {};
    // The L402 (Lightning) challenge is part of the SAME 402 and describes the SAME
    // withheld answer, so it is attached next to the x402 requirement rather than
    // being a second payment protocol to negotiate.
    const challenge = record.l402 ? { ...decoded, l402: record.l402 } : decoded;
    // The plain "pay me" challenge is returned verbatim (legacy zero-signature shape
    // unchanged); an informative reason is only attached when there is one.
    return paymentRequiredResult(record.error && record.error !== 'payment_required' ? { ...challenge, error: record.error } : challenge);
  }
  // Every other failure is reported as an informative tool error with no new
  // payment requirement, so an x402 client cannot settle by retrying it.
  const error = typeof body === 'object' && body !== null ? body.error : undefined;
  const requestId = typeof body === 'object' && body !== null ? body.requestId : undefined;
  return errorResult(`${error ?? 'Request rejected'} (HTTP ${status}${requestId ? `, request_id ${requestId}` : ''}). No new payment is requested; do not retry with a fresh payment until the request is fixed.`);
}

function settledResult(headers, body) {
  let completion;
  try {
    completion = JSON.parse(typeof body === 'string' ? body : JSON.stringify(body));
  } catch {
    return errorResult('The charged response was not valid JSON; the answer and receipt are retained for reconciliation. Do not pay again.');
  }
  const answer = completion?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string' || answer.length === 0) {
    return errorResult('The charged response contained no answer; it is retained for reconciliation. Do not pay again.');
  }
  let toolResult = { content: [{ type: 'text', text: answer }], structuredContent: completion };
  if (headers['PAYMENT-RESPONSE']) toolResult = attachPaymentResponseToMeta(toolResult, decodePaymentResponseHeader(headers['PAYMENT-RESPONSE']));
  // Billing metadata mirrors the HTTP headers of this very settlement: the amount
  // charged for THIS call (0 for a cached/idempotent replay, never a second charge)
  // and the request id that recovers it. The itemised invoice stays in
  // structuredContent, where a replay keeps the original usage and amount.
  if (headers['X-Charged-USDC'] !== undefined || (headers['X-Request-ID'] !== undefined && headers['X-Charged-Sats'] === undefined)) {
    toolResult._meta = { ...(toolResult._meta ?? {}), 'x402/billing': {
      chargedUSDC: headers['X-Charged-USDC'] ?? null,
      requestId: headers['X-Request-ID'] ?? null,
    } };
  }
  // The Lightning variant of the same billing note: sats charged for THIS call
  // (0 for a paid replay), never a second invoice.
  if (headers['X-Charged-Sats'] !== undefined) {
    toolResult._meta = { ...(toolResult._meta ?? {}), 'l402/billing': {
      chargedSats: headers['X-Charged-Sats'],
      requestId: headers['X-Request-ID'] ?? null,
    } };
  }
  return toolResult;
}
