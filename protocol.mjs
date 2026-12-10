// Pure protocol translation between Anthropic Messages and the router's canonical
// OpenAI Chat Completions shape. No I/O, no dependencies, no globals: every export
// here is a plain function over plain data, so it can be unit-tested and called
// from the request path without side effects.
//
// WHY a canonical shape: metering (`metering.mjs` readUsage), the paid path's
// `validCompletion()` and every stored invoice already speak OpenAI. Translating
// once at the upstream edge keeps billing and validation untouched.
//
// WHY verbatim preservation: `thinking`, `budget_tokens` and `cache_control` markers
// are the controls that decide whether an answer survives its own thinking phase
// and whether a prompt is billed from cache. A translation that drops or reshapes
// them silently changes behaviour, which is exactly the regression this module
// exists to prevent. Unknown content blocks are therefore carried through untouched
// rather than discarded.

export const ANTHROPIC_PATH = '/v1/messages';

export const PROTOCOLS = Object.freeze({ openai: 'openai', anthropic: 'anthropic' });

const ANTHROPIC_VERSION = '2023-06-01';

// Models that answer natively on Anthropic Messages. Everything else stays on
// OpenAI Chat Completions: an unknown id must never be sent to an endpoint that may
// not exist, so the default is the protocol every upstream already speaks.
const ANTHROPIC_MODEL_IDS = new Set(['minimax-m4']);
const ANTHROPIC_MODEL_PREFIXES = ['claude-'];

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// Only a real count is billable: a float, a string, a negative or an absent field
// is a metering failure, never something to guess at.
const isNonNegativeInteger = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// A text block with nothing but `type` and `text` can collapse to a plain OpenAI
// string. Anything carrying extra keys (`cache_control`, citations, ...) must stay a
// block, because collapsing it would drop those keys.
const isPlainTextBlock = block => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string'
  && Object.keys(block).every(key => key === 'type' || key === 'text');

function protocolOverrides(overrides) {
  const map = new Map();
  if (!isPlainObject(overrides)) return map;
  for (const [key, value] of Object.entries(overrides)) {
    const protocol = String(value ?? '').trim().toLowerCase();
    // An unusable override value is ignored instead of thrown: this runs per
    // request, and a typo in deployment JSON must not take a model offline.
    if (protocol === PROTOCOLS.openai || protocol === PROTOCOLS.anthropic) map.set(String(key).trim().toLowerCase(), protocol);
  }
  return map;
}

/**
 * Native upstream protocol for a model id. `overrides` (plain object of
 * id -> protocol, case-insensitive) wins over the built-in map so ops can flip a
 * model without a code change. Unknown ids fail safe to OpenAI.
 */
export function nativeProtocolOf(model, overrides = {}) {
  const id = String(model ?? '').trim().toLowerCase();
  if (!id) return PROTOCOLS.openai;
  const override = protocolOverrides(overrides).get(id);
  if (override) return override;
  if (ANTHROPIC_MODEL_IDS.has(id) || ANTHROPIC_MODEL_PREFIXES.some(prefix => id.startsWith(prefix))) return PROTOCOLS.anthropic;
  return PROTOCOLS.openai;
}

function stringifyToolInput(input) {
  if (typeof input === 'string') return input;
  const json = JSON.stringify(input ?? {});
  return typeof json === 'string' ? json : '{}';
}

// Anthropic `tool_use` -> OpenAI `tool_calls[]`. Extra block keys survive on the
// call object so the inverse can rebuild the same block.
function toolUseToCanonicalCall(block) {
  const { type, id, name, input, ...rest } = block;
  return { ...rest, ...(id !== undefined ? { id } : {}), type: 'function', function: { name, arguments: stringifyToolInput(input) } };
}

// Anthropic `tool_result` -> OpenAI `tool` message. `is_error` is the only way
// Anthropic marks a failed tool call, so it is kept: dropping it would turn a
// failure into a success on the way back.
function toolResultToCanonicalMessage(block) {
  const { type, tool_use_id, content, is_error, ...rest } = block;
  return {
    ...rest,
    role: 'tool',
    tool_call_id: tool_use_id,
    content: toolResultContent(content),
    ...(is_error !== undefined ? { is_error } : {}),
  };
}

// OpenAI tool content is a string; an Anthropic block list collapses to its text
// when it is only text, and is serialized otherwise so nothing is silently lost.
function toolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(isPlainTextBlock)) return content.map(block => block.text).join('');
  return JSON.stringify(content ?? '');
}

function canonicalContent(parts, toolCalls) {
  if (parts.length === 0) return toolCalls.length > 0 ? null : '';
  if (parts.length === 1 && isPlainTextBlock(parts[0])) return parts[0].text;
  return parts;
}

function anthropicMessageToCanonical(message) {
  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const content = message.content;
  if (typeof content === 'string') return [{ role, content }];
  if (!Array.isArray(content)) throw new Error('Anthropic message content must be a string or an array of blocks');
  const isToolResult = block => isPlainObject(block) && block.type === 'tool_result';
  const toolResults = content.filter(isToolResult);
  const rest = content.filter(block => !isToolResult(block));
  // OpenAI has no tool_result block: each one becomes its own `tool` message, which
  // is why a single Anthropic message can turn into several canonical messages.
  const canonical = toolResults.map(toolResultToCanonicalMessage);
  const parts = [];
  const toolCalls = [];
  for (const block of rest) {
    if (isPlainObject(block) && block.type === 'tool_use') { toolCalls.push(toolUseToCanonicalCall(block)); continue; }
    parts.push(block);
  }
  // A message that carried only tool results must not also produce an empty turn.
  if (parts.length === 0 && toolCalls.length === 0 && toolResults.length > 0) return canonical;
  const turn = { role, content: canonicalContent(parts, toolCalls) };
  if (toolCalls.length > 0) turn.tool_calls = toolCalls;
  canonical.push(turn);
  return canonical;
}

function systemToCanonical(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system;
  throw new Error('Anthropic system must be a string or an array of blocks');
}

function anthropicToolToCanonical(tool) {
  if (!isPlainObject(tool)) throw new Error('Anthropic tool must be an object');
  // `type` is dropped: canonical tools are OpenAI function tools, and keeping a
  // foreign `type` here would send an invalid tool to an OpenAI upstream.
  const { input_schema, type, ...rest } = tool;
  return { type: 'function', function: { ...rest, parameters: input_schema } };
}

function anthropicToolChoiceToCanonical(choice) {
  if (!isPlainObject(choice)) throw new Error('Anthropic tool_choice must be an object');
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool') return { type: 'function', function: { name: choice.name } };
  throw new Error(`Unsupported Anthropic tool_choice type: ${choice.type}`);
}

/**
 * Anthropic `/v1/messages` request body -> canonical (OpenAI-shaped) request body.
 * Throws on a body that is not an object or carries no non-empty `messages` array.
 */
export function anthropicRequestToCanonical(body) {
  if (!isPlainObject(body)) throw new Error('Anthropic request body must be an object');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error('Anthropic request needs a non-empty messages array');
  const messages = [];
  if (body.system !== undefined && body.system !== null) messages.push({ role: 'system', content: systemToCanonical(body.system) });
  for (const message of body.messages) {
    if (!isPlainObject(message)) throw new Error('Anthropic message must be an object');
    messages.push(...anthropicMessageToCanonical(message));
  }
  const canonical = {};
  if (body.model !== undefined) canonical.model = body.model;
  if (body.max_tokens !== undefined) canonical.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) canonical.temperature = body.temperature;
  if (body.top_p !== undefined) canonical.top_p = body.top_p;
  if (body.stop_sequences !== undefined) canonical.stop = body.stop_sequences;
  if (body.stream !== undefined) canonical.stream = body.stream;
  // Thinking controls survive verbatim: the paid path shapes them on the canonical
  // body and the Anthropic upstream reads them exactly as the caller sent them.
  if (body.thinking !== undefined) canonical.thinking = body.thinking;
  if (body.budget_tokens !== undefined) canonical.budget_tokens = body.budget_tokens;
  if (body.output_config !== undefined) canonical.output_config = body.output_config;
  if (Array.isArray(body.tools)) canonical.tools = body.tools.map(anthropicToolToCanonical);
  if (body.tool_choice !== undefined) canonical.tool_choice = anthropicToolChoiceToCanonical(body.tool_choice);
  canonical.messages = messages;
  return canonical;
}

function parseToolArguments(args) {
  if (args === undefined || args === null) return {};
  if (isPlainObject(args)) return args;
  if (typeof args !== 'string') throw new Error('Tool call arguments must be a JSON string or an object');
  const trimmed = args.trim();
  if (trimmed === '') return {};
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { throw new Error('Tool call arguments are not valid JSON'); }
  // Anthropic requires an object here; wrapping a scalar would invent a schema the
  // model never saw, so an unusable argument payload fails loudly instead.
  if (!isPlainObject(parsed)) throw new Error('Tool call arguments must be a JSON object');
  return parsed;
}

function toolCallsToAnthropicBlocks(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map(call => {
    const { id, type, function: fn, ...rest } = isPlainObject(call) ? call : {};
    const { name, arguments: args, ...fnRest } = isPlainObject(fn) ? fn : {};
    return { ...rest, ...fnRest, type: 'tool_use', ...(id !== undefined ? { id } : {}), name, input: parseToolArguments(args) };
  });
}

function canonicalPartToBlock(part) {
  if (!isPlainObject(part)) return part;
  if (part.type !== 'image_url') return part;
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  const dataUrl = typeof url === 'string' ? /^data:([^;,]+);base64,([\s\S]*)$/.exec(url) : null;
  if (dataUrl) return { type: 'image', source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] } };
  return { type: 'image', source: { type: 'url', url } };
}

function canonicalMessageToAnthropic(message) {
  // Anthropic knows only user and assistant. A non-leading system/developer turn
  // becomes a user turn rather than being dropped: losing the caller's instruction
  // is worse than losing its role.
  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const toolUse = toolCallsToAnthropicBlocks(message.tool_calls);
  const content = message.content;
  if (typeof content === 'string') {
    if (toolUse.length === 0) return { role, content };
    return { role, content: [{ type: 'text', text: content }, ...toolUse] };
  }
  const blocks = Array.isArray(content) ? content.map(canonicalPartToBlock) : [];
  const all = [...blocks, ...toolUse];
  // An OpenAI turn with null content and no tool calls carries nothing; keep the turn
  // with empty content rather than an empty block list, which Anthropic rejects.
  return { role, content: all.length > 0 ? all : '' };
}

function toolMessageToBlock(message) {
  const { role, tool_call_id, content, is_error, ...rest } = message;
  return {
    ...rest,
    type: 'tool_result',
    tool_use_id: tool_call_id,
    content,
    ...(is_error !== undefined ? { is_error } : {}),
  };
}

function systemFromCanonical(leading) {
  if (leading.length === 0) return undefined;
  if (leading.length === 1) {
    const content = leading[0].content;
    if (typeof content === 'string' || Array.isArray(content)) return content;
    return undefined;
  }
  const blocks = [];
  for (const message of leading) {
    if (typeof message.content === 'string') blocks.push({ type: 'text', text: message.content });
    else if (Array.isArray(message.content)) blocks.push(...message.content);
  }
  return blocks.length > 0 ? blocks : undefined;
}

function canonicalToolToAnthropic(tool) {
  if (!isPlainObject(tool)) throw new Error('Canonical tool must be an object');
  const fn = isPlainObject(tool.function) ? tool.function : tool;
  const { parameters, ...fnRest } = fn;
  const { type, function: _fn, ...toolRest } = tool;
  const { name, description, ...rest } = { ...toolRest, ...fnRest };
  // Anthropic requires `input_schema`; an absent OpenAI `parameters` means "no
  // arguments", which is an empty schema and not an invented one.
  return { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}), ...rest, input_schema: parameters ?? {} };
}

function canonicalToolChoiceToAnthropic(choice) {
  if (typeof choice === 'string') {
    if (choice === 'auto') return { type: 'auto' };
    if (choice === 'required') return { type: 'any' };
    if (choice === 'none') return { type: 'none' };
    throw new Error(`Unsupported tool_choice: ${choice}`);
  }
  if (isPlainObject(choice)) {
    const name = isPlainObject(choice.function) ? choice.function.name : choice.name;
    if (typeof name === 'string' && name.length > 0) return { type: 'tool', name };
  }
  throw new Error('Unsupported tool_choice');
}

/**
 * Canonical (OpenAI-shaped) request body -> Anthropic `/v1/messages` body.
 * Only a LEADING system message lifts to the top-level `system` field (Anthropic has
 * no system role inside `messages`). OpenAI-only fields (`reasoning_effort`,
 * `reasoning`, `max_completion_tokens`) are dropped: Anthropic rejects unknown
 * top-level fields, and inventing a thinking budget from an effort label would
 * change what the model is allowed to spend.
 */
export function canonicalToAnthropicRequest(body) {
  if (!isPlainObject(body)) throw new Error('Canonical request body must be an object');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error('Canonical request needs a non-empty messages array');
  const source = body.messages;
  let start = 0;
  const leading = [];
  while (start < source.length && isPlainObject(source[start]) && source[start].role === 'system') {
    leading.push(source[start]);
    start += 1;
  }
  const messages = [];
  let pendingToolResults = [];
  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return;
    // Consecutive tool messages belong in ONE user turn: Anthropic expects the tool
    // results of an assistant turn together, right after it.
    messages.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };
  for (const message of source.slice(start)) {
    if (!isPlainObject(message)) throw new Error('Canonical message must be an object');
    if (message.role === 'tool') { pendingToolResults.push(toolMessageToBlock(message)); continue; }
    flushToolResults();
    messages.push(canonicalMessageToAnthropic(message));
  }
  flushToolResults();

  const request = {};
  if (body.model !== undefined) request.model = body.model;
  if (body.max_tokens !== undefined) request.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) request.temperature = body.temperature;
  if (body.top_p !== undefined) request.top_p = body.top_p;
  if (body.stop !== undefined) request.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.stream !== undefined) request.stream = body.stream;
  if (body.thinking !== undefined) request.thinking = body.thinking;
  if (body.budget_tokens !== undefined) request.budget_tokens = body.budget_tokens;
  if (body.output_config !== undefined) request.output_config = body.output_config;
  if (Array.isArray(body.tools)) request.tools = body.tools.map(canonicalToolToAnthropic);
  if (body.tool_choice !== undefined) request.tool_choice = canonicalToolChoiceToAnthropic(body.tool_choice);
  const system = systemFromCanonical(leading);
  if (system !== undefined) request.system = system;
  request.messages = messages;
  return request;
}

// Anthropic usage stays verbatim (input_tokens / output_tokens /
// cache_read_input_tokens) and gains the OpenAI aliases so metering and the stored
// invoice keep working. Aliases are only added when the source count is a real
// integer: a malformed count must stay malformed so readAnthropicUsage throws
// instead of the router billing a number it made up.
function canonicalUsage(usage) {
  const canonical = { ...usage };
  if (canonical.prompt_tokens === undefined && isNonNegativeInteger(usage.input_tokens)) canonical.prompt_tokens = usage.input_tokens;
  if (canonical.completion_tokens === undefined && isNonNegativeInteger(usage.output_tokens)) canonical.completion_tokens = usage.output_tokens;
  if (canonical.total_tokens === undefined && isNonNegativeInteger(canonical.prompt_tokens) && isNonNegativeInteger(canonical.completion_tokens)) {
    canonical.total_tokens = canonical.prompt_tokens + canonical.completion_tokens;
  }
  const cached = usage.cache_read_input_tokens;
  if (canonical.prompt_tokens_details === undefined && (cached === undefined || isNonNegativeInteger(cached))) {
    canonical.prompt_tokens_details = { cached_tokens: cached ?? 0 };
  }
  return canonical;
}

/**
 * Anthropic non-streaming response -> OpenAI `chat.completion`. Text blocks are
 * concatenated into `choices[0].message.content`, `tool_use` blocks become
 * `tool_calls`, `thinking` blocks become `message.reasoning_content`. An answer with
 * neither text nor tool calls comes out with empty content, which the paid path's
 * `validCompletion()` rejects — fail closed rather than bill an empty answer.
 */
export function anthropicResponseToCanonical(json) {
  if (!isPlainObject(json)) throw new Error('Anthropic response must be an object');
  const blocks = Array.isArray(json.content) ? json.content : (typeof json.content === 'string' ? [{ type: 'text', text: json.content }] : []);
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
    else if (block.type === 'tool_use') toolCalls.push(toolUseToCanonicalCall(block));
  }
  const message = { role: 'assistant', content: text === '' && toolCalls.length > 0 ? null : text };
  if (reasoning !== '') message.reasoning_content = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  const completion = {
    ...(json.id !== undefined ? { id: json.id } : {}),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    ...(json.model !== undefined ? { model: json.model } : {}),
    choices: [{ index: 0, message, finish_reason: json.stop_reason ?? null }],
  };
  if (isPlainObject(json.usage)) completion.usage = canonicalUsage(json.usage);
  return completion;
}

/**
 * Token usage of an Anthropic answer. Accepts a non-streaming response, a
 * `message_start` event (`message.usage`) or a `message_delta` event (`usage`).
 * Throws when `input_tokens` or `output_tokens` is missing or not a non-negative
 * integer: the router must never bill an answer whose usage it cannot read.
 */
export function readAnthropicUsage(value) {
  if (!isPlainObject(value)) throw new Error('Anthropic answer reported no token usage');
  const usage = isPlainObject(value.usage) ? value.usage : (isPlainObject(value.message) && isPlainObject(value.message.usage) ? value.message.usage : null);
  if (!usage) throw new Error('Anthropic answer reported no token usage');
  if (!isNonNegativeInteger(usage.input_tokens)) throw new Error('Anthropic usage.input_tokens is missing or not a non-negative integer');
  if (!isNonNegativeInteger(usage.output_tokens)) throw new Error('Anthropic usage.output_tokens is missing or not a non-negative integer');
  const cached = usage.cache_read_input_tokens ?? 0;
  if (!isNonNegativeInteger(cached)) throw new Error('Anthropic usage.cache_read_input_tokens is not a non-negative integer');
  return { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cached_tokens: cached };
}

/**
 * The POST for one upstream call. OpenAI keeps the canonical body and a bearer
 * header; Anthropic gets the translated body plus `x-api-key` and a pinned
 * `anthropic-version`. Never both auth headers: an upstream that receives the wrong
 * one answers 401 and the model looks dead for no reason.
 */
export function buildUpstreamRequest({ protocol, url, apiKey, body }) {
  if (protocol === PROTOCOLS.openai) {
    return { url, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body };
  }
  if (protocol === PROTOCOLS.anthropic) {
    return {
      url,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      body: canonicalToAnthropicRequest(body),
    };
  }
  throw new Error(`Unknown upstream protocol: ${protocol}`);
}
