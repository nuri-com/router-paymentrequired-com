/**
 * Zero-dependency task classifier and model selector for automatic tier routing.
 */

export const VISION_MODELS = new Set([
  'gemini-4-hydrogen-xhigh',
  'gemini-4-neon-xhigh',
  'gemini-4-argon-high',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-tiered',
  'gemini-3-flash',
  'gemini-3.1-flash-image',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-high',
  'deepseek-v4.1-flash-abliterated',
  'deepseek-v4.1-flash-uncensored',
  'glm-5.3-flash-abliterated',
  'kimi-k3.1-pro',
]);

export const TIER_PREFERENCES = Object.freeze({
  balanced: Object.freeze([
    'glm-5.4',
    'claude-sonnet-5-5-high',
    'gemini-4-argon-high',
    'gemini-3.8-flash-high',
    'kimi-for-coding',
    'k3',
    'glm-5.3',
    'glm-5.2',
    'glm-5.1',
    'deepseek-v4.1-flash-abliterated',
  ]),
  fast: Object.freeze([
    'gemini-3.8-flash-high',
    'gemini-3-flash',
    'gemini-3.5-flash-lite',
    'glm-5.3-flash',
    'glm-5-turbo',
    'deepseek-v4.1-flash-abliterated',
    'glm-5.3-flash-abliterated',
    'glm-4.5-air',
    'gpt-oss-120b-medium',
    'gemini-3.1-flash-lite',
  ]),
});

const OVERRIDE_TIERS = new Set(['fast', 'balanced', 'frontier']);
const FRONTIER_KEYWORDS = /\b(architect|refactor|debug|stack trace|security audit|prove|theorem|algorithm|migration|optimize|implement|differential|deadlock)\b/i;
const FAST_EXCLUDE_KEYWORDS = /\b(architect|refactor|debug|prove|security audit|algorithm|implement|design system)\b/i;
const DEFAULT_CONTEXT_WINDOW = 1048576;

function extractLastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map(part => {
          if (typeof part === 'string') return part;
          if (typeof part?.text === 'string' && (!part.type || part.type === 'text' || part.type === 'input_text')) {
            return part.text;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
    return '';
  }
  return '';
}

/**
 * Classifies a chat/completion request into fast, balanced, or frontier tier.
 */
export function classifyTask(body, { overrideTier } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const needsVision = messages.some(
    msg => Array.isArray(msg?.content) && msg.content.some(part => part?.type === 'image_url' || part?.type === 'input_image'),
  );
  const estimatedTokens = Math.ceil(
    (JSON.stringify(body?.messages ?? []).length + JSON.stringify(body?.tools ?? []).length) / 4,
  );

  const normalizedOverride = typeof overrideTier === 'string' ? overrideTier.trim().toLowerCase() : '';
  if (OVERRIDE_TIERS.has(normalizedOverride)) {
    return { tier: normalizedOverride, reason: 'caller_tier', needsVision, estimatedTokens };
  }

  const lastText = extractLastUserText(messages);
  const effort = String(body?.reasoning_effort ?? body?.reasoning?.effort ?? '').toLowerCase();
  const messageCount = body?.messages?.length ?? 0;
  const hasCodeFence = /```/.test(lastText);

  if (effort === 'max' || effort === 'xhigh') {
    return { tier: 'frontier', reason: 'max_reasoning', needsVision, estimatedTokens };
  }
  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    return { tier: 'frontier', reason: 'tool_use', needsVision, estimatedTokens };
  }
  if (estimatedTokens >= 6000) {
    return { tier: 'frontier', reason: 'long_context', needsVision, estimatedTokens };
  }
  if (messageCount >= 8) {
    return { tier: 'frontier', reason: 'deep_conversation', needsVision, estimatedTokens };
  }
  if ((hasCodeFence || FRONTIER_KEYWORDS.test(lastText)) && lastText.length >= 100) {
    return { tier: 'frontier', reason: 'complex_coding_or_reasoning', needsVision, estimatedTokens };
  }

  if (
    (!effort || effort === 'minimal' || effort === 'low') &&
    body?.thinking?.type !== 'enabled' &&
    messageCount <= 4 &&
    estimatedTokens < 800 &&
    lastText.length < 280 &&
    !hasCodeFence &&
    !FAST_EXCLUDE_KEYWORDS.test(lastText)
  ) {
    return { tier: 'fast', reason: 'short_simple_prompt', needsVision, estimatedTokens };
  }

  return { tier: 'balanced', reason: 'general_workhorse', needsVision, estimatedTokens };
}

/**
 * Selects ordered, servable candidate models matching task tier, vision, and context limits.
 */
export function selectAutoCandidates(body, { servable = [], tierOrder = [], contextMap = {}, overrideTier } = {}) {
  const decision = classifyTask(body, { overrideTier });

  const rawOrder =
    decision.tier === 'frontier'
      ? [...tierOrder, ...servable]
      : decision.tier === 'balanced'
        ? [...TIER_PREFERENCES.balanced, ...tierOrder, ...servable]
        : [...TIER_PREFERENCES.fast, ...TIER_PREFERENCES.balanced, ...tierOrder, ...servable];

  const servableSet = new Set(servable);
  const seen = new Set();
  let candidates = [];
  for (const id of rawOrder) {
    if (servableSet.has(id) && !seen.has(id)) {
      seen.add(id);
      candidates.push(id);
    }
  }

  if (decision.needsVision) {
    const visionCandidates = candidates.filter(id => VISION_MODELS.has(id));
    if (visionCandidates.length > 0) candidates = visionCandidates;
  }

  const minContext = decision.estimatedTokens * 1.2;
  const contextOf = id => contextMap?.[id] ?? DEFAULT_CONTEXT_WINDOW;
  const fitting = candidates.filter(id => contextOf(id) >= minContext);
  candidates = fitting.length > 0
    ? fitting
    : [...candidates].sort((a, b) => contextOf(b) - contextOf(a));

  return { decision, candidates };
}
