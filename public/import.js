import { splitManuscript, passages, localModel } from './manuscript.js';

export function setupImport({ api, selectedModel, onCreated, onError }) {
  const $ = id => document.getElementById(id);
  const dialog = $('importDialog');
  const file = $('importFile');
  const title = $('importTitle');
  const mode = $('importMode');
  const preview = $('importPreview');
  const status = $('importStatus');
  const extract = $('extractBtn');
  const save = $('importSave');
  let source = '';
  let chapters = [];
  let model;
  let analysis;
  let saving = false;

  function refresh() {
    const busy = saving || !!analysis;
    $('importSource').disabled = busy;
    $('importClose').disabled = saving;
    $('importCancel').disabled = saving;
    $('importCancel').textContent = analysis ? 'Stop extraction' : 'Cancel';
    preview.inert = busy;
    extract.disabled = busy || !model || !chapters.length || chapters.every(ch => ch.complete);
    save.disabled = busy || !title.value.trim() || !chapters.length;
  }

  $('importBtn').onclick = () => {
    model = selectedModel();
    if (!localModel(model)) model = null;
    $('importHint').textContent = model
      ? 'Optional · Send each section to ' + model + ' via Ollama. Review the summaries and beats before saving.'
      : 'Select a local Ollama model in the top bar for automatic summaries and beats. You can also outline by hand.';
    refresh();
    dialog.showModal();
  };

  function cancel() {
    if (analysis) analysis.abort();
    else if (!saving) dialog.close();
  }
  dialog.oncancel = event => { event.preventDefault(); cancel(); };
  $('importClose').onclick = $('importCancel').onclick = cancel;

  function renderPreview() {
    extract.textContent = 'Extract outline';
    preview.replaceChildren();
    status.textContent = '';
    chapters = [];
    if (source) {
      try { chapters = splitManuscript(source, mode.value); }
      catch (error) { status.textContent = error.message; }
    }
    chapters.forEach((ch, i) => {
      const row = document.createElement('details');
      row.innerHTML = '<summary></summary><label>Chapter title<input required></label>' +
        '<pre></pre><label>Summary<textarea rows="3"></textarea></label>' +
        '<label>Story beats, one per line<textarea rows="4"></textarea></label>';
      const name = row.querySelector('input');
      const [summary, beats] = row.querySelectorAll('textarea');
      const label = row.querySelector('summary');
      const words = (ch.content.match(/\S+/g) || []).length.toLocaleString();
      function updateLabel() {
        label.textContent = (i + 1) + '. ' + (ch.title || 'Untitled') + ' · ' + words + ' words';
      }
      ch.originalTitle = ch.title;
      name.value = ch.title;
      name.oninput = () => { ch.title = name.value.trim(); updateLabel(); };
      summary.oninput = () => { ch.summary = summary.value; };
      beats.oninput = () => { ch.beats = beats.value.split('\n').map(b => b.trim()).filter(Boolean); };
      row.querySelector('pre').textContent = ch.content;
      row.open = i === 0;
      updateLabel();
      preview.append(row);
    });
    if (chapters.length) {
      const count = chapters.length === 1 ? '1 chapter' : chapters.length + ' chapters';
      status.textContent = count + ' detected. Check the breaks before saving.';
    }
    refresh();
  }

  file.onchange = async () => {
    const input = file.files[0];
    source = '';
    title.value = '';
    renderPreview();
    if (!input) return;
    try {
      if (input.size > 4 * 1024 * 1024) throw new Error('Choose a file up to 4 MB.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer());
      if (file.files[0] !== input) return;
      source = text;
      title.value = input.name.replace(/\.[^.]+$/, '');
      renderPreview();
    } catch (error) {
      if (file.files[0] !== input) return;
      status.textContent = 'Could not read file. Use UTF-8 text or Markdown. ' + error.message;
    }
  };
  title.oninput = refresh;
  mode.onchange = () => {
    if (chapters.some(ch => ch.summary || ch.beats.length || ch.title !== ch.originalTitle) &&
        !confirm('Changing the breaks clears the outline preview. Continue?')) {
      mode.value = mode.dataset.previous || 'auto';
      return;
    }
    mode.dataset.previous = mode.value;
    renderPreview();
  };

  extract.onclick = async () => {
    analysis = new AbortController();
    refresh();
    try {
      for (const [i, ch] of chapters.entries()) {
        if (ch.complete) continue;
        const sections = passages(ch.content);
        const row = preview.children[i];
        const [summary, beats] = row.querySelectorAll('textarea');
        for (let j = ch.processed || 0; j < sections.length; j++) {
          status.textContent = 'Chapter ' + (i + 1) + ' of ' + chapters.length +
            ' · Section ' + (j + 1) + ' of ' + sections.length;
          const data = await api('/plan/extract', {
            method: 'POST', body: { model, passage: sections[j] }, signal: analysis.signal,
          });
          ch.summary = [ch.summary, data.summary].filter(Boolean).join('\n');
          ch.beats.push(...data.beats);
          ch.processed = j + 1;
          summary.value = ch.summary;
          beats.value = ch.beats.join('\n');
        }
        ch.complete = true;
      }
      status.textContent = 'Outline ready. Edit the summaries and beats below, then create your book.';
    } catch (error) {
      status.textContent = (analysis.signal.aborted ? 'Extraction stopped.' : error.message) +
        ' You can resume or save the chapters as they are.';
      extract.textContent = 'Resume extraction';
    } finally {
      analysis = null;
      refresh();
    }
  };

  save.onclick = async () => {
    const invalid = chapters.findIndex(ch => !ch.title);
    if (invalid >= 0) {
      preview.children[invalid].open = true;
      preview.children[invalid].querySelector('input').focus();
      status.textContent = 'Give chapter ' + (invalid + 1) + ' a title.';
      return;
    }
    const body = {
      title: title.value.trim(),
      chapters: chapters.map(({ title, content, summary, beats }) => ({ title, content, summary, beats })),
    };
    if (new Blob([JSON.stringify(body)]).size > 10 * 1024 * 1024) {
      status.textContent = 'Manuscript and outline exceed the 10 MB request limit. Import in smaller volumes.';
      return;
    }
    saving = true;
    refresh();
    status.textContent = 'Saving manuscript…';
    try {
      const meta = await api('/books/import', { method: 'POST', body });
      dialog.close();
      file.value = title.value = source = '';
      mode.value = mode.dataset.previous = 'auto';
      extract.textContent = 'Extract outline';
      renderPreview();
      try { await onCreated(meta.id); }
      catch (error) { onError('Book saved. Reload the library to open it. ' + error.message); }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      saving = false;
      refresh();
    }
  };
}
