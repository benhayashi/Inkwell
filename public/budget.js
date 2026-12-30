// Estimates for English prose. Ollama reports exact token counts after a call.
export const tasks = {
  plan: 'Planner & tools · Planning & outline',
  draft: 'Draft & continue',
  refine: 'Prose model · Rewrite & refine',
  review: 'Review & import',
};

export function budget(settings, task, model, maximum) {
  const profile = settings.profiles?.[task] || {};
  const generation = settings.generation || {};
  const isDraft = task === 'draft';
  const context = profile.context || (isDraft ? generation.num_ctx : Math.max(generation.num_ctx || 0, 16384)) || 8192;
  const output = profile.output || (isDraft ? generation.num_predict || 700 : Math.max(generation.num_predict || 0, 4096));
  const thinking = profile.thinking || 'auto';
  const reserve = ['false', 'off'].includes(thinking) ? 0 : Math.floor(output / 3);
  const room = Math.max(0, context - output - 512);
  return {
    model: profile.model || model, context, output, thinking,
    inputWords: Math.floor(room * 0.7),
    outputWords: Math.floor((output - reserve) * 0.7),
    error: maximum && context > maximum ? 'Context exceeds the model limit of ' + maximum + ' tokens.'
      : output + 2048 > context ? 'Leave at least 2,048 tokens for instructions and input.' : '',
  };
}

export function estimatedTokens(text) {
  const ascii = text.replace(/[^\x00-\x7F]/g, '');
  return Math.ceil(ascii.length / 3.5 + (text.length - ascii.length) * 1.5);
}
