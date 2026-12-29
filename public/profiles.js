import { budget, tasks } from './budget.js';
import { localModel } from './manuscript.js';

const $ = id => document.getElementById(id);
const nf = value => Number(value).toLocaleString();
const gib = value => (value / 1024 ** 3).toFixed(1) + ' GiB';

export function setupProfiles({ api, state, currentChapter, toast, flush }) {
  const rows = new Map();
  let lastRecommendation = null;
  $('resetProfiles').onclick = () => {
    for (const row of rows.values()) {
      row.reset();
      row.box.open = false;
    }
  };

  async function refreshAdvisor() {
    const catEl = $('advisorCategory');
    const ratEl = $('advisorRationale');
    const sumEl = $('advisorSummary');
    if (!catEl || !ratEl || !sumEl) return;
    const model = $('set-model')?.value || state.model || '';
    const override = catEl.value || 'auto';
    ratEl.textContent = 'Analyzing model capabilities…';
    sumEl.textContent = '';
    try {
      const rec = await api('/models/recommend', {
        method: 'POST',
        body: { model, categoryOverride: override },
      });
      lastRecommendation = rec;
      ratEl.textContent = rec.rationale;
      const g = rec.recommended?.grains || {};
      sumEl.textContent = `Recommended: chunk mode "${rec.recommended.chunkMode}" · section ${nf(rec.recommended.chunkTokens)} tok · grains (memory ${nf(g.memory)} / macro ${nf(g.macro)} / scene ${nf(g.scene)} / craft ${nf(g.micro)}) · batched lenses ${rec.recommended.batchLenses ? 'ON' : 'OFF'} · targeted edits ON`;
    } catch (e) {
      ratEl.textContent = 'Could not analyze model: ' + e.message;
    }
  }

  async function refreshDiagnostics() {
    const sumEl = $('diagSummary');
    if (!sumEl) return;
    try {
      const info = await api('/logs/summary');
      const bits = [
        `${nf(info.totalEntries)} calls logged`,
        `${info.truncations} truncated`,
        `${info.errors} errors`,
        info.avgGenTokPerSec ? `${info.avgGenTokPerSec} avg tok/s` : '',
        info.avgPromptTokPerSec ? `${info.avgPromptTokPerSec} prompt tok/s` : '',
      ].filter(Boolean);
      const flagsText = info.flags?.length ? ' · Flags: ' + info.flags.join(' | ') : '';
      sumEl.textContent = `${bits.join(' · ')} · File: ${info.logPath}${flagsText}`;
    } catch (e) {
      sumEl.textContent = 'Diagnostics unavailable: ' + e.message;
    }
  }

  if ($('advisorCategory')) {
    $('advisorCategory').onchange = () => {
      state.settings.modelAdvisor = { category: $('advisorCategory').value };
      refreshAdvisor();
    };
  }
  if ($('advisorApplyBtn')) {
    $('advisorApplyBtn').onclick = () => {
      if (!lastRecommendation?.recommended) return toast('Pick a model or category first.', 'err');
      const rec = lastRecommendation.recommended;
      $('set-chunk').value = rec.chunkTokens;
      $('set-ctx').value = rec.context;
      for (const [task, prof] of Object.entries(rec.profiles || {})) {
        const row = rows.get(task);
        if (!row) continue;
        row.applyPreset(prof);
      }
      if (state.book?.review) {
        state.book.review.chunkMode = rec.chunkMode;
        state.book.review.batchLenses = rec.batchLenses;
        state.book.review.targetedRewrite = rec.targetedRewrite;
      }
      toast(`Applied ${lastRecommendation.categoryLabel} recommendations. Click Save settings to keep.`, 'ok');
    };
  }
  if ($('diagExportMd')) {
    $('diagExportMd').onclick = async () => {
      const res = await fetch('/api/logs/export?format=markdown');
      if (!res.ok) return toast('Could not export diagnostic report.', 'err');
      download(await res.blob(), 'inkwell-ai-diagnostics.md');
    };
  }
  if ($('diagExportJsonl')) {
    $('diagExportJsonl').onclick = async () => {
      const res = await fetch('/api/logs/export?format=jsonl');
      if (!res.ok) return toast('Could not export performance log.', 'err');
      download(await res.blob(), 'inkwell-perf-log.jsonl');
    };
  }
  if ($('diagClearBtn')) {
    $('diagClearBtn').onclick = async () => {
      if (!confirm('Clear all recorded performance telemetry logs?')) return;
      await api('/logs', { method: 'DELETE' });
      refreshDiagnostics();
      toast('Performance logs cleared.', 'ok');
    };
  }

  function open() {
    const root = $('modelProfiles');
    root.replaceChildren();
    rows.clear();
    const available = () => state.models.filter(m => localModel(m.name) && !/embed/i.test(m.name + ' ' + (m.family || '')));
    for (const [task, label] of Object.entries(tasks)) {
      const initial = budget(state.settings, task, state.model);
      const box = document.createElement('details');
      box.className = 'model-task';
      box.dataset.task = task;
      box.innerHTML = '<summary><b></b><span></span></summary>' +
        '<label>Installed model<select></select></label>' +
        '<div class="model-knobs"><label>Context tokens<input type="number" min="2048" step="1" max="1048576"></label>' +
        '<label>Response tokens<input type="number" min="128" step="1" max="131072"></label>' +
        '<label>Thinking<select></select></label></div>' +
        '<div class="model-reading"></div><meter min="0" max="100"></meter><p aria-live="polite"></p>';
      const [model, think] = box.querySelectorAll('select');
      const [context, output] = box.querySelectorAll('input');
      const readout = box.querySelector('.model-reading');
      const message = box.querySelector('p');
      const meter = box.querySelector('meter');
      const description = box.querySelector('summary span');
      box.querySelector('summary b').textContent = label;
      function fillOptions(selected) {
        model.replaceChildren(new Option('Follow top bar', ''));
        for (const item of available()) {
          model.add(new Option(item.server + ' · ' + item.name.replace(/^[^:]+::/, ''), item.name));
        }
        if (selected && !available().some(item => item.name === selected)) {
          model.add(new Option('Unavailable · ' + selected, selected));
        }
        model.value = selected;
      }
      fillOptions(state.settings.profiles?.[task]?.model || '');
      context.value = initial.context;
      output.value = initial.output;
      let details = {};
      let error = '';
      let changed = false;
      let reset = false;
      function clearTask() {
        reset = true;
        changed = false;
        model.value = '';
        const defaults = budget({ ...state.settings, profiles: {} }, task, state.model);
        context.value = defaults.context;
        output.value = defaults.output;
        inspect();
      }
      function modes(selected) {
        think.replaceChildren(new Option('Auto', 'auto'));
        const hasBoolFalse = (details.thinking || []).includes(false);
        for (const value of details.thinking || []) {
          if (value === 'off' && hasBoolFalse && selected !== 'off') continue;
          think.add(new Option(value === true ? 'On' : value === false ? 'Off' : String(value), String(value)));
        }
        if (selected !== 'auto' && ![...think.options].some(o => o.value === selected)) {
          think.add(new Option('Unavailable · ' + selected, selected));
        }
        think.value = selected;
      }
      function read() {
        return { model: model.value, context: Number(context.value), output: Number(output.value), thinking: think.value };
      }
      function draw() {
        const p = read();
        const limits = budget({ profiles: { [task]: p } }, task, $('set-model').value, details.maximum);
        const item = available().find(m => m.name === limits.model);
        description.textContent = (p.model || 'Top bar') + ' · ' + nf(p.context) + ' / ' + nf(p.output);
        meter.value = Math.min(100, 100 * p.output / Math.max(p.context, 1));
        const facts = [item?.size && gib(item.size) + ' on disk',
          details.maximum && nf(details.maximum) + ' max tokens',
          details.loadedContext && nf(details.loadedContext) + ' loaded',
          details.vram && gib(details.vram) + ' in VRAM'];
        readout.textContent = facts.filter(Boolean).join(' · ') || error || 'Inspecting model…';
        const mode = p.thinking !== 'auto' && details.thinking && !details.thinking.some(v => String(v) === p.thinking);
        const problem = limits.error || (mode && 'Choose an available thinking mode.') ||
          (details.chat === false && 'Select a text generation model.') ||
          (!context.checkValidity() || !output.checkValidity() || !p.output || !p.context ? 'Check token values.' : '');
        message.classList.toggle('bad', !!problem);
        message.textContent = problem || ('≈ ' + nf(limits.inputWords) + ' words in · ≈ ' +
          nf(limits.outputWords) + ' words out' + (task === 'review' ? ' · one call per section' : '') +
          (details.thinking?.length ? '' : ' · automatic thinking only'));
        return problem;
      }
      async function inspect(mode = 'auto') {
        const name = model.value || $('set-model').value;
        const item = available().find(m => m.name === name);
        details = {};
        error = item ? '' : 'Choose an installed local model for task controls.';
        modes(mode);
        draw();
        if (!item) return;
        try {
          const result = await api('/models/inspect', { method: 'POST', body: { model: name } });
          if ((model.value || $('set-model').value) !== name) return;
          details = result;
          modes(think.value || mode);
        } catch (e) { error = e.message; }
        draw();
      }
      box.oninput = () => { changed = true; draw(); };
      model.onchange = () => { changed = true; inspect(); };
      const test = document.createElement('button');
      const result = document.createElement('p');
      test.className = 'btn ghost sm';
      test.type = 'button';
      test.textContent = 'Measure speed';
      result.setAttribute('role', 'status');
      box.append(test, result);
      test.onclick = async () => {
        const profile = read();
        const name = profile.model || $('set-model').value;
        const issue = draw();
        if (issue) return;
        if (!localModel(name)) return toast('Select a local model first.', 'err');
        test.disabled = true;
        result.textContent = 'Loading model and timing a short sample…';
        try {
          const sample = await api('/models/sample', { method: 'POST', body: { model: name, profile } });
          if (JSON.stringify(profile) !== JSON.stringify(read())) return;
          details = sample;
          draw();
          const stats = sample.stats;
          if (!stats?.rate) throw new Error('This runner did not report generation timing.');
          const seconds = profile.output / stats.rate;
          result.textContent = name + ' · ' + stats.rate.toFixed(1) + ' tokens/s · ' +
            stats.generated + ' tokens produced ' + sample.words + ' visible words in ' +
            stats.seconds.toFixed(1) + ' s. At this speed, the full response budget takes ≈ ' +
            Math.ceil(seconds) + ' s plus prompt processing and model loading.';
        } catch (e) { result.textContent = e.message; }
        finally { test.disabled = false; }
      };
      box.addEventListener('input', () => { result.textContent = ''; });
      function applyPreset(prof) {
        reset = false;
        changed = true;
        if (prof.context) context.value = prof.context;
        if (prof.output) output.value = prof.output;
        if (prof.thinking) modes(prof.thinking);
        draw();
      }
      rows.set(task, { fillOptions, read, draw, box, inspect, reset: clearTask, applyPreset, enabled: () => changed || (!reset && !!state.settings.profiles?.[task]) });
      root.append(box);
      inspect(initial.thinking);
    }
    if ($('advisorCategory')) {
      $('advisorCategory').value = state.settings.modelAdvisor?.category || 'auto';
    }
    refreshAdvisor();
    refreshDiagnostics();
  }

  $('set-model').addEventListener('change', () => {
    for (const row of rows.values()) if (!row.read().model) row.inspect();
    refreshAdvisor();
  });

  function collect() {
    const profiles = {};
    for (const [task, row] of rows) {
      if (!row.enabled()) continue;
      const problem = row.draw();
      if (problem) {
        row.box.open = true;
        row.box.scrollIntoView({ block: 'center' });
        throw new Error(tasks[task] + ' · ' + problem);
      }
      profiles[task] = row.read();
    }
    return profiles;
  }

  function showBudget() {
    const ch = currentChapter();
    const target = $('chapterBudget');
    target.hidden = !ch;
    if (!ch) return;
    const editor = $('editor');
    const selection = editor.value.slice(editor.selectionStart, editor.selectionEnd);
    const words = (selection || editor.value).match(/\S+/g)?.length || 0;
    const b = budget(state.settings, selection ? 'refine' : 'draft', state.model);
    const nearby = state.settings.context?.localWords || 350;
    const prefix = selection ? editor.value.slice(0, editor.selectionStart) : editor.value;
    const input = Math.min(nearby, (prefix.match(/\S+/g) || []).length);
    const extra = selection && words > b.outputWords ? ' · Split this passage for a similar-length revision.' : '';
    target.textContent = (selection ? 'Selection' : 'Chapter') + ' · ' + nf(words) + ' words   /   ' +
      b.model + ' · ≈ ' + nf(b.inputWords) + ' words in · ≈ ' + nf(b.outputWords) + ' out' +
      ' · ' + nf(input) + ' preceding words' + extra;
    target.title = 'Estimates include room for instructions. The story bible and surrounding text also use input space.';
  }

  const safe = fn => async () => {
    try { await fn(); } catch (e) { toast(e.message, 'err'); }
  };
  function download(blob, name) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name.replace(/[\\/:*?"<>|]/g, '_');
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  for (const single of [true, false]) {
    $(single ? 'textChapter' : 'textBook').onclick = safe(async () => {
      const { outline, meta } = state.book;
      const chapter = outline.chapters.find(ch => ch.id === $('textChoice').value);
      const text = single ? chapter.content : outline.chapters.map(ch => ch.title + '\n\n' + ch.content).join('\n\n\n');
      download(new Blob([text], { type: 'text/plain;charset=utf-8' }), (single ? chapter.title : meta.title) + '.txt');
    });
  }
  for (const scope of ['settings', 'library', 'book']) {
    $('backup-' + scope).onclick = safe(async () => {
      await flush();
      const id = scope === 'book' ? '&id=' + encodeURIComponent(state.book.meta.id) : '';
      const response = await fetch('/api/backup?format=sqlite&scope=' + scope + id);
      if (!response.ok) throw new Error((await response.json()).error);
      download(await response.blob(), (id ? state.book.meta.title : 'inkwell-' + scope) + '.sqlite');
    });
  }
  $('restoreBackup').onclick = safe(async () => {
    const file = $('backupFile').files[0];
    if (!file) return toast('Choose an Inkwell backup first.', 'err');
    if (!confirm('Import and reload? Books are added as copies. Settings or library imports replace preferences and disable cloud access.')) return;
    await flush();
    const response = await fetch('/api/backup/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || response.statusText);
    location.reload();
  });
  function refreshModels() {
    for (const row of rows.values()) {
      const profile = row.read();
      row.fillOptions(profile.model);
      row.inspect(profile.thinking);
    }
    refreshAdvisor();
  }

  return { refreshModels, open, collect, showBudget };
}
