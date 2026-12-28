// Privacy-safe performance telemetry & diagnostic log exporter.
// Strictly whitelists operational timing/token/model metadata ONLY — NEVER
// manuscript prose, prompts, thinking text, or API credentials.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_RING = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ring = [];
let seq = 0;

export function getLogPath() {
  const booksDir = process.env.INKWELL_BOOKS || path.join(__dirname, '..', 'books');
  return path.join(booksDir, '..', 'logs', 'inkwell-perf.jsonl');
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strSlice(v, max = 160) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function sanitizeEvent(raw = {}) {
  const id = `${Date.now().toString(36)}-${(++seq).toString(36)}`;
  const entry = {
    id,
    ts: raw.ts || new Date().toISOString(),
    route: strSlice(raw.route, 80),
    task: strSlice(raw.task, 32),
    model: strSlice(raw.model, 120),
    status: strSlice(raw.status || 'ok', 24),
    reason: strSlice(raw.reason, 40),
    think: raw.think === false ? false : raw.think === true ? true : strSlice(raw.think, 24) || null,
    retriedNoThink: Boolean(raw.retriedNoThink),
    hasThinking: Boolean(raw.hasThinking),
    chunkMode: strSlice(raw.chunkMode, 32) || null,
    numCtx: numOrNull(raw.numCtx),
    numPredict: numOrNull(raw.numPredict),
    promptChars: numOrNull(raw.promptChars),
    estInputTokens: numOrNull(raw.estInputTokens),
    inputTokens: numOrNull(raw.inputTokens),
    generatedTokens: numOrNull(raw.generatedTokens),
    loadMs: numOrNull(raw.loadMs),
    promptEvalMs: numOrNull(raw.promptEvalMs),
    evalMs: numOrNull(raw.evalMs),
    totalMs: numOrNull(raw.totalMs),
    genTokPerSec: numOrNull(raw.genTokPerSec),
    promptTokPerSec: numOrNull(raw.promptTokPerSec),
    error: strSlice(raw.error, 200) || null,
  };
  return entry;
}

async function appendToDisk(entry) {
  const logPath = getLogPath();
  const prevPath = logPath.replace(/\.jsonl$/, '.prev.jsonl');
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    const stat = await fs.stat(logPath).catch(() => null);
    if (stat && stat.size > MAX_FILE_BYTES) {
      await fs.rm(prevPath, { force: true }).catch(() => {});
      await fs.rename(logPath, prevPath).catch(() => {});
    }
    await fs.appendFile(logPath, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // Best effort: ignore write errors if a temp test directory was already torn down.
  }
}

export function recordPerf(raw) {
  const entry = sanitizeEvent(raw);
  ring.push(entry);
  if (ring.length > MAX_RING) ring.shift();
  if (process.env.INKWELL_LOG_STDOUT === '1') {
    console.log(JSON.stringify({ perf: true, route: entry.route, model: entry.model, status: entry.status, totalMs: entry.totalMs, genTokPerSec: entry.genTokPerSec, inputTokens: entry.inputTokens, generatedTokens: entry.generatedTokens }));
  }
  appendToDisk(entry);
  return entry;
}

export async function readPerfEntries(limit = 200) {
  const cap = Math.max(1, Math.min(1000, Number(limit) || 200));
  const merged = new Map();
  try {
    const raw = await fs.readFile(getLogPath(), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        const key = parsed.id || `${parsed.ts}|${parsed.route}|${parsed.model}`;
        merged.set(key, parsed);
      } catch {}
    }
  } catch {}
  for (const item of ring) {
    merged.set(item.id, item);
  }
  return [...merged.values()].slice(-cap);
}

export function summarizePerf(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  let truncations = 0;
  let errors = 0;
  let retriedNoThink = 0;
  let slowLoads = 0;
  const genRates = [];
  const promptRates = [];
  const groups = new Map();

  for (const e of list) {
    if (e.reason === 'length' || e.status === 'truncated') truncations++;
    if (e.status === 'error') errors++;
    if (e.retriedNoThink) retriedNoThink++;
    if (Number(e.loadMs) > 2500) slowLoads++;
    if (Number(e.genTokPerSec) > 0) genRates.push(Number(e.genTokPerSec));
    if (Number(e.promptTokPerSec) > 0) promptRates.push(Number(e.promptTokPerSec));
    const key = `${e.route || 'unknown'}|${e.model || 'unknown'}`;
    const g = groups.get(key) || { route: e.route || 'unknown', model: e.model || 'unknown', calls: 0, errors: 0, truncations: 0, rates: [], totalMs: [] };
    g.calls++;
    if (e.status === 'error') g.errors++;
    if (e.reason === 'length' || e.status === 'truncated') g.truncations++;
    if (Number(e.genTokPerSec) > 0) g.rates.push(Number(e.genTokPerSec));
    if (Number(e.totalMs) > 0) g.totalMs.push(Number(e.totalMs));
    groups.set(key, g);
  }

  const avg = (arr) => arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1) : null;
  const avgGenTokPerSec = avg(genRates);
  const avgPromptTokPerSec = avg(promptRates);
  const byRouteModel = [...groups.values()].map((g) => ({
    route: g.route,
    model: g.model,
    calls: g.calls,
    errors: g.errors,
    truncations: g.truncations,
    avgGenTokPerSec: avg(g.rates),
    avgTotalMs: avg(g.totalMs),
  }));

  const flags = [];
  if (truncations > 0) flags.push(`${truncations} truncated response(s) hit num_predict — raise Response tokens or set Thinking to Off.`);
  if (slowLoads > 0) flags.push(`${slowLoads} slow model load(s) (> 2.5s) — Ollama may be swapping models between tasks.`);
  if (avgPromptTokPerSec !== null && avgPromptTokPerSec < 25) flags.push(`Low prompt ingestion speed (${avgPromptTokPerSec} tok/s) — enable batched lenses and smaller chunk grains.`);
  if (errors > 0 && list.length > 0 && errors / list.length >= 0.15) flags.push(`High error rate (${errors}/${list.length} calls failed).`);
  if (retriedNoThink > 0) flags.push(`${retriedNoThink} call(s) auto-retried with thinking disabled — consider disabling thinking on structured tasks.`);

  return {
    totalEntries: list.length,
    truncations,
    errors,
    retriedNoThink,
    avgGenTokPerSec,
    avgPromptTokPerSec,
    byRouteModel,
    flags,
  };
}

export function formatDiagnosticMarkdown({ entries = [], settings = {}, models = [], ollamaHost = '' } = {}) {
  const summary = summarizePerf(entries);
  const safeSettings = {
    defaultModel: settings.defaultModel || '',
    chunkTokens: settings.chunkTokens || 3000,
    generation: settings.generation || {},
    context: settings.context || {},
    profiles: settings.profiles || {},
    modelAdvisor: settings.modelAdvisor || { category: 'auto' },
    cloudEnabled: Boolean(settings.cloud?.enabled),
  };

  const lines = [
    '# Inkwell AI Performance Diagnostics',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Log file: \`${getLogPath()}\``,
    '',
    '## Runtime Environment',
    `- Node.js: ${process.version}`,
    `- Platform: ${process.platform} (${process.arch})`,
    `- Ollama host: ${ollamaHost || '(default)'}`,
    `- Models visible: ${(models || []).map((m) => m.name).join(', ') || '(none)'}`,
    '',
    '## Redacted Settings',
    '```json',
    JSON.stringify(safeSettings, null, 2),
    '```',
    '',
    '## Performance Summary',
    `- Recorded calls: ${summary.totalEntries}`,
    `- Truncations: ${summary.truncations}`,
    `- Errors: ${summary.errors}`,
    `- Auto-retries (thinking off): ${summary.retriedNoThink}`,
    `- Avg generation speed: ${summary.avgGenTokPerSec ?? 'n/a'} tok/s`,
    `- Avg prompt ingestion: ${summary.avgPromptTokPerSec ?? 'n/a'} tok/s`,
    '',
  ];

  if (summary.flags.length) {
    lines.push('## Bottleneck Flags', ...summary.flags.map((f) => `- ${f}`), '');
  }

  if (summary.byRouteModel.length) {
    lines.push('## By Route & Model', '| Route | Model | Calls | Errors | Truncated | Avg tok/s | Avg ms |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const row of summary.byRouteModel) {
      lines.push(`| ${row.route} | ${row.model} | ${row.calls} | ${row.errors} | ${row.truncations} | ${row.avgGenTokPerSec ?? 'n/a'} | ${row.avgTotalMs ?? 'n/a'} |`);
    }
    lines.push('');
  }

  lines.push('## Recent Telemetry (JSONL, privacy-safe — no prose or credentials)', '```jsonl');
  for (const entry of entries.slice(-60)) lines.push(JSON.stringify(entry));
  lines.push('```', '');
  return lines.join('\n');
}

export async function clearPerfLogs() {
  ring.length = 0;
  const logPath = getLogPath();
  const prevPath = logPath.replace(/\.jsonl$/, '.prev.jsonl');
  await fs.rm(logPath, { force: true }).catch(() => {});
  await fs.rm(prevPath, { force: true }).catch(() => {});
}
