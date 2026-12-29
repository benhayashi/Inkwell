import { answerFilter } from './workflow.js';
// Provider layer. Ollama is the default and the one Inkwell is built for:
// local, free, private, unmetered. A cloud provider can be configured in
// Settings for people who can't run a model — a phone, a work laptop, a machine
// with 8GB of RAM — but it's opt-in and it's second class on purpose.
//
// Every provider implements the same four functions:
//   listModels() -> [{ name, ... }]
//   chatOnce({ model, messages, format, options }) -> string
//   chatStream({ model, messages, options }) -> web ReadableStream of NDJSON
//   health() -> boolean
//
// Cloud streams are translated into Ollama's NDJSON shape so the browser only
// ever has to understand one wire format.

// Where to find Ollama. Two things make the obvious one-liner unreliable:
//
//   1. OLLAMA_HOST is Ollama's OWN variable, where it means "what to bind to".
//      Anyone who set OLLAMA_HOST=0.0.0.0 to expose Ollama on their network has
//      also, unknowingly, told Inkwell to connect to 0.0.0.0 — which isn't an
//      address you can connect to, and isn't even a URL.
//   2. Node resolves "localhost" to ::1 (IPv6) first on many Windows machines,
//      while Ollama listens only on 127.0.0.1. The result is a connection
//      refused from Inkwell while the same URL works fine in a browser.
//
// So: accept a bare host, a host:port, or a full URL, and connect by address.
export function resolveOllamaHost(raw) {
  const fallback = 'http://127.0.0.1:11434';
  let h = String(raw ?? '').trim();
  if (!h) return fallback;
  if (!/^https?:\/\//i.test(h)) h = 'http://' + h;
  let u;
  try { u = new URL(h); } catch { return fallback; }
  // Bind-anywhere addresses are not connect-to addresses.
  if (u.hostname === '0.0.0.0' || u.hostname === '::' || u.hostname === '[::]') u.hostname = '127.0.0.1';
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  if (!u.port) u.port = '11434';
  return u.origin;
}

const OLLAMA_HOST = resolveOllamaHost(process.env.OLLAMA_HOST);

// Cloud model ids are prefixed so a request can be routed without guessing.
export const CLOUD_PREFIX = 'cloud:';
export const isCloudModel = (m) => typeof m === 'string' && m.startsWith(CLOUD_PREFIX);
export const bareModel = (m) => (isCloudModel(m) ? m.slice(CLOUD_PREFIX.length) : m);

// ---------------------------------------------------------------- Ollama ----
// Only the deployment can register destinations. A portable book or settings
// file cannot point a writer's manuscript at an arbitrary URL.
const runners = new Map([['', OLLAMA_HOST]]);
for (const entry of (process.env.INKWELL_OLLAMA_ENDPOINTS || '').split(',').filter(s => s.trim())) {
  const [label, url, extra] = entry.trim().split('=');
  if (!/^[\w-]{1,40}$/.test(label) || label === 'network' || runners.has(label) || extra != null) throw new Error('Invalid or duplicate Ollama endpoint label.');
  const endpoint = new URL(url);
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Use an HTTP(S) Ollama base URL without credentials.');
  }
  runners.set(label, endpoint.href.replace(/\/+$/, ''));
}

export async function runner(model) {
  if (model.startsWith('network::')) {
    const store = await import('./store.js');
    const { network } = await store.getSettings();
    if (!network?.enabled) throw new Error('Enable your network model server in Settings.');
    return { host: store.networkSettings(network).baseUrl, name: model.slice(9), type: network.type, apiKey: network.apiKey };
  }
  const split = model.indexOf('::');
  const key = split < 0 ? '' : model.slice(0, split);
  const name = split < 0 ? model : model.slice(split + 2);
  if (!runners.has(key) || !name || name.includes('::') || /^cloud:/i.test(name)) {
    throw new Error('Ollama endpoint or model unavailable. Check Models by task.');
  }
  if (!key && (await (await import('./store.js')).getSettings()).defaultOllamaEnabled === false) {
    throw new Error('Default Ollama is disabled. Choose another model or enable it in Settings.');
  }
  return { host: runners.get(key), name, type: 'ollama' };
}

async function ollamaListModels(host = OLLAMA_HOST, label = '') {
  const r = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error(`Ollama /api/tags ${r.status}`);
  const data = await r.json();
  return (data.models || []).map((m) => ({
    name: label ? label + '::' + m.name : m.name, endpoint: label,
    size: m.size,
    family: m.details?.family,
    parameterSize: m.details?.parameter_size,
    context: m.details?.context_length,
    where: 'local',
  }));
}

export async function networkModels(network) {
  const openai = network.type === 'openai';
  const url = network.baseUrl + (openai ? '/models' : '/api/tags');
  let response;
  try {
    response = await fetch(url, {
      headers: networkHeaders(network), signal: AbortSignal.timeout(8000), redirect: 'error',
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'Timed out after 8 seconds' : error.cause?.code || 'Connection failed';
    throw new Error(reason + ' at ' + url + '. Check that the Inkwell container can reach this address.');
  }
  if ([401,403].includes(response.status)) throw new Error('HTTP ' + response.status + ' at ' + url + '. Check the server’s access settings and API key.');
  if (!response.ok) throw new Error('HTTP ' + response.status + ' at ' + url + '. Check the protocol and base path.');
  const data = await response.json().catch(() => { throw new Error('Expected a JSON model list from ' + url + '. Check the API base path.'); });
  const list = openai ? data.data : data.models;
  if (!Array.isArray(list)) throw new Error('Check the protocol and API base path.');
  return list.map(m => {
    const id = openai ? m.id : m.name || m.model;
    if (typeof id !== 'string' || !id.trim()) throw new Error('Missing model identifier.');
    return { name: 'network::' + id, where: 'local', endpoint: 'network', size: m.size,
      family: m.details?.family, parameterSize: m.details?.parameter_size };
  });
}

export async function listRunners(settings) {
  settings ||= await (await import('./store.js')).getSettings();
  const { networkSettings } = await import('./store.js');
  const network = networkSettings(settings.network);
  const servers = [...runners].filter(([key]) => key || settings.defaultOllamaEnabled !== false)
    .map(([key, host]) => ({ key, host, label: (key || 'Default Ollama') + ' · ' + new URL(host).host }));
  if (network?.enabled) {
    const service = network.type === 'openai' ? 'OpenAI-compatible' : 'Ollama';
    servers.push({ key: 'network', label: service + ' · ' + new URL(network.baseUrl).host });
  }
  const errors = {};
  const lists = await Promise.all(servers.map(async server => {
    const { key, host } = server;
    try {
      const models = key === 'network' ? await networkModels(network) : await ollamaListModels(host, key);
      server.count = models.length;
      return models.map(model => ({ ...model, server: server.label }));
    } catch (error) {
      server.error = error.cause?.code || error.message;
      errors[key || 'default'] = server.error;
      return [];
    }
  }));
  return { models: lists.flat(), errors, servers };
}

export function networkHeaders(endpoint) {
  return { 'Content-Type': 'application/json', ...(endpoint.apiKey ? { Authorization: 'Bearer ' + endpoint.apiKey } : {}) };
}

async function networkCompletion(endpoint, args, streaming = false) {
  const body = { model: endpoint.name, messages: args.messages, stream: streaming, ...cloudSampling(args.options) };
  if (args.format) body.response_format = typeof args.format === 'object'
    ? { type: 'json_schema', json_schema: { name: 'inkwell', schema: args.format, strict: true } }
    : { type: 'json_object' };
  const response = await fetch(endpoint.host + '/chat/completions', {
    method: 'POST', headers: networkHeaders(endpoint), body: JSON.stringify(body), signal: args.signal,
  });
  if (!response.ok) throw new Error('Network model HTTP ' + response.status + '. Check the server URL, key and supported response format.');
  if (streaming) {
    const filter = answerFilter();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let pending = '';
    let finishReason;
    let usage;
    function send(line, controller) {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      const event = JSON.parse(payload);
      if (event.error) throw new Error(event.error.message || 'Network generation failed.');
      const choice = event.choices?.[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (event.usage) usage = event.usage;
      const content = filter(choice?.delta?.content || '', !!finishReason);
      if (content) controller.enqueue(encoder.encode(JSON.stringify({message:{content},done:false}) + '\n'));
    }
    return response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        const lines = (pending + decoder.decode(chunk, {stream:true})).split('\n');
        pending = lines.pop();
        for (const line of lines) send(line, controller);
      },
      flush(controller) {
        send(pending + decoder.decode(), controller);
        const content = filter('', true);
        const metrics = {model:args.model, input:usage?.prompt_tokens, generated:usage?.completion_tokens,
          reason:finishReason === 'length' ? 'length' : 'stop'};
        args.onStats?.(metrics);
        controller.enqueue(encoder.encode(JSON.stringify({message:{content},done:true,metrics}) + '\n'));
      },
    }));
  }
  const data = await response.json();
  const choice = data.choices?.[0];
  args.onStats?.({ input: data.usage?.prompt_tokens, generated: data.usage?.completion_tokens,
    reason: choice?.finish_reason === 'length' ? 'length' : 'stop' });
  const answer = answerFilter()(choice?.message?.content || '', true).trim();
  if (!answer) throw new Error('Network model returned an empty answer.');
  return answer;
}

// Non-streaming call. Returns the full assistant text.
// Pass format:'json' to ask the model for strict JSON (Ollama's grammar-constrained mode).
async function ollamaChatOnce({ model, messages, format, options, signal, think, onStats }) {
  const endpoint = await runner(model);
  if (endpoint.type === 'openai') return networkCompletion(endpoint, {model, messages, format, options, signal, onStats});
  const body = { model: endpoint.name, messages, think, stream: false };
  if (format) body.format = format;
  if (options) body.options = options;
  const r = await fetch(`${endpoint.host}/api/chat`, {
    signal,
    method: 'POST',
    headers: networkHeaders(endpoint),
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Ollama /api/chat ${r.status}: ${await r.text()}`);
  const data = await r.json();
  onStats?.({
    input: data.prompt_eval_count,
    generated: data.eval_count,
    reason: data.done_reason,
    hasThinking: Boolean(data.message?.thinking),
    thinkingChars: (data.message?.thinking || '').length,
    loadMs: data.load_duration ? +(data.load_duration / 1e6).toFixed(1) : null,
    promptEvalMs: data.prompt_eval_duration ? +(data.prompt_eval_duration / 1e6).toFixed(1) : null,
    evalMs: data.eval_duration ? +(data.eval_duration / 1e6).toFixed(1) : null,
    totalMs: data.total_duration ? +(data.total_duration / 1e6).toFixed(1) : null,
    promptRate: data.prompt_eval_duration ? +(data.prompt_eval_count * 1e9 / data.prompt_eval_duration).toFixed(1) : null,
    rate: data.eval_duration ? +(data.eval_count * 1e9 / data.eval_duration).toFixed(1) : null,
    seconds: data.total_duration / 1e9,
  });
  const answer = answerFilter()(data.message?.content, true).trim();
  if (!answer) {
    const why = data.done_reason === 'length' && data.message?.thinking
      ? 'Model thinking consumed the entire response budget.'
      : 'Increase the output budget or reduce thinking.';
    throw new Error('Ollama returned no final answer. ' + why);
  }
  return answer;
}

// Streaming call. Returns a web ReadableStream of NDJSON lines from Ollama.
// The server pipes this straight to the browser so tokens appear live.
async function ollamaChatStream({ model, messages, options, think, signal, onStats }) {
  const endpoint = await runner(model);
  if (endpoint.type === 'openai') return networkCompletion(endpoint, {model, messages, options, signal, onStats}, true);
  const r = await fetch(`${endpoint.host}/api/chat`, {
    signal, method: 'POST',
    headers: networkHeaders(endpoint),
    body: JSON.stringify({ model: endpoint.name, messages, think, stream: true, options }),
  });
  if (!r.ok) throw new Error(`Ollama /api/chat ${r.status}: ${await r.text()}`);
  const filter = answerFilter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let sawThinking = false;
  function send(line, controller) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    const content = filter(event.message?.content, event.done);
    const result = { message: { content }, done: !!event.done };
    if (event.error) result.error = event.error;
    if (event.message?.thinking) sawThinking = true;
    if (event.message?.thinking && !content) result.phase = 'thinking';
    if (event.done) {
      const rate = event.eval_duration ? +(event.eval_count * 1e9 / event.eval_duration).toFixed(1) : null;
      const promptRate = event.prompt_eval_duration ? +(event.prompt_eval_count * 1e9 / event.prompt_eval_duration).toFixed(1) : null;
      onStats?.({
        input: event.prompt_eval_count,
        generated: event.eval_count,
        reason: event.done_reason,
        hasThinking: sawThinking,
        loadMs: event.load_duration ? +(event.load_duration / 1e6).toFixed(1) : null,
        promptEvalMs: event.prompt_eval_duration ? +(event.prompt_eval_duration / 1e6).toFixed(1) : null,
        evalMs: event.eval_duration ? +(event.eval_duration / 1e6).toFixed(1) : null,
        totalMs: event.total_duration ? +(event.total_duration / 1e6).toFixed(1) : null,
        promptRate,
        rate,
      });
      result.metrics = {
        model, input: event.prompt_eval_count, generated: event.eval_count, reason: event.done_reason,
        rate: event.eval_duration ? event.eval_count * 1e9 / event.eval_duration : null,
      };
    }
    controller.enqueue(encoder.encode(JSON.stringify(result) + '\n'));
  }
  return r.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (buffer + decoder.decode(chunk, { stream: true })).split('\n');
      buffer = lines.pop();
      for (const line of lines) send(line, controller);
    },
    flush(controller) { send(buffer + decoder.decode(), controller); },
  }));
}

// "Not responding" is a useless thing to be told. Report what actually went
// wrong so the answer is in the app rather than in a terminal somewhere.
export async function ollamaDiagnose() {
  try {
    const r = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) return { ok: true };
    return { ok: false, reason: `Ollama answered with HTTP ${r.status}.` };
  } catch (e) {
    const code = e?.cause?.code || e?.code || '';
    if (e?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT') {
      return { ok: false, reason: `No answer from ${OLLAMA_HOST} within 3s. Is something else holding that port?` };
    }
    if (code === 'ECONNREFUSED') {
      return { ok: false, reason: `Nothing is listening on ${OLLAMA_HOST}. Start Ollama, then hit refresh.` };
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return { ok: false, reason: `Can't resolve the host in ${OLLAMA_HOST}. Check the OLLAMA_HOST environment variable.` };
    }
    return { ok: false, reason: `${OLLAMA_HOST} — ${code || e?.message || 'unreachable'}` };
  }
}

async function ollamaHealth() {
  return (await ollamaDiagnose()).ok;
}

const ollama = {
  id: 'ollama',
  listModels: ollamaListModels,
  chatOnce: ollamaChatOnce,
  chatStream: ollamaChatStream,
  health: ollamaHealth,
};

// ------------------------------------------------------- cloud plumbing ----
// Ollama's generation knobs, translated. repeat_penalty and num_ctx have no
// portable equivalent, so they're dropped rather than faked.
function cloudSampling(options = {}) {
  const out = {};
  if (Number.isFinite(+options.temperature)) out.temperature = +options.temperature;
  if (Number.isFinite(+options.top_p)) out.top_p = +options.top_p;
  if (Number.isFinite(+options.num_predict)) out.max_tokens = Math.max(1, Math.round(+options.num_predict));
  return out;
}

// Wrap a per-chunk text extractor into a stream of Ollama-shaped NDJSON.
function ndjsonFromSse(upstream, extract) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const reader = upstream.getReader();
  let buf = '';
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.enqueue(enc.encode(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'));
        controller.close();
        return;
      }
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try { json = JSON.parse(payload); } catch { continue; }
        const text = extract(json);
        if (text) {
          controller.enqueue(enc.encode(JSON.stringify({ message: { role: 'assistant', content: text }, done: false }) + '\n'));
        }
      }
    },
    cancel(reason) { reader.cancel(reason); },
  });
}

async function failed(r, who) {
  const body = await r.text().catch(() => '');
  // Surface the provider's own message — usually "invalid api key" or a quota.
  let detail = body.slice(0, 300);
  try { detail = JSON.parse(body).error?.message || detail; } catch {}
  throw new Error(`${who} ${r.status}: ${detail}`);
}

// ------------------------------------------------ OpenAI-compatible APIs ----
// Covers OpenAI itself, OpenRouter, Groq, Together, and any local server that
// speaks the same shape (LM Studio, llama.cpp, vLLM).
function openaiCompatible(cfg) {
  const base = (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const headers = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
  });

  return {
    id: 'openai',
    async listModels() {
      const r = await fetch(`${base}/models`, { headers: headers(), signal: AbortSignal.timeout(8000) });
      if (!r.ok) await failed(r, 'Provider /models');
      const data = await r.json();
      return (data.data || []).map((m) => ({ name: CLOUD_PREFIX + m.id, where: 'cloud' }));
    },
    async chatOnce({ model, messages, format, options }) {
      const body = { model: bareModel(model), messages, stream: false, ...cloudSampling(options) };
      if (format === 'json') body.response_format = { type: 'json_object' };
      const r = await fetch(`${base}/chat/completions`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
      if (!r.ok) await failed(r, 'Provider /chat/completions');
      const data = await r.json();
      return data.choices?.[0]?.message?.content ?? '';
    },
    async chatStream({ model, messages, options }) {
      const r = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ model: bareModel(model), messages, stream: true, ...cloudSampling(options) }),
      });
      if (!r.ok) await failed(r, 'Provider /chat/completions');
      return ndjsonFromSse(r.body, (j) => j.choices?.[0]?.delta?.content || '');
    },
    async health() {
      if (!cfg.apiKey) return false;
      try {
        const r = await fetch(`${base}/models`, { headers: headers(), signal: AbortSignal.timeout(5000) });
        return r.ok;
      } catch { return false; }
    },
  };
}

// ------------------------------------------------------------- Anthropic ----
function anthropic(cfg) {
  const base = (cfg.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
  const headers = () => ({
    'Content-Type': 'application/json',
    'x-api-key': cfg.apiKey,
    'anthropic-version': '2023-06-01',
  });

  // Anthropic takes the system prompt as its own field rather than a message.
  const split = (messages) => ({
    system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') || undefined,
    rest: messages.filter((m) => m.role !== 'system'),
  });

  return {
    id: 'anthropic',
    async listModels() {
      const r = await fetch(`${base}/models`, { headers: headers(), signal: AbortSignal.timeout(8000) });
      if (!r.ok) await failed(r, 'Anthropic /models');
      const data = await r.json();
      return (data.data || []).map((m) => ({ name: CLOUD_PREFIX + m.id, where: 'cloud' }));
    },
    async chatOnce({ model, messages, options }) {
      const { system, rest } = split(messages);
      const s = cloudSampling(options);
      const r = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ model: bareModel(model), system, messages: rest, max_tokens: s.max_tokens || 4096, temperature: s.temperature, top_p: s.top_p }),
      });
      if (!r.ok) await failed(r, 'Anthropic /messages');
      const data = await r.json();
      return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    },
    async chatStream({ model, messages, options }) {
      const { system, rest } = split(messages);
      const s = cloudSampling(options);
      const r = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ model: bareModel(model), system, messages: rest, stream: true, max_tokens: s.max_tokens || 2048, temperature: s.temperature, top_p: s.top_p }),
      });
      if (!r.ok) await failed(r, 'Anthropic /messages');
      return ndjsonFromSse(r.body, (j) => (j.type === 'content_block_delta' && j.delta?.type === 'text_delta' ? j.delta.text : ''));
    },
    async health() {
      if (!cfg.apiKey) return false;
      try {
        const r = await fetch(`${base}/models`, { headers: headers(), signal: AbortSignal.timeout(5000) });
        return r.ok;
      } catch { return false; }
    },
  };
}

// ---------------------------------------------------------------- routing ----
const CLOUD_BUILDERS = { openai: openaiCompatible, anthropic };

export const CLOUD_SERVICES = [
  {
    id: 'openai', label: 'OpenAI-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    hint: 'Also OpenRouter, Groq, Together, or any server speaking the same API.',
  },
  {
    id: 'anthropic', label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    hint: 'Claude models, direct.',
  },
];

export function cloudConfigured(settings) {
  const c = settings?.cloud;
  return !!(c && c.enabled && c.apiKey && CLOUD_BUILDERS[c.service]);
}

export function cloudProvider(settings) {
  if (!cloudConfigured(settings)) return null;
  const c = settings.cloud;
  return CLOUD_BUILDERS[c.service]({ apiKey: c.apiKey, baseUrl: c.baseUrl });
}

// Which adapter should handle this request? The model id decides — anything
// prefixed `cloud:` goes out to the network, everything else stays home.
export function providerFor(model, settings) {
  if (isCloudModel(model)) {
    const p = cloudProvider(settings);
    if (!p) throw new Error('That model needs a cloud provider, but none is configured in Settings.');
    return p;
  }
  return ollama;
}

const PROVIDERS = { ollama };

export function provider() {
  return PROVIDERS[process.env.INKWELL_PROVIDER || 'ollama'] || ollama;
}
export { OLLAMA_HOST, ollama };
