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
import { readBearerToken } from './credit-health.mjs';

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
}).passthrough();

const modelListSchema = z.object({
  object: z.literal('list'),
  data: z.array(z.object({ id: z.string().min(1) }).passthrough()),
}).passthrough();

const errorResult = text => ({ content: [{ type: 'text', text }], isError: true });
const jsonText = value => [{ type: 'text', text: JSON.stringify(value) }];

/**
 * Builds the MCP server exposing exactly three tools: list_models (free),
 * quote (free) and chat (paid through core.executePaid, never settled twice).
 * Arguments are validated against the declared schemas by the SDK before the
 * handler runs, so an invalid call can never reach a settlement.
 */
export function createMcpServer(core, { expertOnly = false, tokenAccess = false, ownerAccess = false, apiKey = null, prepaidCred = null, prepaidAccount = null } = {}) {
  for (const member of ['executePaid', 'getPaymentRequired', 'models', 'mcpEndpoint']) {
    if (!core?.[member]) throw new Error(`createMcpServer requires core.${member}`);
  }
  const priced = core.models.data?.[0];
  if (!priced?.id) throw new Error('createMcpServer requires core.models with one priced model');
  // Every configured model id is selectable; the SDK schema rejects an unpriced
  // model before the handler can reach a payment or a settlement.
  const pricedModels = core.models.data.map(model => model.id).filter(id => typeof id === 'string' && id.length);
  // Configured IDs remain accepted for paid-answer recovery, but are not an
  // availability recommendation. Only list_models publishes the current subset.
  const modelSchema = core.availableModels
    ? z.string().refine(id => pricedModels.includes(id), 'Unknown model; call list_models')
    : z.enum(pricedModels);
  const defaultNote = core.availableModels ? '; select a model from list_models explicitly' : ` (default ${priced.id})`;
  const limits = { ...FALLBACK_LIMITS, ...(priced.limits ?? {}) };
  const pricing = core.models.pricing;
  const priceText = core.tariffs
    ? `metered at the selected model's rates from quote or list_models, using actual provider token usage; the ${pricing.max_authorized_usdc} USDC ceiling is a budget limit, not a flat price`
    : pricing
    ? `metered ${pricing.input_per_million} USDC per million input tokens + ${pricing.output_per_million} USDC per million output tokens + ${pricing.request_fee} USDC per request, charged after the answer from the provider's reported usage (the signed ${pricing.max_authorized_usdc} USDC ceiling is an authorization limit, not a price)`
    : `${priced.payment?.priceUSDC ?? 'the quoted'} USDC per completed response`;
  // One paid resource URL, shared verbatim with the HTTP path: the core binds a
  // payment to it and rejects any envelope signed for a different resource.
  try { new URL(core.mcpEndpoint); } catch { throw new Error('createMcpServer requires an absolute core.mcpEndpoint'); }
  const resourceUrl = createToolResourceUrl(PAID_TOOL, core.mcpEndpoint);

  const chatInputSchema = z.object({
    model: core.availableModels ? modelSchema : modelSchema.optional(),
    messages: z.array(z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string().min(1),
    }).strict()).min(1),
    max_tokens: z.number().int().min(1).optional(),
    max_completion_tokens: z.number().int().min(1).optional(),
    reasoning_effort: z.enum(['minimal', 'low', 'medium', 'high', 'max', 'xhigh']).optional(),
    reasoning: z.object({ effort: z.enum(['minimal', 'low', 'medium', 'high', 'max', 'xhigh']).optional(), max_tokens: z.number().int().min(1).optional(), exclude: z.boolean().optional() }).strict().optional(),
    thinking: z.object({ type: z.enum(['enabled', 'disabled', 'adaptive']), budget_tokens: z.number().int().min(1).optional() }).strict().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    request_id: z.string().regex(IDEMPOTENCY_KEY).optional(),
  }).strict();

  const server = new McpServer(
    { name: 'llm-x402-router', version: core.version ?? '0.1.0' },
    { instructions: core.askExpert
      ? 'Use ask_expert when you are uncertain, stuck, or need a stronger LLM to check your work. Supply one self-contained question with relevant context, never credentials. The router selects an available expert. Token access does not charge the caller; otherwise the client wallet handles x402 within its spending policy. Retain request_id across retries; never pay again after an ambiguous outcome.'
      : core.availableModels
      ? 'Call list_models for currently available models. Pass an explicit model to chat and repeat that same model for paid recovery. Empty list means no fresh availability evidence; do not infer availability from accepted request IDs.'
      : `Paid completion over x402. Priced models: ${pricedModels.join(', ')} (pass model to choose one; it defaults to ${priced.id}). Free tools: ${FREE_TOOLS.join(', ')}. Call ${PAID_TOOL} without _meta["x402/payment"] to get the PaymentRequired quote as an isError result, then repeat the identical call with _meta["x402/payment"] = PaymentPayload.` },
  );

  if (!expertOnly) {
  server.registerTool('list_models', {
    title: 'List priced models',
    description: 'Free. The models this router prices, with payment requirements and request limits.',
    outputSchema: modelListSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => {
    const available = core.availableModels ? core.availableModels() : core.models;
    return { content: jsonText(available), structuredContent: available };
  });

  server.registerTool('quote', {
    title: 'Free payment quote',
    description: `Free. The exact PaymentRequired (network, asset, amount, payTo, timeout) for the paid chat tool, for the selected model${defaultNote}. In the exact-after-answer mode this returns a non-payable estimate instead: the exact amount can only be quoted after the answer has been generated and metered. Calling this never charges anything.`,
    inputSchema: z.object({ model: modelSchema.optional() }).strict(),
    outputSchema: quoteOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => {
    const available = core.availableModels?.().data.map(model => model.id);
    const selected = args.model ?? (available ? available[0] : priced.id);
    if (available && !available.includes(selected)) return errorResult('Model unavailable; call list_models for fresh availability');
    const quote = core.estimateQuote ? core.estimateQuote(selected) : core.getPaymentRequired(resourceUrl, selected);
    return { content: jsonText(quote), structuredContent: quote };
  });

  server.registerTool(PAID_TOOL, {
    title: 'Paid chat completion',
    description: `Paid: ${priceText} for the selected model${defaultNote}. Text-only messages, no streaming. Call with no _meta["x402/payment"] to receive the PaymentRequired quote as an isError result; repeat the identical call with _meta["x402/payment"] = PaymentPayload. Pass request_id to make retries idempotent: the same request_id returns the same answer and receipt with X-Charged-USDC 0 and no second settlement.`,
    inputSchema: chatInputSchema,
    outputSchema: paidOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args, extra) => {
    const model = args.model ?? priced.id;
    const body = {
      model, messages: args.messages, stream: false,
      ...(args.max_tokens === undefined ? {} : { max_tokens: args.max_tokens }),
      ...(args.max_completion_tokens === undefined ? {} : { max_completion_tokens: args.max_completion_tokens }),
      ...(args.reasoning_effort === undefined ? {} : { reasoning_effort: args.reasoning_effort }),
      ...(args.reasoning === undefined ? {} : { reasoning: args.reasoning }),
      ...(args.thinking === undefined ? {} : { thinking: args.thinking }),
      ...(args.temperature === undefined ? {} : { temperature: args.temperature }),
      ...(args.top_p === undefined ? {} : { top_p: args.top_p }),
    };
    const payment = extractPaymentFromMeta(extra);
    const lightningAuthorization = extra?._meta?.['l402/authorization'];
    if ((tokenAccess || apiKey) && !payment && !lightningAuthorization && typeof core.executeFreeChat === 'function') {
      return toToolResult(await core.executeFreeChat(body, { apiKey }));
    }
    // Always delegate to the shared core. With no payment it returns the native
    // PaymentRequired; in the exact-after-answer mode that call also prepares the
    // bounded answer and quotes the ACTUAL metered amount, so the retry below must
    // carry the private invoice URL the challenge returned. With a payment it goes
    // through the one settlement path and can never settle twice.
    const result = await core.executePaid({
      body,
      paymentHeader: payment ? encodePaymentSignatureHeader(payment) : undefined,
      authorization: typeof lightningAuthorization === 'string' ? lightningAuthorization : undefined,
      resourceUrl,
      idempotencyKey: args.request_id,
    });
    return toToolResult(result);
  });
  if (core.jobs) {
    const resolveJobCaller = extra => {
      const header = extra?._meta?.['prepaid/authorization'];
      if (typeof header === 'string' && core.prepaid?.authHeader) {
        const cred = core.prepaid.authHeader(header);
        const account = cred ? core.prepaid.accountFor(cred) : null;
        if (account) return { account, cred };
      }
      return prepaidAccount && prepaidCred ? { account: prepaidAccount, cred: prepaidCred } : null;
    };
    const jobRes = out => (out.status >= 400 ? errorResult(JSON.stringify(out.body)) : { content: jsonText(out.body), structuredContent: out.body });
    server.registerTool('create_job', {
      title: 'Create recurring scheduled job',
      description: 'Create a recurring UTC cron job billed per run from your prepaid credit. Supply Authorization: Bearer <credit_key> / L402 or _meta["prepaid/authorization"].',
      inputSchema: z.object({
        schedule_cron: z.string().min(9).max(128),
        payload: z.object({ model: z.string().min(1), messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().min(1) }).strict()).min(1), max_tokens: z.number().int().min(1).optional() }).passthrough(),
        name: z.string().max(80).optional(),
        owner_address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
        max_cost_usdc: z.string().optional(),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, (args, extra) => {
      const caller = resolveJobCaller(extra);
      return jobRes(core.jobs.createJob({ account: caller?.account, credHash: caller?.cred?.hash, body: args }));
    });
    server.registerTool('list_jobs', {
      title: 'List recurring jobs',
      description: 'List recurring jobs owned by your prepaid credit.',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (_args, extra) => jobRes(core.jobs.listJobs(resolveJobCaller(extra))));
    server.registerTool('get_job_runs', {
      title: 'Get recurring job run history',
      description: 'Read execution history, token usage, and debit amounts for a recurring job.',
      inputSchema: z.object({ job_id: z.string().min(1) }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (args, extra) => jobRes(core.jobs.getJobRuns(args.job_id, resolveJobCaller(extra))));
    server.registerTool('delete_job', {
      title: 'Delete recurring job',
      description: 'Cancel and stop a recurring job.',
      inputSchema: z.object({ job_id: z.string().min(1) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, (args, extra) => jobRes(core.jobs.deleteJob(args.job_id, resolveJobCaller(extra))));
  }
  }

  if (core.askExpert) server.registerTool('ask_expert', {
    title: 'Ask a stronger LLM',
    description: 'Get help from a stronger LLM when uncertain, stuck, or checking a solution. Put your task and relevant context in question; never include credentials. Model selection is automatic. With an access token the caller is not charged; otherwise your client handles x402. request_id is optional private recovery metadata managed by the client, not something you need to invent.',
    inputSchema: z.object({ question: z.string().min(1).max(32768).refine(value => !!value.trim(), 'Question must not be blank'), request_id: z.string().uuid().optional() }).strict(),
    outputSchema: paidOutputSchema.extend({ answer: z.string().optional(), model: z.string().optional(), payment_mode: z.enum(['token', 'x402']).optional(), charged_usdc: z.string().optional(), request_id: z.string().optional(), replayed: z.boolean().optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args, extra) => {
    const payment = extractPaymentFromMeta(extra);
    const result = await core.askExpert({ question: args.question, requestId: args.request_id, tokenAccess, paymentHeader: payment ? encodePaymentSignatureHeader(payment) : undefined });
    const toolResult = toToolResult(result, true);
    if (result.headers?.['X-Expert-Request-ID']) toolResult._meta = { ...toolResult._meta, 'nuri/request-id': result.headers['X-Expert-Request-ID'] };
    return toolResult;
  });

  if (core.askAbliterated && !expertOnly) {
    server.registerTool('ask_abliterated', {
      title: 'Ask the on-demand GPU model',
      description: 'Ask one question (at most 16 KiB). First call omits request_id and returns a private request_id immediately. Repeat the same question with that request_id every 15 seconds until an answer or x402 invoice is ready. API-key access charges the caller zero; otherwise pay the existing exact-after-answer x402 invoice. GPU costs are funded by the operator even for abandoned unpaid requests. No automatic paid retry after failure. Cold starts can take 15–30 minutes. Manual Off requires the owner to re-enable; this tool cannot override it.',
      inputSchema: z.object({ question: z.string().min(1).max(16384), request_id: z.string().uuid().optional() }).strict(),
      outputSchema: paidOutputSchema.extend({ answer: z.string().optional(), model: z.string().optional(), state: z.string().optional(), request_id: z.string().optional(), retry_after_seconds: z.number().optional(), payment_mode: z.enum(['token', 'x402']).optional(), charged_usdc: z.string().optional(), replayed: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (args, extra) => {
      const payment = extractPaymentFromMeta(extra);
      const result = await core.askAbliterated({ question: args.question, requestId: args.request_id, tokenAccess, paymentHeader: payment ? encodePaymentSignatureHeader(payment) : undefined });
      const toolResult = result.status === 202 ? { content: jsonText(result.body), structuredContent: result.body } : toToolResult(result, true);
      if (result.headers?.['X-Expert-Request-ID']) toolResult._meta = { ...toolResult._meta, 'nuri/request-id': result.headers['X-Expert-Request-ID'] };
      return toolResult;
    });
    server.registerTool('gpu_status', {
      description: 'Read GPU readiness, payment rates, session limits and confirmed deletion. Does not provision or extend idle time.',
      inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, destructiveHint: false },
    }, async () => ({ content: jsonText(await core.gpuStatus(ownerAccess)) }));
    if (ownerAccess) {
      server.registerTool('gpu_start', {
        description: 'Owner only: enable on-demand GPU operation, funded by Vast credit. The first question recruits compute. Does not reset an existing session deadline or bypass rolling limits.',
        inputSchema: z.object({ confirm_paid: z.literal(true) }).strict(), annotations: { readOnlyHint: false, destructiveHint: false },
      }, async () => {
        try { return { content: jsonText(await core.gpuStart()) }; }
        catch (error) { return errorResult(error.message); }
      });
      server.registerTool('gpu_stop', {
        description: 'Owner only: abort active GPU requests, block automatic wake and delete temporary workers and disks. Other users cannot stop shared compute.',
        inputSchema: z.object({ confirm_delete: z.literal(true) }).strict(), annotations: { readOnlyHint: false, destructiveHint: true },
      }, async () => {
        try { return { content: jsonText(await core.gpuStop()) }; }
        catch (error) { return errorResult(error.message); }
      });
    }
  }
  return server;
}

/**
 * Mounts POST /mcp on an express app. Must be registered BEFORE the app's
 * 404 catch-all. Stateless: one fresh server + transport per request.
 */
export function mountMcp(app, core) {
  const handler = async (req, res) => {
    const token = readBearerToken(req);
    const ownerAccess = !!core.authorizeGpuOwner?.(token);
    const apiKey = ownerAccess ? null : (core.authorizeApiKey?.(token) ?? null);
    const tokenAccess = ownerAccess || !!core.authorizeExpert?.(token) || !!apiKey;
    const prepaidCred = !tokenAccess && core.prepaid ? core.prepaid.auth(req) : null;
    const prepaidAccount = prepaidCred ? core.prepaid.accountFor(prepaidCred) : null;
    if ((core.askExpert || core.askAbliterated) && req.get('Authorization') && !tokenAccess && !prepaidAccount) return res.status(401).json({ error: 'Invalid access token; no paid fallback' });
    const server = createMcpServer(core, { expertOnly: req.path === '/mcp/expert' || req.path === '/mcp/expert/', tokenAccess, ownerAccess, apiKey, prepaidCred, prepaidAccount });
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
  if (core.askExpert) {
    app.post(['/mcp/expert', '/mcp/expert/'], handler);
    app.all(['/mcp/expert', '/mcp/expert/'], (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'MCP accepts POST only' }));
  }
  app.post([MCP_PATH, `${MCP_PATH}/`], handler);
  app.all([MCP_PATH, `${MCP_PATH}/`], (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32600, message: 'MCP streamable HTTP endpoint accepts POST only' }, id: null }));
  return app;
}

// A native 402: a payment WAS requested, so it is an isError result carrying the
// PaymentRequired as both structuredContent and JSON text (no protocol error).
function paymentRequiredResult(paymentRequired) {
  return { content: jsonText(paymentRequired), structuredContent: paymentRequired, isError: true };
}

// Maps the shared core's HTTP-style result onto MCP. Never calls the core twice,
// so a failure here can never create a second payment.
function toToolResult(result, expert = false) {
  const { status, headers = {}, body } = result ?? {};
  if (status === 200) return settledResult(headers, body, expert);
  if (status === 402 && headers['PAYMENT-REQUIRED']) {
    const decoded = decodePaymentRequiredHeader(headers['PAYMENT-REQUIRED']);
    const error = typeof body === 'object' && body !== null ? body.error : undefined;
    // The plain "pay me" challenge is returned verbatim (legacy zero-signature shape
    // unchanged); an informative reason is only attached when there is one.
    const lightning = typeof body === 'object' && body !== null ? body.l402 : undefined;
    const challenge = error && error !== 'payment_required' ? { ...decoded, error } : decoded;
    return paymentRequiredResult(lightning ? { ...challenge, l402: lightning } : challenge);
  }
  // Every other failure is reported as an informative tool error with no new
  // payment requirement, so an x402 client cannot settle by retrying it.
  const error = typeof body === 'object' && body !== null ? body.error : undefined;
  const requestId = typeof body === 'object' && body !== null ? body.requestId : undefined;
  return errorResult(`${error ?? 'Request rejected'} (HTTP ${status}${requestId ? `, request_id ${requestId}` : ''}). No new payment is requested; do not retry with a fresh payment until the request is fixed.`);
}

function settledResult(headers, body, expert = false) {
  let completion;
  try {
    completion = JSON.parse(typeof body === 'string' ? body : JSON.stringify(body));
  } catch {
    return errorResult('The charged response was not valid JSON; the answer and receipt are retained for reconciliation. Do not pay again.');
  }
  const answer = expert ? completion?.answer : completion?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string' || answer.length === 0) {
    return errorResult('The charged response contained no answer; it is retained for reconciliation. Do not pay again.');
  }
  let toolResult = { content: [{ type: 'text', text: answer }], structuredContent: completion };
  if (headers['PAYMENT-RESPONSE']) toolResult = attachPaymentResponseToMeta(toolResult, decodePaymentResponseHeader(headers['PAYMENT-RESPONSE']));
  // Billing metadata mirrors the HTTP headers of this very settlement: the amount
  // charged for THIS call (0 for a cached/idempotent replay, never a second charge)
  // and the request id that recovers it. The itemised invoice stays in
  // structuredContent, where a replay keeps the original usage and amount.
  if (headers['X-Charged-Sats'] !== undefined) {
    toolResult._meta = { ...(toolResult._meta ?? {}), 'l402/billing': { chargedSats: headers['X-Charged-Sats'], requestId: headers['X-Request-ID'] ?? null } };
  }
  if (headers['X-Charged-USDC'] !== undefined || (headers['X-Request-ID'] !== undefined && headers['X-Charged-Sats'] === undefined)) {
    toolResult._meta = { ...(toolResult._meta ?? {}), 'x402/billing': {
      chargedUSDC: headers['X-Charged-USDC'] ?? null,
      requestId: headers['X-Request-ID'] ?? null,
    } };
  }
  return toolResult;
}
