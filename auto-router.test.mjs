import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { VISION_MODELS, TIER_PREFERENCES, classifyTask, selectAutoCandidates } from './auto-router.mjs';
import { createApp } from './server.mjs';
import deploymentConfig from './deployment-direct.json' with { type: 'json' };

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
      servable: ['custom-a', 'glm-5.4', 'glm-5.3-flash', 'glm-4.5-air'],
      tierOrder: ['tier-top', 'custom-a'],
    },
  );
  assert.equal(decision.tier, 'fast');
  assert.deepEqual(candidates, ['glm-5.3-flash', 'glm-4.5-air', 'glm-5.4', 'custom-a']);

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
      servable: ['glm-5.4', 'kimi-k3.1-pro', 'k3.1-pro'],
      tierOrder: ['kimi-k3.1-pro', 'not-servable', 'glm-5.4'],
    },
  );
  assert.equal(frontier.decision.tier, 'frontier');
  assert.deepEqual(frontier.candidates, ['kimi-k3.1-pro', 'glm-5.4', 'k3.1-pro']);
});

test('healthy MiniMax M4 leads every smart tier and tier override, with deterministic successors', () => {
  const cases = [
    ['fast', { messages: [{ role: 'user', content: 'Hello' }] }, 'glm-5.3-flash'],
    ['balanced', { messages: [{ role: 'user', content: 'Summarize the key economic factors in industrialization. '.repeat(5) }] }, 'glm-5.4'],
    ['frontier', { messages: [{ role: 'user', content: 'Hello' }], reasoning_effort: 'max' }, 'glm-5.4'],
  ];
  for (const [tier, body, successor] of cases) {
    const options = {
      servable: ['k3.1-pro', 'glm-5.4', 'minimax-m4', 'glm-5.3-flash'],
      tierOrder: ['glm-5.4', 'minimax-m4', 'k3.1-pro'],
    };
    const selected = selectAutoCandidates(body, options);
    assert.equal(selected.decision.tier, tier);
    assert.equal(selected.candidates[0], 'minimax-m4');
    const withoutMiniMax = selectAutoCandidates(body, { ...options, servable: options.servable.filter(id => id !== 'minimax-m4') });
    assert.equal(withoutMiniMax.candidates[0], successor);
    const override = selectAutoCandidates(body, { ...options, overrideTier: tier });
    assert.equal(override.candidates[0], 'minimax-m4');
  }
});

test('MiniMax M4 leads vision candidates when healthy and is skipped when unavailable', () => {
  const body = {
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'Describe this image' },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    ] }],
  };
  const options = { servable: ['deepseek-v4.1-flash-abliterated', 'minimax-m4', 'glm-5.4'] };
  assert.equal(selectAutoCandidates(body, options).candidates[0], 'minimax-m4');
  assert.equal(selectAutoCandidates(body, { ...options, servable: options.servable.filter(id => id !== 'minimax-m4') }).candidates[0], 'deepseek-v4.1-flash-abliterated');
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
    servable: ['glm-5.4', 'deepseek-v4.1-flash-abliterated', 'deepseek-v4.1-flash-uncensored'],
  });
  assert.equal(withVision.decision.needsVision, true);
  assert.deepEqual(withVision.candidates, ['deepseek-v4.1-flash-abliterated', 'deepseek-v4.1-flash-uncensored']);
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

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('POST /v1/auto/chat/completions, strict explicit model 429s, probeDue reset recovery, and /healthz orbs_healthy', async t => {
  const INTERNAL = 'fixture-auto-router-bearer';
  const MODELS = ['deepseek-v4.1-flash-uncensored', 'glm-5.4', 'glm-5.3-flash', 'kimi-k3.1-pro'];
  const seenModels = [];
  let orbdStatus = 500;

  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/chat/completions', (req, res) => {
    seenModels.push(req.body.model);
    res.json({
      id: 'chatcmpl-auto-test',
      model: req.body.model,
      choices: [{ message: { role: 'assistant', content: `served by ${req.body.model}` } }],
      usage: { prompt_tokens: 10, completion_tokens: 6 },
    });
  });
  const upstreamUrl = await listen(t, upstream);

  const orbd = express();
  orbd.get('/healthz', (_req, res) => (orbdStatus === 200 ? res.json({ status: 'ok', counts: {} }) : res.status(orbdStatus).end()));
  const orbdUrl = await listen(t, orbd);

  const core = await createApp({
    paymentMode: 'exact-after-answer',
    network: 'eip155:8453',
    sellerAddress: '0xd353663587c3eFbeF566cbA5527D755D624E0205',
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions',
    upstreamUrl: upstreamUrl + '/v1/chat/completions',
    upstreamKey: 'fixture-upstream-key',
    dbPath: ':memory:',
    modelIds: ['auto', ...MODELS],
    autoTierOrder: MODELS,
    expertModelIds: ['deepseek-v4.1-flash-uncensored', 'glm-5.4'],
    fallbackOnQuota: false,
    internalBearer: INTERNAL,
    orbs: { orbdUrl, ownerBearer: INTERNAL, config: deploymentConfig.orbs },
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }) },
  });
  t.after(() => core.db.close());
  for (const m of MODELS) core.health.record({ model: m, status: 'healthy' });
  const url = await listen(t, core.app);

  // /healthz orbs_healthy reflects orbd.checkHealth()
  assert.equal((await (await fetch(url + '/healthz')).json()).orbs_healthy, null);
  await core.orbs.checkHealth();
  assert.equal((await (await fetch(url + '/healthz')).json()).orbs_healthy, false);
  orbdStatus = 200;
  await core.orbs.checkHealth();
  const hz = await (await fetch(url + '/healthz')).json();
  assert.equal(hz.orbs, true);
  assert.equal(hz.orbs_healthy, true);

  // Smart auto-router picks fast for short simple prompt, frontier for tools/reasoning
  const fastRes = await fetch(url + '/v1/auto/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Say hi' }] }),
  });
  assert.equal(fastRes.status, 200);
  assert.equal(fastRes.headers.get('x-router-auto-tier'), 'fast');
  assert.equal(fastRes.headers.get('x-router-auto-reason'), 'short_simple_prompt');
  assert.equal(fastRes.headers.get('x-router-model'), 'glm-5.3-flash');

  const unknown = await fetch(url + '/v1/internal/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'not-a-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(unknown.status, 404);

  const frontierRes = await fetch(url + '/v1/auto/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAL}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Check weather' }],
      tools: [{ type: 'function', function: { name: 'weather' } }],
    }),
  });
  assert.equal(frontierRes.status, 200);
  assert.equal(frontierRes.headers.get('x-router-auto-tier'), 'frontier');
  assert.equal(frontierRes.headers.get('x-router-auto-reason'), 'tool_use');
  assert.equal(frontierRes.headers.get('x-router-model'), 'deepseek-v4.1-flash-uncensored');

  // Unpaid public /v1/auto/chat/completions returns 402 with auto headers & auto invoice URL
  const unpaidAuto = await fetch(url + '/v1/auto/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'auto-unpaid-key-1' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Ping' }] }),
  });
  assert.equal(unpaidAuto.status, 402);
  assert.equal(unpaidAuto.headers.get('x-router-auto-tier'), 'fast');
  const payReq = JSON.parse(Buffer.from(unpaidAuto.headers.get('payment-required'), 'base64').toString('utf8'));
  assert.match(payReq.resource.url, /^https:\/\/router\.paymentrequired\.com\/v1\/auto\/chat\/completions\?invoice=/);

  // Strict availability: putting k3.1-pro in cooldown hides it and rejects explicit requests without swapping
  const friendKey = core.apiKeys.create('Strict Tester').api_key;
  const resetSeconds = 3600;
  core.health.record({ model: 'deepseek-v4.1-flash-uncensored', status: 'quota_cooldown', severity: 'warn', detail: 'cooldown', resets_in_seconds: resetSeconds });
  assert.ok(!core.availableModels().data.some(m => m.id === 'deepseek-v4.1-flash-uncensored'));

  const strictFriend = await fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${friendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-uncensored', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(strictFriend.status, 429);
  const strictBody = await strictFriend.json();
  assert.equal(strictBody.model, 'deepseek-v4.1-flash-uncensored');
  assert.ok(typeof strictBody.reset_at === 'string' && strictBody.reset_at.includes('T'));

  const strictPaid = await core.executePaid({ body: { model: 'deepseek-v4.1-flash-uncensored', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(strictPaid.status, 429);
  assert.equal(strictPaid.body.model, 'deepseek-v4.1-flash-uncensored');

  // Auto-router still works seamlessly by picking next healthy frontier model (glm-5.4)
  const autoAfterCooldown = await fetch(url + '/v1/auto/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${friendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Call tool' }], tools: [{ type: 'function', function: { name: 'x' } }] }),
  });
  assert.equal(autoAfterCooldown.status, 200);
  assert.equal(autoAfterCooldown.headers.get('x-router-model'), 'glm-5.4');

  // probeDue becomes true once resets_at_ms passes (after 60s guard), even before 15m failed backoff
  const entry = core.health.get('deepseek-v4.1-flash-uncensored');
  assert.ok(entry.resets_at_ms > entry.observed_at);
  assert.equal(core.probeDue('deepseek-v4.1-flash-uncensored', entry.observed_at + 120_000), false, 'still in cooldown before reset');
  core.health.record({ model: 'deepseek-v4.1-flash-uncensored', status: 'quota_cooldown', severity: 'warn', detail: 'short cooldown', resets_in_seconds: 10 });
  const shortEntry = core.health.get('deepseek-v4.1-flash-uncensored');
  assert.equal(core.probeDue('deepseek-v4.1-flash-uncensored', shortEntry.observed_at + 59_000), false, 'respects 60s guard');
  assert.equal(core.probeDue('deepseek-v4.1-flash-uncensored', shortEntry.observed_at + 61_000), true, 're-probes immediately once reset elapsed');
  assert.ok(!seenModels.includes('k3.1-pro-unexpected'));
});
