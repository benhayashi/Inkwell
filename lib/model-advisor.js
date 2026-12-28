// Advisory model capability & category planner. Never hard-locks settings;
// classifies installed Ollama models by parameter size, architecture/family,
// context limit, and thinking capability to suggest optimal chunking & budgets.

export const MODEL_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'compact',
    label: 'Compact Fast (1B–9B)',
    hint: 'Best with smaller single-lens chunks and focused instructions.',
  }),
  Object.freeze({
    id: 'balanced',
    label: 'Midsize Balanced (10B–20B)',
    hint: 'Good balance of narrative voice and structured JSON review.',
  }),
  Object.freeze({
    id: 'heavy',
    label: 'Heavy Creative & Analysis (22B–38B — e.g. Gemma 4 26B)',
    hint: 'Strong multi-lens batching, cross-chapter packing, and rich canon tracking.',
  }),
  Object.freeze({
    id: 'frontier',
    label: 'Frontier Local (40B+ / 70B+)',
    hint: 'Large context windows and high-accuracy multi-chapter reasoning.',
  }),
  Object.freeze({
    id: 'reasoning',
    label: 'Thinking / Reasoning-Native (e.g. Qwen 4 / DeepSeek R1)',
    hint: 'Reserves response headroom and auto-disables thinking on structured extraction.',
  }),
]);

export function parseParamBillions(parameterSize = '', name = '', sizeBytes = 0) {
  const fromMeta = /^\s*(\d+(?:\.\d+)?)\s*([bm])/i.exec(String(parameterSize || ''));
  if (fromMeta) {
    const num = Number(fromMeta[1]);
    return fromMeta[2].toLowerCase() === 'm' ? num / 1000 : num;
  }
  const fromName = /(?:^|[:_\-/])(\d+(?:\.\d+)?)\s*b(?:\b|[_-])/i.exec(String(name || ''));
  if (fromName) return Number(fromName[1]);
  if (Number(sizeBytes) > 0) return +(Number(sizeBytes) / 0.65e9).toFixed(1);
  return null;
}

function detectFamily(family = '', name = '') {
  const hay = `${family} ${name}`.toLowerCase();
  for (const [label, re] of [
    ['gemma4', /gemma[-_\s]?4/],
    ['gemma', /gemma/],
    ['qwen4', /qwen[-_\s]?4/],
    ['qwen', /qwen/],
    ['deepseek', /deepseek/],
    ['llama', /llama/],
    ['mistral', /mistral|mixtral/],
    ['phi', /\bphi/],
  ]) {
    if (re.test(hay)) return label;
  }
  return String(family || 'general').trim().toLowerCase() || 'general';
}

const PRESETS = {
  compact: {
    context: 8192,
    chunkTokens: 1600,
    chunkMode: 'fine',
    batchLenses: false,
    targetedRewrite: true,
    grains: { memory: 1400, macro: 1400, scene: 900, micro: 600 },
    profiles: {
      plan: { context: 12288, output: 3072, thinking: 'auto' },
      draft: { context: 8192, output: 600, thinking: 'auto' },
      refine: { context: 8192, output: 2048, thinking: 'auto' },
      review: { context: 12288, output: 2048, thinking: 'auto' },
    },
  },
  balanced: {
    context: 16384,
    chunkTokens: 2400,
    chunkMode: 'adaptive',
    batchLenses: true,
    targetedRewrite: true,
    grains: { memory: 2400, macro: 2400, scene: 1400, micro: 850 },
    profiles: {
      plan: { context: 16384, output: 4096, thinking: 'auto' },
      draft: { context: 12288, output: 750, thinking: 'auto' },
      refine: { context: 16384, output: 3072, thinking: 'auto' },
      review: { context: 16384, output: 3072, thinking: 'auto' },
    },
  },
  heavy: {
    context: 32768,
    chunkTokens: 3200,
    chunkMode: 'adaptive',
    batchLenses: true,
    targetedRewrite: true,
    grains: { memory: 3600, macro: 3600, scene: 1800, micro: 1000 },
    profiles: {
      plan: { context: 32768, output: 6144, thinking: 'auto' },
      draft: { context: 16384, output: 900, thinking: 'auto' },
      refine: { context: 24576, output: 4096, thinking: 'auto' },
      review: { context: 32768, output: 4096, thinking: 'auto' },
    },
  },
  frontier: {
    context: 65536,
    chunkTokens: 4500,
    chunkMode: 'cross-chapter',
    batchLenses: true,
    targetedRewrite: true,
    grains: { memory: 4500, macro: 4500, scene: 2400, micro: 1200 },
    profiles: {
      plan: { context: 65536, output: 8192, thinking: 'auto' },
      draft: { context: 32768, output: 1200, thinking: 'auto' },
      refine: { context: 32768, output: 6144, thinking: 'auto' },
      review: { context: 65536, output: 6144, thinking: 'auto' },
    },
  },
  reasoning: {
    context: 32768,
    chunkTokens: 2800,
    chunkMode: 'adaptive',
    batchLenses: true,
    targetedRewrite: true,
    grains: { memory: 2800, macro: 3000, scene: 1500, micro: 900 },
    profiles: {
      plan: { context: 32768, output: 6144, thinking: 'auto' },
      draft: { context: 16384, output: 1200, thinking: 'auto' },
      refine: { context: 24576, output: 4096, thinking: 'auto' },
      review: { context: 32768, output: 4096, thinking: 'auto' },
    },
  },
};

function clampToMax(value, maximum, floor = 2048) {
  if (!maximum || !Number.isFinite(Number(maximum))) return value;
  return Math.max(floor, Math.min(value, Number(maximum)));
}

export function classifyModel({
  name = '',
  parameterSize = '',
  family = '',
  maximum = null,
  thinking = [],
  defaultThink = '',
  sizeBytes = 0,
  loadedContext = null,
  vram = null,
  categoryOverride = '',
} = {}) {
  const paramsB = parseParamBillions(parameterSize, name, sizeBytes);
  const fam = detectFamily(family, name);
  const isReasoning = (Array.isArray(thinking) && thinking.length > 0 && ['high', 'xhigh'].includes(String(defaultThink)))
    || /deepseek-r1|qwq|qwen4|gpt-oss/i.test(`${name} ${family}`);

  const validOverride = MODEL_CATEGORIES.some((c) => c.id === categoryOverride) ? categoryOverride : '';
  let categoryId = validOverride;
  if (!categoryId) {
    if (paramsB !== null && paramsB >= 40) categoryId = 'frontier';
    else if (paramsB !== null && paramsB >= 21) categoryId = 'heavy';
    else if (paramsB !== null && paramsB >= 10) categoryId = 'balanced';
    else if (paramsB !== null && paramsB > 0) categoryId = 'compact';
    else if (isReasoning) categoryId = 'reasoning';
    else categoryId = 'balanced';
  }

  const meta = MODEL_CATEGORIES.find((c) => c.id === categoryId) || MODEL_CATEGORIES[1];
  const base = PRESETS[categoryId] || PRESETS.balanced;
  const maxCtx = Number(maximum) > 0 ? Number(maximum) : null;

  const profiles = {};
  for (const [task, prof] of Object.entries(base.profiles)) {
    const context = clampToMax(prof.context, maxCtx, 2048);
    const output = Math.max(128, Math.min(prof.output, context - 2048));
    profiles[task] = { ...prof, context, output };
  }

  const recommended = {
    context: clampToMax(base.context, maxCtx, 2048),
    chunkTokens: base.chunkTokens,
    chunkMode: base.chunkMode,
    batchLenses: base.batchLenses,
    targetedRewrite: base.targetedRewrite,
    grains: { ...base.grains },
    profiles,
  };

  const parts = [];
  if (paramsB !== null) parts.push(`~${paramsB}B params`);
  if (fam && fam !== 'general') parts.push(fam);
  if (maxCtx) parts.push(`${maxCtx.toLocaleString()} max ctx`);
  if (loadedContext) parts.push(`${Number(loadedContext).toLocaleString()} loaded ctx`);
  if (isReasoning) parts.push('thinking-capable (Auto suppresses thinking on structured extraction)');
  if (vram) parts.push(`${(Number(vram) / 1024 ** 3).toFixed(1)} GiB VRAM`);

  const rationale = `${meta.label}${parts.length ? ` — ${parts.join(' · ')}` : ''}. ${meta.hint}` +
    (validOverride ? ' (Category manually selected; apply anytime — never hard-locked.)' : '');

  return {
    categoryId,
    categoryLabel: meta.label,
    family: fam,
    paramsB,
    isReasoning,
    rationale,
    recommended,
  };
}
