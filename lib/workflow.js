import { budget, estimatedTokens, tasks } from '../public/budget.js';
import { localModel } from '../public/manuscript.js';
import { runner, networkHeaders } from './ollama.js';

const infoCache = new Map();

export async function inspectModel(model) {
  if (!localModel(model)) throw new Error('Choose a downloaded Ollama model.');
  const endpoint = await runner(model);
  if (endpoint.type === 'openai') return { family: 'OpenAI-compatible', thinking: [], chat: true };
  const cacheKey = endpoint.host + ' ' + model;
  const cached = infoCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.value;
  const response = await fetch(endpoint.host + '/api/show', {
    method: 'POST', headers: networkHeaders(endpoint),
    body: JSON.stringify({ model: endpoint.name }), signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Ollama could not inspect ' + model + '. Check the installed model list.');
  const data = await response.json();
  const info = data.model_info || {};
  const family = info['general.architecture'] || data.details?.family || '';
  const thinking = data.thinking?.values || (data.capabilities?.includes('thinking')
    ? (/gptoss|gpt-oss/i.test(family + ' ' + model) ? ['low', 'medium', 'high'] : [false, true])
    : []);
  const value = {
    tools: data.capabilities?.length ? data.capabilities.includes('tools') : undefined,
    family, maximum: Number(info[family + '.context_length']) || null,
    thinking, defaultThink: data.thinking?.default,
    chat: !data.capabilities?.length || data.capabilities.includes('completion'),
  };
  infoCache.set(cacheKey, { expires: Date.now() + 60000, value });
  return value;
}

export async function modelDetails(model) {
  const info = await inspectModel(model);
  const endpoint = await runner(model);
  if (endpoint.type === 'openai') return info;
  const response = await fetch(endpoint.host + '/api/ps', { headers: networkHeaders(endpoint), signal: AbortSignal.timeout(3000) }).catch(() => null);
  const running = response?.ok ? (await response.json()).models?.find(m => m.name === endpoint.name || m.model === endpoint.name) : null;
  return { ...info, loadedContext: running?.context_length, vram: running?.size_vram };
}

export function checkProfiles(profiles = {}) {
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('Invalid model profiles.');
  for (const [key, p] of Object.entries(profiles)) {
    if (!Object.hasOwn(tasks, key) || !p || typeof p.model !== 'string' || (p.model && !localModel(p.model)) ||
        !Number.isInteger(p.context) || p.context < 2048 || p.context > 1048576 ||
        !Number.isInteger(p.output) || p.output < 128 || p.output > 131072 ||
        p.context < p.output + 2048 || typeof p.thinking !== 'string') {
      throw new Error('Check the model and token limits for ' + key + '.');
    }
  }
}

export function taskFor(path, action) {
  if (path === '/api/review/revise') return 'refine';
  if (path === '/api/write') return ['continue', 'describe', 'draft'].includes(action) ? 'draft' : 'refine';
  if ([
    '/api/plan/extract',
    '/api/summary',
    '/api/review/section',
    '/api/review/memory',
    '/api/review/outline-facts',
    '/api/review/agent-pass',
    '/api/review/agent-batch',
    '/api/review/plan-revisions',
    '/api/review/verify',
    '/api/write/critique',
    '/api/write/directions',
    '/api/plan/split-chapter',
    '/api/bible/ai-edit',
    '/api/bible/extract-chapter-cards',
    '/api/bible/cull',
  ].includes(path)) return 'review';
  if (path === '/api/plan/refine-outline') return 'refine';
  return 'plan';
}

export function thinkValue(mode, allowed) {
  if (mode === 'auto') return undefined;
  const value = allowed.find(v => String(v) === mode);
  if (value === undefined) throw new Error('This model does not advertise that thinking mode. Select Auto in Settings.');
  return value;
}

export function disableThinkValue(info) {
  const allowed = info?.thinking || [];
  if (allowed.includes(false)) return false;
  if (allowed.includes('off')) return 'off';
  if (allowed.includes('low')) return 'low';
  return undefined;
}

export function resolveAutoThink(info, { preferNoThink = false, preferLowThink = false } = {}) {
  const allowed = info?.thinking || [];
  if (!allowed.length) return undefined;
  if (preferNoThink) return disableThinkValue(info);
  if (preferLowThink && (['high', 'xhigh'].includes(info?.defaultThink) || allowed.includes('low'))) {
    return allowed.includes('low') ? 'low' : undefined;
  }
  return undefined;
}

export async function prepareCall(settings, task, args) {
  const profile = settings.profiles?.[task];
  const model = profile?.model || args.model;
  if (!localModel(model)) throw new Error('Choose a local Ollama model for this task.');
  // Inspect the model when a task profile is configured or when auto-think
  // routing is requested; keep unprofiled /api/plan/* and /api/write calls
  // free of extra /api/show round-trips.
  const info = profile
    ? await inspectModel(model)
    : (args.preferNoThink || args.preferLowThink)
      ? await inspectModel(model).catch(() => ({}))
      : {};
  if (info.chat === false) throw new Error('Select a chat model. This model is for embeddings.');
  const limits = budget(settings, task, model, info.maximum);
  if (limits.error && profile) throw new Error(limits.error);
  const { preferNoThink, preferLowThink, ...restArgs } = args;
  const options = { ...restArgs.options };
  if (profile) {
    options.num_ctx = limits.context;
    options.num_predict = limits.output;
  } else if (info.maximum) {
    options.num_ctx = Math.min(options.num_ctx || limits.context, info.maximum);
    options.num_predict = Math.min(options.num_predict || limits.output, options.num_ctx - 1024);
  }
  if (profile && estimatedTokens(restArgs.messages.map(m => m.content).join('\n')) + 512 + limits.output > limits.context) {
    throw new Error('Estimated prompt plus response exceeds the ' + task + ' budget. Shorten the selection or adjust Settings.');
  }
  const think = limits.thinking === 'auto'
    ? resolveAutoThink(info, { preferNoThink: !!preferNoThink, preferLowThink: !!preferLowThink })
    : thinkValue(limits.thinking, info.thinking || []);
  return {
    ...restArgs,
    model,
    options,
    think,
    _disableThink: disableThinkValue(info),
  };
}

// Older templates may wrap reasoning inside content. Keep incomplete tags
// buffered across token boundaries and never insert a partial trace into prose.
export function answerFilter() {
  let pending = '';
  let inside = false;
  return (content, done = false) => {
    pending += content || '';
    let answer = '';
    for (;;) {
      const tag = inside ? '</think>' : '<think>';
      const index = pending.indexOf(tag);
      if (index === -1) {
        let keep = 0;
        if (!done) {
          for (let n = 1; n < tag.length; n++) {
            if (pending.endsWith(tag.slice(0, n))) keep = n;
          }
        }
        if (!inside) answer += pending.slice(0, pending.length - keep);
        pending = pending.slice(pending.length - keep);
        return answer;
      }
      if (!inside) answer += pending.slice(0, index);
      pending = pending.slice(index + tag.length);
      inside = !inside;
    }
  };
}
