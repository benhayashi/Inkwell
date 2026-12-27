import { budget, estimatedTokens } from './budget.js';
import { localModel } from './manuscript.js';

const $ = id => document.getElementById(id);

// Respect paragraph breaks, then word boundaries. Offsets map directly to the
// editor selection so the author can inspect the evidence before rewriting.
export function sections(text, limit) {
  const result = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit * 4);
    while (estimatedTokens(text.slice(start, end)) > limit) {
      end = start + Math.floor((end - start) * 0.85);
    }
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n', end - 1);
      const cut = paragraph > start + (end - start) / 2 ? paragraph : text.lastIndexOf(' ', end - 1);
      if (cut > start + (end - start) / 2) end = cut + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    if (end <= start) throw new Error('Review context is too small.');
    if (text.slice(start, end).trim()) result.push({ start, end });
    start = end;
  }
  return result;
}

// Include every chapter in a bounded outline, even when the novel is longer
// than the window. Favor the nearby transition and recent observed events.
export function storyContext(book, reports, position, tokens) {
  const all = book.outline.chapters;
  const review = book.review;
  const title = all[position].title || 'Untitled';
  const limit = Math.max(128, tokens * 2);
  const max = Math.max(12, Math.floor(limit * 0.3 / all.length));
  const outline = all.map((ch, i) => (i + 1) + ' ' + ch.title + ' ' + (ch.summary || ''));
  // Retain a small chronological index as well as the detailed previous scene.
  const events = reports.map(r => r.recap);
  const allowance = Math.max(8, Math.floor(limit * 0.15 / Math.max(events.length, 1)));
  const index = events.map(line => line.slice(0, allowance)).join(' · ').slice(0, limit * 0.2);
  const memory = JSON.stringify(book.bible || {});
  return [
    'Reviewing ' + (position + 1) + ' · ' + title.slice(0, 140),
    'Editorial brief: ' + (review.brief || 'Check pacing, continuity and scene transitions.').slice(0, limit * 0.15),
    'Story bible: ' + memory.slice(0, limit * 0.15),
    'Planned outline: ' + outline.map(line => line.slice(0, max)).join('\n').slice(0, limit * 0.35),
    'Earlier sections: ' + index,
    'Most recent event: ' + (events.at(-1) || '').slice(0, limit * 0.12),
    'Next chapter: ' + (outline[position + 1] || 'End of manuscript').slice(0, limit * 0.08),
  ].join('\n');
}

export function setupReview({ state, api, flush, edit, toast }) {
  let operation;
  const list = $('reviewList');
  const status = $('reviewStatus');
  const start = $('reviewRun');
  const stop = $('reviewStop');
  const form = $('reviewForm');
  const brief = $('reviewBrief');
  const count = $('reviewSize');
  const scope = $('reviewScope');
  function limits() { return budget(state.settings, 'review', state.model); }

  function chunks(ch) {
    const b = limits();
    return sections(ch.content || '', sectionLimit(b));
  }

  function sectionLimit(b) {
    const available = Math.floor((b.context - b.output - 1024) * 0.55);
    return Math.max(128, Math.min(Number(count.value) || 3000, 12000, available));
  }

  function statusLine() {
    const b = limits();
    const all = state.book.outline.chapters;
    const selected = all.filter(ch => !scope.value || ch.id === scope.value);
    const n = selected.reduce((sum, ch) => sum + chunks(ch).length, 0);
    $('reviewEstimate').textContent = (b.model || 'Choose an Ollama model') + ' · ' +
      n + (n === 1 ? ' section' : ' sections') + ' · up to ' +
      sectionLimit(b) +
      ' input tokens per section · ' + b.output + ' response tokens';
    start.disabled = !n || !localModel(b.model) || !!operation;
  }

  function render() {
    const book = state.book;
    const all = book.outline.chapters;
    book.review ||= {};
    const data = book.review;
    list.replaceChildren();
    brief.value = data.brief || '';
    count.value = data.size || 3000;
    scope.replaceChildren(new Option('Entire manuscript', ''));
    all.forEach((ch, i) => scope.add(new Option((i + 1) + '. ' + ch.title, ch.id)));
    if (all.some(ch => ch.id === data.scope)) scope.value = data.scope;
    status.textContent = '';
    statusLine();
    results();
  }

  function basis(book) {
    return fingerprint(JSON.stringify([book.bible, book.outline.chapters.map(ch =>
      [ch.id, ch.title, ch.summary, fingerprint(ch.content || '')])]));
  }

  function results() {
    const book = state.book;
    const data = book.review;
    const current = basis(book);
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(node => node.dataset.chapter));
    list.replaceChildren();
    for (const ch of book.outline.chapters) {
      const entry = data.chapters?.[ch.id];
      if (!entry) continue;
      const stale = entry.source !== fingerprint(ch.content) || entry.brief !== data.brief;
      const changed = entry.basis !== current;
      const row = document.createElement('details');
      row.className = 'report';
      row.dataset.chapter = ch.id;
      row.open = expanded.has(ch.id);
      const heading = document.createElement('summary');
      heading.textContent = ch.title + ' · ' + (stale ? 'Needs review' : entry.parts.length + '/' + entry.total + ' sections') +
        ' · ' + entry.model + (changed && !stale ? ' · story context changed' : '');
      row.append(heading);
      if (data.savedNotes?.[ch.id]) {
        const old = document.createElement('p');
        old.textContent = 'Earlier revision notes · ' + data.savedNotes[ch.id];
        row.append(old);
      }
      for (const [i, part] of entry.parts.entries()) {
        const section = document.createElement('article');
        section.innerHTML = '<h3></h3><p></p><p></p><p></p><label>Revision notes<textarea rows="3"></textarea></label>' +
          '<button class="btn ghost sm">Open in Write</button>';
        section.querySelector('h3').textContent = 'Section ' + (i + 1) + ' · ' + part.recap;
        const [flow, continuity, suggestion] = section.querySelectorAll('p');
        flow.textContent = 'Flow · ' + part.flow;
        continuity.textContent = 'Continuity · ' + (part.continuity || 'No issue reported');
        suggestion.textContent = 'Proposed edit · ' + part.edit;
        const notes = section.querySelector('textarea');
        notes.value = part.notes;
        notes.oninput = () => { part.notes = notes.value; };
        const open = section.querySelector('button');
        open.disabled = stale || !!operation;
        open.onclick = async () => {
          await save(book);
          edit(ch.id, part);
        };
        row.append(section);
      }
      if (!stale && entry.parts.length === entry.total) {
        const use = document.createElement('button');
        use.className = 'btn ghost sm';
        use.textContent = 'Use recaps in chapter outline';
        use.disabled = !!operation;
        use.onclick = async () => {
          const text = entry.parts.map(part => part.recap).join(' ');
          if (!confirm('Replace the outline summary for ' + ch.title + '?\n\n' + text)) return;
          const all = book.outline.chapters.map(({ content, ...item }) =>
            item.id === ch.id ? { ...item, summary: text } : item);
          await api('/books/' + book.meta.id + '/outline', {
            method: 'PUT', body: { ...book.outline, chapters: all },
          });
          ch.summary = text;
          toast('Summary saved to the outline.', 'ok');
        };
        row.append(use);
      }
      list.append(row);
    }
  }

  async function save(book = state.book) {
    if (!book?.review) return;
    await api('/books/' + book.meta.id + '/review', { method: 'PUT', body: book.review });
  }

  function update() {
    state.book.review.brief = brief.value;
    state.book.review.size = +count.value;
    statusLine();
  }

  brief.oninput = update;
  brief.onchange = results;
  count.oninput = update;
  scope.onchange = () => { state.book.review.scope = scope.value; statusLine(); };
  $('saveReview').onclick = async () => { await save(); toast('Review saved.', 'ok'); };
  stop.onclick = () => operation?.abort();
  start.onclick = async () => {
    if (operation) return;
    const book = state.book;
    const b = limits();
    if (!localModel(b.model)) return toast('Choose a local review model.', 'err');
    if (!count.reportValidity() || !brief.reportValidity()) return;
    update();
    const data = book.review;
    data.chapters ||= {};
    const all = book.outline.chapters;
    const outlineKey = basis(book);
    const controller = new AbortController();
    operation = controller;
    form.disabled = true;
    stop.hidden = false;
    $('reviewList').inert = true;
    const previous = [];

    try {
      await flush();
      await save(book);
      for (const [index, ch] of all.entries()) {
        const parts = chunks(ch);
        if (!parts.length) continue;
        const source = fingerprint(ch.content);
        const signature = JSON.stringify([b, count.value, data.brief, source, outlineKey]);
        let entry = data.chapters[ch.id];
        if (scope.value && scope.value !== ch.id) {
          if (index < all.findIndex(c => c.id === scope.value) && entry?.source === source) previous.push(...entry.parts);
          continue;
        }
        if (entry?.signature !== signature) {
          if (entry?.parts.some(part => part.notes !== [part.continuity, part.edit].filter(Boolean).join('\n'))) {
            data.savedNotes ||= {};
            data.savedNotes[ch.id] = entry.parts.map(part => part.notes).join('\n\n');
          }
          entry = { source, signature, basis: outlineKey, model: b.model, brief: data.brief, parts: [], total: parts.length };
        }
        previous.push(...entry.parts);
        for (let i = entry.parts.length; i < parts.length; i++) {
          const { start, end } = parts[i];
          status.textContent = 'Reviewing ' + ch.title + ' · section ' + (i + 1) + ' of ' + parts.length;
          const context = storyContext(book, previous, index, Math.floor((b.context - b.output - 1024) * 0.39));
          const report = await api('/review/section', {
            method: 'POST', signal: controller.signal,
            body: { model: b.model, context, passage: ch.content.slice(start, end) },
          });
          if (controller.signal.aborted) return;
          const part = { ...report, start, end, notes: [report.continuity, report.edit].filter(Boolean).join('\n') };
          entry.parts.push(part);
          data.chapters[ch.id] = entry;
          previous.push(part);
          await save(book);
          if (controller.signal.aborted || state.book !== book) return;
          results();
        }
      }
      status.textContent = 'Review complete. Open a chapter below to edit the notes.';
    } catch (e) {
      status.textContent = controller.signal.aborted ? 'Stopped. Saved sections are ready to resume.' : e.message;
    } finally {
      operation = null;
      form.disabled = false;
      stop.hidden = true;
      list.inert = false;
      if (book === state.book) { results(); statusLine(); }
    }
  };
  return { render, save, stop: () => operation?.abort(), busy: () => !!operation };
}

// A same-length rewrite invalidates the report just as an insertion does.
function fingerprint(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return text.length + '-' + (value >>> 0).toString(36);
}
