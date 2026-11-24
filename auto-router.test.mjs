import test from 'node:test';
import assert from 'node:assert/strict';
import { VISION_MODELS, TIER_PREFERENCES, classifyTask, selectAutoCandidates } from './auto-router.mjs';

test('classifyTask selects fast for short simple prompts', () => {
  const res = classifyTask({
    messages: [{ role: 'user', content: 'What is the capital of France?' }],
    reasoning_effort: 'low',
  });
  assert.equal(res.tier, 'fast');
  assert.equal(res.reason, 'short_simple_prompt');
  assert.equal(res.needsVision, false);
  assert.ok(res.estimatedTokens > 0 && res.estimatedTokens < 800);
});

test('classifyTask selects balanced for general workhorse prompts', () => {
  const medium = classifyTask({
    messages: [{ role: 'user', content: 'Summarize the key economic factors in 19th-century European industrialization. '.repeat(5) }],
  });
  assert.equal(medium.tier, 'balanced');
  assert.equal(medium.reason, 'general_workhorse');

  const thinking = classifyTask({
    messages: [{ role: 'user', content: 'Hi' }],
    thinking: { type: 'enabled' },
  });
  assert.equal(thinking.tier, 'balanced');
  assert.equal(thinking.reason, 'general_workhorse');

  const designSystem = classifyTask({
    messages: [{ role: 'user', content: 'Outline a design system' }],
  });
  assert.equal(designSystem.tier, 'balanced');
  assert.equal(designSystem.reason, 'general_workhorse');

  const shortFence = classifyTask({
    messages: [{ role: 'user', content: 'Explain:\n```js\nconst x = 1;\n```' }],
  });
  assert.equal(shortFence.tier, 'balanced');
  assert.equal(shortFence.reason, 'general_workhorse');
});

test('classifyTask selects frontier for max reasoning, tools, long context, deep convo, and complex coding', () => {
  assert.deepEqual(
    classifyTask({ messages: [{ role: 'user', content: 'Hi' }], reasoning_effort: 'max' }),
    { tier: 'frontier', reason: 'max_reasoning', needsVision: false, estimatedTokens: 9 },
  );
  assert.equal(
    classifyTask({ messages: [{ role: 'user', content: 'Hi' }], reasoning: { effort: 'XHIGH' } }).reason,
    'max_reasoning',
  );

  const tools = classifyTask({
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ type: 'function', function: { name: 'search' } }],
  });
  assert.equal(tools.tier, 'frontier');
  assert.equal(tools.reason, 'tool_use');

  const longCtx = classifyTask({
    messages: [{ role: 'user', content: 'word '.repeat(5000) }],
  });
  assert.equal(longCtx.tier, 'frontier');
  assert.equal(longCtx.reason, 'long_context');
  assert.ok(longCtx.estimatedTokens >= 6000);

  const deepConvo = classifyTask({
    messages: Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'ok',
    })),
  });
  assert.equal(deepConvo.tier, 'frontier');
  assert.equal(deepConvo.reason, 'deep_conversation');

  const complexCoding = classifyTask({
    messages: [{
      role: 'user',
      content: 'Please refactor this module to avoid the deadlock when acquiring locks across concurrent worker queues in production.',
    }],
  });
  assert.equal(complexCoding.tier, 'frontier');
  assert.equal(complexCoding.reason, 'complex_coding_or_reasoning');

  const codeFenceLong = classifyTask({
    messages: [{
      role: 'user',
      content: 'Review this snippet carefully and point out subtle issues:\n```js\n' + 'x'.repeat(80) + '\n```',
    }],
  });
  assert.equal(codeFenceLong.tier, 'frontier');
  assert.equal(codeFenceLong.reason, 'complex_coding_or_reasoning');
});

test('classifyTask detects vision parts and respects overrideTier', () => {
  const imgUrl = classifyTask({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
      ],
    }],
  });
  assert.equal(imgUrl.needsVision, true);
  assert.equal(imgUrl.tier, 'fast');

  const inputImg = classifyTask(
    {
      messages: [{
        role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,abc' }],
      }],
    },
    { overrideTier: 'FRONTIER' },
  );
  assert.equal(inputImg.needsVision, true);
  assert.equal(inputImg.tier, 'frontier');
  assert.equal(inputImg.reason, 'caller_tier');

  const invalidOverride = classifyTask(
    { messages: [{ role: 'user', content: 'Hi' }] },
    { overrideTier: 'ultra' },
  );
  assert.equal(invalidOverride.tier, 'fast');
  assert.equal(invalidOverride.reason, 'short_simple_prompt');
});

test('selectAutoCandidates intersects with servable, preserves order, and falls back across cooled-down tiers', () => {
  const { decision, candidates } = selectAutoCandidates(
    { messages: [{ role: 'user', content: 'Hello' }] },
    {
      servable: ['custom-a', 'glm-5.4', 'gemini-3-flash', 'gemini-3.5-flash-lite'],
      tierOrder: ['tier-top', 'custom-a'],
    },
  );
  assert.equal(decision.tier, 'fast');
  assert.deepEqual(candidates, ['gemini-3-flash', 'gemini-3.5-flash-lite', 'glm-5.4', 'custom-a']);

  // All fast models cooled down -> falls back to balanced, then tierOrder, then remaining servable
  const cooledFast = selectAutoCandidates(
    { messages: [{ role: 'user', content: 'Hello' }] },
    {
      servable: ['extra-model', 'kimi-for-coding', 'tier-only', 'glm-5.4'],
      tierOrder: ['tier-only'],
    },
  );
  assert.equal(cooledFast.decision.tier, 'fast');
  assert.deepEqual(cooledFast.candidates, ['glm-5.4', 'kimi-for-coding', 'tier-only', 'extra-model']);

  // Frontier uses tierOrder followed by servable, deduplicated
  const frontier = selectAutoCandidates(
    { messages: [{ role: 'user', content: 'Hi' }], reasoning_effort: 'max' },
    {
      servable: ['glm-5.4', 'claude-opus-5-5-high', 'gemini-4-hydrogen-xhigh'],
      tierOrder: ['claude-opus-5-5-high', 'not-servable', 'glm-5.4'],
    },
  );
  assert.equal(frontier.decision.tier, 'frontier');
  assert.deepEqual(frontier.candidates, ['claude-opus-5-5-high', 'glm-5.4', 'gemini-4-hydrogen-xhigh']);
});

test('selectAutoCandidates prefers VISION_MODELS when needsVision and falls back if none match', () => {
  const visionBody = {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'What is in this screenshot?' },
        { type: 'image_url', image_url: { url: 'https://example.com/shot.png' } },
      ],
    }],
  };

  const withVision = selectAutoCandidates(visionBody, {
    servable: ['glm-5.4', 'gemini-3-flash', 'claude-sonnet-5-5-high'],
  });
  assert.equal(withVision.decision.needsVision, true);
  assert.deepEqual(withVision.candidates, ['gemini-3-flash', 'claude-sonnet-5-5-high']);
  assert.ok(withVision.candidates.every(id => VISION_MODELS.has(id)));

  const noVisionServable = selectAutoCandidates(visionBody, {
    servable: ['glm-5.4', 'kimi-for-coding'],
  });
  assert.deepEqual(noVisionServable.candidates, ['glm-5.4', 'kimi-for-coding']);
});

test('selectAutoCandidates filters by 1.2x context window and sorts descending when none fit', () => {
  const body = {
    messages: [{ role: 'user', content: 'a'.repeat(40000) }], // ~10000 tokens -> frontier, minContext ~12000
  };
  const filtered = selectAutoCandidates(body, {
    servable: ['small-ctx', 'default-ctx', 'large-ctx'],
    tierOrder: ['small-ctx', 'large-ctx', 'default-ctx'],
    contextMap: { 'small-ctx': 8192, 'large-ctx': 32768 },
  });
  assert.equal(filtered.decision.tier, 'frontier');
  assert.deepEqual(filtered.candidates, ['large-ctx', 'default-ctx']);

  const noneFit = selectAutoCandidates(body, {
    servable: ['ctx-4k', 'ctx-8k-a', 'ctx-8k-b'],
    tierOrder: ['ctx-4k', 'ctx-8k-a', 'ctx-8k-b'],
    contextMap: { 'ctx-4k': 4096, 'ctx-8k-a': 8192, 'ctx-8k-b': 8192 },
  });
  assert.deepEqual(noneFit.candidates, ['ctx-8k-a', 'ctx-8k-b', 'ctx-4k']);
  assert.ok(TIER_PREFERENCES.balanced.length > 0);
});
