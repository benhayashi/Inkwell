import { setupChapterFiles } from './chapter-files.js';
import { setupGraph } from './graph-controls.js';
import { setupScenes } from './scene-editor.js';
import { setupMemory } from './memory-sync.js';
import { proposal, identifyCards, matchesName, applyBibleCullPlan, identity } from './canon.js';
import { setupCardControls } from './bible-merge.js';
import { setupPanels } from './panels.js';
import { mergeOutlineFacts } from './outline-facts.js';
import { detectActiveEntities, isSceneBreakLine, splitIntoSceneBlocks } from './chunker.js';
import {
  CARD_CATEGORIES,
  CARD_COLORS,
  RELATIONSHIP_TYPES,
  buildStoryGraphModel,
  compileMachineContext,
  mergeChapterCards,
} from './story-graph.js';
import { wordDiff } from './diff.js';
import { fingerprint } from './editorial.js';
import { setupProfiles } from './profiles.js';
import { sections, setupReview } from './review.js';
import { budget, estimatedTokens } from './budget.js';
import { setupImport } from './import.js';
// Inkwell frontend. Vanilla ES modules — no build step, works offline.

import { initPageView, renderPages, syncPageView } from './pageview.js';
import * as voice from './voice.js';

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
const els = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const wc = (t) => (t && t.trim() ? t.trim().split(/\s+/).length : 0);
// Models sometimes echo a "3. " / "Chapter 3: " prefix into the title when they
// see a numbered list. Strip it so titles stay clean and prose-matching works.
const cleanTitle = (t) => String(t ?? '').replace(/^\s*(?:chapter\s+)?\d+\s*[.:)–—-]\s*/i, '').trim() || 'Untitled';
const nf = (n) => n.toLocaleString();
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.json();
}

let toastT;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast ' + kind; t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.hidden = true), kind === 'err' ? 5000 : 2400);
}

// Turn a raw API/Ollama failure into something the writer can act on. The most
// common real-world cause is a selected model that isn't actually installed,
// which Ollama reports as a 404 — that used to surface only as a red 500 in the
// console with no guidance.
function friendlyError(err) {
  const msg = String(err?.message || err || '');
  const notFound = msg.match(/model ['"]?([\w.:\/-]+)['"]? not found/i);
  if (notFound) {
    const m = notFound[1];
    return {
      kind: 'model-missing', model: m,
      html: `The model <b>${esc(m)}</b> isn't installed in Ollama.
        Pick an installed model in the top-right, or pull it:
        <div class="fixrow"><code>ollama pull ${esc(m)}</code></div>`,
    };
  }
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return { kind: 'offline', html: `Can't reach the Inkwell server. Is <code>npm start</code> still running?` };
  }
  if (/ECONNREFUSED|11434|not reachable|ollama/i.test(msg)) {
    return { kind: 'ollama', html: `Ollama isn't responding. Start it, then click Retry.` };
  }
  // The drawing engine hands back its own console output when it fails. That's
  // the only thing that says WHY, so show it rather than flattening it into one
  // unreadable line.
  const [head, log] = msg.split(/\n*--- the engine's own words ---\n*/);
  if (log) {
    return {
      kind: 'engine',
      html: `${esc(head.trim()).replace(/\n/g, '<br>')}
        <details class="enginelog"><summary>What the engine said</summary><pre>${esc(log.trim())}</pre></details>`,
    };
  }
  return { kind: 'generic', html: esc(msg || 'Something went wrong.').replace(/\n/g, '<br>') };
}

function showPlanError(elId, err, onRetry) {
  const box = $(elId);
  const f = friendlyError(err);
  box.innerHTML = f.html + `<div class="fixrow"><button class="btn ghost sm" data-retry>Retry</button>
    ${f.kind === 'model-missing' ? '<button class="btn ghost sm" data-refresh>Refresh model list</button>' : ''}</div>`;
  box.hidden = false;
  box.querySelector('[data-retry]')?.addEventListener('click', () => { box.hidden = true; onRetry?.(); });
  box.querySelector('[data-refresh]')?.addEventListener('click', async () => { await refreshProvider(); });
}
const clearPlanError = (elId) => { const b = $(elId); if (b) b.hidden = true; };

// Is the model the app will actually send installed right now?
function modelInstalled(name) { return state.models.some((m) => m.name === name); }

const ACT_COLORS = ['violet', 'teal', 'green', 'gold'];

// ---------- state ----------
const state = {
  model: localStorage.getItem('inkwell.model') || '',
  books: [], book: null, chapterId: null,
  view: 'home',
  // A draggable node graph needs room. On a phone the list — titles, summaries
  // and beats, stacked — is the better read, so that's what you land on.
  mapMode: window.matchMedia('(max-width: 860px)').matches ? 'list' : 'map',
  revision: null, lastSuggestion: null, refine: null,
  settings: null, models: [],
  aiTab: 'compose', focusMode: false, lastAiUndo: null,
};

const chapters = () => state.book?.outline.chapters || [];
const acts = () => state.book?.outline.acts || [];
const currentChapter = () => chapters().find((c) => c.id === state.chapterId) || null;

// ---------- book kinds ----------
// A spread is stored as a chapter — same id, same file, same place in the
// outline — so everything downstream keeps working. Only the words the app puts
// on screen change, and these two helpers are how.
const AGE_BANDS = [
  { id: 'board', label: 'Board book · ages 0–3', spreads: 8, words: 12 },
  { id: 'picture', label: 'Picture book · ages 3–6', spreads: 14, words: 45 },
  { id: 'early', label: 'Early reader · ages 5–8', spreads: 16, words: 90 },
];
const isPicture = (b = state.book) => b?.meta?.kind === 'picture';
const bandOf = (b = state.book) => AGE_BANDS.find((a) => a.id === b?.meta?.ageBand) || AGE_BANDS[1];
// unit('Chapter') -> 'Chapter' or 'Spread', keeping the caller's capitalisation.
function unit(word = 'chapter', plural = false) {
  const base = isPicture() ? 'spread' : 'chapter';
  const w = plural ? base + 's' : base;
  return /^[A-Z]/.test(word) ? w[0].toUpperCase() + w.slice(1) : w;
}
const newBookKind = () => document.querySelector('#nb-kind .kindcard.on')?.dataset.kind || 'novel';

function syncNewBookForm() {
  const pic = newBookKind() === 'picture';
  els('.newbook .pictureonly').forEach((e) => (e.hidden = !pic));
  els('.newbook .novelonly').forEach((e) => (e.hidden = pic));
  $('nb-premise').placeholder = pic
    ? 'A small bear who is certain there is something under the bed, and is right, and it is lonelier than he is…'
    : 'A disgraced mapmaker discovers the maps she forges are quietly rewriting the real world…';
}

// Show or hide everything marked as belonging to one kind of book.
function applyKindChrome() {
  const pic = isPicture();
  els('.pictureonly').forEach((e) => { if (!e.closest('.newbook')) e.hidden = !pic; });
  els('.novelonly').forEach((e) => { if (!e.closest('.newbook')) e.hidden = pic; });
  $('railLabel').textContent = unit('Chapters', true);
  $('addChapterBtn').title = `Add ${unit('chapter')}`;
  $('addChapterLink').textContent = `＋ Add ${unit('chapter')}`;
  $('foldMemoryBtn').textContent = `↻ Fold in written ${unit('chapters', true)}`;
  document.querySelector('.railbtn[data-nav="outline"] span').textContent = pic ? 'Spreads' : 'Outline';
}

// ============================================================
//  BOOT
// ============================================================
async function boot() {
  // Any stray async failure becomes a visible toast instead of a silent red
  // line in the console.
  window.addEventListener('unhandledrejection', (e) => {
    console.error('Unhandled:', e.reason);
    toast(friendlyError(e.reason).html.replace(/<[^>]+>/g, ''), 'err');
  });
  wire();
  // Progressive enhancement: light-dismiss fallback for browsers without native closedby="any"
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
    }
  }
  go('home');
  await loadSettings();
  await loadLibrary();
  initVoice().catch(() => renderMicState());
  refreshProvider();
  await initPageView({
    api,
    toast,
    book: () => state.book,
    chapterId: () => state.chapterId,
    setChapter: (id) => { state.chapterId = id; renderChapterRail(); },
    model: () => state.model,
    view: () => state.view,
  });
}

// A cloud model is anything the server prefixed. Kept as a helper so the
// distinction is visible everywhere it matters.
const isCloud = (name) => typeof name === 'string' && name.startsWith('cloud:');
function fillModels(select, models, preferred) {
  const groups = new Map();
  select.replaceChildren();
  for (const model of models) {
    const cloud = isCloud(model.name);
    const label = cloud ? 'Cloud · billed per word' : model.server;
    if (!groups.has(label)) {
      const group = document.createElement('optgroup');
      group.label = label;
      groups.set(label, group);
      select.append(group);
    }
    const name = cloud ? model.name.slice(6) : model.name.replace(/^[^:]+::/, '');
    groups.get(label).append(new Option(name, model.name));
  }
  if (!models.length) select.add(new Option('No models online', ''));
  if (models.some(m => m.name === preferred)) select.value = preferred;
  else select.value = (models.find(m => !isCloud(m.name)) || models[0])?.name || '';
}

function showServerStatus() {
  const active = state.models.find(m => m.name === state.model);
  const label = active?.server || (active ? 'Cloud' : 'No models online');
  $('health').className = 'health ' + (active ? isCloud(active.name) ? 'cloud' : 'ok' : 'bad');
  $('health').title = $('modelSelect').title = label + (active ? ' · ' + active.name : '');
  $('serverName').textContent = label.split(' · ').at(-1);
  $('serverStatus').textContent = state.serverReport || 'Checking model servers…';
  if ($('settingsModal').open && !networkTest) renderSavedNetwork();
}

let discovery = 0;
async function refreshProvider() {
  const request = ++discovery;
  $('refreshModels').disabled = true;
  $('serverStatus').textContent = 'Checking model servers…';
  try {
    const { models, errors, servers } = await api('/models', { cache: 'no-store' });
    if (request !== discovery) return;
    state.models = models;
    state.networkServer = servers.find(server => server.key === 'network');
    const preferred = state.providerReady ? state.model : state.settings?.defaultModel || state.model;
    const saved = $('set-model').value || state.settings?.defaultModel;
    fillModels($('modelSelect'), models, preferred);
    state.model = $('modelSelect').value;
    fillModels($('set-model'), models, saved || state.model);
    state.serverReport = servers.map(server => server.label + ' · ' +
      (server.error || server.count + (server.count === 1 ? ' model' : ' models'))).join('\n') || 'Ollama and network discovery are off.';
    showServerStatus();
    if ($('settingsModal').open) profiles.refreshModels();
    profiles.showBudget();
    if (state.view === 'review' && !review.busy()) review.refresh();
    const problems = servers.filter(server => server.error).map(server => server.label + ' · ' + server.error);
    if (errors?.cloud) problems.push('Cloud provider · ' + errors.cloud);
    if (problems.length) toast(problems.join(' · '), 'err');
    else if (state.providerReady) toast('Found ' + models.length + ' models.', 'ok');
    state.providerReady = true;
    if (state.book) memorySync.schedule();
  } catch (e) {
    if (request !== discovery) return;
    state.networkServer = null;
    state.serverReport = 'Could not list models: ' + e.message;
    $('serverStatus').textContent = state.serverReport;
    toast(state.serverReport, 'err');
  } finally {
    if (request === discovery) $('refreshModels').disabled = false;
  }
}

// ============================================================
//  SETTINGS
// ============================================================
async function loadSettings() {
  try { state.settings = await api('/settings'); }
  catch { state.settings = null; }
  applySettings();
}

function syncEditorWidthBtn(fullWidth) {
  const btn = $('editorWidthBtn');
  if (!btn) return;
  btn.setAttribute('aria-pressed', fullWidth ? 'true' : 'false');
  const m = state.settings?.editor?.measure || 72;
  btn.title = fullWidth
    ? `Switch to ${m}-character reading column`
    : 'Expand editor to full available width';
}

// Editor preferences are pure CSS custom properties.
function applySettings() {
  const e = state.settings?.editor;
  if (!e) return;
  document.documentElement.dataset.theme = state.settings?.appearance?.theme || 'inkwell';
  const r = document.documentElement.style;
  const fullWidth = e.fullWidth !== false;
  r.setProperty('--ed-size', e.fontSize + 'px');
  r.setProperty('--ed-lh', e.lineHeight);
  r.setProperty('--ed-measure', e.measure);
  document.documentElement.dataset.editorWidth = fullWidth ? 'full' : 'measure';
  syncEditorWidthBtn(fullWidth);
  $('editor').spellcheck = !!e.spellcheck;
}

const SET_FIELDS = [
  ['set-temp', 'out-temp', 'generation', 'temperature', (v) => (+v).toFixed(2)],
  ['set-topp', 'out-topp', 'generation', 'top_p', (v) => (+v).toFixed(2)],
  ['set-rep', 'out-rep', 'generation', 'repeat_penalty', (v) => (+v).toFixed(2)],
  ['set-ctx', 'out-ctx', 'generation', 'num_ctx', (v) => nf(+v)],
  ['set-pred', 'out-pred', 'generation', 'num_predict', (v) => nf(+v)],
  ['set-local', 'out-local', 'context', 'localWords', (v) => nf(+v)],
  ['set-fs', 'out-fs', 'editor', 'fontSize', (v) => v + 'px'],
  ['set-lh', 'out-lh', 'editor', 'lineHeight', (v) => (+v).toFixed(2)],
  ['set-measure', 'out-measure', 'editor', 'measure', (v) => v + 'ch'],
];

let profiles, review;
function openSettings() {
  const s = state.settings;
  if (!s) return toast('Settings unavailable.', 'err');
  for (const [input, output, group, key, fmt] of SET_FIELDS) {
    $(input).value = s[group][key];
    $(output).textContent = fmt(s[group][key]);
  }
  resetNetworkTest();
  $('set-default-enabled').checked = s.defaultOllamaEnabled !== false;
  $('set-network-enabled').checked = !!s.network?.enabled;
  $('set-network-type').value = s.network?.type || 'ollama';
  $('set-network-url').value = s.network?.baseUrl || '';
  $('set-network-key').value = s.network?.apiKey || '';
  renderSavedNetwork();
  $('set-chunk').value = s.chunkTokens || 3000;
  $('set-bible').checked = s.context.includeBible;
  $('set-summary').checked = s.context.includeSummary;
  $('set-autosummary').checked = s.context.autoSummary;
  $('set-fullwidth').checked = s.editor.fullWidth !== false;
  $('set-spell').checked = s.editor.spellcheck;
  $('set-model').value = modelInstalled(s.defaultModel) ? s.defaultModel : state.model;
  renderThemePicker(s.appearance?.theme || 'inkwell');
  renderCloudSettings();
  renderVoiceSettings();
  renderImageSettings();
  showServerStatus();
  renderConn();
  profiles.open();
  const dlg = $('settingsModal');
  if (!dlg.open) dlg.showModal();
  dlg.querySelector('.modal-body').scrollTop = 0;
}

function closeSettings() {
  document.documentElement.dataset.theme = state.settings?.appearance?.theme || 'inkwell';
  const dlg = $('settingsModal');
  if (dlg.open) dlg.close();
}

function renderThemePicker(theme) {
  els('[data-theme-choice]').forEach((card) => card.classList.toggle('on', card.dataset.themeChoice === theme));
}

// ---------- illustration backends ----------
async function imageCatalog() {
  if (!state.imageCatalog) {
    try { state.imageCatalog = await api('/image/backends'); }
    catch { state.imageCatalog = { backends: [], sizes: [] }; }
  }
  return state.imageCatalog;
}

async function renderImageSettings() {
  const i = state.settings.image || {};
  const { backends, sizes } = await imageCatalog();

  const bsel = $('set-image-backend');
  bsel.innerHTML = backends.map((b) => `<option value="${esc(b.id)}">${esc(b.label)}</option>`).join('');
  bsel.value = i.backend || 'bundled';

  renderSizeOptions(sizes, i.size || 'square');

  $('set-image-enabled').checked = !!i.enabled;
  $('imageBox').hidden = !i.enabled;
  $('set-image-base').value = i.baseUrl || '';
  $('set-image-steps').value = i.steps ?? 0;
  $('out-image-steps').textContent = stepLabel(i.steps ?? 0);
  $('set-image-negative').value = i.negative || '';
  $('set-image-workflow').value = i.workflow || '';
  imageBackendHint();

  // The checkpoint list can only come from a running backend, so show what's
  // saved until a test connection fills the real list in.
  const msel = $('set-image-model');
  msel.innerHTML = i.model
    ? `<option value="${esc(i.model)}">${esc(i.model)}</option>`
    : '<option value="">— test the connection to list models —</option>';
  msel.value = i.model || '';

  if (i.enabled) renderEngine();
}

// The built-in engine draws at whatever resolution its model was trained for and
// scales the shape you asked for onto it, so quoting exact pixels here would be
// a promise it doesn't keep. Other backends render exactly what they're told.
function renderSizeOptions(sizes, chosen) {
  const builtIn = $('set-image-backend').value === 'bundled';
  const ssel = $('set-image-size');
  ssel.innerHTML = sizes.map((s) => {
    const label = builtIn ? s.label.split('·')[0].trim() : s.label;
    return `<option value="${esc(s.id)}">${esc(label)}</option>`;
  }).join('');
  ssel.value = chosen;
}

// Zero doesn't mean "no detail", it means "whatever this model was built for" —
// which is the only sane default when Inkwell chose the model.
const stepLabel = (n) => (+n ? String(n) : 'automatic');

async function imageBackendHint() {
  const { backends } = await imageCatalog();
  const id = $('set-image-backend').value;
  const b = backends.find((x) => x.id === id);
  $('imageHint').textContent = b?.hint || '';
  $('set-image-base').placeholder = b?.defaultBaseUrl || '';
  // The built-in engine has no address and no checkpoint to choose; the others
  // have nothing to install.
  $('engineBox').hidden = !b?.builtIn;
  $('externalBox').hidden = !!b?.builtIn;
  renderSizeOptions((await imageCatalog()).sizes, $('set-image-size').value || 'square');
  if (b?.builtIn) renderEngine();
}

// ---------- the engine Inkwell installs ----------
const GB = (n) => (n / 1e9).toFixed(1) + ' GB';

async function renderEngine({ refresh = true } = {}) {
  if (refresh) {
    try { state.engine = await api('/image/engine'); } catch { return; }
  }
  const e = state.engine;
  if (!e) return;

  const badge = $('engineBadge');
  badge.textContent = !e.supported ? 'not available here'
    : e.running ? 'loaded and ready'
    : e.ready ? 'installed'
    : e.binary ? 'unfinished download'
    : 'not installed';
  badge.className = 'runcard-badge' + (e.ready ? '' : ' quiet');

  // Say what the machine actually turned out to have. The Vulkan build runs on
  // a machine with no graphics card by quietly falling back to the processor,
  // and the difference between those two is seconds versus ten minutes — so it
  // is not something to find out by waiting.
  const hardware = e.deviceLabel
    ? (e.usingGpu
      ? `Drawing on <b>${esc(e.deviceLabel)}</b>`
      : `<span class="bad">● no graphics card found</span> — drawing on <b>${esc(e.deviceLabel)}</b>.
         <span class="submeta">It works, but expect several minutes a picture. The Sketch model is much quicker here.</span>`)
    : `Running on <b>${esc(e.accelLabel || 'this machine')}</b>`;

  // If the engine died last time, say so here rather than making the author
  // discover it again by waiting through another failed picture.
  const crashed = e.lastExit && !e.running
    ? `<div class="enginecrash">The engine stopped on its own last time (exit ${esc(String(e.lastExit.code))}).
         <details class="enginelog"><summary>What it said</summary><pre>${esc((e.lastExit.log || '').trim())}</pre></details></div>`
    : '';

  $('engineInfo').innerHTML = !e.supported
    ? `<span class="bad">● no build for ${esc(e.platform)}</span><br><span class="submeta">Use ComfyUI on this machine instead.</span>`
    : e.ready
      ? `Model <b>${esc(e.tierLabel)}</b><br>${hardware}<br>
         Using <b>${GB(e.bytes)}</b> in <code>${esc(e.dir)}</code>
         ${e.running ? '<br><span class="ok">● loaded — the next picture starts straight away</span>'
                     : '<br><span class="submeta">It loads the model the first time you draw.</span>'}`
      : e.binary
        ? `<span class="bad">● the model download didn't finish</span><br><span class="submeta">Press the button again — it picks up where it stopped.</span>`
        : `<span class="submeta">Nothing has been downloaded yet. Inkwell will fetch a small drawing engine and one model, and keep them in <code>${esc(e.dir)}</code>.</span>`;
  $('engineInfo').innerHTML += crashed;

  // Tier cards
  const chosen = state.engineTier || e.tier || 'storybook';
  $('engineTiers').innerHTML = (e.tiers || []).map((t) => `
    <button type="button" class="tiercard ${t.id === chosen ? 'on' : ''}" data-tier="${esc(t.id)}">
      <span class="tc-top"><b>${esc(t.label)}</b><span class="tc-size">${GB(t.bytes)}</span></span>
      <span class="tc-hint">${esc(t.hint)}</span>
      <span class="tc-lic">Licence: ${esc(t.licence)}</span>
    </button>`).join('');

  const busy = !!state.engineInstalling;
  // Once a model is installed the picker folds away — but "Use a different
  // model" has to bring it back, or the first choice is the only choice you
  // ever get to make.
  $('enginePick').hidden = busy || (e.ready && e.tier === chosen && !state.enginePicking);
  $('engineReadyRow').hidden = busy || !e.ready;
  $('engineProgress').hidden = !busy;
  $('engineWarm').hidden = e.running;
  $('engineInstall').disabled = !e.supported;
  $('engineInstall').textContent = e.binary && !e.modelsReady ? 'Resume the download'
    : e.ready ? `Switch to ${esc((e.tiers.find((t) => t.id === chosen) || {}).label || 'this')}`
    : 'Set it up for me';

  // Always state the size when a download is actually on the table — including
  // when you're switching models, which is exactly when it matters most.
  const t = (e.tiers || []).find((x) => x.id === chosen);
  const willDownload = t && (!e.ready || e.tier !== chosen);
  $('engineNote').textContent = willDownload ? `About ${GB(t.bytes)} to download, once.` : '';
}

// The install streams NDJSON progress; without it a multi-gigabyte download is
// indistinguishable from a hang.
async function installEngine() {
  const tier = state.engineTier || state.engine?.tier || 'storybook';
  state.engineInstalling = new AbortController();
  await renderEngine({ refresh: false });
  $('dlNote').textContent = 'Starting…';
  $('dlFill').style.width = '0%';
  $('dlBytes').textContent = '';

  try {
    const r = await fetch('/api/image/engine/install', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier }), signal: state.engineInstalling.signal,
    });
    if (!r.ok) throw new Error('The server refused to start the download.');

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const p = JSON.parse(line);
        if (p.stage === 'error') throw new Error(p.error);
        if (p.note) $('dlNote').textContent = p.note;
        if (p.total) {
          const pct = Math.min(100, (p.got / p.total) * 100);
          $('dlFill').style.width = pct.toFixed(1) + '%';
          $('dlBytes').textContent = `${GB(p.got)} of ${GB(p.total)} · ${pct.toFixed(0)}%`;
        } else {
          $('dlBytes').textContent = '';
        }
        if (p.stage === 'installed') state.engine = p.status;
      }
    }
    state.engineTier = tier;
    state.enginePicking = false;
    toast('The drawing engine is ready.', 'ok');
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'err');
  } finally {
    state.engineInstalling = null;
    await renderEngine();
  }
}

async function testImageBackend() {
  const status = $('imageStatus');
  status.textContent = 'Checking…';
  try {
    // Save first: health is checked server-side against the stored config, so
    // an untested edit in the box would otherwise be ignored.
    state.settings = await api('/settings', { method: 'PUT', body: { ...collectSettings(), profiles: profiles.collect() } });
    const h = await api('/image/health');
    if (!h.enabled) return (status.innerHTML = '<span class="bad">● turned off</span>');
    if (!h.ok) {
      status.innerHTML = `<span class="bad">● ${esc(h.reason || 'no answer')}</span>`;
      if (h.needsInstall) renderEngine();
      return;
    }

    if ($('set-image-backend').value === 'bundled') {
      status.innerHTML = `<span class="ok">● ready</span> — ${esc(h.models[0] || 'installed')}`;
      return renderEngine();
    }
    const msel = $('set-image-model');
    const keep = state.settings.image.model;
    msel.innerHTML = h.models.length
      ? h.models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')
      : '<option value="">— no checkpoints found —</option>';
    if (h.models.includes(keep)) msel.value = keep;
    status.innerHTML = `<span class="ok">● connected</span> at ${esc(h.host)}${h.models.length ? ` · ${h.models.length} checkpoint${h.models.length === 1 ? '' : 's'}` : ''}`;
  } catch (e) {
    status.innerHTML = `<span class="bad">● ${esc(e.message)}</span>`;
  }
}

async function renderVoiceSettings() {
  const v = vset();
  $('set-speak-questions').checked = !!v.speakQuestions;
  $('set-fix-names').checked = v.fixNames !== false;
  $('set-rate').value = v.rate ?? 1;
  $('out-rate').textContent = (+(v.rate ?? 1)).toFixed(2) + '×';

  const voices = await voice.localVoices();
  const sel = $('set-voice');
  sel.innerHTML = voices.length
    ? voices.map((x) => `<option value="${esc(x.voiceURI)}">${esc(x.name)} — ${esc(x.lang)}</option>`).join('')
    : '<option value="">No on-device voices found</option>';
  sel.value = v.voiceURI || voices[0]?.voiceURI || '';
  sel.disabled = !voices.length;

  const st = state.listen;
  $('voiceStatus').innerHTML = voices.length
    ? `Reading: <span class="ok">● ${voices.length} on-device voice${voices.length === 1 ? '' : 's'}</span><br>
       Dictation: ${st === 'ready'
        ? '<span class="ok">● on-device, ready</span>'
        : `<span class="bad">● unavailable</span> — ${esc(LISTEN_MESSAGE[st] || '')}`}`
    : 'No on-device voices are installed. Your operating system\'s accessibility settings can add some.';
}

async function renderConn() {
  try {
    if (!state.settings?.cloud?.enabled) { $('cloudHint').textContent = ''; return; }
    const h = await api('/health');
    if (h.cloud?.enabled) {
      $('cloudHint').innerHTML = h.cloud.ok
        ? `<span class="ok">● key accepted</span> — cloud models appear in the picker under “Cloud”.`
        : `<span class="bad">● the provider rejected that key</span> — check it and the base URL.`;
    } else {
      $('cloudHint').textContent = '';
    }
  } catch {
    $('cloudHint').textContent = 'Could not check the cloud provider.';
  }
}

// Cloud config lives entirely in the settings modal; local needs no setup.
async function renderCloudSettings() {
  const s = state.settings;
  if (!state.cloudServices) {
    try { state.cloudServices = (await api('/cloud/services')).services; }
    catch { state.cloudServices = []; }
  }
  const sel = $('set-cloud-service');
  sel.innerHTML = state.cloudServices
    .map((x) => `<option value="${esc(x.id)}" title="${esc(x.hint)}">${esc(x.label)}</option>`).join('');
  sel.value = s.cloud?.service || 'openai';
  $('set-cloud-enabled').checked = !!s.cloud?.enabled;
  $('set-cloud-base').value = s.cloud?.baseUrl || '';
  $('set-cloud-base').placeholder = state.cloudServices.find((x) => x.id === sel.value)?.defaultBaseUrl || '';
  // The server sends a mask, never the key itself.
  $('set-cloud-key').value = s.cloud?.apiKey || '';
  $('cloudBox').hidden = !s.cloud?.enabled;
}

let networkTest;
function networkReport(message, names = [], status = '') {
  const result = $('networkResult');
  result.textContent = message;
  result.dataset.status = status;
  const list = $('networkModels');
  list.replaceChildren();
  for (const name of names) {
    const item = document.createElement('li');
    item.textContent = name;
    list.append(item);
  }
  list.hidden = !names.length;
}

function resetNetworkTest() {
  networkTest?.abort();
  networkTest = null;
  $('testNetwork').disabled = false;
  networkReport('');
}

function renderSavedNetwork() {
  const draft = serverSettings().network;
  const saved = state.settings?.network;
  if (!draft.enabled) return networkReport('Network discovery is off. Enable the network server to connect.');
  if (draft.baseUrl !== saved?.baseUrl || draft.type !== saved?.type || draft.apiKey !== saved?.apiKey || !saved?.enabled) {
    return networkReport('Test these settings or connect to save them.');
  }
  if (!state.networkServer) return networkReport(state.serverReport || 'Checking the saved server…');
  const url = saved.baseUrl + (saved.type === 'openai' ? '/models' : '/api/tags');
  if (state.networkServer.error) return networkReport(state.networkServer.error, [], 'error');
  const names = state.models.filter(model => model.endpoint === 'network').map(model => model.name.slice(9));
  const summary = names.length ? names.length + (names.length === 1 ? ' model available' : ' models available') : 'Server returned an empty list';
  networkReport(summary + ' · ' + url, names, 'connected');
}

async function testNetwork() {
  resetNetworkTest();
  const controller = networkTest = new AbortController();
  $('testNetwork').disabled = true;
  $('networkResult').textContent = 'Requesting the model list…';
  try {
    const { url, models } = await api('/models/test-network', {
      method: 'POST', body: serverSettings().network, signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    networkReport('Preview · ' + url + ' · ' + models.length +
      (models.length === 1 ? ' model' : ' models') + '. ' +
      (models.length ? 'Choose Connect & refresh models to save this connection.' : 'The server returned an empty list.'),
      models, 'connected');
  } catch (error) {
    if (!controller.signal.aborted) networkReport(error.message, [], 'error');
  } finally {
    if (!controller.signal.aborted) $('testNetwork').disabled = false;
  }
}

function serverSettings() {
  return {
    defaultOllamaEnabled: $('set-default-enabled').checked,
    network: {
      enabled: $('set-network-enabled').checked,
      type: $('set-network-type').value,
      baseUrl: $('set-network-url').value.trim(),
      apiKey: $('set-network-key').value,
    },
  };
}

function collectSettings() {
  const s = JSON.parse(JSON.stringify(state.settings));
  s.appearance = { theme: document.querySelector('[data-theme-choice].on')?.dataset.themeChoice || 'inkwell' };
  for (const [input, , group, key] of SET_FIELDS) s[group][key] = +$(input).value;
  for (const id of ['set-chunk', 'set-ctx', 'set-pred']) {
    if (!$(id).reportValidity()) throw new Error('Check the token limits.');
  }
  if (s.generation.num_predict + 1024 > s.generation.num_ctx) throw new Error('Reserve at least 1,024 tokens for input.');
  Object.assign(s, serverSettings());
  s.chunkTokens = +$('set-chunk').value;
  s.context.includeBible = $('set-bible').checked;
  s.context.includeSummary = $('set-summary').checked;
  s.context.autoSummary = $('set-autosummary').checked;
  s.editor.fullWidth = $('set-fullwidth').checked;
  s.editor.spellcheck = $('set-spell').checked;
  s.defaultModel = $('set-model').value || s.defaultModel;
  s.voice = {
    ...s.voice,
    voiceURI: $('set-voice').value,
    rate: +$('set-rate').value,
    speakQuestions: $('set-speak-questions').checked,
    fixNames: $('set-fix-names').checked,
  };
  s.cloud = {
    enabled: $('set-cloud-enabled').checked,
    service: $('set-cloud-service').value,
    baseUrl: $('set-cloud-base').value.trim(),
    // Unchanged means the masked value goes back; the server keeps what it has.
    apiKey: $('set-cloud-key').value,
  };
  s.image = {
    ...s.image,
    enabled: $('set-image-enabled').checked,
    backend: $('set-image-backend').value,
    baseUrl: $('set-image-base').value.trim(),
    model: $('set-image-model').value,
    size: $('set-image-size').value,
    steps: +$('set-image-steps').value,
    negative: $('set-image-negative').value.trim(),
    workflow: $('set-image-workflow').value.trim(),
  };
  return s;
}

async function saveSettings() {
  state.settings = await api('/settings', { method: 'PUT', body: { ...collectSettings(), profiles: profiles.collect() } });
  state.model = state.settings.defaultModel || state.model;
  applySettings();
  // Keep Settings responsive even when the runner is unreachable.
  const dlg = $('settingsModal');
  if (dlg.open) dlg.close();
  refreshProvider();
  if (state.view === 'review' && !review.busy()) review.refresh();
  toast('Settings saved.', 'ok');
}

async function resetSettings() {
  if (!confirm('Reset all settings to their defaults?')) return;
  state.settings = await api('/settings/reset', { method: 'POST' });
  applySettings();
  refreshProvider();
  openSettings();
  toast('Settings reset to defaults.', 'ok');
}

// ============================================================
//  VOICE
// ============================================================
// Everything here is on-device. Dictation refuses to run rather than fall back
// to a browser's server-side recogniser — see public/voice.js for why.
// Defaults merged here too: an older settings.json, or a settings fetch that
// failed, shouldn't quietly turn features off while the UI says they're on.
const VOICE_DEFAULTS = { voiceURI: '', rate: 1, lang: 'en-US', speakQuestions: false, fixNames: true };
const vset = () => ({ ...VOICE_DEFAULTS, ...(state.settings?.voice || {}) });

async function initVoice() {
  // Reading aloud works nearly everywhere; dictation is the fussy half.
  $('readAloudBtn').hidden = !voice.canSpeak();
  $('speakQBtn').hidden = !voice.canSpeak();

  state.listen = await voice.listenAvailability(vset().lang || 'en-US');
  // Surfaced for diagnostics: "why is the mic button missing?" should be
  // answerable without a debugger.
  window.__listenState = state.listen;
  renderMicState();
}

const LISTEN_MESSAGE = {
  ready: '',
  downloadable: 'One-time download needed for on-device speech.',
  downloading: 'Downloading the speech model…',
  'no-local': 'This browser can only transcribe on a server, so Inkwell won\'t use it. Chrome or Edge can do it on-device.',
  unsupported: 'This browser has no speech recognition. Chrome or Edge can transcribe on-device.',
};

function renderMicState() {
  const btn = $('micBtn');
  const note = $('voiceNote');
  if (!btn) return;
  const st = state.listen;
  btn.hidden = st === 'unsupported' || st === 'no-local';
  note.textContent = st === 'ready' ? '' : (LISTEN_MESSAGE[st] || '');
  note.className = 'voicenote' + (st === 'ready' ? '' : ' warn');

  if (st === 'downloadable') {
    btn.hidden = false;
    $('micLabel').textContent = 'Enable speech';
    btn.classList.remove('on');
  } else if (st === 'downloading') {
    btn.hidden = false;
    btn.disabled = true;
    $('micLabel').textContent = 'Downloading…';
  } else {
    btn.disabled = false;
    $('micLabel').textContent = voice.isListening() ? 'Stop' : 'Speak';
    btn.classList.toggle('on', voice.isListening());
  }
}

let dictationBase = '';

async function toggleMic() {
  if (voice.isListening()) { voice.stopListening(); return; }

  if (state.listen === 'downloadable') {
    state.listen = 'downloading';
    renderMicState();
    const ok = await voice.installLocalRecognition(vset().lang || 'en-US');
    state.listen = ok ? 'ready' : 'no-local';
    renderMicState();
    if (!ok) toast('Could not install on-device speech.', 'err');
    return;
  }
  if (state.listen !== 'ready') return;

  const box = $('answerInput');
  dictationBase = box.value ? box.value.replace(/\s*$/, ' ') : '';
  $('nameFixes').hidden = true;

  const ok = await voice.startListening({
    lang: vset().lang || 'en-US',
    onInterim: (t) => { box.value = dictationBase + t; },
    onFinal: (t) => { box.value = dictationBase + t; },
    onEnd: (t) => {
      box.value = applyNameFixes(dictationBase + t);
      box.focus();
      renderMicState();
    },
    onError: (e) => {
      toast(LISTEN_MESSAGE[e] || ('Dictation stopped: ' + e), 'err');
      renderMicState();
    },
  });
  if (ok) renderMicState();
}

// Put the book's proper nouns right, and show what changed so a wrong guess is
// visible rather than silently baked into the answer.
function applyNameFixes(text) {
  if (!vset().fixNames || !state.book) return text;
  const names = voice.bibleNames(state.book.bible || {});
  window.__names = names;
  const { text: fixed, fixes } = voice.correctNames(text, names);
  const box = $('nameFixes');
  if (fixes.length) {
    box.innerHTML = `Corrected from your story bible: ` +
      fixes.map((f) => `<b>${esc(f.from)} → ${esc(f.to)}</b>`).join(', ') +
      ` <button class="linkbtn" id="undoNames">undo</button>`;
    box.hidden = false;
    $('undoNames').onclick = () => { $('answerInput').value = text; box.hidden = true; };
  } else {
    box.hidden = true;
  }
  return fixed;
}

function speakText(text) {
  if (!text?.trim()) return;
  voice.speak(text, { voiceURI: vset().voiceURI, rate: vset().rate ?? 1 });
}

// Read the chapter — or just the selection — aloud, moving the editor's own
// selection along with it so you can see where you are.
function readAloud() {
  const ed = $('editor');
  if (voice.isSpeaking()) { voice.stopSpeaking(); $('readAloudBtn').textContent = '🔊 Read this aloud'; return; }

  const from = ed.selectionStart, to = ed.selectionEnd;
  const whole = ed.value;
  const hasSel = to > from;
  const text = hasSel ? whole.slice(from, to) : whole;
  const offset = hasSel ? from : 0;
  if (!text.trim()) return toast('Nothing to read yet.', 'err');

  $('readAloudBtn').textContent = '■ Stop reading';
  ed.focus();
  voice.speak(text, {
    voiceURI: vset().voiceURI,
    rate: vset().rate ?? 1,
    onChunk: (c) => ed.setSelectionRange(offset + c.start, offset + c.end),
    onEnd: () => { $('readAloudBtn').textContent = '🔊 Read this aloud'; ed.setSelectionRange(from, hasSel ? to : from); },
    onStop: () => { $('readAloudBtn').textContent = '🔊 Read this aloud'; },
    onError: (e) => { toast('Could not read aloud: ' + e, 'err'); },
  });
}

// ============================================================
//  GLOBAL BACKGROUND ACTIVITY INDICATOR
// ============================================================
let activeTask = null;
function setActivity(task, meta) {
  const pill = $('activityPill');
  const txt = $('activityText');
  if (!task) {
    activeTask = null;
    if (pill) pill.hidden = true;
    if (meta?.doneMessage && state.view !== 'review') {
      toast(meta.doneMessage, meta.isError ? 'err' : 'ok');
    }
    return;
  }
  activeTask = task;
  if (pill && txt) {
    txt.textContent = task.label || 'Working…';
    pill.hidden = false;
  }
}

// ============================================================
//  ROUTER
// ============================================================
function go(view) {
  if (view !== 'home' && !state.book) view = 'home';
  // Never abort a running Editorial Desk job when switching views inside the same book;
  // it keeps checkpointing in the background with status in the topbar activity pill.
  if (state.view === 'review' && view !== 'review' && !review.busy()) {
    review.save().catch(e => toast('Review save failed: ' + e.message, 'err'));
  }
  if (view !== 'write' && state.view === 'write') {
    currentAbort?.abort();
    closeComposer();
    closeSuggestion();
  }
  if (view !== 'write' && state.focusMode) toggleFocusMode(false);
  if (state.view === 'write' && view !== 'write') foldOnLeave(state.chapterId);
  if (state.view !== view) $('canvas').scrollTop = 0;
  state.view = view;
  const viewNames = { home: 'Library', outline: 'Outline', write: 'Write', review: 'Editorial desk', notes: 'Notes', bible: 'Story Bible', cards: 'Cards', pages: 'Pages', export: 'Export' };
  document.title = state.book && view !== 'home'
    ? `${viewNames[view] || view} — ${state.book.meta.title || 'Untitled'} | Inkwell`
    : 'Inkwell — your local AI writing studio';
  els('.view').forEach((v) => (v.hidden = true));
  $('view-' + view).hidden = false;
  els('.railbtn').forEach((b) => b.classList.toggle('on', b.dataset.nav === view));
  els('#seg button').forEach((b) => b.classList.toggle('on', b.dataset.seg === view));

  const hasBook = !!state.book && view !== 'home';
  $('menuBtn').hidden = !hasBook;
  document.querySelector('.shell').classList.toggle('library', view === 'home');
  $('workspace').className = 'workspace' + (hasBook ? (view === 'outline' ? '' : ' nocontext') : ' solo');
  $('sidebar').hidden = !hasBook;
  $('context').hidden = !hasBook || view !== 'outline';
  $('seg').hidden = !hasBook;
  $('bookTitleInput').hidden = !hasBook;
  $('exportBtn').hidden = !hasBook;
  $('saveBook').hidden = !hasBook || view === 'home';
  if (view === 'review') review.render();
  // Mobile chrome: the interview drawer only exists on the outline, and the AI
  // panel only on the writing view.
  $('ctxBtn').hidden = !hasBook || view !== 'outline';
  $('aiFab').hidden = !hasBook || view !== 'write';
  closeDrawers();

  if (view === 'home') renderLibrary();
  if (view === 'outline') renderOutline();
  if (hasBook && view === 'outline') memorySync.schedule();
  if (view === 'write') renderWrite();
  if (view === 'bible') renderBible();
  if (view === 'notes') $('notesPad').value = state.book?.notes || '';
  if (view === 'cards') renderCards();
  if (view === 'pages') renderPages({ rebuild: true });
  if (view === 'export') renderExport();
}

// ---------- mobile drawers ----------
// On a phone the sidebar, the interview panel and the AI panel slide in over
// the canvas instead of sitting beside it.
let panels;
function closeDrawers() { panels.close(); }

// ============================================================
//  LIBRARY / BOOK
// ============================================================
async function loadLibrary() {
  const { books } = await api('/books');
  state.books = books;
  renderSidebarBooks();
  renderLibrary();
}

function renderLibrary() {
  const l = $('libList');
  l.innerHTML = state.books.length
    ? state.books.map((b) => `<div class="libcard" data-open="${b.id}">
        <div><h4>${esc(b.title || 'Untitled')}</h4>
        <div class="m">${esc(b.author || 'Unknown')} · ${b.chapterCount || 0} ${b.kind === 'picture' ? 'spreads' : 'chapters'} · edited ${new Date(b.updatedAt).toLocaleDateString()}</div></div>
        <button class="iconbtn del" data-del="${b.id}" title="Delete">🗑</button></div>`).join('')
    : '<div class="empty"><strong>Your library is empty</strong><p>Start with a title, bring in a manuscript, or import a saved Inkwell book.</p>' +
      '<p>Writing and export work offline. For AI help, choose a model in Settings.</p></div>';
}

function renderSidebarBooks() {
  $('bookList').innerHTML = state.books.map((b) => `
    <div class="bookrow ${state.book?.meta.id === b.id ? 'on' : ''}" data-open="${b.id}">
      <svg viewBox="0 0 24 24"><path d="M4 4h7a2 2 0 012 2v14a2 2 0 00-2-2H4z"/><path d="M20 4h-7a2 2 0 00-2 2v14a2 2 0 012-2h7z"/></svg>
      <div><div class="bt">${esc(b.title || 'Untitled')}</div><div class="bm">${b.chapterCount || 0} ${b.kind === 'picture' ? 'spreads' : 'chapters'}</div></div>
    </div>`).join('');
}

async function openBook(id) {
  const previousId = state.book?.meta.id;
  if (previousId && previousId !== id && review.busy()) {
    if (!confirm('An Editorial Desk job is still running for this book. Stop it and switch books?')) return;
  }
  state.interviewRequest?.abort();
  await flushEdits();
  if (previousId !== id) {
    review.stop();
    setActivity(null);
  }
  state.book = await api('/books/' + id);
  openBibleCards.clear();
  seededBibleSections.clear();
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
  $('factPreview').hidden = true; $('factStatus').textContent = '';
  if (previousId !== id) $('answerInput').value = '';
  $('skipQBtn').disabled = $('askThisBtn').disabled = $('startInterviewBtn').disabled = false;
  $('skipQBtn').textContent = 'Skip';
  clearPlanError('interviewErr');
  localStorage.setItem('inkwell.lastBook', id);
  state.chapterId = chapters()[0]?.id || null;
  $('bookTitleInput').value = state.book.meta.title || '';
  applyKindChrome();
  syncPageView();
  renderSidebarBooks();
  renderChapterRail();
  renderQuote();
  renderContext();
  go('outline');
}

function renderQuote() {
  const b = state.book;
  const line = b.bible?.tone || b.meta.premise;
  $('quoteCard').hidden = !line;
  if (!line) return;
  $('quoteText').textContent = '“' + line + '”';
  $('quoteAttr').textContent = '— ' + (b.meta.title || 'Untitled');
}

function renderChapterRail() {
  $('chapterList').innerHTML = chapters().map((c, i) => {
    const w = wc(c.content);
    const cls = w > 400 ? 'written' : w > 0 ? 'draft' : '';
    return `<div class="chaprow ${c.id === state.chapterId ? 'on' : ''}" data-ch="${c.id}">
      <div class="ct"><span class="dot ${cls}"></span>${i + 1}. ${esc(c.title || 'Untitled')}</div>
      <div class="cw">${nf(w)} words</div></div>`;
  }).join('');
}

// ============================================================
//  OUTLINE — act bar, map, list, stats
// ============================================================
const CARD_W = 200, CARD_H = 96, GAP_X = 46, GAP_Y = 42, COLS = 3;

function autoLayout() {
  const width = $('canvas')?.clientWidth || 1000;
  const cols = Math.max(3, Math.min(5, Math.floor((width - 80) / (CARD_W + GAP_X)) || 3));
  chapters().forEach((c, i) => {
    c.x = (i % cols) * (CARD_W + GAP_X);
    c.y = Math.floor(i / cols) * (CARD_H + GAP_Y);
  });
}

function actColor(actId) {
  const i = acts().findIndex((a) => a.id === actId);
  return ACT_COLORS[(i < 0 ? 0 : i) % 4];
}

function renderOutline() {
  const chs = chapters();
  const pic = isPicture();
  document.querySelector('#view-outline h1').textContent = pic ? 'The page plan' : 'Outline';
  $('outlineMeta').textContent = chs.length
    ? (pic ? `${chs.length} spreads · about ${bandOf().words} words each` : `${chs.length} chapters · ${acts().length} acts`)
    : `No ${unit('chapters', true)} yet`;
  $('emptyOutlineTitle').textContent = pic ? 'No page plan yet' : 'No outline yet';
  $('emptyOutlineHint').textContent = pic
    ? `Answer a few questions in the interview panel, then lay the book out spread by spread.`
    : 'Answer a few questions in the interview panel, then build the spine of your book.';
  $('buildOutlineBtn').textContent = pic ? 'Plan the spreads →' : 'Build outline & bible →';
  $('rebuildBtn').textContent = pic ? '↻ Re-plan from interview' : '↻ Rebuild from interview';
  $('emptyOutline').hidden = chs.length > 0;
  $('mapWrap').hidden = !chs.length || state.mapMode !== 'map';
  $('listWrap').hidden = !chs.length || state.mapMode !== 'list';
  $('stats').hidden = !chs.length;
  $('actBar').hidden = !chs.length;
  $('rebuildBtn').hidden = !chs.length;
  $('refineBtn').hidden = !chs.length;

  // Sync indicator: has the interview moved ahead of the outline?
  const built = state.book.meta.outlineBuiltAnswers ?? 0;
  const nowAnswers = transcriptPairs().length;
  const behind = nowAnswers - built;
  const sync = $('syncBar');
  if (chs.length && behind > 0) {
    sync.innerHTML = `<span class="st">You've answered <b>${behind} more question${behind === 1 ? '' : 's'}</b> since this outline was built. Rebuild to fold ${behind === 1 ? 'it' : 'them'} into your structure and bible.</span>
      <button class="btn primary sm" id="syncRebuildBtn">↻ Rebuild now</button>`;
    sync.hidden = false;
    $('syncRebuildBtn').onclick = () => buildOutline({ rebuild: true, btn: $('rebuildBtn') });
  } else {
    sync.hidden = true;
  }

  if (!chs.length) { $('actBar').innerHTML = ''; $('stats').innerHTML = ''; return; }

  // Keep the Map/List buttons honest about which view you're actually on.
  els('#mapSeg button').forEach((b) => b.classList.toggle('on', b.dataset.map === state.mapMode));

  // act bar — the column count goes through a custom property so narrow screens
  // can override it in CSS instead of fighting an inline style.
  const bar = $('actBar');
  bar.style.setProperty('--acts', acts().length);
  bar.innerHTML = acts().map((a, i) => `<div class="act" data-c="${ACT_COLORS[i % 4]}">
      <div class="an">Act ${['I','II','III','IV','V','VI'][i] || i + 1}</div>
      <div class="at">${esc(a.subtitle || a.title || '')}</div>
      <div class="ab"></div></div>`).join('');

  if (chs.some((c) => c.x == null || c.y == null)) autoLayout();
  state.mapMode === 'map' ? renderMap() : renderList();
  renderStats();
}

function renderMap() {
  const chs = chapters();
  const maxX = Math.max(...chs.map((c) => c.x)) + CARD_W;
  const maxY = Math.max(...chs.map((c) => c.y)) + CARD_H;
  // Size the CONTENT, not the viewport. Setting .mapwrap's own width to the
  // map's width leaves it nothing to scroll, so on any screen narrower than the
  // map the far chapters simply fall off the edge, unreachable.
  const wrap = $('mapWrap');
  const w = maxX + 20, h = maxY + 20;
  wrap.style.width = '';
  wrap.style.height = h + 'px';
  const nodes = $('nodes');
  nodes.style.width = w + 'px';
  nodes.style.height = h + 'px';

  $('nodes').innerHTML = chs.map((c, i) => {
    const w = wc(c.content);
    const st = w > 400 ? 'written' : w > 0 ? 'draft' : '';
    return `<div class="node ${c.id === state.chapterId ? 'on' : ''}" data-c="${actColor(c.actId)}" data-node="${c.id}"
        style="left:${c.x}px;top:${c.y}px">
        ${st ? `<span class="status ${st}"></span>` : ''}
        <div class="nn">${i + 1}</div>
        <div class="nt">${esc(c.title || 'Untitled')}</div>
        <div class="nw"><svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>${nf(w)}</div>
      </div>`;
  }).join('');

  // wires between consecutive chapters
  const svg = $('wires');
  let d = `<defs><marker id="ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M0 1l6 3-6 3z" fill="#39405a"/></marker></defs>`;
  for (let i = 0; i < chs.length - 1; i++) {
    const a = chs[i], b = chs[i + 1];
    const sameRow = Math.abs(a.y - b.y) < 4 && b.x > a.x;
    if (sameRow) {
      const y = a.y + CARD_H / 2;
      d += `<path d="M${a.x + CARD_W} ${y} L${b.x - 6} ${y}" marker-end="url(#ah)"/>`;
    } else {
      const ax = a.x + CARD_W / 2, ay = a.y + CARD_H;
      const bx = b.x + CARD_W / 2, by = b.y;
      d += `<path class="soft" d="M${ax} ${ay} C${ax} ${ay + 34}, ${bx} ${by - 34}, ${bx} ${by - 4}"/>`;
    }
  }
  svg.innerHTML = d;
  svg.setAttribute('viewBox', `0 0 ${maxX + 20} ${maxY + 20}`);
  svg.style.width = maxX + 20 + 'px';
  svg.style.height = maxY + 20 + 'px';
}

function renderList() {
  const chs = chapters();
  const actList = acts();
  const actMap = new Map(actList.map((a, idx) => [a.id, a.subtitle || a.title || `Act ${idx + 1}`]));
  $('listWrap').innerHTML = chs.map((c, i) => {
    const status = c.status || (wc(c.content) > 400 ? 'draft' : 'planned');
    const actOpts = actList.map((a, idx) =>
      `<option value="${esc(a.id)}" ${a.id === c.actId ? 'selected' : ''}>${esc(a.subtitle || a.title || `Act ${idx + 1}`)}</option>`
    ).join('');
    return `
    <div class="lrow" data-node="${c.id}">
      <div class="ln">${i + 1}</div>
      <div style="flex:1; min-width:0">
        <div class="lt">${esc(c.title || 'Untitled')}</div>
        ${c.summary ? `<div class="ls">${esc(c.summary)}</div>` : ''}
        ${c.beats?.length ? `<div class="lb">${c.beats.map((b, bi) => `<b>•</b>${c.beatDone?.[bi] ? '<s>' + esc(b) + '</s>' : esc(b)}`).join('<br/>')}</div>` : ''}
        <div class="lrow-meta">
          <span class="status-badge ${esc(status)}">${esc(status)}</span>
          <span class="lens-tag">${esc(actMap.get(c.actId) || 'Act I')}</span>
          <span class="lw" style="margin-left:0">${nf(wc(c.content))} words</span>
        </div>
      </div>
      <div class="lrow-actions" data-list-ctl>
        <select data-act-pick="${c.id}" aria-label="Act for ${esc(c.title || 'chapter')}">${actOpts}</select>
        <button type="button" class="iconbtn sm" data-review-ch="${c.id}" title="Review chapter in Editorial Desk" aria-label="Review chapter in Editorial Desk">🔍</button>
        ${wc(c.content) >= 500 ? `<button type="button" class="iconbtn sm" data-split-ch="${c.id}" title="Split or merge chapter" aria-label="Split or merge chapter">✂</button>` : ''}
        <button type="button" class="iconbtn sm" data-move-up="${c.id}" title="Move up" aria-label="Move chapter up" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" class="iconbtn sm" data-move-dn="${c.id}" title="Move down" aria-label="Move chapter down" ${i === chs.length - 1 ? 'disabled' : ''}>↓</button>
        <button type="button" class="iconbtn sm" data-del-ch="${c.id}" title="Delete chapter" aria-label="Delete chapter">✕</button>
      </div>
    </div>`;
  }).join('');
}

function renderStats() {
  const chs = chapters();
  const words = chs.map((c) => wc(c.content));
  const total = words.reduce((a, b) => a + b, 0);
  const written = words.filter((w) => w > 0);
  const avg = written.length ? Math.round(total / written.length) : 0;
  // Pacing: how evenly the written chapters are sized.
  let pace = '—';
  if (written.length >= 2) {
    const mean = total / written.length;
    const sd = Math.sqrt(written.reduce((s, w) => s + (w - mean) ** 2, 0) / written.length);
    pace = sd / mean < 0.35 ? 'Balanced' : sd / mean < 0.6 ? 'Varied' : 'Uneven';
  }
  $('stats').innerHTML = `
    <div class="stat"><div class="v">${nf(total)}</div><div class="k">Total words</div></div>
    <div class="stat"><div class="v">${chs.length}</div><div class="k">Chapters</div></div>
    <div class="stat"><div class="v">${acts().length}</div><div class="k">Acts</div></div>
    <div class="stat"><div class="v">${avg ? '~' + nf(avg) : '—'}</div><div class="k">Avg. words / chapter</div></div>
    <div class="stat pace"><div class="v">${pace}</div><div class="k">Pacing</div></div>`;
}

const saveOutlineDebounced = debounce(async () => {
  await api(`/books/${state.book.meta.id}/outline`, {
    method: 'PUT',
    body: { acts: acts(), chapters: chapters().map(stripContent) },
  });
}, 700);

function stripContent(c) { const { content, ...rest } = c; return rest; }

// ---------- node dragging ----------
// Pointer events, so a chapter card can be dragged with a mouse, a finger or a
// stylus. `touch-action: none` on the nodes keeps the browser from stealing the
// gesture for scrolling.
function initDrag() {
  let drag = null;
  $('nodes').addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return;
    const node = e.target.closest('[data-node]');
    if (!node) return;
    const ch = chapters().find((c) => c.id === node.dataset.node);
    if (!ch) return;
    drag = { node, ch, id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: ch.x, oy: ch.y, moved: false };
    node.classList.add('dragging');
    node.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  $('nodes').addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) drag.moved = true;
    drag.ch.x = Math.max(0, drag.ox + dx);
    drag.ch.y = Math.max(0, drag.oy + dy);
    drag.node.style.left = drag.ch.x + 'px';
    drag.node.style.top = drag.ch.y + 'px';
  });
  const end = (e) => {
    if (!drag || (e.pointerId != null && e.pointerId !== drag.id)) return;
    drag.node.classList.remove('dragging');
    drag.node.releasePointerCapture?.(drag.id);
    if (drag.moved) { renderMap(); saveOutlineDebounced(); }
    else { state.chapterId = drag.ch.id; renderChapterRail(); go('write'); }
    drag = null;
  };
  $('nodes').addEventListener('pointerup', end);
  $('nodes').addEventListener('pointercancel', end);
}

// ============================================================
//  INTERVIEW (context panel)
// ============================================================
// The question currently waiting for an answer, if any.
function pendingQuestion() {
  const msgs = state.book?.plan?.messages || [];
  const last = msgs.at(-1);
  return last?.role === 'assistant' ? last.content : '';
}

function transcriptPairs() {
  const msgs = state.book?.plan?.messages || [];
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === 'assistant' && msgs[i + 1]?.role === 'user') {
      out.push({ question: msgs[i].content, answer: msgs[i + 1].content });
    }
  }
  return out;
}

// Reviewing the saved plan should never start generation or submit an answer.
function toggleResume(open) {
  $('resumePreview').hidden = !open;
  $('resumeBtn').setAttribute('aria-expanded', String(open));
  if (!open) return;

  const plan = state.book.plan;
  const question = pendingQuestion();
  const suggested = plan.suggested?.question;
  const count = transcriptPairs().length;
  const progress = count + (count === 1 ? ' answer saved' : ' answers saved');
  if (question) {
    $('resumeStep').textContent = progress + ' · Awaiting your answer';
    $('resumeQuestion').textContent = question;
    $('resumeContinue').textContent = 'Continue answering';
  } else if (suggested) {
    $('resumeStep').textContent = progress + ' · Suggested question';
    $('resumeQuestion').textContent = suggested;
    $('resumeContinue').textContent = 'Review or skip question';
  } else {
    $('resumeStep').textContent = progress;
    $('resumeQuestion').textContent = 'Ask your selected model for the next question, or use your saved answers to build the outline.';
    $('resumeContinue').textContent = 'Go to question controls';
  }
}

function continueInterview() {
  toggleResume(false);
  const target = pendingQuestion() ? $('answerInput')
    : state.book.plan.suggested?.question ? $('askThisBtn') : $('startInterviewBtn');
  $('transcript').scrollTop = $('transcript').scrollHeight;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'center' });
}

function renderContext() {
  if (!state.book) return;
  const plan = state.book.plan || { messages: [], suggested: null };
  const msgs = plan.messages || [];
  renderStoryCompass(msgs, plan.suggested);

  $('transcript').innerHTML = msgs.length
    ? msgs.map((m) => `<div class="bub ${m.role === 'user' ? 'me' : 'ai'}">${esc(m.content)}</div>`).join('')
    : '<div class="bub ai">Tell me about your book and I\'ll help you find its shape. I\'ll ask one question at a time.</div>';
  $('transcript').scrollTop = $('transcript').scrollHeight;

  const pending = msgs.length > 0 && msgs.at(-1).role === 'assistant';
  toggleResume(false);
  $('resumeBtn').hidden = !msgs.length && !plan.suggested?.question;
  $('answerBox').hidden = !pending;
  $('speakQBtn').hidden = !pending || !voice.canSpeak();

  // Read a newly-arrived question aloud, once, if you've asked for that.
  const q = pendingQuestion();
  if (pending && q && vset().speakQuestions && q !== state.spokenQuestion) {
    state.spokenQuestion = q;
    speakText(q);
  }
  if (pending) renderMicState();
  $('suggestQ').hidden = pending || !plan.suggested?.question;
  if (plan.suggested?.question) {
    $('sqText').textContent = plan.suggested.question;
    $('sqFocus').textContent = plan.suggested.probing || 'Next dimension';
  }
  const showStart = !pending && !plan.suggested?.question;
  $('startInterviewBtn').hidden = !showStart;
  $('startInterviewBtn').textContent = msgs.length ? 'Ask another question' : 'Start the interview';

  renderMemory();
  renderBiblePeek();
}

const STORY_DIMENSIONS = ['character', 'relationships', 'conflict', 'world', 'structure', 'meaning', 'voice'];
function storyDimension(label = '') {
  const value = label.toLowerCase();
  return STORY_DIMENSIONS.find((d) => value.includes(d)) || '';
}

function renderStoryCompass(messages, suggested) {
  const covered = new Set(messages.filter((m) => m.role === 'assistant').map((m) => storyDimension(m.probing)).filter(Boolean));
  const next = storyDimension(suggested?.probing);
  $('storyCompass').innerHTML = STORY_DIMENSIONS.map((dimension) => {
    const stateName = covered.has(dimension) ? 'covered' : next === dimension ? 'next' : '';
    return `<span class="compass-point ${stateName}" title="${covered.has(dimension) ? 'Explored' : next === dimension ? 'Up next' : 'Still open'}">${dimension}</span>`;
  }).join('');
  const count = covered.size;
  $('storyCompassStatus').innerHTML = count === STORY_DIMENSIONS.length
    ? '<b>Broad foundation covered.</b> Build when you are ready, or keep asking for depth.'
    : count >= 5
      ? `<b>${count} of ${STORY_DIMENSIONS.length} dimensions explored.</b> Enough breadth to build; keep going if the remaining areas matter.`
      : `<b>${count} of ${STORY_DIMENSIONS.length} dimensions explored.</b> Inkwell will move across the open areas before going deeper.`;
}

function renderMemory() {
  const b = state.book.bible || {};
  const rows = [
    ['Characters', (b.characters || []).length, '#7b6cf6', 'bible-characters'],
    ['Locations', (b.locations || []).length, '#e5757b', 'bible-locations'],
    ['Themes', (b.themes || []).length, '#46c5bd', 'bible-meta'],
    ['Timeline events', (b.timeline || []).length, '#e0a94d', 'bible-meta'],
  ];
  $('memList').innerHTML = rows.map(([k, v, c, target]) =>
    `<button type="button" class="memrow memrow-btn" data-bible-jump="${target}" title="Open ${k} in Story Bible">
     <span class="mi" style="background:${c}22;color:${c}">◆</span>
     <span class="mk">${k}</span><span class="mv">${v}</span></button>`).join('');

  // Say something true about the running summary rather than "just now".
  const { written, folded } = memoryCoverage();
  memorySync?.render();
  setMemoryStatus(
    !written ? 'nothing written yet'
      : folded >= written ? `${written} chapter${written === 1 ? '' : 's'} folded in`
        : `${folded}/${written} chapters folded in`
  );
}

function renderBiblePeek() {
  const b = state.book.bible || {}, m = state.book.meta;
  const rows = [
    ['Premise', m.premise],
    ['Themes', (b.themes || []).join(', ')],
    ['Tone', b.tone],
    ['POV / Tense', `${m.pov} / ${m.tense}`],
  ].filter(([, v]) => v);
  $('biblePeek').innerHTML = rows.map(([k, v]) =>
    `<div class="bp"><div class="bpk">${k}</div><div class="bpv">${esc(v)}</div></div>`).join('');
}

const savePlan = () => api(`/books/${state.book.meta.id}/plan`, { method: 'PUT', body: state.book.plan });

async function askNext() {
  clearPlanError('interviewErr');
  if (!ensureModel('interviewErr', askNext)) return;
  const btn = $('startInterviewBtn');
  const book = state.book;
  const request = new AbortController();
  state.interviewRequest = request;
  btn.disabled = true;
  $('skipQBtn').disabled = $('askThisBtn').disabled = true;
  $('resumeBtn').hidden = true;
  toggleResume(false);
  btn.innerHTML = '<span class="spin"></span> Thinking…';
  $('skipQBtn').textContent = 'Thinking…';
  try {
    const m = state.book.meta;
    const data = await api('/plan/next-question', {
      method: 'POST', signal: request.signal,
      body: {
        model: state.model, premise: m.premise, genre: m.genre, pov: m.pov, tense: m.tense,
        transcript: state.book.plan.messages, kind: m.kind,
      },
    });
    if (state.book !== book || request.signal.aborted) return;
    if (!data.question) throw new Error('The model returned an empty question — try a more capable model.');
    state.book.plan.suggested = data;
    await savePlan();
    if (state.book === book) renderContext();
  } catch (e) {
    if (!request.signal.aborted && state.book === book) showPlanError('interviewErr', e, askNext);
  } finally {
    if (state.interviewRequest !== request) return;
    state.interviewRequest = null;
    $('skipQBtn').disabled = $('askThisBtn').disabled = false;
    $('skipQBtn').textContent = 'Skip';
    btn.disabled = false;
    if (state.book === book) $('resumeBtn').hidden = !book.plan.messages.length && !book.plan.suggested?.question;
    btn.textContent = state.book?.plan.messages.length ? 'Ask another question' : 'Start the interview';
  }
}

// Block a generation before it 500s if the chosen model isn't installed.
function ensureModel(errEl, retry, task = 'plan') {
  const assigned = state.settings.profiles?.[task]?.model;
  if (assigned) {
    if (modelInstalled(assigned)) return true;
    showPlanError(errEl, new Error("model '" + assigned + "' not found"), retry);
    return false;
  }
  if (state.model && modelInstalled(state.model)) return true;
  const first = state.models[0]?.name;
  if (!state.models.length) {
    showPlanError(errEl, new Error('Ollama isn\'t responding'), retry);
    return false;
  }
  // Auto-recover: fall back to the saved default if it's installed, else the
  // first available model, and tell the user what happened.
  showPlanError(errEl, new Error(`model '${state.model || 'none selected'}' not found`), retry);
  const fallback = modelInstalled(state.settings?.defaultModel) ? state.settings.defaultModel : first;
  if (fallback) {
    state.model = fallback; $('modelSelect').value = fallback; showServerStatus();
    localStorage.setItem('inkwell.model', fallback);
  }
  return false;
}

async function askThis() {
  const book = state.book;
  const suggestion = book.plan.suggested;
  const q = suggestion?.question;
  if (!q) return;
  state.book.plan.messages.push({ role: 'assistant', content: q, probing: storyDimension(suggestion.probing) || suggestion.probing || '' });
  state.book.plan.suggested = null;
  await savePlan();
  if (state.book !== book) return;
  renderContext();
  $('answerInput').focus();
}

async function sendAnswer() {
  const book = state.book;
  const v = $('answerInput').value.trim();
  if (!v || !pendingQuestion()) return;
  state.book.plan.messages.push({ role: 'user', content: v });
  $('answerInput').value = '';
  await savePlan();
  if (state.book !== book) return;
  renderContext();
  askNext();
}

// ---------- build / rebuild the outline from the interview ----------
// Merge helper: union two bible lists by name, keeping the author's existing
// entries (and any edits) and adding only genuinely new ones.
function mergeByName(existing = [], generated = []) {
  const out = existing.map((e) => ({ ...e }));
  const have = new Set(out.flatMap(e => [e.name,...(e.aliases || [])]).map(n => (n || '').trim().toLowerCase()).filter(Boolean));
  for (const g of generated) {
    const k = (g.name || '').trim().toLowerCase();
    if (k && !have.has(k)) { out.push(g); have.add(k); }
  }
  return out;
}

// Normalize raw model acts into Inkwell act objects (id + colour).
function actsFrom(rawActs) {
  return (rawActs?.length ? rawActs : [1, 2, 3, 4].map((n) => ({ n, title: `Act ${n}` })))
    .map((a, i) => ({ id: `act-${i + 1}`, title: `Act ${i + 1}`, subtitle: a.title || '', color: ACT_COLORS[i % 4] }));
}

// Turn raw model chapters into stored chapters, NEVER destroying prose: any
// existing chapter with writing keeps its id (so its .md file follows) by
// matching titles into the new structure, or is appended if it fell out.
function chaptersPreservingProse(newActs, rawChapters) {
  let newChs = (rawChapters || []).map((c) => ({
    title: cleanTitle(c.title), summary: c.summary, beats: c.beats || [],
    actId: newActs[Math.min(Math.max((c.act || 1) - 1, 0), newActs.length - 1)].id,
    x: null, y: null,
  }));
  const written = chapters().filter((c) => wc(c.content) > 0);
  const preservedIds = new Set();
  if (written.length) {
    newChs = newChs.map((nc) => {
      const w = written.find((x) => !preservedIds.has(x.id) && (x.title || '').trim().toLowerCase() === nc.title.trim().toLowerCase());
      if (w) { preservedIds.add(w.id); return { ...nc, id: w.id, title: w.title }; }
      return nc;
    });
    for (const w of written) {
      if (!preservedIds.has(w.id)) { newChs.push({ id: w.id, title: w.title, summary: w.summary || '', beats: w.beats || [], actId: newActs.at(-1).id, x: null, y: null }); preservedIds.add(w.id); }
    }
  }
  return { chapters: newChs, preservedIds };
}

// ============================================================
//  REFINE STRUCTURE (notes → revised outline, with preview)
// ============================================================
const REFINE_CHIPS = ['More chapters', 'Fewer chapters', 'Slower middle act', 'Tighten act one', 'Move the climax earlier', 'Add a subplot thread', 'More rising action', 'Add a denouement', 'Even out the pacing'];

function openRefine() {
  if (!chapters().length) return toast('Build an outline first, then refine it.', 'err');
  $('refineCompose').hidden = false;
  $('refinePreview').hidden = true;
  $('refineRun').hidden = false;
  $('refineAccept').hidden = true;
  $('refineBack').hidden = true;
  $('refineNotes').value = '';
  $('refineTarget').value = '';
  $('refineCurrent').textContent = `Currently ${chapters().length} chapters across ${acts().length} acts.`;
  $('refineChips').innerHTML = REFINE_CHIPS.map((c) => `<button class="chip" data-rchip="${esc(c)}">${esc(c)}</button>`).join('');
  state.refine = null;
  const dlg = $('refineModal');
  if (!dlg.open) dlg.showModal();
  $('refineNotes').focus();
}
const closeRefine = () => { const dlg = $('refineModal'); if (dlg.open) dlg.close(); };
function refineBackToNotes() {
  $('refineCompose').hidden = false; $('refinePreview').hidden = true;
  $('refineRun').hidden = false; $('refineAccept').hidden = true; $('refineBack').hidden = true;
}

async function runRefine() {
  const notes = $('refineNotes').value.trim();
  if (!notes) return toast('Add a note describing what to change.', 'err');
  if (!modelInstalled(budget(state.settings, 'refine', state.model).model)) return toast('Pick an installed model first (top-right).', 'err');
  const btn = $('refineRun');
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Refining the structure…';
  const m = state.book.meta;
  try {
    const target = parseInt($('refineTarget').value, 10) || undefined;
    const data = await api('/plan/refine-outline', {
      method: 'POST',
      body: {
        model: state.model, premise: m.premise, genre: m.genre, pov: m.pov, tense: m.tense,
        synopsis: m.synopsis, answers: transcriptPairs(),
        currentOutline: { acts: acts(), chapters: chapters().map((c) => ({ title: c.title, summary: c.summary })) },
        notes, targetChapters: target,
      },
    });
    if (!data.chapters?.length) throw new Error('The model returned an empty structure — rephrase your notes, or try a more capable model.');
    const rawChapters = data.chapters.map((c) => ({ ...c, title: cleanTitle(c.title) }));
    state.refine = { notes, acts: actsFrom(data.acts), rawChapters };
    renderRefinePreview();
  } catch (e) {
    toast(friendlyError(e).html.replace(/<[^>]+>/g, ''), 'err');
  } finally {
    btn.disabled = false; btn.textContent = 'Refine structure →';
  }
}

function renderRefinePreview() {
  const r = state.refine;
  const oldChs = chapters();
  const oldTitles = oldChs.map((c) => (c.title || '').trim().toLowerCase());
  const newTitles = r.rawChapters.map((c) => (c.title || '').trim().toLowerCase());
  const writtenTitles = new Set(oldChs.filter((c) => wc(c.content) > 0).map((c) => (c.title || '').trim().toLowerCase()));

  $('refineOld').innerHTML = oldChs.map((c, i) => {
    const removed = !newTitles.includes((c.title || '').trim().toLowerCase());
    return `<div class="rd-item ${removed ? 'removed' : ''}"><span class="rn">${i + 1}</span><span class="rt">${esc(c.title || 'Untitled')}</span></div>`;
  }).join('');

  let html = '', curAct = -1;
  r.rawChapters.forEach((c, i) => {
    const actN = Math.min(Math.max(c.act || 1, 1), r.acts.length);
    if (actN !== curAct) { curAct = actN; html += `<div class="rd-act">${esc(r.acts[actN - 1]?.subtitle || 'Act ' + actN)}</div>`; }
    const t = (c.title || '').trim().toLowerCase();
    let cls = '';
    if (!oldTitles.includes(t)) cls = 'added';
    else if (writtenTitles.has(t)) cls = 'kept-written';
    else if (oldTitles.indexOf(t) !== i) cls = 'moved';
    html += `<div class="rd-item ${cls}"><span class="rn">${i + 1}</span><span class="rt">${esc(c.title || 'Untitled')}</span></div>`;
  });
  $('refineNew').innerHTML = html;

  $('rdOldCount').textContent = `(${oldChs.length})`;
  $('rdNewCount').textContent = `(${r.rawChapters.length})`;
  const delta = r.rawChapters.length - oldChs.length;
  const deltaTxt = delta > 0 ? `+${delta}` : delta === 0 ? 'same count' : `${delta}`;
  $('refineSummary').innerHTML = `Proposed: <b>${r.rawChapters.length} chapters · ${r.acts.length} acts</b> (${deltaTxt}). <span style="color:var(--green)">green = new</span>, <span style="color:var(--amber)">gold = moved</span>, <span style="color:var(--violet)">violet = your written chapters (kept)</span>.`;

  $('refineCompose').hidden = true;
  $('refinePreview').hidden = false;
  $('refineRun').hidden = true;
  $('refineAccept').hidden = false;
  $('refineBack').hidden = false;
}

async function acceptRefine() {
  const r = state.refine;
  if (!r) return;
  const btn = $('refineAccept');
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Applying…';
  try {
    const { chapters: newChs, preservedIds } = chaptersPreservingProse(r.acts, r.rawChapters);
    const m = state.book.meta;
    await api(`/books/${m.id}/outline`, { method: 'PUT', body: { acts: r.acts, chapters: newChs } });
    state.book = await api('/books/' + m.id);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
    if (!chapters().some((c) => c.id === state.chapterId)) state.chapterId = chapters()[0]?.id || null;
    autoLayout(); saveOutlineDebounced();
    renderChapterRail(); renderQuote(); renderContext(); renderOutline();
    await loadLibrary();
    closeRefine();
    const kept = preservedIds.size ? ` · kept ${preservedIds.size} written chapter${preservedIds.size === 1 ? '' : 's'}` : '';
    toast(`Structure updated — ${newChs.length} chapters${kept}. Use Story Bible → Enrich from chapters to sync new characters or timeline details.`, 'ok');
  } catch (e) {
    toast('Could not apply: ' + e.message, 'err');
  } finally {
    btn.disabled = false; btn.textContent = 'Accept new structure';
  }
}

async function buildOutline({ rebuild = false, btn = $('buildOutlineBtn') } = {}) {
  clearPlanError('outlineErr');
  const again = () => buildOutline({ rebuild, btn });
  if (!ensureModel('outlineErr', again)) return;

  const m = state.book.meta;
  const answers = transcriptPairs();
  if (!answers.length) {
    return showPlanError('outlineErr', new Error(`Answer at least one interview question first — that's what the ${isPicture() ? 'page plan' : 'outline'} is built from.`), again);
  }
  if (isPicture()) return buildSpreadPlan({ rebuild, btn, answers, again });

  // Rebuilding over existing work: confirm, and reassure about written prose.
  if (rebuild && chapters().length) {
    const writtenCount = chapters().filter((c) => wc(c.content) > 0).length;
    const msg = writtenCount
      ? `Rebuild the outline & bible from all ${answers.length} of your interview answers?\n\nThe ${writtenCount} chapter(s) you've already written will be KEPT (matched by title). The rest of the structure will be regenerated to include your latest answers. Your story bible will be added to, not overwritten.`
      : `Rebuild the outline & bible from all ${answers.length} of your interview answers?\n\nThis replaces the current ${chapters().length}-chapter outline with a fresh one that reflects everything you've said. You haven't written any prose yet, so nothing is lost.`;
    if (!confirm(msg)) return;
  }

  const setBtn = (t) => (btn.innerHTML = `<span class="spin"></span> ${t}`);
  const original = btn.textContent;
  btn.disabled = true;
  try {
    setBtn(rebuild ? 'Rebuilding the outline…' : 'Designing the outline…');
    const outline = await api('/plan/outline', {
      method: 'POST',
      body: { model: state.model, premise: m.premise, genre: m.genre, pov: m.pov, tense: m.tense, answers },
    });
    if (!outline.chapters?.length) {
      throw new Error('The model returned an empty outline. Try a more capable model (e.g. gemma4:e4b), or answer another interview question first.');
    }
    setBtn('Extracting the story bible…');
    const bibleGen = await api('/plan/bible', {
      method: 'POST',
      body: { model: state.model, premise: m.premise, genre: m.genre, answers, synopsis: outline.synopsis },
    });

    const newActs = actsFrom(outline.acts);
    const { chapters: newChs, preservedIds } = chaptersPreservingProse(newActs, outline.chapters);
    const preserved = preservedIds.size;

    const mergedBible = {
      ...state.book.bible,
      characters: mergeByName(state.book.bible.characters, bibleGen.characters),
      locations: mergeByName(state.book.bible.locations, bibleGen.locations),
      themes: [...new Set([...(state.book.bible.themes || []), ...(bibleGen.themes || [])])],
      tone: state.book.bible.tone || bibleGen.tone || '',
      styleGuide: state.book.bible.styleGuide || bibleGen.styleGuide || '',
    };

    await api(`/books/${m.id}/meta`, { method: 'PATCH', body: { synopsis: outline.synopsis || '', outlineBuiltAnswers: answers.length } });
    await api(`/books/${m.id}/outline`, { method: 'PUT', body: { acts: newActs, chapters: newChs } });
    await persistBible(state.book, proposal(state.book.bible, mergedBible).apply(), false);

    state.book = await api('/books/' + m.id);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
    state.chapterId = chapters()[0]?.id || null;
    autoLayout(); saveOutlineDebounced();
    renderChapterRail(); renderQuote(); renderContext(); renderOutline();
    await loadLibrary();
    const kept = preserved ? ` · kept ${preserved} written chapter${preserved === 1 ? '' : 's'}` : '';
    toast(`${rebuild ? 'Rebuilt' : 'Built'} ${outline.chapters.length} chapters across ${newActs.length} acts${kept}.`, 'ok');
  } catch (e) {
    showPlanError('outlineErr', e, again);
  } finally {
    btn.disabled = false; btn.textContent = original || 'Build outline & bible →';
  }
}

// ============================================================
//  PICTURE BOOKS
// ============================================================
// The page plan. Each spread becomes a chapter on disk — same id, same prose
// file — so the editor, the Pages view and the EPUB exporter need to know
// nothing about picture books at all.
async function buildSpreadPlan({ rebuild, btn, answers, again }) {
  const m = state.book.meta;
  const band = bandOf();

  if (rebuild && chapters().length) {
    const written = chapters().filter((c) => wc(c.content) > 0).length;
    const msg = written
      ? `Re-plan all ${band.spreads} spreads from your ${answers.length} interview answers?\n\nThe ${written} spread(s) you've already written will be KEPT (matched by title).`
      : `Re-plan the book from your ${answers.length} interview answers?\n\nThis replaces the current ${chapters().length} spreads. You haven't written any words yet, so nothing is lost.`;
    if (!confirm(msg)) return;
  }

  const setBtn = (t) => (btn.innerHTML = `<span class="spin"></span> ${t}`);
  const original = btn.textContent;
  btn.disabled = true;
  try {
    setBtn('Planning the spreads…');
    const plan = await api('/plan/spreads', {
      method: 'POST',
      body: {
        model: state.model, premise: m.premise, answers,
        spreads: band.spreads, wordsPerSpread: band.words, ageLabel: band.label,
      },
    });
    if (!plan.spreads?.length) {
      throw new Error('The model returned an empty page plan. Try a more capable model, or answer another interview question first.');
    }

    setBtn('Finding the characters…');
    const bibleGen = await api('/plan/bible', {
      method: 'POST',
      body: { model: state.model, premise: m.premise, genre: 'picture book', answers, synopsis: plan.synopsis },
    }).catch(() => ({}));

    // One act, because a picture book has no acts — but the act bar and the
    // map both expect at least one, so give them the whole book.
    const newActs = [{ id: 'act-1', title: 'The book', subtitle: `${plan.spreads.length} spreads`, color: ACT_COLORS[0] }];
    const raw = plan.spreads.map((s, i) => ({
      title: cleanTitle(s.title || `Spread ${i + 1}`),
      summary: s.art || '',
      beats: [], act: 1,
    }));
    const { chapters: newChs, preservedIds } = chaptersPreservingProse(newActs, raw);
    // Carry the art note and the actual page text across by position.
    newChs.forEach((c, i) => { if (plan.spreads[i]) c.art = plan.spreads[i].art || ''; });

    const mergedBible = {
      ...state.book.bible,
      characters: mergeByName(state.book.bible.characters, bibleGen.characters),
      locations: mergeByName(state.book.bible.locations, bibleGen.locations),
      themes: [...new Set([...(state.book.bible.themes || []), ...(bibleGen.themes || [])])],
      refrain: state.book.bible.refrain || plan.refrain || '',
      tone: state.book.bible.tone || bibleGen.tone || '',
    };

    await api(`/books/${m.id}/meta`, { method: 'PATCH', body: { synopsis: plan.synopsis || '', outlineBuiltAnswers: answers.length } });
    await api(`/books/${m.id}/outline`, { method: 'PUT', body: { acts: newActs, chapters: newChs } });
    await persistBible(state.book, proposal(state.book.bible, mergedBible).apply(), false);

    state.book = await api('/books/' + m.id);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);

    // The plan already contains the words for each spread, so write them in
    // rather than leaving fourteen blank pages the author has to fill twice.
    setBtn('Writing the pages…');
    const stored = chapters();
    for (let i = 0; i < stored.length; i++) {
      const words = plan.spreads[i]?.text?.trim();
      if (!words || preservedIds.has(stored[i].id) || wc(stored[i].content) > 0) continue;
      await api(`/books/${m.id}/chapters/${stored[i].id}`, { method: 'PUT', body: { content: words } });
    }

    state.book = await api('/books/' + m.id);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
    state.chapterId = chapters()[0]?.id || null;
    autoLayout(); saveOutlineDebounced();
    renderChapterRail(); renderQuote(); renderContext(); renderOutline();
    await loadLibrary();
    toast(`${rebuild ? 'Re-planned' : 'Planned'} ${plan.spreads.length} spreads${plan.refrain ? ` around “${plan.refrain}”` : ''}.`, 'ok');
  } catch (e) {
    showPlanError('outlineErr', e, again);
  } finally {
    btn.disabled = false; btn.textContent = original || 'Plan the spreads →';
  }
}

// The locked look. Style, palette and one fixed physical description per
// character — the whole defence against a protagonist who changes shape.
async function buildVisualBible() {
  const btn = $('visualBibleBtn');
  if (!ensureModel('outlineErr', buildVisualBible)) return;
  const m = state.book.meta;
  const original = btn.textContent;
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Art-directing…';
  // renderBible repaints every field from state, so anything typed but not yet
  // saved has to be folded into state first or it vanishes when this finishes.
  const brief = $('bi-visual').value.trim();
  state.book.bible = collectBible();
  try {
    const v = await api('/plan/visual', {
      method: 'POST',
      body: {
        model: state.model, premise: m.premise, answers: transcriptPairs(),
        characters: state.book.bible.characters || [],
        brief,
      },
    });
    // The model only fills the blanks — never overwrites the author.
    if (v.style && !brief) state.book.bible.visualStyle = v.style;
    if (v.palette?.length && !state.book.bible.palette.length) state.book.bible.palette = v.palette;
    const looks = new Map((v.characters || []).map((c) => [(c.name || '').trim().toLowerCase(), c.look]));
    state.book.bible.characters = (state.book.bible.characters || []).map((c) => ({
      ...c, look: c.look || looks.get((c.name || '').trim().toLowerCase()) || '',
    }));
    // Characters the art director invented but the story bible hadn't recorded.
    for (const [k, look] of looks) {
      if (!state.book.bible.characters.some((c) => (c.name || '').trim().toLowerCase() === k)) {
        const named = v.characters.find((c) => (c.name || '').trim().toLowerCase() === k);
        state.book.bible.characters.push({ name: named.name, role: 'supporting', description: '', look });
      }
    }
    renderBible();
    toast('The look is set. Save the bible to keep it.', 'ok');
  } catch (e) {
    toast(friendlyError(e).html.replace(/<[^>]+>/g, ''), 'err');
  } finally {
    btn.disabled = false; btn.textContent = original;
  }
}

// ---------- one spread's picture ----------
function renderIllustration() {
  const panel = $('illusPanel');
  if (!isPicture()) { panel.hidden = true; return; }
  panel.hidden = false;
  const ch = currentChapter();
  $('ill-art').value = ch?.art || '';
  $('ill-prompt').value = ch?.artPrompt || '';
  clearPlanError('illusErr');

  const on = !!state.settings?.image?.enabled;
  $('ill-draw-btn').disabled = !on;
  $('illusState').textContent = on ? '' : 'no image backend — Settings › Illustration';

  // Show the picture already placed on this spread, if there is one.
  const place = (state.book.art?.placements || []).find((p) => p.chapterId === ch?.id);
  const box = $('illusPreview');
  box.hidden = !place;
  if (place) {
    box.innerHTML = `<img src="/api/books/${esc(state.book.meta.id)}/assets/${esc(place.assetId)}/raw" alt="" />
      <button class="linkbtn" data-redraw>Draw it again</button>`;
  }
}

async function writeArtPrompt() {
  const ch = currentChapter();
  if (!ch) return;
  if (!ensureModel('illusErr', writeArtPrompt)) return;
  const btn = $('ill-prompt-btn');
  const original = btn.textContent;
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Writing the prompt…';
  clearPlanError('illusErr');
  try {
    const b = state.book.bible;
    const idx = chapters().findIndex((c) => c.id === ch.id);
    const out = await api('/illustrate/prompt', {
      method: 'POST',
      body: {
        model: state.model,
        text: $('editor').value.trim() || ch.content || '',
        art: $('ill-art').value.trim(),
        style: b.visualStyle || '',
        palette: (b.palette || []),
        looks: (b.characters || []).filter((c) => c.look).map((c) => ({ name: c.name, look: c.look })),
        previous: idx > 0 ? chapters()[idx - 1].artPrompt || '' : '',
      },
    });
    if (!out.prompt) throw new Error('The model returned an empty prompt.');
    $('ill-prompt').value = out.prompt;
    state.illNegative = out.negative || '';
    await saveSpreadArt();
  } catch (e) {
    showPlanError('illusErr', e, writeArtPrompt);
  } finally {
    btn.disabled = false; btn.textContent = original;
  }
}

// The art note and the prompt live on the chapter, so they survive a reload
// and feed the next spread's continuity.
async function saveSpreadArt() {
  const ch = currentChapter();
  if (!ch) return;
  ch.art = $('ill-art').value.trim();
  ch.artPrompt = $('ill-prompt').value.trim();
  await api(`/books/${state.book.meta.id}/outline`, {
    method: 'PUT', body: { acts: acts(), chapters: chapters().map(stripContent) },
  });
}

// While a picture is being drawn nothing comes back until it's finished, so
// poll the engine and report what it says it's doing. Without this a five-minute
// drawing is indistinguishable from a hang — which is exactly what it looked
// like the first time somebody ran it on a real machine.
function watchEngine(btn) {
  let stop = false;
  const tick = async () => {
    while (!stop) {
      try {
        const st = await api('/image/engine');
        const a = st.activity;
        if (!stop && a) {
          const pct = a.total ? Math.round((a.done / a.total) * 100) : 0;
          btn.innerHTML = a.phase === 'loading'
            ? `<span class="spin"></span> Loading the model… ${pct}%`
            : `<span class="spin"></span> Drawing… ${a.done}/${a.total} · ${esc(a.rate)}`;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1500));
    }
  };
  tick();
  return () => { stop = true; };
}

async function drawSpread() {
  const ch = currentChapter();
  const prompt = $('ill-prompt').value.trim();
  if (!ch) return;
  if (!prompt) return showPlanError('illusErr', new Error('Write the image prompt first.'), writeArtPrompt);

  const btn = $('ill-draw-btn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> Starting…';
  const unwatch = watchEngine(btn);
  clearPlanError('illusErr');
  // A picture on a machine without a graphics card can take an hour, and the
  // engine has no way to interrupt one — so stopping means stopping the engine.
  // That costs a model reload next time, which is a great deal better than
  // being stuck watching it.
  state.drawing = new AbortController();
  $('ill-cancel-btn').hidden = false;
  try {
    await saveSpreadArt();
    const { asset } = await api(`/books/${state.book.meta.id}/illustrate`, {
      method: 'POST',
      signal: state.drawing.signal,
      body: { prompt, negative: state.illNegative || '', name: ch.title },
    });

    // Place it across the top of the spread, replacing whatever was there —
    // one picture per spread is the form.
    const current = await api(`/books/${state.book.meta.id}/art`);
    const rest = (current.placements || []).filter((p) => p.chapterId !== ch.id);
    state.book.art = await api(`/books/${state.book.meta.id}/art`, {
      method: 'PUT',
      body: { placements: [...rest, { assetId: asset.id, chapterId: ch.id, para: 0, side: 'full', width: 100, shape: 'rect', gap: 0.8 }] },
    });
    state.book.assets = [...(state.book.assets || []), asset];
    syncPageView();
    renderIllustration();
    if (state.view === 'pages') renderPages({ rebuild: true });
    toast('Drawn and placed on the spread.', 'ok');
  } catch (e) {
    if (e.name !== 'AbortError') showPlanError('illusErr', e, drawSpread);
  } finally {
    unwatch();
    state.drawing = null;
    $('ill-cancel-btn').hidden = true;
    btn.disabled = false; btn.textContent = original;
  }
}

async function stopDrawing() {
  if (!state.drawing) return;
  const b = $('ill-cancel-btn');
  b.disabled = true; b.textContent = 'Stopping…';
  try {
    state.drawing.abort();
    await api('/image/engine/stop', { method: 'POST' });
    toast('Stopped. The next picture will load the model again.', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    b.disabled = false; b.textContent = 'Stop drawing';
  }
}

// ============================================================
//  WRITE
// ============================================================
let showSceneSize;
function renderWrite() {
  $('sceneOpen').textContent='Scenes';
  $('sceneOpen').classList.remove('over-range');
  $('lastUsage').textContent = '';
  if (!state.chapterId) state.chapterId = chapters()[0]?.id || null;
  const ch = currentChapter();
  renderChapterRail();
  $('ed-chapter-title').placeholder = unit('Chapter') + ' title';
  $('undoAiBtn').hidden = !(state.lastAiUndo && state.lastAiUndo.bookId === state.book?.meta.id && state.lastAiUndo.chapterId === ch?.id);
  if (state.book) {
    document.title = `Write · ${ch?.title || 'Untitled'} — ${state.book.meta.title || 'Untitled'} | Inkwell`;
  }
  if (!ch) {
    profiles.showBudget(); $('editor').value = ''; $('ed-chapter-title').value = ''; $('ed-chapter-summary').textContent = '';
    renderIllustration(); renderWriteBeats(); renderWriteBible(); return;
  }
  $('ed-chapter-title').value = ch.title || '';
  $('ed-chapter-summary').textContent = ch.summary || '';
  $('editor').value = ch.content || '';
  showSceneSize?.();
  renderIllustration();
  renderWriteBeats();
  renderWriteBible();
  updateWordcount(); updateSelInfo();
  profiles.showBudget();
}

function switchAiTab(tab) {
  state.aiTab = tab;
  els('#aiTabs button').forEach((b) => {
    const on = b.dataset.aitab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  els('.ai-tab-body').forEach((p) => (p.hidden = p.id !== 'aiTab-' + tab));
  if (tab === 'beats') renderWriteBeats();
  if (tab === 'bible') renderWriteBible();
}

function renderWriteBeats() {
  const ch = currentChapter();
  const list = $('ed-beat-list');
  const statusEl = $('ed-chapter-status');
  const sumEl = $('ed-chapter-summary-edit');
  if (!list || !statusEl || !sumEl) return;
  if (!ch) {
    statusEl.disabled = sumEl.disabled = $('genBeatsBtn').disabled = $('ed-add-beat-btn').disabled = true;
    list.innerHTML = '<div class="submeta">Add a chapter to manage beats.</div>';
    return;
  }
  statusEl.disabled = sumEl.disabled = $('genBeatsBtn').disabled = $('ed-add-beat-btn').disabled = false;
  statusEl.value = ch.status || 'planned';
  sumEl.value = ch.summary || '';
  const beats = ch.beats || [];
  list.replaceChildren();
  if (!beats.length) {
    const empty = document.createElement('div');
    empty.className = 'submeta';
    empty.textContent = 'No beats yet. Add one below or generate them from your Story Bible.';
    list.append(empty);
    return;
  }
  beats.forEach((beat, idx) => {
    const done = !!ch.beatDone?.[idx];
    const row = document.createElement('div');
    row.className = 'beat-item' + (done ? ' done' : '');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = done;
    chk.ariaLabel = 'Mark beat done';
    chk.onchange = () => {
      ch.beatDone ||= [];
      ch.beatDone[idx] = chk.checked;
      row.classList.toggle('done', chk.checked);
      saveOutlineDebounced();
    };
    const text = document.createElement('span');
    text.textContent = beat;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'iconbtn sm';
    rm.textContent = '✕';
    rm.title = 'Remove beat';
    rm.onclick = () => {
      ch.beats.splice(idx, 1);
      if (Array.isArray(ch.beatDone)) ch.beatDone.splice(idx, 1);
      renderWriteBeats();
      saveOutlineDebounced();
    };
    row.append(chk, text, rm);
    list.append(row);
  });
}

function toggleEntityPin(name) {
  const ch = currentChapter();
  if (!ch || !name) return;
  ch.pinnedEntities ||= [];
  const key = name.trim().toLowerCase();
  const idx = ch.pinnedEntities.findIndex((x) => x.trim().toLowerCase() === key);
  if (idx >= 0) ch.pinnedEntities.splice(idx, 1);
  else ch.pinnedEntities.push(name.trim());
  if (!ch.pinnedEntities.length) delete ch.pinnedEntities;
  renderWriteBible();
  saveOutlineDebounced();
}

function renderWriteBible() {
  const box = $('writeBibleList');
  const radarBox = $('activeSceneBox');
  if (!box || !state.book) return;
  const ch = currentChapter();
  const localText = ch ? ($('editor')?.value || ch.content || '').slice(-3000) : '';
  const radar = ch ? detectActiveEntities(state.book, ch, localText) : null;
  const activeNames = new Set([
    ...(radar?.activeCharacters || []).map((c) => (c.name || '').trim().toLowerCase()),
    ...(radar?.activeLocations || []).map((l) => (l.name || '').trim().toLowerCase()),
  ]);
  const pinnedNames = new Set((ch?.pinnedEntities || []).map((s) => s.trim().toLowerCase()));

  if (radarBox) {
    radarBox.replaceChildren();
    if (ch && radar && (radar.activeCharacters.length || radar.activeLocations.length || radar.memoryFacts)) {
      const label = document.createElement('span');
      label.className = 'side-label';
      label.textContent = 'Active in this chapter';
      radarBox.append(label);
      const chips = document.createElement('div');
      chips.className = 'pin-list';
      for (const c of radar.activeCharacters) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pin-chip' + (c.pinned ? ' pinned' : '');
        btn.title = c.pinned ? 'Unpin from AI context' : 'Pin into AI context';
        btn.textContent = (c.pinned ? '📌 ' : '') + c.name;
        btn.onclick = () => toggleEntityPin(c.name);
        chips.append(btn);
      }
      for (const l of radar.activeLocations) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pin-chip' + (l.pinned ? ' pinned' : '');
        btn.title = l.pinned ? 'Unpin from AI context' : 'Pin into AI context';
        btn.textContent = (l.pinned ? '📌 ' : '◎ ') + l.name;
        btn.onclick = () => toggleEntityPin(l.name);
        chips.append(btn);
      }
      if (chips.childNodes.length) radarBox.append(chips);
      if (radar.memoryFacts?.plot || radar.memoryFacts?.details) {
        const mem = document.createElement('div');
        mem.className = 'submeta';
        mem.textContent = [
          radar.memoryFacts.plot && `Plot: ${radar.memoryFacts.plot}`,
          radar.memoryFacts.details && `Props & details: ${radar.memoryFacts.details}`,
        ].filter(Boolean).join(' · ');
        radarBox.append(mem);
      }
    }
  }

  const q = ($('writeBibleSearch')?.value || '').trim().toLowerCase();
  const b = state.book.bible || {};
  const items = [];
  for (const c of b.characters || []) {
    const body = [c.role, c.description, c.arc, c.look].filter(Boolean).join(' · ');
    if (!q || (c.name || '').toLowerCase().includes(q) || body.toLowerCase().includes(q)) {
      items.push({ title: c.name || 'Unnamed character', meta: body || 'No details yet.', pinnable: !!c.name });
    }
  }
  for (const l of b.locations || []) {
    if (!q || (l.name || '').toLowerCase().includes(q) || (l.description || '').toLowerCase().includes(q)) {
      items.push({ title: l.name || 'Unnamed location', meta: l.description || 'No details yet.', pinnable: !!l.name });
    }
  }
  if (b.tone && (!q || 'tone'.includes(q) || b.tone.toLowerCase().includes(q))) {
    items.push({ title: 'Tone', meta: b.tone });
  }
  if (b.styleGuide && (!q || 'style'.includes(q) || b.styleGuide.toLowerCase().includes(q))) {
    items.push({ title: 'Style guide', meta: b.styleGuide });
  }
  if (b.runningSummary && (!q || 'summary story so far'.includes(q) || b.runningSummary.toLowerCase().includes(q))) {
    items.push({ title: 'Story so far', meta: b.runningSummary });
  }
  box.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'submeta';
    empty.textContent = 'No matching Story Bible entries.';
    box.append(empty);
    return;
  }
  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'wb-item';
    const head = document.createElement('div');
    head.className = 'wb-head';
    const titleEl = document.createElement('b');
    const isActive = activeNames.has(it.title.trim().toLowerCase());
    titleEl.textContent = it.title + (isActive ? ' · active' : '');
    head.append(titleEl);
    if (it.pinnable && ch) {
      const pinned = pinnedNames.has(it.title.trim().toLowerCase());
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'pin-chip' + (pinned ? ' pinned' : '');
      pinBtn.textContent = pinned ? '📌 Pinned' : '📌 Pin';
      pinBtn.onclick = () => toggleEntityPin(it.title);
      head.append(pinBtn);
    }
    const metaEl = document.createElement('span');
    metaEl.textContent = it.meta;
    card.append(head, metaEl);
    box.append(card);
  }
}

function toggleFocusMode(force) {
  const next = typeof force === 'boolean' ? force : !state.focusMode;
  if (next && state.view !== 'write') return;
  state.focusMode = next;
  document.querySelector('.shell').classList.toggle('focus-mode', next);
  panels.close();
  $('exitFocusBtn').hidden = !next;
  if (next) $('editor').focus();
}

function undoLastAi() {
  const u = state.lastAiUndo;
  if (!u || u.bookId !== state.book?.meta.id || u.chapterId !== state.chapterId) return;
  const ch = currentChapter();
  if (!ch) return;
  $('editor').value = u.previousContent;
  ch.content = u.previousContent;
  state.lastAiUndo = null;
  $('undoAiBtn').hidden = true;
  updateWordcount();
  saveChapterDebounced();
  if (u.findingRef && u.findingRef.bookId === state.book?.meta.id && u.findingRef.chapterId === state.chapterId) {
    review.setFindingResolved(u.findingRef.chapterId, u.findingRef.findingId, false).catch(() => {});
  }
  toast('Restored prose before the last AI change.', 'ok');
}

function updateWordcount() { $('wordcount').textContent = nf(wc($('editor').value)) + ' words'; }

// Capture edits while the editor still belongs to this chapter. Each chapter
// has its own timer so typing in the next one cannot cancel this save.
const lastChapterSource = new WeakMap();
const pendingEdits = new Map();
const bookWrites = new WeakMap();
function queueField(book, field, delay) {
  const key = book.meta.id + '/' + (field.id || field);
  clearTimeout(pendingEdits.get(key)?.timer);
  const change = { book, field };
  change.timer = setTimeout(() => commitField(key, change).catch(e => toast(e.message, 'err')), delay);
  pendingEdits.set(key, change);
}

function commitField(key, change) {
  clearTimeout(change.timer);
  const { book, field } = change;
  const previous = bookWrites.get(book) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const path = '/books/' + book.meta.id;
    if (field === 'notes') {
      await api(path + '/notes', { method: 'PUT', body: { notes: book.notes } });
      if (book === state.book) $('notesSaved').textContent = 'saved ✓';
    } else if (field === 'title') {
      await api(path + '/meta', { method: 'PATCH', body: { title: book.meta.title } });
      await loadLibrary();
    } else {
      await saveChapter(book, field);
    }
    if (pendingEdits.get(key) === change) pendingEdits.delete(key);
  });
  bookWrites.set(book, write);
  return write;
}

async function flushEdits() {
  const book = state.book;
  if (!book) return;
  for (const [key, change] of [...pendingEdits]) {
    if (pendingEdits.get(key) === change) await commitField(key, change);
  }
  if (state.view === 'review' && !review.busy()) await review.save(book);
  if (state.view === 'bible') await saveBible();
}

function saveChapterDebounced() {
  const book = state.book;
  const ch = currentChapter();
  if (!ch) return;
  ch.content = $('editor').value;
  ch.title = $('ed-chapter-title').value;
  $('saveState').textContent = 'saving…';

  queueField(book, ch, 900);
}

async function saveChapter(book, ch) {
  const { title, content } = ch;
  const expected = lastChapterSource.get(ch);
  try {
    await api('/books/' + book.meta.id + '/chapters/' + ch.id, {
      method: 'PUT', body: { content, expected },
    });
    lastChapterSource.set(ch,content);
    await api('/books/' + book.meta.id + '/outline', {
      method: 'PUT', body: { acts: book.outline.acts, chapters: book.outline.chapters.map(stripContent) },
    });
    if (book !== state.book) return;
    if (ch === currentChapter() && title === ch.title && content === ch.content) {
      $('saveState').textContent = 'saved ✓';
    }
    memorySync.schedule();
    renderChapterRail();
    if (state.view === 'pages') renderPages();
  } catch {
    if (book === state.book && ch === currentChapter()) $('saveState').textContent = 'save failed';
    throw new Error('Could not save ' + title + '. Check your connection and retry.');
  }
}

async function addChapter() {
  const list = chapters().map(stripContent);
  list.push({ title: `${unit('Chapter')} ${list.length + 1}`, summary: '', beats: [], actId: acts()[0]?.id, x: null, y: null });
  await api(`/books/${state.book.meta.id}/outline`, { method: 'PUT', body: { acts: acts(), chapters: list } });
  state.book = await api('/books/' + state.book.meta.id);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
  state.chapterId = chapters().at(-1).id;
  autoLayout(); saveOutlineDebounced();
  renderChapterRail();
  state.view === 'outline' ? renderOutline() : renderWrite();
}

// ============================================================
//  RUNNING MEMORY
// ============================================================
// The whole-book layer of the context engine is a running "story so far".
// Nothing keeps it current unless we fold finished chapters into it, so when
// you leave a chapter you've meaningfully added to, that chapter gets summarised
// and merged. One model call, in the background, never blocking the editor.
const FOLD_MIN_WORDS = 120;      // too short to be worth summarising
const FOLD_GROWTH = 200;         // new words needed before we re-fold a chapter

const foldable = (ch) => {
  const w = wc(ch?.content);
  return w >= FOLD_MIN_WORDS && w - (ch.summarizedWords || 0) >= FOLD_GROWTH;
};

function setMemoryStatus(text) {
  const el = $('memWhen');
  if (el) el.textContent = text;
}

// How much of the written book the running summary actually covers.
function memoryCoverage() {
  const written = chapters().filter((c) => wc(c.content) >= FOLD_MIN_WORDS);
  const folded = written.filter((c) => (c.summarizedWords || 0) >= wc(c.content) - FOLD_GROWTH);
  return { written: written.length, folded: folded.length };
}

let folding = false;

async function foldChapter(ch, { force = false } = {}) {
  if (!ch || !state.book || folding) return false;
  if (!force && !foldable(ch)) return false;
  if (wc(ch.content) < FOLD_MIN_WORDS) return false;
  if (!modelInstalled(budget(state.settings, 'review', state.model).model)) return false;

  folding = true;
  setMemoryStatus('folding in ' + (ch.title || 'chapter') + '…');
  try {
    const book = state.book;
    const original = ch.content;
    const data = await api('/summary', {
      method: 'POST',
      body: {
        model: state.model,
        previousSummary: state.book.bible.runningSummary || '',
        newChapterTitle: ch.title,
        newChapterText: ch.content,
      },
    });
    if (state.book !== book || original !== ch.content) return false;
    if (!data.summary) throw new Error('empty summary');

    // Re-read the bible first: the author may have edited it while this ran.
    if (state.view === 'bible') return false;
    await persistBible(book, { ...book.bible, runningSummary: data.summary }, false);
    if (state.book !== book) return false;

    ch.summarizedWords = wc(ch.content);
    await api(`/books/${state.book.meta.id}/outline`, {
      method: 'PUT',
      body: { acts: acts(), chapters: chapters().map(stripContent) },
    });

    if (state.view === 'bible') $('bi-summary').value = state.book.bible.runningSummary;
    renderMemory();
    return true;
  } catch (e) {
    console.warn('Could not fold chapter into memory:', e.message);
    renderMemory();
    return false;
  } finally {
    folding = false;
  }
}

// Called when you move away from a chapter you were writing in.
function foldOnLeave(chapterId) {
  if (!state.settings?.context?.autoSummary) return;
  const ch = chapters().find((c) => c.id === chapterId);
  if (foldable(ch)) foldChapter(ch);
}

// Catch-up pass for a book written before any of this existed, or after
// auto-fold was switched off.
async function foldEverything() {
  const btn = $('foldMemoryBtn');
  const pending = chapters().filter((c) => wc(c.content) >= FOLD_MIN_WORDS && (c.summarizedWords || 0) < wc(c.content));
  if (!pending.length) return toast('Memory is already up to date.', 'ok');
  if (!ensureModel('outlineErr', foldEverything, 'review')) return toast('Pick an installed model first.', 'err');

  btn.disabled = true;
  let done = 0;
  for (const ch of pending) {
    btn.innerHTML = `<span class="spin"></span> Folding in ${done + 1} of ${pending.length}…`;
    if (await foldChapter(ch, { force: true })) done++;
  }
  btn.disabled = false;
  btn.textContent = `↻ Fold in written ${unit('chapters', true)}`;
  $('bi-summary').value = state.book.bible.runningSummary || '';
  toast(done ? `Folded ${done} ${done === 1 ? unit('chapter') : unit('chapters', true)} into memory.` : 'Nothing could be folded in.', done ? 'ok' : 'err');
}

// ---------- AI actions ----------
let currentAbort = null;

async function runAI(action) {
  const ch = currentChapter();
  if (!ch) return toast(`Add a ${unit('chapter')} first.`, 'err');
  profiles.showBudget();
  const editor = $('editor');
  const source = editor.value;
  const bookId = state.book.meta.id;
  const chapterId = ch.id;
  const instruction = $('ai-instruction').value.trim();

  let selection = '', priorText = editor.value, followingText = '';
  let notes = '', previousAttempt = null, selStart = null, selEnd = null, caret = null, findingRef = null;

  if (action === 'revise') {
    const rv = state.revision;
    if (!rv?.original) return toast('Select a passage first.', 'err');
    if (rv.chapterId !== ch.id || rv.bookId !== bookId || rv.source !== source) {
      closeComposer();
      return toast('Select the updated passage and reopen the notes.', 'err');
    }
    selection = rv.original; selStart = rv.selStart; selEnd = rv.selEnd;
    notes = rv.notes; previousAttempt = rv.previousAttempt; findingRef = rv.findingRef || null;
    priorText = editor.value.slice(0, rv.selStart);
    followingText = editor.value.slice(rv.selEnd);
  } else if (action === 'rewrite' || action === 'expand') {
    selStart = editor.selectionStart; selEnd = editor.selectionEnd;
    selection = editor.value.slice(selStart, selEnd);
    if (!selection) return toast('Select some text first.', 'err');
    priorText = editor.value.slice(0, selStart);
    followingText = editor.value.slice(selEnd);
  } else if (action === 'describe') {
    caret = editor.selectionStart;
    priorText = editor.value.slice(0, caret);
  }

  state.lastSuggestion = null;
  openSuggestion();
  $('sug-body').textContent = '';
  $('sug-label').innerHTML = '<span class="spin"></span> ' + labelFor(action);

  currentAbort = new AbortController();
  let acc = '';
  try {
    const radar = detectActiveEntities(state.book, ch, selection || editor.value.slice(Math.max(0, editor.value.length - 3000)));
    const r = await fetch('/api/write', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: currentAbort.signal,
      body: JSON.stringify({
        model: state.model, meta: state.book.meta, bible: state.book.bible, bookId,
        chapter: { title: ch.title, summary: ch.summary, beats: ch.beats, beatDone: ch.beatDone, art:ch.art },
        priorText, followingText, selection, instruction, action, notes, previousAttempt,
        memoryDigest: radar.memoryDigest,
        pinnedEntities: ch.pinnedEntities || [],
        chapterId: ch.id,
        outlineChapters: chapters().map((c,i) => {
          const at = chapters().indexOf(ch);
          const content = i === at-1 ? c.content?.slice(-15000) : i === at+1 ? c.content?.slice(0,15000) : undefined;
          return { id:c.id, title:c.title, summary:c.summary, content };
        }),
      }),
    });
    if (!r.ok) throw new Error(await r.text());
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const packet = JSON.parse(line);
        if (packet.error) throw new Error(packet.error);
        if (packet.phase && !acc) $('sug-label').textContent = 'Thinking…';
        acc += packet.message?.content || '';
        if (packet.metrics) {
          const m = packet.metrics;
          const rate = m.rate ? ' · ' + m.rate.toFixed(1) + ' tokens/s' : '';
          $('lastUsage').textContent = m.model + ' · ' + (m.input ?? '?') + ' in · ' +
            (m.generated ?? '?') + ' generated' + rate + (m.reason === 'length' ? ' · limit reached' : '');
        }
      }
      renderSuggestion(action, acc, selection);
      $('sug-body').scrollTop = $('sug-body').scrollHeight;
    }
    if (!acc.trim()) throw new Error('No final text. Allow more response tokens or reduce thinking.');
    let finalText = acc.trim();
    if (action === 'rewrite' || action === 'expand' || action === 'revise') {
      finalText = spliceClean(finalText, priorText, followingText);
    }
    renderSuggestion(action, finalText, selection);
    $('sug-body').scrollTop = 0; // streaming scrolled to the bottom; show the start
    $('sug-label').textContent = labelFor(action);
    state.lastSuggestion = { source, bookId, chapterId, action, text: finalText, selection, selStart, selEnd, caret, findingRef };
    $('sug-again').hidden = action !== 'revise';
  } catch (e) {
    if (e.name === 'AbortError') return;
    toast('Generation failed: ' + e.message, 'err');
    closeSuggestion();
  } finally { currentAbort = null; }
}

const labelFor = (a) => ({ continue: 'Continuation', rewrite: 'Rewrite', expand: 'Expansion', describe: 'Description', revise: 'Revision (your notes applied)' }[a] || 'Suggestion');

function openSuggestion() { $('sug-retry').hidden = false; $('suggestion').hidden = false; $('sug-again').hidden = true; }
function closeSuggestion() { $('suggestion').hidden = true; state.lastSuggestion = null; }

function renderSuggestion(action, text, selection) {
  const body = $('sug-body');
  if ((action === 'rewrite' || action === 'revise') && selection) body.innerHTML = wordDiff(selection, text);
  else body.textContent = text;
}

async function acceptSuggestion() {
  const s = state.lastSuggestion;
  if (!s?.text) return;
  const editor = $('editor'), v = editor.value;
  if (s.chapterId !== state.chapterId || s.bookId !== state.book.meta.id || s.source !== editor.value) {
    closeSuggestion();
    return toast('The original passage changed. Make a new suggestion before accepting.', 'err');
  }
  const undo = { bookId: s.bookId, chapterId: s.chapterId, previousContent: v, findingRef: s.findingRef || null };
  if (s.anchor) {
    const ch = currentChapter();
    const content = v.slice(0,s.selStart) + s.text + v.slice(s.selEnd);
    if (ch.content!==v || v.slice(s.selStart,s.selEnd)!==s.selection) return toast('Save your changes and reopen Scenes.', 'err');
    $('sug-accept').disabled = editor.readOnly = true;
    try {
      await api('/books/'+s.bookId+'/chapters/'+ch.id,{method:'PUT',body:{content,expected:v,anchor:s.anchor}});
      lastChapterSource.set(ch,content);
      ch.content = content;
      if (ch!==currentChapter()) return;
      editor.value = content;
      state.lastAiUndo = undo;
      $('undoAiBtn').hidden = false;
      closeSuggestion();
      state.revision = null;
      updateWordcount();
      renderChapterRail();
      memorySync.schedule();
      showSceneSize?.();
      toast('Scene revision saved.', 'ok');
    } catch (error) { toast(error.message,'err'); }
    finally { $('sug-accept').disabled = editor.readOnly = false; }
    return;
  }
  state.lastAiUndo = undo;
  if (s.action === 'continue' || s.action === 'describe') {
    const at = s.action === 'describe' && s.caret != null ? s.caret : v.length;
    const before = v.slice(0, at);
    const sep = before && !before.endsWith('\n') ? '\n\n' : '';
    editor.value = before + sep + s.text + v.slice(at);
  } else {
    const { selStart, selEnd, selection } = s;
    if (selStart == null || selEnd == null || v.slice(selStart, selEnd) !== selection) {
      return toast('Select this passage again to refresh the suggestion.', 'err');
    }
    editor.value = v.slice(0, selStart) + s.text + v.slice(selEnd);
  }
  $('undoAiBtn').hidden = false;
  updateWordcount(); saveChapterDebounced(); closeSuggestion();
  state.revision = null;
  if (s.findingRef && s.findingRef.bookId === state.book.meta.id && s.findingRef.chapterId === state.chapterId) {
    review.setFindingResolved(s.findingRef.chapterId, s.findingRef.findingId, true).catch(() => {});
    toast('Added to your draft and resolved the editorial note.', 'ok');
  } else {
    toast('Added to your draft.', 'ok');
  }
}

// ---------- splice cleanup ----------
function longestCommonSubstring(a, b) {
  if (!a || !b) return '';
  let best = 0, bestEnd = 0, prev = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) { best = cur[j]; bestEnd = i; } }
    }
    prev = cur;
  }
  return a.slice(bestEnd - best, bestEnd);
}
const bare = (s) => s.toLowerCase().replace(/[^\w\s]/g, '').trim();

function stripLeadingEcho(text, before) {
  if (!before?.trim()) return text;
  const b = before.trim().split(/\s+/), t = text.trim().split(/\s+/);
  for (let k = Math.min(12, b.length, t.length - 1); k >= 1; k--) {
    if (bare(b.slice(-k).join(' ')) && bare(b.slice(-k).join(' ')) === bare(t.slice(0, k).join(' '))) return t.slice(k).join(' ');
  }
  return text;
}
function stripTrailingEcho(text, after) {
  if (!after?.trim()) return text;
  const overlap = longestCommonSubstring(text.slice(-400).toLowerCase(), after.slice(0, 400).toLowerCase()).trim();
  if (overlap.length >= 20) {
    const idx = text.toLowerCase().lastIndexOf(overlap.slice(0, 30));
    if (idx > 0) return text.slice(0, idx);
  }
  return text;
}
const DANGLING = new Set(['a','an','the','and','but','or','nor','so','yet','as','like','of','with','without','in','on','at','to','into','onto','from','by','for','than','that','which','while','when','where','whose','her','his','their','its','my','our','your','this','these','those','is','was','were','had','has','have','been','be']);
function trimDangling(t) {
  let out = t.trim().replace(/[\s,;:—–-]+$/, '');
  for (let i = 0; i < 6; i++) {
    const m = out.match(/\s+([A-Za-z']+)$/);
    if (!m || !DANGLING.has(m[1].toLowerCase())) break;
    out = out.slice(0, m.index).replace(/[\s,;:—–-]+$/, '');
  }
  return out;
}
function fixSeam(text, after) {
  let t = trimDangling(text);
  if (/^\s*[,;:]/.test(after) || /^\s*[a-z]/.test(after)) t = t.replace(/[.!?]+$/, '');
  return trimDangling(t);
}
const spliceClean = (text, before, after) => fixSeam(stripTrailingEcho(stripLeadingEcho(text.trim(), before), after), after);

// ---------- notes composer ----------
const NOTE_CHIPS = ['Tighten — cut 30%','Raise the tension','More dialogue','Deepen the POV','Show, don\'t tell','Slow it down','Darker tone','Simpler prose','Add sensory detail','Cut the exposition'];

function updateSelInfo() {
  const e = $('editor');
  const n = wc(e.value.slice(e.selectionStart, e.selectionEnd));
  const i = $('selInfo');
  if (n > 0) { i.textContent = `${n} word${n === 1 ? '' : 's'} selected`; i.classList.add('has'); }
  else { i.textContent = 'Select a passage to revise it'; i.classList.remove('has'); }
}

function openComposer(mode = 'new') {
  const e = $('editor');
  if (mode === 'new') {
    const start = e.selectionStart, end = e.selectionEnd;
    const original = e.value.slice(start, end);
    if (!original.trim()) return toast('Select the passage you want to revise first.', 'err');
    state.revision = { bookId: state.book.meta.id, chapterId: state.chapterId, source: e.value, selStart: start, selEnd: end, original, notes: '', previousAttempt: null };
    $('nc-title').textContent = 'Your notes on this passage';
    $('nc-excerpt').textContent = original;
    $('nc-run').textContent = 'Revise this passage →';
  } else {
    const s = state.lastSuggestion;
    if (!s || !state.revision) return;
    state.revision.previousAttempt = s.text;
    $('nc-title').textContent = 'What still needs work?';
    $('nc-excerpt').textContent = s.text;
    $('nc-run').textContent = 'Revise again →';
    closeSuggestion();
  }
  $('nc-notes').value = '';
  $('nc-chips').innerHTML = NOTE_CHIPS.map((c) => `<button class="chip" data-chip="${esc(c)}">${esc(c)}</button>`).join('');
  $('notesComposer').hidden = false;
  $('nc-notes').focus();
}
const closeComposer = () => ($('notesComposer').hidden = true);
function runRevise() {
  const notes = $('nc-notes').value.trim();
  if (!notes) return toast('Add a note describing what should change.', 'err');
  state.revision.notes = notes;
  closeComposer();
  runAI('revise');
}

// ============================================================
//  BIBLE / CARDS / EXPORT
// ============================================================
async function runCritique() {
  const e = $('editor');
  const start = e.selectionStart;
  const end = e.selectionEnd;
  const selection = e.value.slice(start, end);
  if (!selection.trim()) return toast('Select a passage to critique first.', 'err');
  const ch = currentChapter();
  if (!ch) return;
  const btn = $('critiqueBtn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> Critiquing…';
  try {
    const data = await api('/write/critique', {
      method: 'POST',
      body: {
        model: state.model,
        meta: state.book.meta,
        bible: state.book.bible,
        chapter: { title: ch.title, summary: ch.summary },
        priorText: e.value.slice(0, start),
        followingText: e.value.slice(end),
        selection,
      },
    });
    const box = $('critiqueBody');
    box.replaceChildren();
    const strength = document.createElement('p');
    strength.className = 'critique-strength';
    strength.textContent = '✓ ' + data.strengths;
    box.append(strength);

    for (const note of data.notes) {
      const card = document.createElement('div');
      card.className = 'critique-card';
      const cat = document.createElement('small');
      cat.textContent = note.category;
      const issue = document.createElement('p');
      issue.textContent = note.issue;
      const send = document.createElement('button');
      send.type = 'button';
      send.className = 'btn ghost sm';
      send.textContent = 'Send to revise notes →';
      send.onclick = () => {
        e.focus();
        e.setSelectionRange(start, end);
        openComposer('new');
        $('nc-notes').value = note.directive;
      };
      card.append(cat, issue, send);
      box.append(card);
    }
    if (data.notes.length > 1) {
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'btn notes sm block';
      allBtn.textContent = 'Send all critique notes to revise →';
      allBtn.onclick = () => {
        e.focus();
        e.setSelectionRange(start, end);
        openComposer('new');
        $('nc-notes').value = data.notes.map((n) => `• ${n.directive}`).join('\n');
      };
      box.append(allBtn);
    }
    $('critiqueBox').hidden = false;
  } catch (err) {
    toast(friendlyError(err).html.replace(/<[^>]+>/g, ''), 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function generateChapterBeats() {
  const ch = currentChapter();
  if (!ch || !state.book) return;
  if (!ensureModel('outlineErr', generateChapterBeats, 'plan')) return;
  const btn = $('genBeatsBtn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> Planning…';
  try {
    const chs = chapters();
    const idx = chs.findIndex((c) => c.id === ch.id);
    const prevSummary = idx > 0 ? chs[idx - 1].summary || '' : '';
    const nextTitle = idx >= 0 && idx < chs.length - 1 ? chs[idx + 1].title : '';
    const data = await api('/plan/chapter-beats', {
      method: 'POST',
      body: {
        model: state.model,
        meta: state.book.meta,
        bible: state.book.bible,
        chapter: { title: ch.title, summary: ch.summary, content: ch.content },
        previousSummary: prevSummary,
        nextTitle,
      },
    });
    if (!ch.summary?.trim()) ch.summary = data.summary;
    ch.beats = data.beats;
    ch.beatDone = data.beats.map(() => false);
    $('ed-chapter-summary').textContent = ch.summary || '';
    renderWriteBeats();
    saveOutlineDebounced();
    toast('Chapter beats generated.', 'ok');
  } catch (err) {
    toast(friendlyError(err).html.replace(/<[^>]+>/g, ''), 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function suggestNextDirections() {
  const ch = currentChapter();
  if (!ch) return toast(`Add a ${unit('chapter')} first.`, 'err');
  if (!state.model) return toast('Pick a model in the top bar first.', 'err');
  const btn = $('suggestDirsBtn');
  const box = $('directionsBox');
  const body = $('directionsBody');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> Thinking…';
  try {
    const priorText = $('editor').value;
    const radar = detectActiveEntities(state.book, ch, priorText.slice(-3000));
    const res = await api('/write/directions', {
      method: 'POST',
      body: {
        model: state.model,
        meta: state.book.meta,
        bible: state.book.bible,
        chapter: { title: ch.title, summary: ch.summary, beats: ch.beats, beatDone: ch.beatDone },
        priorText,
        memoryDigest: radar.memoryDigest,
      },
    });
    body.replaceChildren();
    for (const d of res.directions || []) {
      const card = document.createElement('div');
      card.className = 'critique-card';
      const label = document.createElement('small');
      label.textContent = d.label;
      const angle = document.createElement('p');
      angle.textContent = d.angle ? `${d.angle} — ${d.direction}` : d.direction;
      const actions = document.createElement('div');
      actions.className = 'dir-card-actions';
      const draftBtn = document.createElement('button');
      draftBtn.type = 'button';
      draftBtn.className = 'btn gold-ghost sm';
      draftBtn.textContent = 'Draft this →';
      draftBtn.onclick = () => {
        $('ai-instruction').value = d.direction;
        box.hidden = true;
        runAI('continue');
      };
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn ghost sm';
      useBtn.textContent = 'Use as note';
      useBtn.onclick = () => {
        $('ai-instruction').value = d.direction;
        $('ai-instruction').focus();
      };
      actions.append(draftBtn, useBtn);
      card.append(label, angle, actions);
      body.append(card);
    }
    box.hidden = false;
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '✦ Suggest 3 next directions';
  }
}

let orgPendingSplit = null;

function switchOrgTab(tab) {
  els('#orgTabs button').forEach((b) => {
    const on = b.dataset.orgtab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('orgPane-split').hidden = tab !== 'split';
  $('orgPane-merge').hidden = tab !== 'merge';
  $('orgSplitApply').hidden = tab !== 'split';
  $('orgMergeApply').hidden = tab !== 'merge';
}

function renderOrgSplitPreview() {
  const box = $('orgSplitPreview');
  box.replaceChildren();
  const applyBtn = $('orgSplitApply');
  if (!orgPendingSplit?.parts?.length) {
    applyBtn.disabled = true;
    return;
  }
  if (orgPendingSplit.rationale) {
    const note = document.createElement('p');
    note.className = 'plan-strategy';
    note.textContent = orgPendingSplit.rationale;
    box.append(note);
  }
  orgPendingSplit.parts.forEach((part, idx) => {
    const card = document.createElement('div');
    card.className = 'org-part-card';
    const meta = document.createElement('div');
    meta.className = 'wb-head';
    const b = document.createElement('b');
    b.textContent = `Part ${idx + 1} · ${nf(wc(part.content))} words`;
    meta.append(b);
    const titleLabel = document.createElement('label');
    titleLabel.textContent = 'Title';
    const titleInput = document.createElement('input');
    titleInput.value = part.title;
    titleInput.oninput = () => { part.title = titleInput.value; };
    titleLabel.append(titleInput);

    const sumLabel = document.createElement('label');
    sumLabel.textContent = 'Summary';
    const sumArea = document.createElement('textarea');
    sumArea.rows = 2;
    sumArea.value = part.summary || '';
    sumArea.oninput = () => { part.summary = sumArea.value; };
    sumLabel.append(sumArea);

    const beatsLabel = document.createElement('label');
    beatsLabel.textContent = 'Beats (one per line)';
    const beatsArea = document.createElement('textarea');
    beatsArea.rows = 2;
    beatsArea.value = (part.beats || []).join('\n');
    beatsArea.oninput = () => { part.beats = beatsArea.value.split('\n').map((s) => s.trim()).filter(Boolean); };
    beatsLabel.append(beatsArea);

    const snippet = part.content.trim().split(/\s+/).slice(0, 32).join(' ');
    const prev = document.createElement('p');
    prev.className = 'org-part-preview';
    prev.textContent = snippet ? snippet + (wc(part.content) > 32 ? '…' : '') : '(empty)';

    card.append(meta, titleLabel, sumLabel, beatsLabel, prev);
    box.append(card);
  });
  applyBtn.disabled = false;
}

function splitAtSceneBreaks(text) {
  const source = String(text || '');
  const cuts = [0];
  let pos = 0;
  let blankRun = 0;
  let gapStart = -1;
  for (const m of source.matchAll(/[^\n]*(?:\n|$)/g)) {
    const line = m[0];
    if (!line) break;
    const stripped = line.replace(/\n$/, '');
    if (!stripped.trim()) {
      if (blankRun === 0) gapStart = pos;
      blankRun++;
    } else {
      if (isSceneBreakLine(stripped) && pos > cuts.at(-1)) {
        cuts.push(pos);
      } else if (blankRun >= 2 && gapStart > cuts.at(-1)) {
        cuts.push(gapStart);
      }
      blankRun = 0;
      gapStart = -1;
    }
    pos += line.length;
  }
  const parts = [];
  for (let i = 0; i < cuts.length; i++) {
    const start = cuts[i];
    const end = i + 1 < cuts.length ? cuts[i + 1] : source.length;
    const chunk = source.slice(start, end);
    if (chunk.trim()) parts.push(chunk);
    else if (parts.length) parts[parts.length - 1] += chunk;
  }
  return parts;
}

function openOrganizeModal(tab = 'split', preselectChId = '') {
  if (!state.book || !chapters().length) return toast(`Add a ${unit('chapter')} first.`, 'err');
  orgPendingSplit = null;
  const pick = $('orgSplitChapter');
  pick.replaceChildren();
  chapters().forEach((c, i) => pick.add(new Option(`${i + 1}. ${c.title || 'Untitled'} (${nf(wc(c.content))} words)`, c.id)));
  if (preselectChId && chapters().some((c) => c.id === preselectChId)) pick.value = preselectChId;
  else if (state.chapterId && chapters().some((c) => c.id === state.chapterId)) pick.value = state.chapterId;
  $('orgSplitStatus').textContent = '';
  $('orgMergeStatus').textContent = '';
  renderOrgSplitPreview();

  const mergeList = $('orgMergeList');
  mergeList.replaceChildren();
  chapters().forEach((c, i) => {
    const row = document.createElement('label');
    row.className = 'org-merge-row';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.value = c.id;
    chk.dataset.words = String(wc(c.content));
    const title = document.createElement('span');
    title.textContent = `${i + 1}. ${c.title || 'Untitled'}`;
    const meta = document.createElement('span');
    meta.className = 'org-merge-meta';
    meta.textContent = `${nf(wc(c.content))} words`;
    row.append(chk, title, meta);
    mergeList.append(row);
  });

  switchOrgTab(tab);
  const dlg = $('organizeModal');
  if (!dlg.open) dlg.showModal();
}

function wireOrganizeModal() {
  const close = () => $('organizeModal').close();
  $('organizeClose').onclick = $('organizeCancel').onclick = close;
  els('#orgTabs button').forEach((b) => (b.onclick = () => switchOrgTab(b.dataset.orgtab)));
  $('orgSplitChapter').onchange = () => {
    orgPendingSplit = null;
    $('orgSplitStatus').textContent = '';
    renderOrgSplitPreview();
  };

  $('orgSplitSceneBtn').onclick = () => {
    const ch = chapters().find((c) => c.id === $('orgSplitChapter').value);
    if (!ch) return;
    const rawParts = splitAtSceneBreaks(ch.content || '');
    if (rawParts.length < 2) {
      $('orgSplitStatus').textContent = 'No explicit scene breaks (* * *, ---, or blank gaps) found. Try "✦ Propose AI split points" instead.';
      return;
    }
    orgPendingSplit = {
      chapterId: ch.id,
      rationale: `Detected ${rawParts.length} parts at explicit scene breaks.`,
      parts: rawParts.map((content, idx) => ({
        title: `${ch.title || 'Chapter'} — Part ${idx + 1}`,
        summary: idx === 0 ? (ch.summary || '') : '',
        beats: [],
        content,
      })),
    };
    $('orgSplitStatus').textContent = `Ready to split into ${rawParts.length} lossless chapters. Edit titles before applying.`;
    renderOrgSplitPreview();
  };

  $('orgSplitAiBtn').onclick = async () => {
    const ch = chapters().find((c) => c.id === $('orgSplitChapter').value);
    if (!ch) return;
    if (!state.model) return toast('Pick a model in the top bar first.', 'err');
    const blocks = splitIntoSceneBlocks(ch.content || '');
    if (blocks.length < 2) {
      $('orgSplitStatus').textContent = 'This chapter is too short to split into multiple blocks.';
      return;
    }
    const btn = $('orgSplitAiBtn');
    btn.disabled = true;
    $('orgSplitStatus').textContent = 'Analyzing chapter structure…';
    try {
      const targetParts = +$('orgSplitCount').value || undefined;
      const res = await api('/plan/split-chapter', {
        method: 'POST',
        body: {
          model: state.model,
          meta: state.book.meta,
          chapter: { title: ch.title, summary: ch.summary },
          blocks: blocks.map(({ words, preview, hasSceneBreak }) => ({ words, preview, hasSceneBreak })),
          targetParts,
        },
      });
      const source = ch.content || '';
      const parts = res.parts.map((p, idx) => {
        const start = blocks[p.startBlock - 1].start;
        const end = idx + 1 < res.parts.length ? blocks[res.parts[idx + 1].startBlock - 1].start : source.length;
        return { title: cleanTitle(p.title), summary: p.summary || '', beats: p.beats || [], content: source.slice(start, end) };
      });
      if (parts.map((p) => p.content).join('') !== source) {
        throw new Error('Split boundary check failed; original chapter left untouched.');
      }
      orgPendingSplit = { chapterId: ch.id, rationale: res.rationale, parts };
      $('orgSplitStatus').textContent = `Proposed ${parts.length} lossless chapters. Review titles and summaries before applying.`;
      renderOrgSplitPreview();
    } catch (e) {
      $('orgSplitStatus').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  };

  $('orgSplitApply').onclick = async () => {
    if (!orgPendingSplit || orgPendingSplit.parts.length < 2) return;
    const book = state.book;
    const bookId = book.meta.id;
    const idx = chapters().findIndex((c) => c.id === orgPendingSplit.chapterId);
    if (idx < 0) return toast('Original chapter no longer exists.', 'err');
    const orig = chapters()[idx];
    const parts = orgPendingSplit.parts;
    if (!confirm(`Split "${orig.title}" into ${parts.length} chapters?`)) return;

    const btn = $('orgSplitApply');
    btn.disabled = true;
    try {
      await flushEdits();
      const baseList = chapters().map(stripContent);
      const inserted = parts.map((p, pIdx) => ({
        ...(pIdx === 0 ? { id: orig.id } : {}),
        title: (p.title || '').trim() || `${orig.title} — Part ${pIdx + 1}`,
        summary: p.summary || '',
        beats: p.beats || [],
        beatDone: [],
        actId: orig.actId,
        status: orig.status || 'draft',
        x: null,
        y: null,
      }));
      baseList.splice(idx, 1, ...inserted);
      const savedOutline = await api(`/books/${bookId}/outline`, {
        method: 'PUT',
        body: { acts: acts(), chapters: baseList },
      });
      // Write new chapter files first so part 0 is never truncated before parts 1..k-1 are saved.
      for (let pIdx = 1; pIdx < parts.length; pIdx++) {
        const newCh = savedOutline.chapters[idx + pIdx];
        await api(`/books/${bookId}/chapters/${newCh.id}`, {
          method: 'PUT',
          body: { content: parts[pIdx].content },
        });
      }
      await api(`/books/${bookId}/chapters/${orig.id}`, {
        method: 'PUT',
        body: { content: parts[0].content, expected:orgPendingSplit.source ?? orig.content },
      });
      state.book = await api('/books/' + bookId);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
      state.chapterId = orig.id;
      autoLayout();
      saveOutlineDebounced();
      close();
      renderChapterRail();
      state.view === 'outline' ? renderOutline() : renderWrite();
      toast(`Split into ${parts.length} chapters.`, 'ok');
    } catch (e) {
      $('orgSplitStatus').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  };

  $('orgSelectShortBtn').onclick = () => {
    const checks = [...$('orgMergeList').querySelectorAll('input[type="checkbox"]')];
    checks.forEach((c) => (c.checked = false));
    let best = [];
    let run = [];
    for (const c of checks) {
      if (Number(c.dataset.words) < 800) {
        run.push(c);
        if (run.length > best.length) best = [...run];
      } else {
        run = [];
      }
    }
    if (best.length >= 2) {
      best.forEach((c) => (c.checked = true));
      $('orgMergeStatus').textContent = `Selected ${best.length} consecutive short chapters (< 800 words).`;
    } else {
      $('orgMergeStatus').textContent = 'No two consecutive chapters under 800 words found.';
    }
  };

  $('orgMergeApply').onclick = async () => {
    const pickedIds = [...$('orgMergeList').querySelectorAll('input[type="checkbox"]:checked')].map((c) => c.value);
    if (pickedIds.length < 2) {
      $('orgMergeStatus').textContent = 'Select at least two chapters to merge.';
      return;
    }
    const pickedSet = new Set(pickedIds);
    const ordered = chapters().filter((c) => pickedSet.has(c.id));
    const target = ordered[0];
    const sep = $('orgMergeDivider').checked ? '\n\n* * *\n\n' : '\n\n';
    const mergedContent = ordered.map((c) => c.content || '').join(sep);
    if (!confirm(`Merge ${ordered.length} chapters into "${target.title}"?`)) return;

    const btn = $('orgMergeApply');
    btn.disabled = true;
    $('orgMergeStatus').textContent = 'Merging chapters…';
    try {
      await flushEdits();
      let summary = ordered.map((c) => c.summary).filter(Boolean).join(' ');
      let beats = ordered.flatMap((c) => c.beats || []);
      if ($('orgMergeRefreshAi').checked && state.model) {
        try {
          $('orgMergeStatus').textContent = 'Generating unified summary and beats…';
          const res = await api('/plan/chapter-beats', {
            method: 'POST',
            body: {
              model: state.model,
              meta: state.book.meta,
              bible: state.book.bible,
              chapter: { title: target.title, summary, content: mergedContent },
            },
          });
          if (res.summary) summary = res.summary;
          if (res.beats?.length) beats = res.beats;
        } catch {}
      }
      const bookId = state.book.meta.id;
      await api(`/books/${bookId}/chapters/${target.id}`, {
        method: 'PUT',
        body: { content: mergedContent },
      });
      const absorbed = new Set(ordered.slice(1).map((c) => c.id));
      const nextList = chapters()
        .filter((c) => !absorbed.has(c.id))
        .map((c) => c.id === target.id
          ? { ...stripContent(c), summary, beats, beatDone: [], x: null, y: null }
          : stripContent(c));
      await api(`/books/${bookId}/outline`, {
        method: 'PUT',
        body: { acts: acts(), chapters: nextList },
      });
      state.book = await api('/books/' + bookId);
  persistedBible.set(state.book, structuredClone(state.book.bible));
  for (const ch of chapters()) lastChapterSource.set(ch,ch.content);
      state.chapterId = target.id;
      autoLayout();
      saveOutlineDebounced();
      close();
      renderChapterRail();
      state.view === 'outline' ? renderOutline() : renderWrite();
      toast(`Merged ${ordered.length} chapters into "${target.title}".`, 'ok');
    } catch (e) {
      $('orgMergeStatus').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  };
}

function wireOutlineFacts() {
  const run = $('factRun'), stopBtn = $('factStop'), preview = $('factPreview'), itemsBox = $('factItems'), status = $('factStatus');
  let pending;
  let ctl = null;
  $('factSource').onchange = () => { pending = null; preview.hidden = true; status.textContent = ''; };
  stopBtn.onclick = () => ctl?.abort();
  run.onclick = async () => {
    const book = state.book;
    const limits = budget(state.settings, 'review', state.model);
    const size = Math.min(state.settings.chunkTokens || 3000, limits.context - limits.output - 1200);
    pending = null;
    preview.hidden = true;
    ctl = new AbortController();
    run.disabled = $('factSource').disabled = true;
    stopBtn.hidden = false;
    try {
      if (!limits.model || size < 128) throw new Error('Choose a review model and leave room in its context for a chapter section.');
      const mode = $('factSource').value;
      const targetChapters = mode === 'current'
        ? book.outline.chapters.filter((c) => c.id === state.chapterId)
        : book.outline.chapters;
      const candidates = [];
      for (const ch of targetChapters) {
        const record = book.review?.memory?.[ch.id];
        const summary = record?.done === record?.total && record?.source === fingerprint(ch.content) ? record?.facts?.summary : '';
        const source = mode === 'summaries' ? (summary || ch.summary || '') : ch.content;
        for (const { start, end } of sections(source, size)) {
          ctl.signal.throwIfAborted();
          status.textContent = 'Reading ' + ch.title + '…';
          const facts = await api('/review/outline-facts', {
            method: 'POST', signal: ctl.signal,
            body: { model: limits.model, context: ch.title, passage: source.slice(start, end) },
          });
          if (state.book !== book) return;
          const trial = structuredClone(book.bible);
          const added = mergeOutlineFacts(trial, facts, ch.title);
          if (added.length) candidates.push({ chTitle: ch.title, facts, labels: added, included: true });
        }
      }
      if (!candidates.length) { status.textContent = 'No new details found in this source.'; return; }
      pending = { book, candidates, before: JSON.stringify(book.bible) };
      itemsBox.replaceChildren();
      for (const cand of candidates) {
        const row = document.createElement('label');
        row.className = 'fact-item';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = true;
        chk.onchange = () => { cand.included = chk.checked; };
        const span = document.createElement('span');
        span.textContent = `${cand.chTitle}: ${cand.labels.join(' · ')}`;
        row.append(chk, span);
        itemsBox.append(row);
      }
      preview.hidden = false; preview.open = true;
      status.textContent = 'Select the additions to apply below.';
    } catch (e) {
      status.textContent = ctl.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      ctl = null;
      stopBtn.hidden = true;
      run.disabled = $('factSource').disabled = false;
    }
  };
  $('factApply').onclick = async () => {
    if (!pending || pending.book !== state.book || JSON.stringify(state.book.bible) !== pending.before) {
      preview.hidden = true; status.textContent = 'Generate updates for the current story bible.'; return;
    }
    const { book, candidates } = pending;
    const result = structuredClone(book.bible);
    for (const cand of candidates) {
      if (cand.included) mergeOutlineFacts(result, cand.facts, cand.chTitle);
    }
    const changes = proposal(book.bible, result);
    await persistBible(book, changes.apply(), false); preview.hidden = true; pending = null;
    status.textContent = 'Story bible updated.'; renderContext();
  };
}

let graphControls;
let graphFilter = 'all';
let graphSelectedNodeId = '';
let graphChapterScope = '';

function populateBibleChapterPickers() {
  const chs = chapters();
  const fill = (id, firstLabel, keepVal) => {
    const el = $(id);
    if (!el) return;
    el.replaceChildren(new Option(firstLabel, ''));
    chs.forEach((c, i) => el.add(new Option(`${i + 1}. ${c.title || 'Untitled'}`, c.id)));
    if (keepVal && chs.some((c) => c.id === keepVal)) el.value = keepVal;
  };
  fill('graphChapterScope', 'Canonical (all chapters)', graphChapterScope);
  fill('bibleExtractScope', 'All chapters', '');
}

function renderStoryGraph() {
  const svg = $('storyGraphSvg');
  const info = $('graphSelectionInfo');
  if (!svg || !state.book) return;
  const chId = $('graphChapterScope')?.value || '';
  graphChapterScope = chId;
  const model = buildStoryGraphModel(state.book, chId);
  const focus = $('graphFocus');
  const chosen = focus.value;
  focus.replaceChildren(new Option('All connections',''), ...model.nodes.slice()
    .sort((a,b)=>a.name.localeCompare(b.name)).map(n=>new Option(n.name+' · '+n.kind,n.id)));
  if (model.nodes.some(n=>n.id===chosen)) focus.value=chosen;
  const neighbours = new Set([focus.value]);
  const related = edge=>edge.from===focus.value || edge.to===focus.value;
  for (const edge of model.edges.filter(related)) {
    neighbours.add(edge.from);
    neighbours.add(edge.to);
  }
  const visibleNodes = model.nodes.filter(n => focus.value ? neighbours.has(n.id) : graphFilter==='all' || n.kind===graphFilter);
  const visibleIds = new Set(visibleNodes.map((n) => n.id));
  const nodeById = new Map(model.nodes.map((n) => [n.id, n]));
  const visibleEdges = model.edges.filter((e) => (!focus.value || related(e)) && visibleIds.has(e.from) && visibleIds.has(e.to));

  const maxY = Math.max(420, ...visibleNodes.map((n) => n.y + 70));
  const maxX = Math.max(920, ...visibleNodes.map((n) => n.x + 110));
  graphControls.set(model,visibleNodes,focus.value || graphFilter);
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs = {}) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  svg.replaceChildren();

  const defs = mk('defs');
  const marker = mk('marker', { id: 'sg-arrow', viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '6', markerHeight: '6', orient: 'auto' });
  marker.append(mk('path', { d: 'M0 1l7 3-7 3z', fill: '#6c7388' }));
  defs.append(marker);
  svg.append(defs);

  if (!visibleNodes.length) {
    const empty = mk('text', { x: maxX / 2, y: maxY / 2, 'text-anchor': 'middle', class: 'sg-node-sub' });
    empty.textContent = 'Add characters, locations, or theme links below — or click "Extract rich cards & relationships".';
    svg.append(empty);
    if (info) info.hidden = true;
    return;
  }

  for (const edge of visibleEdges) {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (!from || !to) continue;
    const dx=to.x-from.x, dy=to.y-from.y;
    const bend = Math.abs(dy)<45 && Math.abs(dx)>260 ? -105 : 0;
    const bow = Math.abs(dx)<95 && Math.abs(dy)>160 ? 125 : 0;
    const midX=(from.x+to.x)/2, midY=(from.y+to.y)/2;
    const cx=midX+bow, cy=midY+bend;
    const distance=Math.max(Math.abs(to.x-cx)/72,Math.abs(to.y-cy)/25,1);
    const path = mk('path', {
      d: `M${from.x} ${from.y} Q${cx} ${cy} ${to.x-(to.x-cx)/distance} ${to.y-(to.y-cy)/distance}`,
      class: `sg-edge color-${edge.color}${edge.evolved ? ' evolved' : ''}`,
      'marker-end': 'url(#sg-arrow)',
    });
    svg.append(path);
    if (edge.label) {
      const lbl = mk('text', { x: midX+bow/2, y: midY+bend/2 - 4, class: 'sg-edge-label' });
      lbl.textContent = edge.label;
      svg.append(lbl);
    }
  }

  const nw = 138;
  const nh = 44;
  for (const node of visibleNodes) {
    const g = mk('g', {
      class: `sg-node kind-${node.kind} color-${node.color}${node.active === false ? ' inactive' : ''}${graphSelectedNodeId === node.id ? ' selected' : ''}`,
      transform: `translate(${node.x},${node.y})`,
      'data-gnode': node.id,tabindex:0,role:'button','aria-label':node.name,
    });
    g.append(mk('rect', { x: -nw / 2, y: -nh / 2, width: nw, height: nh }));
    const title = mk('text', { x: 0, y: -3, class: 'sg-node-title' });
    title.textContent = node.name.length > 18 ? node.name.slice(0, 17) + '…' : node.name;
    const sub = mk('text', { x: 0, y: 12, class: 'sg-node-sub' });
    sub.textContent = (node.subtitle || '').length > 22 ? node.subtitle.slice(0, 21) + '…' : (node.subtitle || '');
    g.append(title, sub);

    g.onkeydown = e=>{
      if (e.key==='Enter' || e.key===' ') {
        e.preventDefault();
        graphControls.connect(node);
      }
    };
    g.onpointercancel = ()=>renderStoryGraph();
    let dragging = null;
    g.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      const pt = svg.createSVGPoint();
      const toSvg = (ev) => {
        pt.x = ev.clientX;
        pt.y = ev.clientY;
        return pt.matrixTransform(svg.getScreenCTM().inverse());
      };
      const startPt = toSvg(e);
      dragging = { startX: startPt.x, startY: startPt.y, origX: node.x, origY: node.y, moved: false };
      g.setPointerCapture(e.pointerId);
    });
    g.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const pt = svg.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const cur = pt.matrixTransform(svg.getScreenCTM().inverse());
      const dx = cur.x - dragging.startX;
      const dy = cur.y - dragging.startY;
      if (Math.abs(dx) + Math.abs(dy) > 3) dragging.moved = true;
      node.x = Math.max(75, Math.round(dragging.origX + dx));
      node.y = Math.max(30, Math.round(dragging.origY + dy));
      g.setAttribute('transform', `translate(${node.x},${node.y})`);
    });
    g.addEventListener('pointerup', async (e) => {
      if (!dragging) return;
      const wasMoved = dragging.moved;
      dragging = null;
      g.releasePointerCapture(e.pointerId);
      if (wasMoved) {
        const point = new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
        const target = visibleNodes.find(n=>n.id!==node.id && Math.abs(point.x-n.x)<=nw/2 && Math.abs(point.y-n.y)<=nh/2);
        if (target) {
          renderStoryGraph();
          graphControls.connect(node,target);
          return;
        }
        const book = state.book;
        const next = collectBible();
        next.graphLayout = {...next.graphLayout,[node.id]:{x:node.x,y:node.y}};
        try { await persistBible(book,next); }
        catch (error) { toast(error.message,'err'); }
        if (state.book===book) renderStoryGraph();
      } else {
        graphSelectedNodeId = node.id;
        renderStoryGraph();
      }
    });
    svg.append(g);
  }

  if (info) {
    const sel = visibleNodes.find((n) => n.id === graphSelectedNodeId);
    if (!sel) { info.hidden = true; return; }
    info.replaceChildren();
    const strong = document.createElement('strong');
    strong.textContent = `${sel.name} · ${sel.subtitle}`;
    info.append(strong, document.createTextNode(sel.detail || 'No extra details yet.'));
    const connect = document.createElement('button');
    connect.className = 'chipbtn';
    connect.textContent = 'Connect to…';
    connect.onclick = ()=>graphControls.connect(sel);
    info.append(connect);
    const narrow = document.createElement('button');
    narrow.className = 'chipbtn';
    narrow.textContent = focus.value===sel.id ? 'Show all cards' : 'Focus on connections';
    narrow.onclick = ()=>{ focus.value = focus.value===sel.id ? '' : sel.id; focus.onchange(); };
    info.append(narrow);
    const group = {character:'characters',location:'locations',theme:'themeLinks'}[sel.kind];
    const index = state.book.bible[group]?.findIndex(c => c.id === sel.id);
    if (index >= 0) {
      const button = document.createElement('button');
      button.className = 'chipbtn';
      button.textContent = 'Merge or protect this card';
      button.onclick = () => { state.book.bible = collectBible(); cardTools.select(group,index); };
      info.append(button);
    }
    info.hidden = false;
  }
}

let cardTools, memorySync;
const openBibleCards = new Set();
const seededBibleSections = new Set();

function syncSectionToggleButton(listId) {
  const btn = document.querySelector(`[data-toggle-all="${listId}"]`);
  if (!btn) return;
  const items = els(`#${listId} .entry-details`);
  const allOpen = items.length > 0 && items.every((d) => d.open);
  btn.setAttribute('aria-expanded', String(allOpen));
  btn.textContent = allOpen ? 'Collapse all' : 'Expand all';
}

function renderBible() {
  const b = identifyCards(state.book.bible);
  const ctrl = b.aiControls || {};
  if ($('bibleAdherence')) $('bibleAdherence').value = ['strict', 'balanced', 'detailed'].includes(ctrl.adherence) ? ctrl.adherence : 'strict';
  if ($('bibleTemp')) {
    const t = Number.isFinite(+ctrl.temperature) ? +ctrl.temperature : 0.1;
    $('bibleTemp').value = t;
    if ($('bibleTempOut')) $('bibleTempOut').textContent = t.toFixed(2);
  }
  if ($('bibleExistingOnly')) $('bibleExistingOnly').checked = !!ctrl.existingOnly;

  populateBibleChapterPickers();
  renderEntries('charList', b.characters || [], 'character');
  renderEntries('locList', b.locations || [], 'location');
  renderThemeLinks(b.themeLinks || []);
  $('bi-events').value = (b.timeline || []).map(e => typeof e === 'string' ? e : JSON.stringify(e)).join('\n');
  $('bi-themes').value = (b.themes || []).join(', ');
  $('bi-tone').value = b.tone || '';
  $('bi-style').value = b.styleGuide || '';
  $('bi-summary').value = b.runningSummary || '';
  $('bi-visual').value = b.visualStyle || '';
  $('bi-palette').value = (b.palette || []).join(', ');
  $('bi-refrain').value = b.refrain || '';
  cardTools.open();
  memorySync.render();
  for (const [list, group] of [['charList','characters'],['locList','locations'],['themeLinkList','themeLinks']]) {
    for (const entry of els('#'+list+' .entry')) {
      const card = b[group][+entry.dataset.i];
      const foot = entry.querySelector('.entry-foot') || entry.querySelector('.entry-body') || entry;
      const manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'chipbtn card-manage';
      manage.textContent = (card.locked ? 'Locked' : card.locks?.length ? card.locks.length + ' protected' : 'Merge / lock') +
        (card.aliases?.length ? ' · '+card.aliases.join(', ') : '');
      manage.onclick = () => { state.book.bible = collectBible(); cardTools.select(group,+entry.dataset.i); };
      foot.append(manage);
    }
    syncSectionToggleButton(list);
  }
  if ($('charCountBadge')) $('charCountBadge').textContent = `${(b.characters || []).length}`;
  if ($('locCountBadge')) $('locCountBadge').textContent = `${(b.locations || []).length}`;
  if ($('themeLinkCountBadge')) $('themeLinkCountBadge').textContent = `${(b.themeLinks || []).length}`;
  if ($('bibleBudgetReadout')) {
    const est = estimatedTokens(JSON.stringify({
      characters: b.characters || [], locations: b.locations || [],
      themeLinks: b.themeLinks || [], themes: b.themes || [],
      timeline: b.timeline || [], tone: b.tone || '', styleGuide: b.styleGuide || '',
    }));
    $('bibleBudgetReadout').textContent = `~${nf(est)} tokens in Bible`;
  }
  applyBibleCardFilter();
  renderStoryGraph();
  applyKindChrome();

  const u = unit('chapter'), us = unit('chapters', true);
  const { written, folded } = memoryCoverage();
  $('memCoverage').textContent = !written
    ? `No ${us} long enough to summarise yet.`
    : folded >= written
      ? `Up to date — all ${written} written ${written === 1 ? u : us} are in here.`
      : `${written - folded} written ${written - folded === 1 ? u : us} not folded in yet.`;
}

function applyBibleCardFilter() {
  const q = ($('bibleCardFilter')?.value || '').trim().toLowerCase();
  for (const entry of els('#charList .entry, #locList .entry, #themeLinkList .entry')) {
    if (!q) { entry.hidden = false; continue; }
    const hay = [
      entry.querySelector('.entry-title')?.textContent,
      entry.querySelector('.entry-badges')?.textContent,
      entry.querySelector('.entry-snippet')?.textContent,
      ...els('input, textarea, select', entry).map((el) => el.value),
    ].join(' ').toLowerCase();
    entry.hidden = !hay.includes(q);
  }
}

function renderRelRowHtml(rel, listKind, relIdx, presetList) {
  const opts = presetList.map((t) => `<option value="${esc(t)}">`).join('');
  const listId = `rel-types-${listKind}`;
  return `<div class="rel-row" data-rel-idx="${relIdx}">
    <input list="${listId}" data-rf="type" placeholder="Type (e.g. mom)" value="${esc(rel.type || '')}" />
    <input data-rf="target" placeholder="${listKind === 'loc' ? 'Connected entity/place' : 'Target character'}" value="${esc(rel.target || '')}" />
    <input data-rf="note" placeholder="Note (optional)" value="${esc(rel.note || '')}" />
    <button type="button" class="iconbtn sm" data-rel-rm title="Remove link">✕</button>
    ${relIdx === 0 ? `<datalist id="${listId}">${opts}</datalist>` : ''}
  </div>`;
}

function renderEntries(id, arr, kind) {
  const look = kind === 'character' && isPicture();
  const chOpts = chapters().map((c, ci) => `<option value="${esc(c.id)}">${ci + 1}. ${esc(c.title || 'Untitled')}</option>`).join('');
  if (!seededBibleSections.has(id)) {
    seededBibleSections.add(id);
    if (arr.length <= 4) arr.forEach((item) => { if (item?.id) openBibleCards.add(item.id); });
  }
  $(id).innerHTML = arr.map((e, i) => {
    const cardId = e.id || `${kind}:${i}`;
    const isOpen = openBibleCards.has(cardId) || !String(e.name || '').trim();
    const rels = kind === 'character' ? (e.relationships || []) : (e.links || []);
    const relKind = kind === 'character' ? 'char' : 'loc';
    const presets = kind === 'character' ? RELATIONSHIP_TYPES : ['connects to', 'inside', 'near', 'owned by', 'leads to', 'opposite'];
    const chStates = e.chapterStates || {};
    const stateCount = Object.keys(chStates).length;
    const lockBadge = e.locked ? '<span class="lens-tag">locked</span>' : e.locks?.length ? `<span class="lens-tag">${e.locks.length} locked</span>` : '';
    if (kind === 'character') {
      const metaBadge = [e.role, e.age ? `age ${e.age}` : ''].filter(Boolean).join(' · ');
      const snippet = String(e.description || '').trim().replace(/\s+/g, ' ').slice(0, 72);
      return `<div class="entry" data-kind="character" data-i="${i}" data-card-id="${esc(cardId)}">
        <details class="entry-details" ${isOpen ? 'open' : ''}>
          <summary class="entry-summary">
            <span class="entry-title">${esc(e.name || 'Unnamed character')}</span>
            <span class="entry-badges">${metaBadge ? `<span class="lens-tag">${esc(metaBadge)}</span>` : ''}${lockBadge}</span>
            <span class="entry-snippet">${esc(snippet)}</span>
            <button type="button" class="iconbtn sm entry-rm" data-rm title="Remove character" aria-label="Remove ${esc(e.name || 'character')}">✕</button>
          </summary>
          <div class="entry-body">
            <div class="row2"><input class="ename" data-f="name" placeholder="Name" value="${esc(e.name)}"/><input data-f="role" placeholder="Role" value="${esc(e.role || '')}"/></div>
            <div class="row2 tight"><input data-f="age" placeholder="Age (e.g. 28)" value="${esc(e.age || '')}"/><input data-f="birthYear" placeholder="Birth year / timeline marker" value="${esc(e.birthYear || '')}"/></div>
            <textarea data-f="description" rows="2" placeholder="Description &amp; background">${esc(e.description || '')}</textarea>
            <details class="card-details">
              <summary>Body, mental profile, relationships &amp; chapter timeline${stateCount ? ` (${stateCount} ch)` : ''}</summary>
              <label class="card-sublabel">Body features</label>
              <textarea data-f="body" rows="2" placeholder="Build, scars, eyes, voice, mannerisms…">${esc(e.body || '')}</textarea>
              <label class="card-sublabel">Mental features</label>
              <textarea data-f="mental" rows="2" placeholder="Temperament, fears, strengths, blind spots…">${esc(e.mental || '')}</textarea>
              <label class="card-sublabel">Character arc</label>
              <textarea data-f="arc" rows="1" placeholder="How they change across the story">${esc(e.arc || '')}</textarea>
              ${look ? `<label class="card-sublabel">Visual look (picture book)</label><textarea class="looks" data-f="look" rows="2" placeholder="How they always look — species, size, hair, and one unmistakable item">${esc(e.look || '')}</textarea>` : ''}
              <label class="card-sublabel">Relationships (mom, kid, friend, love, rival…)</label>
              <div class="rel-list" data-rel-container="relationships">${rels.map((r, ri) => renderRelRowHtml(r, relKind, ri, presets)).join('')}</div>
              <button type="button" class="btn ghost sm" data-rel-add="relationships">＋ Add relationship</button>
              ${chapters().length ? `<div class="chapter-delta-box" data-delta-box>
                <label class="card-sublabel">Per-chapter changes</label>
                <select data-delta-ch><option value="">Select chapter to edit state…</option>${chOpts}</select>
                <div data-delta-fields></div>
              </div>` : ''}
            </details>
            <div class="entry-foot">
              <button type="button" class="chipbtn" data-card-condense title="Shorten description with AI">✦ Condense</button>
            </div>
          </div>
        </details>
      </div>`;
    }
    const locMeta = e.type ? `<span class="lens-tag">${esc(e.type)}</span>` : '';
    const locSnippet = String(e.description || '').trim().replace(/\s+/g, ' ').slice(0, 72);
    return `<div class="entry" data-kind="location" data-i="${i}" data-card-id="${esc(cardId)}">
      <details class="entry-details" ${isOpen ? 'open' : ''}>
        <summary class="entry-summary">
          <span class="entry-title">${esc(e.name || 'Unnamed location')}</span>
          <span class="entry-badges">${locMeta}${lockBadge}</span>
          <span class="entry-snippet">${esc(locSnippet)}</span>
          <button type="button" class="iconbtn sm entry-rm" data-rm title="Remove location" aria-label="Remove ${esc(e.name || 'location')}">✕</button>
        </summary>
        <div class="entry-body">
          <div class="row2"><input class="ename" data-f="name" placeholder="Name" value="${esc(e.name)}"/><input data-f="type" placeholder="Type / region (e.g. Harbor, Manor)" value="${esc(e.type || '')}"/></div>
          <textarea data-f="description" rows="2" placeholder="Description">${esc(e.description || '')}</textarea>
          <details class="card-details">
            <summary>Sensory features, history, rules, links &amp; chapter status${stateCount ? ` (${stateCount} ch)` : ''}</summary>
            <label class="card-sublabel">Physical &amp; sensory features</label>
            <textarea data-f="features" rows="2" placeholder="Light, smells, architecture, acoustics…">${esc(e.features || '')}</textarea>
            <label class="card-sublabel">History &amp; timeline</label>
            <textarea data-f="history" rows="2" placeholder="Past events tied to this place…">${esc(e.history || '')}</textarea>
            <label class="card-sublabel">Rules &amp; hazards</label>
            <textarea data-f="rules" rows="1" placeholder="Access limits, laws, dangers, atmosphere…">${esc(e.rules || '')}</textarea>
            <label class="card-sublabel">Linked places &amp; entities</label>
            <div class="rel-list" data-rel-container="links">${rels.map((r, ri) => renderRelRowHtml(r, relKind, ri, presets)).join('')}</div>
            <button type="button" class="btn ghost sm" data-rel-add="links">＋ Add link</button>
            ${chapters().length ? `<div class="chapter-delta-box" data-delta-box>
              <label class="card-sublabel">Per-chapter status</label>
              <select data-delta-ch><option value="">Select chapter to edit status…</option>${chOpts}</select>
              <div data-delta-fields></div>
            </div>` : ''}
          </details>
          <div class="entry-foot">
            <button type="button" class="chipbtn" data-card-condense title="Shorten description with AI">✦ Condense</button>
          </div>
        </div>
      </details>
    </div>`;
  }).join('');
}

function renderThemeLinks(arr) {
  const box = $('themeLinkList');
  if (!box) return;
  if (!seededBibleSections.has('themeLinkList')) {
    seededBibleSections.add('themeLinkList');
    if (arr.length <= 4) arr.forEach((item) => { if (item?.id) openBibleCards.add(item.id); });
  }
  const catOpts = CARD_CATEGORIES.map((c) => `<option value="${esc(c)}">`).join('');
  box.innerHTML = arr.map((t, i) => {
    const cardId = t.id || `theme:${i}`;
    const isOpen = openBibleCards.has(cardId) || !String(t.name || '').trim();
    const colorOpts = CARD_COLORS.map((col) => `<option value="${col}" ${t.color === col ? 'selected' : ''}>${col}</option>`).join('');
    const snippet = String(t.statement || t.motif || '').trim().replace(/\s+/g, ' ').slice(0, 72);
    const lockBadge = t.locked ? '<span class="lens-tag">locked</span>' : t.locks?.length ? `<span class="lens-tag">${t.locks.length} locked</span>` : '';
    return `<div class="entry" data-kind="themeLink" data-i="${i}" data-card-id="${esc(cardId)}">
      <details class="entry-details" ${isOpen ? 'open' : ''}>
        <summary class="entry-summary">
          <span class="theme-color-dot color-${esc(t.color || 'gold')}"></span>
          <span class="entry-title">${esc(t.name || 'Untitled theme / link')}</span>
          <span class="entry-badges"><span class="lens-tag">${esc(t.category || 'Theme')}</span>${lockBadge}</span>
          <span class="entry-snippet">${esc(snippet)}</span>
          <button type="button" class="iconbtn sm entry-rm" data-rm title="Remove card" aria-label="Remove ${esc(t.name || 'theme card')}">✕</button>
        </summary>
        <div class="entry-body">
          <div class="row2">
            <input class="ename" data-f="name" placeholder="Name (e.g. Memory vs. Truth)" value="${esc(t.name || '')}" />
            <input list="theme-cats-list" data-f="category" placeholder="Category (customizable)" value="${esc(t.category || 'Theme')}" />
          </div>
          <div class="row2 tight">
            <input data-f="motif" placeholder="Recurring motif or image" value="${esc(t.motif || '')}" />
            <select data-f="color" aria-label="Color">${colorOpts}</select>
          </div>
          <textarea data-f="statement" rows="2" placeholder="Core meaning, rule, or dramatic question…">${esc(t.statement || '')}</textarea>
          <input data-f="linkedEntities" placeholder="Linked characters/locations (comma-separated)" value="${esc((t.linkedEntities || []).join(', '))}" />
          ${i === 0 ? `<datalist id="theme-cats-list">${catOpts}</datalist>` : ''}
          <div class="entry-foot">
            <button type="button" class="chipbtn" data-card-condense title="Shorten statement with AI">✦ Condense</button>
          </div>
        </div>
      </details>
    </div>`;
  }).join('');
}

function renderChapterDeltaFields(entryEl, kind, idx, chId) {
  const fieldsBox = entryEl.querySelector('[data-delta-fields]');
  if (!fieldsBox) return;
  if (!chId) { fieldsBox.replaceChildren(); return; }
  const coll = kind === 'character' ? (state.book.bible.characters || []) : (state.book.bible.locations || []);
  const st = coll[idx]?.chapterStates?.[chId] || {};
  if (kind === 'character') {
    const relStr = (st.relationships || []).map((r) => `${r.type}:${r.target}${r.note ? ':' + r.note : ''}`).join(', ');
    fieldsBox.innerHTML = `<div class="row2 tight">
        <input data-df="age" placeholder="Age in ch." value="${esc(st.age || '')}" />
        <input data-df="location" placeholder="Location in ch." value="${esc(st.location || '')}" />
      </div>
      <input data-df="bodyChange" placeholder="Body change (injury, haircut, disguise…)" value="${esc(st.bodyChange || '')}" />
      <input data-df="mentalShift" placeholder="Mental shift (grief, resolve, suspicion…)" value="${esc(st.mentalShift || '')}" />
      <input data-df="relationships" placeholder="Relationship shifts (e.g. love:Iven, rival:Soren)" value="${esc(relStr)}" />
      <input data-df="note" placeholder="Timeline note for this chapter" value="${esc(st.note || '')}" />`;
  } else {
    fieldsBox.innerHTML = `<div class="row2 tight">
        <input data-df="status" placeholder="Status (intact, flooded, guarded…)" value="${esc(st.status || '')}" />
        <input data-df="mood" placeholder="Atmosphere / mood" value="${esc(st.mood || '')}" />
      </div>
      <input data-df="note" placeholder="Event or change note for this chapter" value="${esc(st.note || '')}" />`;
  }
}

function collectBible() {
  const grabEntries = (id, existingArr, kind) => els('#' + id + ' .entry').map((entryEl) => {
    const i = +entryEl.dataset.i;
    const prev = existingArr[i] || {};
    const o = { ...prev };
    const body = entryEl.querySelector('.entry-body') || entryEl;
    els(':scope > [data-f], :scope > .row2 [data-f], :scope > .card-details > [data-f]', body).forEach((f) => {
      o[f.dataset.f] = f.value;
    });
    const relKey = kind === 'character' ? 'relationships' : 'links';
    const relContainer = entryEl.querySelector(`[data-rel-container="${relKey}"]`);
    if (relContainer) {
      o[relKey] = els('.rel-row', relContainer).map((row) => ({
        type: row.querySelector('[data-rf="type"]')?.value.trim() || 'ally',
        target: row.querySelector('[data-rf="target"]')?.value.trim() || '',
        note: row.querySelector('[data-rf="note"]')?.value.trim() || '',
      })).filter((r) => r.target);
    }
    const deltaCh = entryEl.querySelector('[data-delta-ch]')?.value;
    if (deltaCh) {
      const dfEls = els('[data-df]', entryEl);
      const delta = {};
      for (const el of dfEls) {
        const val = el.value.trim();
        if (!val) continue;
        if (el.dataset.df === 'relationships') {
          delta.relationships = val.split(',').map((s) => {
            const [type, target, ...rest] = s.split(':').map((x) => x.trim());
            return target ? { type: type || 'ally', target, note: rest.join(':').trim() } : null;
          }).filter(Boolean);
        } else {
          delta[el.dataset.df] = val;
        }
      }
      o.chapterStates = { ...(prev.chapterStates || {}) };
      if (Object.keys(delta).length) o.chapterStates[deltaCh] = delta;
      else delete o.chapterStates[deltaCh];
    }
    return o;
  });

  const grabThemeLinks = (existingArr) => els('#themeLinkList .entry').map((entryEl) => {
    const i = +entryEl.dataset.i;
    const prev = existingArr[i] || {};
    const o = { ...prev };
    const body = entryEl.querySelector('.entry-body') || entryEl;
    els('[data-f]', body).forEach((f) => {
      if (f.dataset.f === 'linkedEntities') {
        o.linkedEntities = f.value.split(',').map((s) => s.trim()).filter(Boolean);
      } else {
        o[f.dataset.f] = f.value.trim();
      }
    });
    return o;
  });

  return {
    ...state.book.bible,
    aiControls: {
      adherence: $('bibleAdherence')?.value || state.book.bible?.aiControls?.adherence || 'strict',
      temperature: Number($('bibleTemp')?.value ?? state.book.bible?.aiControls?.temperature ?? 0.1),
      existingOnly: !!$('bibleExistingOnly')?.checked,
    },
    characters: grabEntries('charList', state.book.bible.characters || [], 'character'),
    locations: grabEntries('locList', state.book.bible.locations || [], 'location'),
    themeLinks: grabThemeLinks(state.book.bible.themeLinks || []),
    timeline: $('bi-events').value.split('\n').filter(Boolean).map(line =>
      state.book.bible.timeline?.find(e => typeof e === 'object' && JSON.stringify(e) === line) || line),
    themes: $('bi-themes').value.split(',').map((s) => s.trim()).filter(Boolean),
    tone: $('bi-tone').value, styleGuide: $('bi-style').value, runningSummary: $('bi-summary').value,
    visualStyle: $('bi-visual').value.trim(),
    palette: $('bi-palette').value.split(',').map((s) => s.trim()).filter(Boolean),
    refrain: $('bi-refrain').value.trim(),
  };
}
const persistedBible = new WeakMap();
async function persistBible(book, bible, author = true) {
  const saved = await api('/books/' + book.meta.id + '/bible/' + (author ? 'author' : 'proposal'), {
    method: 'PUT', body: { bible, expected: persistedBible.get(book) || book.bible },
  });
  persistedBible.set(book,structuredClone(saved));
  book.bible = saved;
}
async function saveBible() {
  const bible = identifyCards(collectBible());
  if (JSON.stringify(bible) !== JSON.stringify(persistedBible.get(state.book))) await persistBible(state.book, bible);
  cardTools.open();
  memorySync.render();
  renderStoryGraph();
  renderQuote(); renderContext();
  toast('Bible saved.', 'ok');
}

function renderCards() {
  $('cardGrid').innerHTML = chapters().map((c, i) => `
    <div class="icard" data-node="${c.id}">
      <div class="in">${unit('Chapter')} ${i + 1}</div>
      <div class="it">${esc(c.title || 'Untitled')}</div>
      <div class="is">${esc(c.summary || 'No summary yet.')}</div>
      <div class="icard-foot">
        <span class="iw">${nf(wc(c.content))} words</span>
        <button type="button" class="linkbtn" data-review-ch="${c.id}" title="Open in Editorial Desk">Review →</button>
      </div>
    </div>`).join('') || `<div class="empty">No ${unit('chapters', true)} yet.</div>`;
}

function summarizeBibleDiff(before, after) {
  const rows = [];
  const beforeChars = new Map((before.characters || []).map(c => [(c.name || '').trim().toLowerCase(), c]));
  for (const c of after.characters || []) {
    const key = (c.name || '').trim().toLowerCase();
    const prev = beforeChars.get(key);
    if (!prev) rows.push(`+ Character: ${c.name}${c.role ? ` (${c.role})` : ''}`);
    else if (prev.description !== c.description || prev.arc !== c.arc || prev.role !== c.role) {
      rows.push(`~ Character updated: ${c.name}`);
    }
  }
  const beforeLocs = new Map((before.locations || []).map(l => [(l.name || '').trim().toLowerCase(), l]));
  for (const l of after.locations || []) {
    const key = (l.name || '').trim().toLowerCase();
    const prev = beforeLocs.get(key);
    if (!prev) rows.push(`+ Location: ${l.name}`);
    else if (prev.description !== l.description) rows.push(`~ Location updated: ${l.name}`);
  }
  const newThemes = (after.themes || []).filter(t => !(before.themes || []).includes(t));
  if (newThemes.length) rows.push(`+ Themes: ${newThemes.join(', ')}`);
  const beforeLinks = new Map((before.themeLinks || []).map(t => [(t.name || '').trim().toLowerCase(), t]));
  for (const t of after.themeLinks || []) {
    const key = (t.name || '').trim().toLowerCase();
    const prev = beforeLinks.get(key);
    if (!prev) rows.push(`+ Context link (${t.category || 'Theme'}): ${t.name}`);
    else if (JSON.stringify(prev) !== JSON.stringify(t)) rows.push(`~ Context link updated: ${t.name}`);
  }
  const newTimeline = (after.timeline || []).filter(t => !(before.timeline || []).includes(t));
  if (newTimeline.length) rows.push(`+ Timeline: ${newTimeline.length} new event${newTimeline.length === 1 ? '' : 's'}`);
  if ((after.tone || '') !== (before.tone || '')) rows.push('~ Tone updated');
  if ((after.styleGuide || '') !== (before.styleGuide || '')) rows.push('~ Style guide updated');
  if ((after.runningSummary || '') !== (before.runningSummary || '')) rows.push('~ Running summary updated');
  return rows;
}

function wireBibleAi() {
  const status = $('bibleAiStatus');
  const preview = $('bibleAiPreview');
  const summaryEl = $('bibleAiSummary');
  const diffEl = $('bibleAiDiff');
  const stopBtn = $('bibleAiStop');
  const promptEl = $('bibleAiPrompt');
  const runBtn = $('bibleAiRun');
  const extractBtn = $('bibleExtractChapters');
  const syncMemBtn = $('bibleSyncMemory');
  const richBtn = $('bibleExtractRichCards');
  const cullBtn = $('bibleCullRun');
  const cullUndoBtn = $('bibleCullUndo');
  const cullPreview = $('bibleCullPreview');
  const cullSummary = $('bibleCullSummary');
  const cullList = $('bibleCullList');
  let pending = null;
  let cullPending = null;
  let cullUndo = null;
  let ctl = null;

  const getControls = () => ({
    adherence: $('bibleAdherence')?.value || 'strict',
    temperature: Number($('bibleTemp')?.value ?? 0.1),
    existingOnly: !!$('bibleExistingOnly')?.checked,
  });

  if ($('bibleTemp')) {
    $('bibleTemp').oninput = () => {
      if ($('bibleTempOut')) $('bibleTempOut').textContent = (+$('bibleTemp').value).toFixed(2);
    };
  }

  const setBusy = (busy, label = '') => {
    runBtn.disabled = extractBtn.disabled = syncMemBtn.disabled = busy;
    if (richBtn) richBtn.disabled = busy;
    if (cullBtn) cullBtn.disabled = busy;
    stopBtn.hidden = !busy;
    if (busy && label) {
      status.textContent = label;
      setActivity({ label, view: 'bible', stop: () => ctl?.abort() });
    } else if (!busy) {
      if (!review.busy()) setActivity(null);
    }
  };

  const showPreview = (summary, nextBible, beforeBible) => {
    const draft = proposal(beforeBible,nextBible);
    pending = { book: state.book, draft, before: JSON.stringify(beforeBible) };
    summaryEl.textContent = summary + ' Existing facts require selection. ' + draft.blocked.length + ' protected or ambiguous updates skipped.';
    diffEl.replaceChildren();
    for (const change of draft.changes) {
      const label = document.createElement('label');
      label.className = 'canon-choice';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = change.selected;
      check.onchange = () => { change.selected = check.checked; };
      const text = document.createElement('span');
      const display = v => typeof v === 'string' ? v : JSON.stringify(v);
      text.textContent = change.label + '\n' + (change.previous ? display(change.previous)+' → ' : '') + display(change.value);
      label.append(check,text);
      diffEl.append(label);
    }
    if (!draft.changes.length) diffEl.textContent = 'No eligible changes.';
    $('bibleAiApply').disabled = !draft.changes.length;
    preview.hidden = false;
  };

  const updateCullSummary = () => {
    if (!cullPending) return;
    const { beforeBible, plan } = cullPending;
    const beforeTok = estimatedTokens(JSON.stringify(beforeBible));
    const { bible: simulated } = applyBibleCullPlan(beforeBible, plan);
    const afterTok = estimatedTokens(JSON.stringify(simulated));
    const saved = Math.max(0, beforeTok - afterTok);
    const selectedCount = (plan.merges || []).filter((m) => m.selected !== false).length
      + (plan.culls || []).filter((c) => c.selected !== false).length
      + (plan.condenses || []).filter((c) => c.selected !== false).length
      + (plan.applyThemes && plan.themes?.length ? 1 : 0);
    cullSummary.textContent = `${plan.summary} · ${selectedCount} selected · Est. ${nf(beforeTok)} → ${nf(afterTok)} tokens (${saved ? '-' + nf(saved) + ' saved' : 'no token reduction'})`;
    $('bibleCullApply').disabled = !selectedCount;
  };

  const renderCullPreview = (plan, beforeBible) => {
    cullPending = {
      book: state.book,
      beforeBible,
      beforeJson: JSON.stringify(beforeBible),
      plan: { ...plan, applyThemes: Array.isArray(plan.themes) && plan.themes.length > 0 },
    };
    cullList.replaceChildren();
    const cardName = (group, id) => (beforeBible[group] || []).find((c) => c.id === id)?.name || id;
    const addRow = (badge, title, detail, checked, onToggle) => {
      const row = document.createElement('label');
      row.className = 'canon-choice cull-diff-card';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!checked;
      cb.onchange = () => { onToggle(cb.checked); updateCullSummary(); };
      const body = document.createElement('span');
      const strong = document.createElement('b');
      strong.textContent = `[${badge}] ${title}`;
      body.append(strong, document.createTextNode(detail ? `\n${detail}` : ''));
      row.append(cb, body);
      cullList.append(row);
    };

    for (const m of cullPending.plan.merges || []) {
      const keepName = cardName(m.group, m.keepId);
      const dropNames = (m.removeIds || []).map((id) => cardName(m.group, id)).join(', ');
      const detail = `${dropNames} → ${m.mergedName || keepName}${m.mergedDescription ? `\n${m.mergedDescription}` : ''}${m.reason ? `\nReason: ${m.reason}` : ''}`;
      addRow('MERGE', `${m.group}: ${keepName}`, detail, m.selected !== false, (v) => { m.selected = v; });
    }
    for (const c of cullPending.plan.condenses || []) {
      const prev = (beforeBible[c.group] || []).find((x) => x.id === c.id) || {};
      const changes = Object.entries(c)
        .filter(([k, v]) => !['group', 'id', 'name', 'reason', 'selected'].includes(k) && v)
        .map(([k, v]) => `${k}: ${String(prev[k] || '').slice(0, 80)} → ${v}`)
        .join('\n');
      addRow('CONDENSE', `${c.group}: ${c.name || cardName(c.group, c.id)}`, `${changes}${c.reason ? `\nReason: ${c.reason}` : ''}`, c.selected !== false, (v) => { c.selected = v; });
    }
    for (const c of cullPending.plan.culls || []) {
      addRow('CULL', `${c.group}: ${c.name || cardName(c.group, c.id)}`, c.reason || 'Remove low-value or redundant card', c.selected !== false, (v) => { c.selected = v; });
    }
    if (cullPending.plan.themes?.length) {
      addRow('THEMES', `Compact themes (${cullPending.plan.themes.length})`, `${(beforeBible.themes || []).join(', ')} → ${cullPending.plan.themes.join(', ')}`, cullPending.plan.applyThemes, (v) => { cullPending.plan.applyThemes = v; });
    }
    if (!cullList.children.length) {
      cullList.textContent = 'Your Story Bible already looks lean — no merges, culls, or condenses suggested.';
    }
    updateCullSummary();
    cullPreview.hidden = false;
  };

  if ($('bibleCullSelectAll')) {
    $('bibleCullSelectAll').onclick = () => {
      if (!cullPending) return;
      for (const m of cullPending.plan.merges || []) m.selected = true;
      for (const c of cullPending.plan.condenses || []) c.selected = true;
      for (const c of cullPending.plan.culls || []) c.selected = true;
      cullPending.plan.applyThemes = !!(cullPending.plan.themes?.length);
      els('input[type="checkbox"]', cullList).forEach((cb) => { cb.checked = true; });
      updateCullSummary();
    };
  }
  if ($('bibleCullSafeOnly')) {
    $('bibleCullSafeOnly').onclick = () => {
      if (!cullPending) return;
      for (const m of cullPending.plan.merges || []) m.selected = true;
      for (const c of cullPending.plan.condenses || []) c.selected = true;
      for (const c of cullPending.plan.culls || []) c.selected = false;
      cullPending.plan.applyThemes = !!(cullPending.plan.themes?.length);
      els('input[type="checkbox"]', cullList).forEach((cb, idx) => {
        const isCull = cb.parentElement?.textContent?.startsWith('[CULL]');
        cb.checked = !isCull;
      });
      updateCullSummary();
    };
  }
  if ($('bibleCullDiscard')) {
    $('bibleCullDiscard').onclick = () => { cullPending = null; cullPreview.hidden = true; status.textContent = 'Discarded cleanup preview.'; };
  }
  if ($('bibleCullApply')) {
    $('bibleCullApply').onclick = async () => {
      if (!cullPending || cullPending.book !== state.book) { cullPreview.hidden = true; return; }
      const current = identifyCards(collectBible());
      if (cullPending.beforeJson !== JSON.stringify(current)) {
        return toast('The Bible changed since preview. Run cleanup again.', 'err');
      }
      const { bible: next, stats } = applyBibleCullPlan(current, cullPending.plan);
      try {
        await persistBible(cullPending.book, next, true);
      } catch (error) {
        status.textContent = error.message;
        return;
      }
      if (state.book !== cullPending.book) return;
      cullUndo = { book: cullPending.book, before: current, after: next };
      if (cullUndoBtn) cullUndoBtn.hidden = false;
      cullPending = null;
      cullPreview.hidden = true;
      renderBible();
      renderQuote();
      renderContext();
      const summaryMsg = `Bible cleaned: ${stats.merged} merged, ${stats.condensed} condensed, ${stats.culled} removed.`;
      status.textContent = summaryMsg;
      toast(summaryMsg, 'ok');
    };
  }
  if (cullUndoBtn) {
    cullUndoBtn.onclick = async () => {
      if (!cullUndo || cullUndo.book !== state.book) return;
      try {
        await persistBible(cullUndo.book, cullUndo.before, true);
      } catch (error) {
        return toast(error.message, 'err');
      }
      cullUndo = null;
      cullUndoBtn.hidden = true;
      renderBible();
      renderQuote();
      renderContext();
      status.textContent = 'Cleanup undone.';
      toast('Cleanup undone.', 'ok');
    };
  }
  if (cullBtn) {
    cullBtn.onclick = async () => {
      const book = state.book;
      if (!book) return;
      const limits = budget(state.settings, 'review', state.model);
      if (!limits.model) return toast('Choose a model first.', 'err');
      const current = identifyCards(collectBible());
      const scope = $('bibleCullScope')?.value || 'all';
      const { adherence, temperature } = getControls();
      const chapterMentions = {};
      const chTexts = chapters().map((c) => `${c.title || ''}\n${c.content || ''}`.toLowerCase());
      for (const group of ['characters', 'locations', 'themeLinks']) {
        for (const card of current[group] || []) {
          const needles = [card.name, ...(card.aliases || [])].map((s) => identity(s)).filter(Boolean);
          if (!needles.length) continue;
          chapterMentions[card.id] = chTexts.filter((txt) => needles.some((n) => txt.includes(n))).length;
        }
      }
      ctl = new AbortController();
      cullPreview.hidden = true;
      setBusy(true, 'Analyzing Story Bible for merges, culls & condensing…');
      try {
        const res = await api('/bible/cull', {
          method: 'POST',
          signal: ctl.signal,
          body: { model: limits.model, meta: book.meta, bible: current, scope, adherence, temperature, chapterMentions },
        });
        if (state.book !== book) return;
        renderCullPreview(res, current);
        status.textContent = 'Cleanup preview ready. Select changes and apply.';
      } catch (e) {
        status.textContent = ctl.signal.aborted ? 'Stopped.' : e.message;
      } finally {
        ctl = null;
        setBusy(false);
      }
    };
  }

  stopBtn.onclick = () => ctl?.abort();
  $('bibleAiDiscard').onclick = () => { pending = null; preview.hidden = true; status.textContent = 'Discarded proposed Bible updates.'; };
  $('bibleAiApply').onclick = async () => {
    if (!pending || pending.book !== state.book) {
      preview.hidden = true;
      return;
    }
    if (pending.before !== JSON.stringify(collectBible())) return toast('The Bible changed. Regenerate the preview.', 'err');
    try { await persistBible(pending.book, pending.draft.apply(), false); }
    catch (error) { status.textContent = error.message; return; }
    if (state.book !== pending.book) return;
    pending = null;
    preview.hidden = true;
    renderBible();
    renderQuote();
    renderContext();
    status.textContent = 'Story Bible updated.';
    toast('Story Bible updated.', 'ok');
  };

  const runBibleInstruction = async (instruction, contextText) => {
    if (!instruction.trim()) return toast('Enter instructions for updating the Story Bible.', 'err');
    const book = state.book;
    if (!book) return;
    const current = identifyCards(collectBible());
    const { adherence, temperature } = getControls();
    ctl = new AbortController();
    preview.hidden = true;
    setBusy(true, 'Updating Story Bible…');
    try {
      const outlineSummary = chapters().map((c, i) => `${i + 1}. ${c.title}: ${c.summary || ''}`).join('\n').slice(0, 3500);
      const res = await api('/bible/ai-edit', {
        method: 'POST',
        signal: ctl.signal,
        body: {
          model: state.model,
          meta: book.meta,
          bible: current,
          instruction,
          outlineSummary,
          context: contextText || '',
          adherence,
          temperature,
        },
      });
      if (state.book !== book) return;
      showPreview(res.summary, res.bible, current);
      status.textContent = 'Preview ready. Review changes and apply to Story Bible.';
    } catch (e) {
      status.textContent = ctl.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      ctl = null;
      setBusy(false);
    }
  };

  runBtn.onclick = () => {
    const mem = state.book?.review?.memory || {};
    const memText = chapters()
      .map((c, i) => mem[c.id]?.facts ? `Ch ${i + 1} (${c.title}): ${mem[c.id].facts.summary} | Chars: ${mem[c.id].facts.characters} | Locs: ${mem[c.id].facts.locations}` : '')
      .filter(Boolean).join('\n').slice(0, 4000);
    runBibleInstruction(promptEl.value, memText);
  };

  syncMemBtn.onclick = () => {
    const mem = state.book?.review?.memory || {};
    const memText = chapters()
      .map((c, i) => mem[c.id]?.facts ? `Ch ${i + 1} (${c.title}): ${JSON.stringify(mem[c.id].facts)}` : '')
      .filter(Boolean).join('\n').slice(0, 6000);
    if (!memText) return toast('Build Story Memory in Editorial Desk (Stage 1) first, or use "Enrich from chapters".', 'err');
    runBibleInstruction('Enrich and reconcile the Story Bible (characters, roles, arcs, locations, timeline, themes, tone, and runningSummary) using the Story Memory ledger. Preserve existing valid canon.', memText);
  };

  extractBtn.onclick = async (opts) => {
    const book = state.book;
    if (!book) return;
    const onlyChId = typeof opts === 'string' ? opts : null;
    const limits = budget(state.settings, 'review', state.model);
    const size = Math.min(state.settings.chunkTokens || 3000, Math.max(128, limits.context - limits.output - 1200));
    if (!limits.model) return toast('Choose a local Ollama model first.', 'err');
    const current = identifyCards(collectBible());
    const next = structuredClone(current);
    const { adherence, temperature } = getControls();
    const targets = onlyChId ? chapters().filter(c => c.id === onlyChId) : chapters();
    ctl = new AbortController();
    preview.hidden = true;
    try {
      let addedCount = 0;
      for (const ch of targets) {
        if (!ch.content?.trim()) continue;
        for (const { start, end } of sections(ch.content, size)) {
          ctl.signal.throwIfAborted();
          setBusy(true, 'Scanning ' + ch.title + ' for Bible updates…');
          const facts = await api('/review/outline-facts', {
            method: 'POST',
            signal: ctl.signal,
            body: { model: limits.model, context: ch.title, passage: ch.content.slice(start, end), adherence, temperature, compact: adherence === 'strict' },
          });
          if (state.book !== book) return;
          addedCount += mergeOutlineFacts(next, facts, ch.title).length;
        }
      }
      if (!addedCount) {
        status.textContent = 'No new characters, locations, themes, or timeline events found.';
        return;
      }
      showPreview(`Found ${addedCount} new detail${addedCount === 1 ? '' : 's'} from ${onlyChId ? 'the current chapter' : 'your chapters'}.`, next, current);
      status.textContent = 'Review proposed additions below before applying.';
    } catch (e) {
      status.textContent = ctl.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      ctl = null;
      setBusy(false);
    }
  };

  const extractRichCards = async (onlyChId = '') => {
    const book = state.book;
    if (!book) return;
    const limits = budget(state.settings, 'review', state.model);
    const size = Math.min(state.settings.chunkTokens || 3000, Math.max(128, limits.context - limits.output - 1400));
    if (!limits.model) return toast('Choose a local Ollama model first.', 'err');
    const current = identifyCards(collectBible());
    let next = structuredClone(current);
    const { adherence, temperature, existingOnly } = getControls();
    const scopeId = onlyChId || $('bibleExtractScope')?.value || '';
    const targets = scopeId ? chapters().filter((c) => c.id === scopeId) : chapters();
    ctl = new AbortController();
    preview.hidden = true;
    try {
      let totalChanges = 0;
      for (const ch of targets) {
        if (!ch.content?.trim()) continue;
        for (const { start, end } of sections(ch.content, size)) {
          ctl.signal.throwIfAborted();
          setBusy(true, 'Extracting rich cards from ' + ch.title + '…');
          const extracted = await api('/bible/extract-chapter-cards', {
            method: 'POST',
            signal: ctl.signal,
            body: {
              model: limits.model,
              meta: book.meta,
              bible: next,
              chapter: { id: ch.id, title: ch.title },
              passage: ch.content.slice(start, end),
              adherence,
              temperature,
              existingOnly,
            },
          });
          if (state.book !== book) return;
          const merged = mergeChapterCards(next, extracted, ch.id, ch.title, { existingOnly });
          next = merged.bible;
          totalChanges += merged.changes.length;
        }
      }
      showPreview(
        `Extracted rich card & relationship updates (${totalChanges} new/updated item${totalChanges === 1 ? '' : 's'}).`,
        next,
        current
      );
      status.textContent = 'Preview ready. Review changes and apply to Story Bible.';
    } catch (e) {
      status.textContent = ctl.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      ctl = null;
      setBusy(false);
    }
  };
  if (richBtn) richBtn.onclick = () => extractRichCards('');

  return { enrichChapter: (chId) => extractBtn(chId), extractRichChapter: (chId) => extractRichCards(chId) };
}

let ctxInspectMode = 'json';
function renderContextInspector() {
  const pre = $('ctxInspectPre');
  const tokensEl = $('ctxInspectTokens');
  const sel = $('ctxInspectChapter');
  if (!pre || !tokensEl || !state.book) return;
  const chId = sel?.value || '';
  const ch = chapters().find((c) => c.id === chId) || null;
  const localText = ch ? (ch.id === state.chapterId ? ($('editor')?.value || ch.content || '') : ch.content || '').slice(-3000) : '';
  const radar = ch ? detectActiveEntities(state.book, ch, localText) : { memoryDigest: '' };
  const compiled = compileMachineContext(state.book, chId, {
    localText,
    pinnedEntities: ch?.pinnedEntities || [],
    memoryDigest: radar.memoryDigest,
  });
  tokensEl.replaceChildren();
  for (const [label, val] of [
    [`Characters ${compiled.tokens.characters} tok`, 'sev-low'],
    [`Locations ${compiled.tokens.locations} tok`, 'sev-low'],
    [`Themes/Links ${compiled.tokens.themeLinks} tok`, 'sev-medium'],
    [`Memory ${compiled.tokens.memory} tok`, 'sev-low'],
    [`Total ~${compiled.tokens.total} tok`, 'sev-high'],
  ]) {
    const badge = document.createElement('span');
    badge.className = 'sev-badge ' + val;
    badge.textContent = label;
    tokensEl.append(badge);
  }
  if (ctxInspectMode === 'json') {
    pre.textContent = JSON.stringify(compiled.packet, null, 2);
  } else {
    const pieces = [];
    if (compiled.promptBlock) pieces.push(compiled.promptBlock);
    if (radar.memoryDigest) pieces.push(`# ACTIVE CONTINUITY LEDGER\n${radar.memoryDigest}`);
    if (!pieces.length) pieces.push('(No rich context cards or Story Memory compiled yet — add character/location/theme details in Story Bible.)');
    pre.textContent = pieces.join('\n\n');
  }
}

function openContextInspector(preselectChId = '') {
  if (!state.book) return;
  const sel = $('ctxInspectChapter');
  sel.replaceChildren(new Option('Canonical (all chapters)', ''));
  chapters().forEach((c, i) => sel.add(new Option(`${i + 1}. ${c.title || 'Untitled'}`, c.id)));
  const target = preselectChId || state.chapterId || '';
  if (target && chapters().some((c) => c.id === target)) sel.value = target;
  ctxInspectMode = 'json';
  els('#ctxInspectTabs button').forEach((b) => {
    const on = b.dataset.ctxtab === 'json';
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  renderContextInspector();
  const dlg = $('contextInspectorModal');
  if (!dlg.open) dlg.showModal();
}

function wireContextInspector() {
  const close = () => $('contextInspectorModal').close();
  $('ctxInspectClose').onclick = $('ctxInspectDone').onclick = close;
  $('ctxInspectChapter').onchange = renderContextInspector;
  els('#ctxInspectTabs button').forEach((b) => (b.onclick = () => {
    ctxInspectMode = b.dataset.ctxtab;
    els('#ctxInspectTabs button').forEach((x) => {
      const on = x === b;
      x.classList.toggle('on', on);
      x.setAttribute('aria-selected', String(on));
    });
    renderContextInspector();
  }));
  $('ctxInspectCopy').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('ctxInspectPre').textContent || '');
      toast('Copied AI context.', 'ok');
    } catch {
      toast('Copy failed.', 'err');
    }
  };
  for (const id of ['bibleInspectContext', 'writeInspectContextBtn', 'reviewInspectContextBtn']) {
    const btn = $(id);
    if (btn) btn.onclick = () => openContextInspector(state.chapterId || '');
  }
}

function renderExport() {
  const chs = chapters();
  $('textChoice').replaceChildren(...chs.map((ch, i) => new Option((i + 1) + '. ' + ch.title, ch.id)));
  if (currentChapter()) $('textChoice').value = state.chapterId;
  $('textBook').disabled = $('textChapter').disabled = !chs.length;
  const total = chs.reduce((a, c) => a + wc(c.content), 0);
  const withProse = chs.filter((c) => wc(c.content) > 0).length;
  $('exportStats').innerHTML = `
    <div class="stat"><div class="v">${nf(total)}</div><div class="k">Words</div></div>
    <div class="stat"><div class="v">${withProse}/${chs.length}</div><div class="k">${unit('Chapters', true)} written</div></div>
    <div class="stat"><div class="v">${acts().length}</div><div class="k">Acts</div></div>
    <div class="stat"><div class="v">${Math.max(1, Math.round(total / 250))}</div><div class="k">Est. pages</div></div>`;
}

const doExport = async () => { await flushEdits(); window.location = '/api/books/' + state.book.meta.id + '/export.epub'; };

// ============================================================
//  WIRING
// ============================================================
function wire() {
  setupChapterFiles({state,currentChapter,toast,
    async append(book,ch,text) {
      await flushEdits();
      if (book!==state.book || !chapters().includes(ch)) throw new Error('Reopen the chapter.');
      const content = [ch.content,text].filter(Boolean).join('\n\n');
      await api('/books/'+book.meta.id+'/chapters/'+ch.id,{method:'PUT',body:{expected:ch.content,content}});
      lastChapterSource.set(ch,content);
      ch.content=content;
      if (state.book!==book) return;
      if (state.view==='write' && currentChapter()===ch) renderWrite();
      if (state.view==='outline') renderOutline();
      renderChapterRail();
      memorySync.schedule();
    },
    async add(book,entries) {
      await flushEdits();
      if (book!==state.book) throw new Error('Reopen the book.');
      const result = await api('/books/'+book.meta.id+'/chapter-files',{method:'POST',
        body:{entries,outline:{acts:acts(),chapters:chapters().map(stripContent)}}});
      if (state.book!==book) return;
      const top = Math.max(-(CARD_H+GAP_Y),...chapters().map(c=>c.y ?? 0))+CARD_H+GAP_Y;
      for (const [i,meta] of result.added.entries()) {
        const ch = {...meta,content:entries[i].content,x:(i%3)*(CARD_W+GAP_X),y:top+Math.floor(i/3)*(CARD_H+GAP_Y)};
        lastChapterSource.set(ch,ch.content);
        chapters().push(ch);
      }
      state.chapterId = result.added[0].id;
      saveOutlineDebounced();
      renderChapterRail();
      go('write');
      memorySync.schedule();
    },
  });
  showSceneSize = setupScenes({ state, api, currentChapter, flush:flushEdits, toast,
    splitChapter(ch,at) {
      openOrganizeModal('split',ch.id);
      orgPendingSplit = {chapterId:ch.id,source:ch.content,rationale:'Split at the cursor',parts:[
        {title:ch.title,summary:ch.summary,beats:ch.beats,content:ch.content.slice(0,at)},
        {title:ch.title+' — Part 2',summary:'',beats:[],content:ch.content.slice(at)},
      ]};
      renderOrgSplitPreview();
    },
    suggest({source, bookId, chapterId, selStart, selEnd, text, anchor, fuzzy}) {
      if (bookId !== state.book.meta.id || chapterId !== state.chapterId || source !== $('editor').value) {
        throw new Error('The original chapter changed. Reopen Scenes.');
      }
      const selection = source.slice(selStart,selEnd);
      state.lastSuggestion = {source, bookId, chapterId, action:'rewrite', text, selection, selStart, selEnd, anchor};
      openSuggestion();
      $('sug-retry').hidden = true;
      renderSuggestion('rewrite', text, selection);
      $('sug-label').textContent = fuzzy ? 'Review a spacing or punctuation match' : 'Scene revision · review changes';
    },
  });
  profiles = setupProfiles({ api, state, currentChapter, toast, flush: flushEdits });
  graphControls = setupGraph({
    state,collect:collectBible,persist:persistBible,toast,
    refresh(){ renderBible(); renderContext(); },
    merge(group,keep,drop){
      state.book.bible = collectBible();
      cardTools.select(group,state.book.bible[group].findIndex(card=>card.id===keep));
      $('canonFrom').value=drop;
      $('canonMerge').click();
      $('canonPreview').scrollIntoView({block:'nearest'});
    },
  });
  cardTools = setupCardControls({
    state, api, collect: collectBible, persist: persistBible, toast,
    refresh() { renderBible(); renderContext(); }
  });
  memorySync = setupMemory({
    state, api, split: sections, persist: persistBible, flush: flushEdits, go, collect: collectBible,
    busy: () => !!activeTask || folding || review?.busy(),
    refresh() { renderBible(); renderContext(); },
  });
  const bibleAi = wireBibleAi();
  $('activityText').onclick = () => { if (activeTask?.view) go(activeTask.view); };
  $('activityStop').onclick = () => activeTask?.stop?.();
  $('memList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bible-jump]');
    if (!btn) return;
    go('bible');
    $(btn.dataset.bibleJump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('writeReviewChapterBtn').onclick = () => {
    if (!state.chapterId) return toast('Select a chapter first.', 'err');
    go('review');
    review.openForChapter(state.chapterId);
  };
  $('writeSyncBibleBtn').onclick = () => {
    if (!state.chapterId) return toast('Select a chapter first.', 'err');
    const chId = state.chapterId;
    go('bible');
    bibleAi.enrichChapter(chId);
  };
  if ($('writeExtractCardsBtn')) {
    $('writeExtractCardsBtn').onclick = () => {
      if (!state.chapterId) return toast('Select a chapter first.', 'err');
      const chId = state.chapterId;
      go('bible');
      bibleAi.extractRichChapter(chId);
    };
  }

  review = setupReview({
    api, state, toast, flush: flushEdits,
    onTask: setActivity,
    onChapterSaved(ch) { lastChapterSource.set(ch,ch.content); memorySync.schedule(); },
    edit(id, part) {
      state.chapterId = id;
      go('write');
      if (!part) return;
      const editor = $('editor');
      if ($('studioToggle').getAttribute('aria-expanded') !== 'true') $('studioToggle').click();
      switchAiTab('compose');
      const full = editor.value;
      const clampedStart = Math.max(0, Math.min(part.start ?? 0, full.length));
      const clampedEnd = Math.max(clampedStart, Math.min(part.end ?? full.length, full.length));
      let selStart = clampedStart;
      let selEnd = clampedEnd;
      let foundQuote = false;
      if (part.quote) {
        const needle = part.quote.trim().toLowerCase();
        const inSlice = full.slice(clampedStart, clampedEnd).toLowerCase().indexOf(needle);
        if (inSlice >= 0) {
          selStart = clampedStart + inSlice;
          selEnd = selStart + needle.length;
          foundQuote = true;
        } else {
          // Fallback: search the whole chapter if earlier paragraphs were edited.
          const inWhole = full.toLowerCase().indexOf(needle);
          if (inWhole >= 0) {
            selStart = inWhole;
            selEnd = inWhole + needle.length;
            foundQuote = true;
          }
        }
      }
      if (!foundQuote && selEnd <= selStart && full.trim()) {
        // Select the whole chapter fallback only if short; otherwise select nearest paragraph.
        const pStart = Math.max(0, full.lastIndexOf('\n\n', clampedStart) + (full.lastIndexOf('\n\n', clampedStart) >= 0 ? 2 : 0));
        const pEndIdx = full.indexOf('\n\n', clampedStart);
        selStart = pStart;
        selEnd = pEndIdx >= 0 ? pEndIdx : full.length;
      }
      editor.focus();
      editor.setSelectionRange(selStart, selEnd);
      // Scroll textarea roughly to selection line so the author sees it immediately.
      const linesBefore = full.slice(0, selStart).split('\n').length;
      editor.scrollTop = Math.max(0, (linesBefore - 4) * 26);
      openComposer('new');
      if (state.revision && part.findingId) {
        state.revision.findingRef = { bookId: state.book.meta.id, chapterId: id, findingId: part.findingId };
      }
      $('nc-notes').value = part.notes || '';
      if (part.autoRun && $('nc-notes').value.trim()) runRevise();
    },
  });
  $('saveBook').onclick = $('saveChapter').onclick = $('saveNotes').onclick = async () => {
    if (state.view === 'review' && review.busy()) return toast('Review saves each section as it finishes.');
    await flushEdits();
    toast('Saved to disk.', 'ok');
  };
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      if (state.view === 'write') { e.preventDefault(); toggleFocusMode(); }
      return;
    }
    if (e.key === 'Escape' && state.focusMode) {
      toggleFocusMode(false);
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
    e.preventDefault();
    if ($('settingsModal').open) $('setSave').click();
    else if (state.book && !document.querySelector('dialog[open]')) $('saveBook').click();
  });
  for (const event of ['select', 'keyup', 'input', 'mouseup']) {
    $('editor').addEventListener(event, profiles.showBudget);
  }

  setupImport({
    api,
    settings: () => state.settings,
    selectedModel: () => budget(state.settings, 'review', state.model).model,
    onCreated: async (id) => {
      state.mapMode = 'list';
      await loadLibrary();
      await openBook(id);
    },
    onError: (message) => toast(message, 'err'),
  });
  els('.railbtn').forEach((b) => (b.onclick = () => go(b.dataset.nav)));
  els('#seg button').forEach((b) => (b.onclick = () => go(b.dataset.seg)));
  $('modelSelect').onchange = (e) => { state.model = e.target.value; showServerStatus(); localStorage.setItem('inkwell.model', state.model); profiles.showBudget(); if (state.view === 'review') review.refresh(); };
  // settings
  $('settingsBtn').onclick = $('homeSettings').onclick = openSettings;
  $('reviewModelSettings').onclick = () => {
    openSettings();
    const row = document.querySelector('#modelProfiles .model-task[data-task="review"]');
    if (row) {
      row.open = true;
      row.scrollIntoView({ block: 'center' });
    }
  };
  $('refineModelSettings').onclick = () => {
    openSettings();
    const row = document.querySelector('#modelProfiles .model-task[data-task="refine"]');
    if (row) {
      row.open = true;
      row.scrollIntoView({ block: 'center' });
    }
  };
  $('homeDatabase').onclick = () => {
    openSettings();
    $('databaseHeading').scrollIntoView({ block: 'start' });
    $('backupFile').focus({ preventScroll: true });
  };
  $('themeGrid').onclick = (e) => {
    const card = e.target.closest('[data-theme-choice]');
    if (!card) return;
    renderThemePicker(card.dataset.themeChoice);
    document.documentElement.dataset.theme = card.dataset.themeChoice;
  };
  document.addEventListener('selectionchange', () => {
    if (state.view === 'write' && document.activeElement === $('editor')) profiles.showBudget();
  });
  $('setClose').onclick = $('setCancel').onclick = closeSettings;
  $('setSave').onclick = async () => {
    try { await saveSettings(); profiles.showBudget(); }
    catch (error) { toast(error.message, 'err'); }
  };
  $('setReset').onclick = resetSettings;
  $('refreshModels').onclick = () => refreshProvider();
  $('goNetwork').onclick = () => {
    $('modelServers').scrollIntoView({ block: 'start' });
    $('set-network-url').focus({ preventScroll: true });
  };
  $('testNetwork').onclick = testNetwork;
  $('set-network-enabled').onchange = () => {
    resetNetworkTest();
    renderSavedNetwork();
  };
  for (const id of ['set-network-url', 'set-network-key', 'set-network-type']) {
    $(id).oninput = () => {
      resetNetworkTest();
      if ($('set-network-url').value.trim()) $('set-network-enabled').checked = true;
      renderSavedNetwork();
    };
  }
  $('set-refresh').onclick = async () => {
    resetNetworkTest();
    $('set-refresh').disabled = true;
    $('testNetwork').disabled = true;
    networkReport('Connecting to the selected servers…');
    try {
      const saved = await api('/settings', { method: 'PUT', body: { ...state.settings, ...serverSettings() } });
      state.settings = saved;
      $('set-network-key').value = saved.network.apiKey;
      $('set-network-url').value = saved.network.baseUrl;
      await refreshProvider();
      renderSavedNetwork();
    } catch (e) { networkReport(e.message, [], 'error'); }
    finally {
      $('set-refresh').disabled = false;
      $('testNetwork').disabled = false;
    }
  };
  $('set-cloud-enabled').addEventListener('change', (e) => { $('cloudBox').hidden = !e.target.checked; });
  $('set-cloud-service').addEventListener('change', (e) => {
    const svc = state.cloudServices?.find((x) => x.id === e.target.value);
    $('set-cloud-base').placeholder = svc?.defaultBaseUrl || '';
    if (!$('set-cloud-base').value.trim()) $('set-cloud-base').value = '';
  });
  $('set-image-enabled').addEventListener('change', (e) => {
    $('imageBox').hidden = !e.target.checked;
    if (e.target.checked) imageBackendHint();
  });
  $('set-image-backend').addEventListener('change', () => {
    // A step count that suited one engine's model rarely suits another's — a
    // distilled model wants four where a normal one wants twenty-eight. Reset
    // to automatic on a switch, same as the address.
    $('set-image-base').value = '';
    $('set-image-steps').value = 0;
    $('out-image-steps').textContent = stepLabel(0);
    imageBackendHint();
  });
  $('set-image-steps').addEventListener('input', (e) => ($('out-image-steps').textContent = stepLabel(e.target.value)));
  $('set-image-test').onclick = testImageBackend;

  // the built-in engine
  $('engineTiers').onclick = (e) => {
    const card = e.target.closest('[data-tier]');
    if (!card || state.engineInstalling) return;
    state.engineTier = card.dataset.tier;
    renderEngine({ refresh: false });
  };
  $('engineInstall').onclick = installEngine;
  $('engineChange').onclick = () => { state.enginePicking = true; renderEngine({ refresh: false }); };
  $('engineCancel').onclick = () => state.engineInstalling?.abort();
  $('engineWarm').onclick = async () => {
    const b = $('engineWarm');
    b.disabled = true; b.innerHTML = '<span class="spin"></span> Loading the model…';
    try { state.engine = await api('/image/engine/start', { method: 'POST' }); toast('Loaded and ready.', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    finally { b.disabled = false; b.textContent = 'Load it now'; renderEngine(); }
  };
  $('engineRemove').onclick = async () => {
    if (!confirm(`Delete the drawing engine and its model?\n\nThat frees ${GB(state.engine?.bytes || 0)}. Your books and any pictures already drawn are untouched.`)) return;
    state.engine = await api('/image/engine', { method: 'DELETE' });
    state.engineTier = null;
    state.enginePicking = false;
    renderEngine({ refresh: false });
    toast('Removed.', 'ok');
  };
  $('settingsModal').addEventListener('close', () => {
    applySettings();
  });
  // live-preview every slider as it moves
  for (const [input, output, group, key, fmt] of SET_FIELDS) {
    $(input).addEventListener('input', (e) => {
      $(output).textContent = fmt(e.target.value);
      if (group === 'editor') {
        const r = document.documentElement.style;
        if (key === 'fontSize') r.setProperty('--ed-size', e.target.value + 'px');
        if (key === 'lineHeight') r.setProperty('--ed-lh', e.target.value);
        if (key === 'measure') {
          r.setProperty('--ed-measure', e.target.value);
          if ($('set-fullwidth').checked) {
            $('set-fullwidth').checked = false;
            document.documentElement.dataset.editorWidth = 'measure';
            syncEditorWidthBtn(false);
          }
        }
      }
    });
  }
  $('set-fullwidth').addEventListener('change', (e) => {
    const full = e.target.checked;
    document.documentElement.dataset.editorWidth = full ? 'full' : 'measure';
    syncEditorWidthBtn(full);
  });
  $('set-spell').addEventListener('change', (e) => ($('editor').spellcheck = e.target.checked));

  // library + sidebar
  const openHandler = async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      if (confirm('Delete this book permanently? This removes its folder from disk.')) {
        await api('/books/' + del.dataset.del, { method: 'DELETE' });
        if (state.book?.meta.id === del.dataset.del) { state.book = null; localStorage.removeItem('inkwell.lastBook'); }
        await loadLibrary(); go('home');
      }
      return;
    }
    const open = e.target.closest('[data-open]');
    if (open) openBook(open.dataset.open);
  };
  $('libList').onclick = openHandler;
  $('bookList').onclick = openHandler;
  $('newBookBtn').onclick = () => go('home');

  // New-book kind picker. The form rearranges itself rather than asking for
  // POV and tense on a book that will be forty words long.
  $('nb-age').innerHTML = AGE_BANDS.map((a) =>
    `<option value="${esc(a.id)}">${esc(a.label)} — about ${a.spreads} spreads</option>`).join('');
  $('nb-age').value = 'picture';
  $('nb-kind').onclick = (e) => {
    const card = e.target.closest('[data-kind]');
    if (!card) return;
    els('#nb-kind .kindcard').forEach((c) => c.classList.toggle('on', c === card));
    syncNewBookForm();
  };
  syncNewBookForm();

  $('createBookBtn').onclick = async () => {
    const meta = await api('/books', {
      method: 'POST',
      body: {
        title: $('nb-title').value.trim() || 'Untitled', author: $('nb-author').value.trim(),
        genre: $('nb-genre').value.trim(), premise: $('nb-premise').value.trim(),
        pov: $('nb-pov').value, tense: $('nb-tense').value,
        kind: newBookKind(), ageBand: $('nb-age').value,
      },
    });
    ['nb-title','nb-author','nb-genre','nb-premise'].forEach((i) => ($(i).value = ''));
    await loadLibrary();
    await openBook(meta.id);
    if (state.book.meta.premise) askNext();
  };

  $('bookTitleInput').oninput = () => {
    const book = state.book;
    if (!book) return;
    book.meta.title = $('bookTitleInput').value;
    queueField(book, 'title', 700);
  };

  // mobile drawers
  panels = setupPanels();
  $('ctxBtn').onclick = () => $('compassToggle').click();
  $('aiFab').onclick = () => $('studioToggle').click();

  $('chapterList').onclick = (e) => {
    const row = e.target.closest('[data-ch]');
    if (!row) return;
    if (row.dataset.ch !== state.chapterId) foldOnLeave(state.chapterId);
    state.chapterId = row.dataset.ch;
    renderChapterRail();
    // Reading pages? Stay there and turn to that chapter.
    if (state.view === 'pages') { closeDrawers(); renderPages({ rebuild: true }); return; }
    go('write');
  };
  $('addChapterBtn').onclick = addChapter;
  $('addChapterLink').onclick = addChapter;

  // outline
  els('#mapSeg button').forEach((b) => (b.onclick = () => {
    state.mapMode = b.dataset.map;
    els('#mapSeg button').forEach((x) => x.classList.toggle('on', x === b));
    renderOutline();
  }));
  $('autoArrangeBtn').onclick = () => { autoLayout(); renderMap(); saveOutlineDebounced(); toast('Arranged.'); };
  $('buildOutlineBtn').onclick = () => buildOutline();
  $('rebuildBtn').onclick = () => buildOutline({ rebuild: true, btn: $('rebuildBtn') });

  // refine structure
  $('organizeBtn').onclick = () => openOrganizeModal('split', state.chapterId);
  $('writeSplitChapterBtn').onclick = () => openOrganizeModal('split', state.chapterId);
  $('refineBtn').onclick = openRefine;
  $('refineClose').onclick = $('refineCancel').onclick = closeRefine;
  $('refineRun').onclick = runRefine;
  $('refineAccept').onclick = acceptRefine;
  $('refineBack').onclick = refineBackToNotes;
  $('refineChips').onclick = (e) => {
    const c = e.target.closest('[data-rchip]');
    if (!c) return;
    const ta = $('refineNotes');
    ta.value = ta.value.trim() ? ta.value.replace(/\s*$/, '') + '\n' + c.dataset.rchip : c.dataset.rchip;
    ta.focus();
  };
  $('refineNotes').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runRefine(); }
  });
  initDrag();
  const nodeOpen = (e) => {
    if (e.target.closest('[data-list-ctl]')) return;
    const n = e.target.closest('[data-node]');
    if (!n) return;
    state.chapterId = n.dataset.node;
    renderChapterRail(); go('write');
  };
  $('listWrap').addEventListener('change', async (e) => {
    const pick = e.target.closest('[data-act-pick]');
    if (!pick) return;
    const ch = chapters().find((c) => c.id === pick.dataset.actPick);
    if (!ch) return;
    ch.actId = pick.value;
    await api(`/books/${state.book.meta.id}/outline`, {
      method: 'PUT', body: { acts: acts(), chapters: chapters().map(stripContent) },
    });
    renderOutline();
  });
  $('listWrap').addEventListener('click', async (e) => {
    const rev = e.target.closest('[data-review-ch]');
    if (rev) {
      e.stopPropagation();
      go('review');
      review.openForChapter(rev.dataset.reviewCh);
      return;
    }
    const splitBtn = e.target.closest('[data-split-ch]');
    if (splitBtn) {
      e.stopPropagation();
      openOrganizeModal('split', splitBtn.dataset.splitCh);
      return;
    }
    const up = e.target.closest('[data-move-up]');
    const dn = e.target.closest('[data-move-dn]');
    const del = e.target.closest('[data-del-ch]');
    if (!up && !dn && !del) return nodeOpen(e);
    e.stopPropagation();
    const list = chapters();
    if (up || dn) {
      const id = (up || dn).dataset[up ? 'moveUp' : 'moveDn'];
      const idx = list.findIndex((c) => c.id === id);
      const swap = up ? idx - 1 : idx + 1;
      if (idx < 0 || swap < 0 || swap >= list.length) return;
      [list[idx], list[swap]] = [list[swap], list[idx]];
    } else if (del) {
      const id = del.dataset.delCh;
      const ch = list.find((c) => c.id === id);
      if (!ch || !confirm(`Delete "${ch.title || 'Untitled'}" from this book?`)) return;
      state.book.outline.chapters = list.filter((c) => c.id !== id);
      if (state.chapterId === id) state.chapterId = chapters()[0]?.id || null;
    }
    await api(`/books/${state.book.meta.id}/outline`, {
      method: 'PUT', body: { acts: acts(), chapters: chapters().map(stripContent) },
    });
    renderChapterRail();
    renderOutline();
  });
  $('cardGrid').onclick = (e) => {
    const rev = e.target.closest('[data-review-ch]');
    if (rev) {
      e.stopPropagation();
      go('review');
      review.openForChapter(rev.dataset.reviewCh);
      return;
    }
    const splitBtn = e.target.closest('[data-split-ch]');
    if (splitBtn) {
      e.stopPropagation();
      openOrganizeModal('split', splitBtn.dataset.splitCh);
      return;
    }
    nodeOpen(e);
  };

  // interview
  $('startInterviewBtn').onclick = askNext;
  $('askThisBtn').onclick = askThis;
  $('skipQBtn').onclick = askNext;
  $('answerSend').onclick = sendAnswer;
  $('answerInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); sendAnswer(); }
  });
  $('resumeBtn').onclick = () => toggleResume($('resumePreview').hidden);
  $('resumeContinue').onclick = continueInterview;

  // voice
  $('micBtn').onclick = toggleMic;
  $('speakQBtn').onclick = () => {
    if (voice.isSpeaking()) return voice.stopSpeaking();
    speakText(pendingQuestion());
  };
  $('readAloudBtn').onclick = readAloud;
  $('set-rate').addEventListener('input', (e) => ($('out-rate').textContent = (+e.target.value).toFixed(2) + '×'));
  // Typing or clicking in the editor cancels playback — the selection is about
  // to be yours again.
  $('editor').addEventListener('keydown', () => { if (voice.isSpeaking()) voice.stopSpeaking(); });
  $('editor').addEventListener('mousedown', () => { if (voice.isSpeaking()) voice.stopSpeaking(); });
  $('openBibleBtn').onclick = () => go('bible');

  // write
  $('editor').addEventListener('input', () => {
    profiles.showBudget();
    // Keep the in-memory chapter current immediately; the network save is the
    // part that waits. Otherwise leaving a chapter can fold in stale text.
    const ch = currentChapter();
    if (ch) ch.content = $('editor').value;
    updateWordcount(); saveChapterDebounced(); updateSelInfo();
  });
  ['select','mouseup','keyup','focus'].forEach((ev) => $('editor').addEventListener(ev, updateSelInfo));
  $('ed-chapter-title').addEventListener('input', saveChapterDebounced);
  els('[data-action]').forEach((b) => (b.onclick = () => runAI(b.dataset.action)));
  $('reviseBtn').onclick = () => openComposer('new');
  $('nc-close').onclick = closeComposer;
  $('nc-run').onclick = runRevise;
  $('sug-again').onclick = () => openComposer('again');
  $('nc-chips').onclick = (e) => {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    const ta = $('nc-notes');
    ta.value = ta.value.trim() ? ta.value.replace(/\s*$/, '') + '\n' + chip.dataset.chip : chip.dataset.chip;
    ta.focus();
  };
  $('nc-notes').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runRevise(); }
  });
  $('sug-accept').onclick = acceptSuggestion;
  $('sug-reject').onclick = closeSuggestion;
  $('sug-close').onclick = () => { currentAbort?.abort(); closeSuggestion(); };
  $('sug-retry').onclick = () => { const a = state.lastSuggestion?.action; if (a) runAI(a); };

  // Write Studio rail tabs, Critique, Beats, Bible, Focus, Undo
  $('aiTabs').onclick = (e) => {
    const tab = e.target.closest('[data-aitab]');
    if (tab) switchAiTab(tab.dataset.aitab);
  };
  $('dirChips').onclick = (e) => {
    const chip = e.target.closest('[data-dir]');
    if (!chip) return;
    $('ai-instruction').value = chip.dataset.dir;
    $('ai-instruction').focus();
  };
  $('critiqueBtn').onclick = runCritique;
  $('critiqueClose').onclick = () => ($('critiqueBox').hidden = true);
  $('ed-chapter-status').onchange = () => {
    const ch = currentChapter();
    if (!ch) return;
    ch.status = $('ed-chapter-status').value;
    saveOutlineDebounced();
  };
  $('ed-chapter-summary-edit').oninput = () => {
    const ch = currentChapter();
    if (!ch) return;
    ch.summary = $('ed-chapter-summary-edit').value;
    $('ed-chapter-summary').textContent = ch.summary;
    saveOutlineDebounced();
  };
  $('ed-add-beat-btn').onclick = () => {
    const ch = currentChapter();
    const val = $('ed-add-beat').value.trim();
    if (!ch || !val) return;
    ch.beats ||= [];
    ch.beatDone ||= [];
    ch.beats.push(val);
    ch.beatDone.push(false);
    $('ed-add-beat').value = '';
    renderWriteBeats();
    saveOutlineDebounced();
  };
  $('ed-add-beat').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('ed-add-beat-btn').click(); }
  });
  $('genBeatsBtn').onclick = generateChapterBeats;
  $('suggestDirsBtn').onclick = suggestNextDirections;
  $('directionsClose').onclick = () => ($('directionsBox').hidden = true);
  $('writeBibleSearch').oninput = renderWriteBible;
  $('editor').addEventListener('input', debounce(() => {
    if (state.view === 'write' && state.aiTab === 'bible') renderWriteBible();
  }, 600));
  $('writeOpenBibleBtn').onclick = () => go('bible');
  $('focusBtn').onclick = () => toggleFocusMode(true);
  $('exitFocusBtn').onclick = () => toggleFocusMode(false);
  $('editorWidthBtn').onclick = async () => {
    if (!state.settings?.editor) return;
    const prev = state.settings.editor.fullWidth !== false;
    state.settings.editor.fullWidth = !prev;
    applySettings();
    try {
      state.settings = await api('/settings', { method: 'PUT', body: state.settings });
      applySettings();
    } catch (e) {
      state.settings.editor.fullWidth = prev;
      applySettings();
      toast('Could not save editor width: ' + e.message, 'err');
    }
  };
  $('undoAiBtn').onclick = undoLastAi;

  // bible
  $('graphChapterScope').onchange = renderStoryGraph;
  $('graphAutoLayout').onclick = async () => {
    const next = collectBible();
    delete next.graphLayout;
    try { await persistBible(state.book,next); }
    catch (error) { return toast(error.message,'err'); }
    graphControls.reset();
    renderStoryGraph();
    toast('Graph layout reset.', 'ok');
  };
  $('graphFocus').onchange = ()=>{
    graphSelectedNodeId = $('graphFocus').value;
    graphFilter='all';
    els('#graphFilters button').forEach(b=>b.classList.toggle('on',b.dataset.gfilter==='all'));
    renderStoryGraph();
  };
  $('graphFilters').onclick = (e) => {
    const btn = e.target.closest('[data-gfilter]');
    if (!btn) return;
    $('graphFocus').value = '';
    graphFilter = btn.dataset.gfilter;
    els('#graphFilters button').forEach((b) => b.classList.toggle('on', b === btn));
    renderStoryGraph();
  };
  $('view-bible').addEventListener('change', (e) => {
    const sel = e.target.closest('[data-delta-ch]');
    if (!sel) return;
    const entryEl = sel.closest('.entry');
    if (!entryEl) return;
    const prevCh = sel.dataset.prevCh || '';
    const collKey = entryEl.dataset.kind === 'character' ? 'characters' : 'locations';
    const item = state.book.bible[collKey]?.[+entryEl.dataset.i];
    if (prevCh && item) {
      const delta = {};
      for (const el of els('[data-df]', entryEl)) {
        const val = el.value.trim();
        if (!val) continue;
        if (el.dataset.df === 'relationships') {
          delta.relationships = val.split(',').map((s) => {
            const [type, target, ...rest] = s.split(':').map((x) => x.trim());
            return target ? { type: type || 'ally', target, note: rest.join(':').trim() } : null;
          }).filter(Boolean);
        } else {
          delta[el.dataset.df] = val;
        }
      }
      item.chapterStates ||= {};
      if (Object.keys(delta).length) item.chapterStates[prevCh] = delta;
      else delete item.chapterStates[prevCh];
    }
    sel.dataset.prevCh = sel.value;
    renderChapterDeltaFields(entryEl, entryEl.dataset.kind, +entryEl.dataset.i, sel.value);
  });
  $('view-bible').addEventListener('toggle', (e) => {
    const details = e.target;
    if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('entry-details')) return;
    const entry = details.closest('.entry');
    const cardId = entry?.dataset.cardId;
    if (cardId) {
      if (details.open) openBibleCards.add(cardId);
      else openBibleCards.delete(cardId);
    }
    const listId = entry?.parentElement?.id;
    if (listId) syncSectionToggleButton(listId);
  }, { capture: true });
  $('bibleCardFilter')?.addEventListener('input', applyBibleCardFilter);
  $('view-bible').addEventListener('click', async (e) => {
    const toggleAll = e.target.closest('[data-toggle-all]');
    if (toggleAll) {
      const listId = toggleAll.dataset.toggleAll;
      const expand = toggleAll.getAttribute('aria-expanded') !== 'true';
      for (const details of els(`#${listId} .entry-details`)) {
        details.open = expand;
        const cardId = details.closest('.entry')?.dataset.cardId;
        if (cardId) {
          if (expand) openBibleCards.add(cardId);
          else openBibleCards.delete(cardId);
        }
      }
      syncSectionToggleButton(listId);
      return;
    }
    const add = e.target.closest('[data-add]');
    if (add) {
      state.book.bible = identifyCards(collectBible());
      const key = add.dataset.add;
      state.book.bible[key] = state.book.bible[key] || [];
      const newCard = key === 'themeLinks'
        ? { id: `theme:${Date.now().toString(36)}`, name: '', category: 'Theme', color: CARD_COLORS[state.book.bible[key].length % CARD_COLORS.length], motif: '', statement: '', linkedEntities: [], linkedChapters: [], chapterNotes: {} }
        : { name: '', description: '' };
      state.book.bible[key].push(newCard);
      identifyCards(state.book.bible);
      if (newCard.id) openBibleCards.add(newCard.id);
      renderBible();
      const addedEl = els(`#${key === 'characters' ? 'charList' : key === 'locations' ? 'locList' : 'themeLinkList'} .entry`).at(-1);
      addedEl?.querySelector('input[data-f="name"]')?.focus();
      return;
    }
    const condenseBtn = e.target.closest('[data-card-condense]');
    if (condenseBtn) {
      const entryEl = condenseBtn.closest('.entry');
      if (!entryEl || !state.book) return;
      const kindMap = { character: 'characters', location: 'locations', themeLink: 'themeLinks' };
      const group = kindMap[entryEl.dataset.kind] || 'characters';
      const idx = +entryEl.dataset.i;
      const current = identifyCards(collectBible());
      const card = current[group]?.[idx];
      if (!card) return;
      const targetField = group === 'themeLinks' ? 'statement' : 'description';
      const content = String(card[targetField] || '').trim();
      if (!content) return toast(`Add a ${targetField} first before condensing.`, 'err');
      if (card.locked || card.locks?.includes(targetField)) return toast(`Unlock ${card.name || 'this card'} before condensing.`, 'err');
      const limits = budget(state.settings, 'review', state.model);
      if (!limits.model) return toast('Choose a model first.', 'err');
      const prevLabel = condenseBtn.textContent;
      condenseBtn.disabled = true;
      condenseBtn.textContent = 'Condensing…';
      try {
        const res = await api('/story/condense', {
          method: 'POST',
          body: {
            model: limits.model,
            field: group,
            name: card.name || 'Untitled',
            content,
            temperature: Number($('bibleTemp')?.value ?? 0.1),
            allowSameLength: true,
          },
        });
        if (res?.text && confirm(`Replace ${targetField} for "${card.name || 'this card'}"?\n\n${res.text}`)) {
          card[targetField] = res.text.trim();
          await persistBible(state.book, current, true);
          renderBible();
          renderContext();
          toast('Card condensed and saved.', 'ok');
        }
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        condenseBtn.disabled = false;
        condenseBtn.textContent = prevLabel;
      }
      return;
    }
    const relAdd = e.target.closest('[data-rel-add]');
    if (relAdd) {
      state.book.bible = collectBible();
      const entryEl = relAdd.closest('.entry');
      const kindKey = entryEl.dataset.kind === 'character' ? 'characters' : 'locations';
      const relKey = relAdd.dataset.relAdd;
      const item = state.book.bible[kindKey]?.[+entryEl.dataset.i];
      if (item) {
        item[relKey] ||= [];
        item[relKey].push({ type: entryEl.dataset.kind === 'character' ? 'friend' : 'connects to', target: '', note: '' });
        if (item.id) openBibleCards.add(item.id);
        renderBible();
        const details = els(`#${entryEl.dataset.kind === 'character' ? 'charList' : 'locList'} .entry`)[+entryEl.dataset.i]?.querySelector('.card-details');
        if (details) details.open = true;
      }
      return;
    }
    const relRm = e.target.closest('[data-rel-rm]');
    if (relRm) {
      relRm.closest('.rel-row')?.remove();
      return;
    }
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      e.preventDefault();
      e.stopPropagation();
      const entry = rm.closest('.entry');
      if (!entry || !state.book) return;
      const kindMap = { character: 'characters', location: 'locations', themeLink: 'themeLinks' };
      const kind = kindMap[entry.dataset.kind] || 'locations';
      const idx = +entry.dataset.i;
      const next = identifyCards(collectBible());
      const removed = next[kind]?.[idx];
      if (!removed) return;
      if ((removed.locked || removed.locks?.length) && !confirm(`"${removed.name || 'This card'}" has protections enabled. Remove it anyway?`)) {
        return;
      }
      rm.disabled = true;
      next[kind].splice(idx, 1);
      if (removed.id) {
        openBibleCards.delete(removed.id);
        if (next.graphLayout) delete next.graphLayout[removed.id];
      }
      if (kind === 'themeLinks' && Array.isArray(next.themes) && /theme/i.test(removed.category || 'Theme')) {
        const names = [removed.name, ...(removed.aliases || [])].map(identity).filter(Boolean);
        next.themes = next.themes.filter((t) => !names.includes(identity(t)));
      }
      try {
        await persistBible(state.book, next, true);
        renderBible();
        renderQuote();
        renderContext();
        toast('Removed ' + (removed.name || 'card') + '.', 'ok');
      } catch (err) {
        rm.disabled = false;
        toast(err.message, 'err');
      }
    }
  });
  $('saveBibleBtn').onclick = saveBible;
  if ($('saveBibleTopBtn')) $('saveBibleTopBtn').onclick = saveBible;
  $('foldMemoryBtn').onclick = foldEverything;
  $('visualBibleBtn').onclick = buildVisualBible;

  // picture books
  $('ill-prompt-btn').onclick = writeArtPrompt;
  $('ill-draw-btn').onclick = drawSpread;
  $('ill-cancel-btn').onclick = stopDrawing;
  $('ill-art').addEventListener('change', saveSpreadArt);
  $('ill-prompt').addEventListener('change', saveSpreadArt);
  $('illusPreview').onclick = (e) => { if (e.target.closest('[data-redraw]')) drawSpread(); };

  // notes
  $('notesPad').oninput = () => {
    state.book.notes = $('notesPad').value;
    $('notesSaved').textContent = 'saving…';
    queueField(state.book, 'notes', 800);
  };

  // export
  wireContextInspector();
  wireOrganizeModal();
  wireOutlineFacts();
  $('exportBtn').onclick = () => go('export');
  $('exportEpubBtn').onclick = doExport;
}

boot();
