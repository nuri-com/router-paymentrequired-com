// Unit tests for the pure protocol translation module. No network, no upstream, no
// money: every case is plain data in and plain data out.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANTHROPIC_PATH,
  PROTOCOLS,
  nativeProtocolOf,
  anthropicRequestToCanonical,
  canonicalToAnthropicRequest,
  anthropicResponseToCanonical,
  readAnthropicUsage,
  buildUpstreamRequest,
} from './protocol.mjs';
import { readUsage } from './metering.mjs';

// Mirror of postpriced.mjs validCompletion(): the canonical answer must satisfy the
// paid path's own gate, so the check is copied rather than approximated.
const validCompletion = completion => {
  const message = completion?.choices?.[0]?.message;
  const hasContent = typeof message?.content === 'string' && message.content.length > 0;
  const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.some(call =>
    call?.type === 'function' && typeof call.function?.name === 'string' && call.function.name.length > 0
    && (typeof call.function?.arguments === 'string'
      || (call.function?.arguments && typeof call.function.arguments === 'object' && !Array.isArray(call.function.arguments))));
  return !completion?.error && completion?.choices?.length === 1 && (hasContent || hasToolCalls);
};

const TOOL = { type: 'function', function: { name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };

// A representative canonical body: system blocks with cache_control, a cached user
// block, an assistant tool call, its tool result and a plain follow-up turn.
const CANONICAL = {
  model: 'claude-sonnet-5-5',
  max_tokens: 4096,
  temperature: 0.2,
  top_p: 0.9,
  stop: ['END'],
  stream: false,
  thinking: { type: 'enabled', budget_tokens: 1024 },
  budget_tokens: 1024,
  tools: [TOOL],
  tool_choice: { type: 'function', function: { name: 'get_weather' } },
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }] },
    { role: 'user', content: [{ type: 'text', text: 'Weather in Berlin?', cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Berlin"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '12C', is_error: false },
    { role: 'user', content: 'Thanks.' },
  ],
};

const textsOf = body => JSON.stringify(body.messages ?? body).match(/Be brief\.|Weather in Berlin\?|Checking\.|Thanks\./g) ?? [];

test('constants: Anthropic path and frozen protocol vocabulary', () => {
  assert.equal(ANTHROPIC_PATH, '/v1/messages');
  assert.deepEqual(PROTOCOLS, { openai: 'openai', anthropic: 'anthropic' });
  assert.ok(Object.isFrozen(PROTOCOLS));
});

test('nativeProtocolOf: built-in map, case-insensitive, unknown ids fail safe to openai', () => {
  assert.equal(nativeProtocolOf('minimax-m4'), 'anthropic');
  assert.equal(nativeProtocolOf('MiniMax-M4'), 'anthropic');
  assert.equal(nativeProtocolOf('claude-opus-5-5-high'), 'anthropic');
  assert.equal(nativeProtocolOf('CLAUDE-sonnet-5-5'), 'anthropic');
  assert.equal(nativeProtocolOf('glm-5.4'), 'openai');
  assert.equal(nativeProtocolOf('kimi-k3.1-pro'), 'openai');
  assert.equal(nativeProtocolOf('claude'), 'openai', 'the prefix is claude-, not claude');
  assert.equal(nativeProtocolOf(''), 'openai');
  assert.equal(nativeProtocolOf(undefined), 'openai');
  assert.equal(nativeProtocolOf(null), 'openai');
  assert.equal(nativeProtocolOf({}), 'openai');
});

test('nativeProtocolOf: overrides win over the built-in map and are case-insensitive', () => {
  assert.equal(nativeProtocolOf('claude-opus-5-5', { 'claude-opus-5-5': 'openai' }), 'openai');
  assert.equal(nativeProtocolOf('CLAUDE-OPUS-5-5', { 'claude-opus-5-5': 'OPENAI' }), 'openai');
  assert.equal(nativeProtocolOf('glm-5.4', { 'GLM-5.4': 'anthropic' }), 'anthropic');
  assert.equal(nativeProtocolOf('minimax-m4', { 'minimax-m4': 'openai' }), 'openai');
  assert.equal(nativeProtocolOf('minimax-m4', {}), 'anthropic');
  assert.equal(nativeProtocolOf('minimax-m4', { 'other-model': 'openai' }), 'anthropic');
});

test('nativeProtocolOf: unusable overrides are ignored, never thrown at request time', () => {
  assert.equal(nativeProtocolOf('claude-x', { 'claude-x': 'grpc' }), 'anthropic');
  assert.equal(nativeProtocolOf('claude-x', { 'claude-x': 42 }), 'anthropic');
  assert.equal(nativeProtocolOf('claude-x', { 'claude-x': null }), 'anthropic');
  assert.equal(nativeProtocolOf('claude-x', null), 'anthropic');
  assert.equal(nativeProtocolOf('claude-x', ['anthropic']), 'anthropic');
});

test('anthropicRequestToCanonical: system, params, tools, tool_choice and thinking', () => {
  const canonical = anthropicRequestToCanonical({
    model: 'claude-sonnet-5-5',
    max_tokens: 512,
    temperature: 0.1,
    top_p: 0.5,
    stop_sequences: ['STOP'],
    stream: true,
    system: 'You are terse.',
    thinking: { type: 'enabled', budget_tokens: 256 },
    budget_tokens: 256,
    tools: [{ name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    tool_choice: { type: 'tool', name: 'get_weather' },
    messages: [{ role: 'user', content: 'Hi' }],
  });
  assert.deepEqual(canonical.messages, [{ role: 'system', content: 'You are terse.' }, { role: 'user', content: 'Hi' }]);
  assert.equal(canonical.model, 'claude-sonnet-5-5');
  assert.equal(canonical.max_tokens, 512);
  assert.equal(canonical.temperature, 0.1);
  assert.equal(canonical.top_p, 0.5);
  assert.deepEqual(canonical.stop, ['STOP']);
  assert.equal(canonical.stream, true);
  assert.deepEqual(canonical.thinking, { type: 'enabled', budget_tokens: 256 });
  assert.equal(canonical.budget_tokens, 256);
  assert.deepEqual(canonical.tools, [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city', cache_control: { type: 'ephemeral' }, parameters: { type: 'object' } } }]);
  assert.deepEqual(canonical.tool_choice, { type: 'function', function: { name: 'get_weather' } });
});

test('anthropicRequestToCanonical: tool_choice variants map to OpenAI vocabulary', () => {
  const withChoice = choice => anthropicRequestToCanonical({ tool_choice: choice, messages: [{ role: 'user', content: 'Hi' }] }).tool_choice;
  assert.equal(withChoice({ type: 'auto' }), 'auto');
  assert.equal(withChoice({ type: 'any' }), 'required');
  assert.equal(withChoice({ type: 'none' }), 'none');
});

test('anthropicRequestToCanonical: content blocks become content, tool_calls and tool messages', () => {
  const canonical = anthropicRequestToCanonical({
    system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Weather?' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Berlin' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: '12C' }] }, { type: 'text', text: 'Thanks.' }] },
    ],
  });
  assert.deepEqual(canonical.messages[0], { role: 'system', content: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }] });
  assert.deepEqual(canonical.messages[1], { role: 'user', content: 'Weather?' });
  assert.deepEqual(canonical.messages[2], {
    role: 'assistant',
    content: 'Checking.',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Berlin"}' } }],
  });
  assert.deepEqual(canonical.messages[3], { role: 'tool', tool_call_id: 'call_1', content: '12C' });
  assert.deepEqual(canonical.messages[4], { role: 'user', content: 'Thanks.' });
  assert.equal(canonical.messages.length, 5);
});

test('anthropicRequestToCanonical: a tool-only turn produces no empty extra message', () => {
  const canonical = anthropicRequestToCanonical({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok', is_error: true }] }] });
  assert.equal(canonical.messages.length, 1);
  assert.deepEqual(canonical.messages[0], { role: 'tool', tool_call_id: 'call_1', content: 'ok', is_error: true });
});

test('anthropicRequestToCanonical: cache_control markers survive on content blocks', () => {
  const canonical = anthropicRequestToCanonical({ messages: [{ role: 'user', content: [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }] }] });
  assert.deepEqual(canonical.messages[0].content, [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }]);
});

test('anthropicRequestToCanonical: rejects a body that is not an object or has no messages', () => {
  assert.throws(() => anthropicRequestToCanonical(null), /must be an object/);
  assert.throws(() => anthropicRequestToCanonical('hi'), /must be an object/);
  assert.throws(() => anthropicRequestToCanonical([]), /must be an object/);
  assert.throws(() => anthropicRequestToCanonical({}), /non-empty messages array/);
  assert.throws(() => anthropicRequestToCanonical({ messages: [] }), /non-empty messages array/);
  assert.throws(() => anthropicRequestToCanonical({ messages: 'hi' }), /non-empty messages array/);
  assert.throws(() => anthropicRequestToCanonical({ messages: [null] }), /must be an object/);
  assert.throws(() => anthropicRequestToCanonical({ messages: [{ role: 'user' }] }), /string or an array of blocks/);
  assert.throws(() => anthropicRequestToCanonical({ system: 7, messages: [{ role: 'user', content: 'Hi' }] }), /system must be a string or an array/);
  assert.throws(() => anthropicRequestToCanonical({ tool_choice: { type: 'wat' }, messages: [{ role: 'user', content: 'Hi' }] }), /Unsupported Anthropic tool_choice/);
});

test('canonicalToAnthropicRequest: lifts the leading system message and keeps params', () => {
  const request = canonicalToAnthropicRequest({
    model: 'minimax-m4',
    max_tokens: 128,
    temperature: 0.3,
    top_p: 1,
    stop: 'END',
    stream: false,
    messages: [{ role: 'system', content: 'You are terse.' }, { role: 'user', content: 'Hi' }],
  });
  assert.equal(request.system, 'You are terse.');
  assert.deepEqual(request.messages, [{ role: 'user', content: 'Hi' }]);
  assert.equal(request.model, 'minimax-m4');
  assert.equal(request.max_tokens, 128);
  assert.equal(request.temperature, 0.3);
  assert.equal(request.top_p, 1);
  assert.deepEqual(request.stop_sequences, ['END']);
  assert.equal(request.stream, false);
});

test('canonicalToAnthropicRequest: thinking, budget_tokens and cache_control stay verbatim', () => {
  const request = canonicalToAnthropicRequest({
    thinking: { type: 'enabled', budget_tokens: 1024 },
    budget_tokens: 1024,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }] },
    ],
  });
  assert.deepEqual(request.thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.equal(request.budget_tokens, 1024);
  assert.deepEqual(request.system, [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(request.messages[0].content, [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }]);
});

test('canonicalToAnthropicRequest: OpenAI-only fields are dropped, Anthropic-shaped ones kept', () => {
  const request = canonicalToAnthropicRequest({
    reasoning_effort: 'max',
    reasoning: { effort: 'high' },
    max_completion_tokens: 64,
    max_tokens: 64,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'Hi' }],
  });
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.reasoning, undefined);
  assert.equal(request.max_completion_tokens, undefined);
  assert.equal(request.max_tokens, 64);
  assert.deepEqual(request.output_config, { effort: 'low' });
});

test('canonicalToAnthropicRequest: tools, tool_choice and tool turns', () => {
  const request = canonicalToAnthropicRequest(CANONICAL);
  assert.deepEqual(request.tools, [{ name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]);
  assert.deepEqual(request.tool_choice, { type: 'tool', name: 'get_weather' });
  assert.deepEqual(request.messages[1].content, [
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Berlin' } },
  ]);
  assert.deepEqual(request.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '12C', is_error: false }] });
  assert.equal(request.messages.length, 4);
});

test('canonicalToAnthropicRequest: consecutive tool messages merge into one user turn', () => {
  const request = canonicalToAnthropicRequest({
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } }, { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '1' },
      { role: 'tool', tool_call_id: 'b', content: '2' },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(request.messages.length, 3);
  assert.deepEqual(request.messages[1].content, [
    { type: 'tool_result', tool_use_id: 'a', content: '1' },
    { type: 'tool_result', tool_use_id: 'b', content: '2' },
  ]);
  assert.deepEqual(request.messages[0].content, [
    { type: 'tool_use', id: 'a', name: 'f', input: {} },
    { type: 'tool_use', id: 'b', name: 'g', input: {} },
  ]);
});

test('canonicalToAnthropicRequest: tool_choice strings map to Anthropic vocabulary', () => {
  const withChoice = choice => canonicalToAnthropicRequest({ tool_choice: choice, messages: [{ role: 'user', content: 'Hi' }] }).tool_choice;
  assert.deepEqual(withChoice('auto'), { type: 'auto' });
  assert.deepEqual(withChoice('required'), { type: 'any' });
  assert.deepEqual(withChoice('none'), { type: 'none' });
});

test('canonicalToAnthropicRequest: rejects unusable bodies and tool payloads', () => {
  assert.throws(() => canonicalToAnthropicRequest(null), /must be an object/);
  assert.throws(() => canonicalToAnthropicRequest({}), /non-empty messages array/);
  assert.throws(() => canonicalToAnthropicRequest({ messages: [] }), /non-empty messages array/);
  assert.throws(() => canonicalToAnthropicRequest({ messages: [7] }), /must be an object/);
  assert.throws(() => canonicalToAnthropicRequest({ tool_choice: 'sometimes', messages: [{ role: 'user', content: 'Hi' }] }), /Unsupported tool_choice/);
  assert.throws(() => canonicalToAnthropicRequest({ messages: [{ role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: 'not json' } }] }] }), /not valid JSON/);
  assert.throws(() => canonicalToAnthropicRequest({ messages: [{ role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '42' } }] }] }), /must be a JSON object/);
});

test('round trip: anthropicRequestToCanonical(canonicalToAnthropicRequest(x)) preserves the body', () => {
  const back = anthropicRequestToCanonical(canonicalToAnthropicRequest(CANONICAL));
  assert.deepEqual(textsOf(back), textsOf(CANONICAL));
  assert.deepEqual(back.messages[0], CANONICAL.messages[0], 'system blocks and their cache_control survive');
  assert.deepEqual(back.messages[2], CANONICAL.messages[2], 'assistant text plus tool_calls survive');
  assert.deepEqual(back.messages[3], CANONICAL.messages[3], 'tool result survives');
  assert.deepEqual(back.tools, CANONICAL.tools);
  assert.deepEqual(back.tool_choice, CANONICAL.tool_choice);
  assert.deepEqual(back.thinking, CANONICAL.thinking);
  assert.equal(back.budget_tokens, CANONICAL.budget_tokens);
  assert.equal(back.model, CANONICAL.model);
  assert.equal(back.max_tokens, CANONICAL.max_tokens);
  assert.deepEqual(back.stop, CANONICAL.stop);
});

test('round trip: a tool_use block keeps id, name and input', () => {
  const anthropic = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_9', name: 'get_weather', input: { city: 'Berlin', units: 'C' } }] }] };
  const back = canonicalToAnthropicRequest(anthropicRequestToCanonical(anthropic));
  assert.deepEqual(back.messages[0].content, [{ type: 'tool_use', id: 'call_9', name: 'get_weather', input: { city: 'Berlin', units: 'C' } }]);
});

test('anthropicResponseToCanonical: text, tool_use, thinking, finish_reason and usage', () => {
  const completion = anthropicResponseToCanonical({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'I should call the tool.' },
      { type: 'text', text: 'Checking' },
      { type: 'text', text: ' now.' },
      { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Berlin' } },
    ],
    usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 7 },
  });
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.id, 'msg_1');
  assert.equal(completion.model, 'claude-sonnet-5-5');
  assert.equal(completion.choices.length, 1);
  assert.equal(completion.choices[0].index, 0);
  assert.equal(completion.choices[0].finish_reason, 'tool_use');
  assert.equal(completion.choices[0].message.role, 'assistant');
  assert.equal(completion.choices[0].message.content, 'Checking now.');
  assert.equal(completion.choices[0].message.reasoning_content, 'I should call the tool.');
  assert.deepEqual(completion.choices[0].message.tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Berlin"}' } }]);
  assert.equal(completion.usage.input_tokens, 11);
  assert.equal(completion.usage.output_tokens, 22);
  assert.equal(completion.usage.cache_read_input_tokens, 7);
  assert.equal(completion.usage.prompt_tokens, 11);
  assert.equal(completion.usage.completion_tokens, 22);
  assert.equal(completion.usage.total_tokens, 33);
  assert.deepEqual(completion.usage.prompt_tokens_details, { cached_tokens: 7 });
  assert.ok(validCompletion(completion), 'the paid path must accept the canonical answer');
  assert.deepEqual(readUsage(completion), { input_tokens: 11, output_tokens: 22 }, 'metering must read the canonical usage');
});

test('anthropicResponseToCanonical: a text-only answer passes validCompletion, an empty one does not', () => {
  const text = anthropicResponseToCanonical({ id: 'msg_2', model: 'minimax-m4', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 1, output_tokens: 2 } });
  assert.equal(text.choices[0].message.content, 'hello');
  assert.equal(text.choices[0].finish_reason, 'end_turn');
  assert.ok(validCompletion(text));

  const empty = anthropicResponseToCanonical({ id: 'msg_3', content: [{ type: 'thinking', thinking: 'only thinking' }] });
  assert.equal(empty.choices[0].message.content, '');
  assert.equal(empty.choices[0].message.reasoning_content, 'only thinking');
  assert.equal(empty.choices[0].finish_reason, null);
  assert.equal(validCompletion(empty), false, 'an answer with no text and no tool call must not be billable');
});

test('anthropicResponseToCanonical: a tool-only answer has null content and still validates', () => {
  const completion = anthropicResponseToCanonical({ content: [{ type: 'tool_use', id: 'call_1', name: 'f', input: {} }], stop_reason: 'tool_use' });
  assert.equal(completion.choices[0].message.content, null);
  assert.ok(validCompletion(completion));
});

test('anthropicResponseToCanonical: malformed usage is carried through, never repaired', () => {
  const completion = anthropicResponseToCanonical({ content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: '11', output_tokens: 22 } });
  assert.equal(completion.usage.prompt_tokens, undefined, 'a string count must not become an OpenAI alias');
  assert.equal(completion.usage.completion_tokens, 22);
  assert.deepEqual(completion.usage.prompt_tokens_details, { cached_tokens: 0 }, 'an absent cache count is 0, never guessed');
  assert.equal(completion.usage.input_tokens, '11');
  assert.throws(() => readAnthropicUsage(completion), /input_tokens/, 'the strict Anthropic reader refuses a string count');
  assert.throws(() => readUsage({ usage: { output_tokens: 5 } }), /token usage/, 'metering refuses usage with no input count');
  assert.throws(() => anthropicResponseToCanonical(null), /must be an object/);
  assert.throws(() => anthropicResponseToCanonical('hi'), /must be an object/);
});

test('readAnthropicUsage: non-streaming response, message_start and message_delta', () => {
  assert.deepEqual(readAnthropicUsage({ usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3 } }), { input_tokens: 10, output_tokens: 20, cached_tokens: 3 });
  assert.deepEqual(readAnthropicUsage({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } }), { input_tokens: 10, output_tokens: 0, cached_tokens: 0 });
  assert.deepEqual(readAnthropicUsage({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 20 } }), { input_tokens: 10, output_tokens: 20, cached_tokens: 0 });
  assert.deepEqual(readAnthropicUsage({ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 } }), { input_tokens: 0, output_tokens: 0, cached_tokens: 0 });
});

test('readAnthropicUsage: throws when usage cannot be read', () => {
  assert.throws(() => readAnthropicUsage(null), /no token usage/);
  assert.throws(() => readAnthropicUsage({}), /no token usage/);
  assert.throws(() => readAnthropicUsage({ usage: {} }), /input_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { output_tokens: 5 } }), /input_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: 5 } }), /output_tokens/);
  assert.throws(() => readAnthropicUsage({ type: 'message_delta', usage: { output_tokens: 20 } }), /input_tokens/, 'a delta alone cannot be billed');
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: -1, output_tokens: 5 } }), /input_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: 1.5, output_tokens: 5 } }), /input_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: '10', output_tokens: 5 } }), /input_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: 10, output_tokens: NaN } }), /output_tokens/);
  assert.throws(() => readAnthropicUsage({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: -2 } }), /cache_read_input_tokens/);
});

test('buildUpstreamRequest: openai keeps url and body, anthropic translates and never sends both auth headers', () => {
  const url = 'https://api.minimax.io/anthropic/v1/messages';
  const body = { model: 'minimax-m4', max_tokens: 8, messages: [{ role: 'user', content: 'Hi' }] };

  const openai = buildUpstreamRequest({ protocol: PROTOCOLS.openai, url, apiKey: 'unit-fixture-key', body });
  assert.equal(openai.url, url);
  assert.equal(openai.body, body, 'the canonical body is passed through untouched');
  assert.deepEqual(openai.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer unit-fixture-key' });
  assert.equal(openai.headers['x-api-key'], undefined);

  const anthropic = buildUpstreamRequest({ protocol: PROTOCOLS.anthropic, url, apiKey: 'unit-fixture-key', body });
  assert.equal(anthropic.url, url);
  assert.deepEqual(anthropic.headers, { 'Content-Type': 'application/json', 'x-api-key': 'unit-fixture-key', 'anthropic-version': '2023-06-01' });
  assert.equal(anthropic.headers.Authorization, undefined);
  assert.deepEqual(anthropic.body, { model: 'minimax-m4', max_tokens: 8, messages: [{ role: 'user', content: 'Hi' }] });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hi' }], 'the caller body is never mutated');
});

test('buildUpstreamRequest: an unknown protocol fails loudly instead of guessing a header', () => {
  assert.throws(() => buildUpstreamRequest({ protocol: 'grpc', url: 'https://x.invalid', apiKey: 'k', body: { messages: [{ role: 'user', content: 'Hi' }] } }), /Unknown upstream protocol/);
  assert.throws(() => buildUpstreamRequest({}), /Unknown upstream protocol/);
});
