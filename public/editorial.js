import { estimatedTokens } from './budget.js';

export function fingerprint(text = '') {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return text.length + '-' + (value >>> 0).toString(36);
}

export function clip(text, tokens) {
  if (tokens <= 0) return '';
  let out = text.slice(0, Math.floor(tokens * 3.5));
  while (estimatedTokens(out) > tokens) out = out.slice(0, Math.floor(out.length * 0.8));
  return out;
}

export function ledgerContext(book, index, tokens) {
  const chapters = book.outline.chapters;
  const entries = chapters.map(ch => book.review.memory?.[ch.id]?.facts);
  const last = entries.filter(Boolean).at(-1);
  if (!last) return '';
  const prior = entries.slice(0, index).filter(Boolean).at(-1);
  const share = Math.floor(tokens * 0.35 / chapters.length);
  const lines = entries.map((facts, i) => facts && clip((i + 1) + '. ' + facts.summary, share)).filter(Boolean);
  return clip([
    'Whole book (includes later events): ' + clip(JSON.stringify(last), tokens * 0.36),
    'Before this chapter: ' + clip(JSON.stringify(prior || {}), tokens * 0.19),
    'Chapter summaries: ' + lines.join('\n'),
    'This chapter: ' + clip(entries[index]?.summary || '', tokens * 0.08),
  ].join('\n'), tokens);
}

export async function buildMemory({ book, b, chunks, request, progress, save }) {
  const memory = book.review.memory ||= {};
  let prior = {};
  let chain = fingerprint(JSON.stringify(b));
  for (const [index, ch] of book.outline.chapters.entries()) {
    const parts = chunks(ch);
    if (!parts.length) { delete memory[ch.id]; continue; }
    const source = fingerprint(ch.content);
    chain = fingerprint(JSON.stringify([chain, ch.id, ch.title, source, parts]));
    if (memory[ch.id]?.key !== chain) memory[ch.id] = { key: chain, source, done: 0, total: parts.length };
    const entry = memory[ch.id];
    for (let i = entry.done; i < parts.length; i++) {
      const { start, end } = parts[i];
      const passage = ch.content.slice(start, end);
      const allowance = b.context - b.output - estimatedTokens(passage) - 1024;
      const { summary, ...priorFacts } = prior;
      const context = 'Chapter ' + (index + 1) + ', part ' + (i + 1) + ': ' + clip(ch.title, 60) +
        '\n' + (i ? 'This chapter so far' : 'Previous chapter, start a new summary') +
        '\n' + clip(JSON.stringify(entry.facts || priorFacts), allowance - 80);
      progress('Summarizing', ch, i, parts.length);
      entry.facts = await request('memory', { model: b.model, context, passage });
      entry.done++;
      await save(book);
    }
    prior = entry.facts;
    chain = fingerprint(JSON.stringify([chain, prior]));
  }
}

export function revisionSize(b, size) {
  return Math.max(32, Math.min(size, Math.floor(b.output * (b.thinking === 'false' ? 0.7 : 0.46)),
    Math.floor((b.context - b.output - 1024) * 0.45)));
}

export function revisedText(original, parts) {
  let out = '';
  let offset = 0;
  for (const { start, end, text, skip } of parts) {
    if (skip) continue;
    if (!text.trim() || start < offset || end > original.length) throw new Error('Invalid section. Check the proposed text.');
    const source = original.slice(start, end);
    out += original.slice(offset, start) + source.match(/^\s*/)[0] + text.trim() + source.match(/\s*$/)[0];
    offset = end;
  }
  return out + original.slice(offset);
}

export async function prepareRevisions({ book, b, size, scope, split, request, progress, save, basis }) {
  const data = book.review;
  const notes = data.revisionBrief.trim();
  if (!notes) throw new Error('Enter the changes you want first.');
  const key = fingerprint(JSON.stringify([b, size, notes, scope, basis, data.memory]));
  if (data.batch?.key !== key) {
    if (data.batch && !confirm('Replace the previous revision preview and its undo history? Applied prose stays in the manuscript.')) return false;
    data.batch = { key, notes, model: b.model, chapters: {} };
  }
  const batch = data.batch;
  let previous = '';
  for (const [index, ch] of book.outline.chapters.entries()) {
    if (scope && ch.id !== scope) continue;
    const parts = split(ch.content, revisionSize(b, size));
    if (!parts.length) continue;
    const entry = batch.chapters[ch.id] ||= { original: ch.content, parts: [], total: parts.length };
    if (entry.original !== ch.content) throw new Error('Chapter changed. Start another revision.');
    for (let i = 0; i < parts.length; i++) {
      const { start, end } = parts[i];
      if (!entry.parts[i]) {
        const passage = ch.content.slice(start, end);
        const room = b.context - b.output - estimatedTokens(notes + passage) - 1024;
        if (room < 256) throw new Error('Shorten your changes or increase the rewrite context.');
        const context = [
          'Chapter ' + (index + 1) + ' · ' + clip(ch.title, 60),
          ledgerContext(book, index, room * 0.55),
          'Author style: ' + clip(book.bible?.styleGuide || '', room * 0.1),
          'End of preceding revision: ' + clip(previous.slice(-Math.floor(room * 0.42)), room * 0.18),
          'Next passage: ' + clip(ch.content.slice(end, end + 1200), room * 0.1),
        ].join('\n');
        progress('Revising', ch, i, parts.length);
        const { text } = await request('revise', { model: b.model, passage, context, notes });
        entry.parts.push({ start, end, text });
        await save(book);
      }
      previous = entry.parts[i].skip ? ch.content.slice(start, end) : entry.parts[i].text;
    }
  }
  batch.complete = true;
  await save(book);
  return true;
}

function element(tag, text, css) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (css) el.className = css;
  return el;
}

export function renderLedger(book, container, onEdit) {
  container.replaceChildren();
  let stale = false;
  for (const ch of book.outline.chapters) {
    const record = book.review.memory?.[ch.id];
    if (!record?.facts) { if (ch.content.trim()) stale = true; continue; }
    stale ||= record.source !== fingerprint(ch.content);
    const row = element('details', '', 'report');
    row.append(element('summary', 'Memory · ' + ch.title + (stale ? ' · refresh needed' : ' · ' + record.done + '/' + record.total)));
    for (const [key, value] of Object.entries(record.facts)) {
      const label = element('label', key[0].toUpperCase() + key.slice(1));
      const field = element('textarea');
      field.value = value;
      field.rows = key === 'summary' ? 3 : 2;
      field.readOnly = stale || record.done !== record.total;
      field.oninput = () => {
        record.facts[key] = field.value;
        onEdit();
      };
      label.append(field);
      row.append(label);
    }
    container.append(row);
  }
}

export function renderBatch(book, container, apply, applyAll) {
  container.replaceChildren();
  const batch = book.review.batch;
  if (!batch) return;
  const pending = book.outline.chapters.filter(ch => {
    const entry = batch.chapters[ch.id];
    return entry && entry.applied === undefined && entry.original === ch.content && entry.parts.length === entry.total;
  });
  if (pending.length > 1 && batch.complete) {
    const all = element('button', 'Apply ' + pending.length + ' ready chapters', 'btn gold-ghost');
    all.onclick = () => applyAll(pending);
    container.append(all);
  }
  container.append(element('p', 'Revision preview · ' + batch.model + '\n' + batch.notes, 'submeta'));
  for (const ch of book.outline.chapters) {
    const entry = batch.chapters[ch.id];
    if (!entry) continue;
    const row = element('details', '', 'report');
    const stale = (entry.applied ?? entry.original) !== ch.content;
    const complete = entry.total === entry.parts.length;
    const applied = entry.applied !== undefined;
    row.append(element('summary', ch.title + ' · ' + entry.parts.length + '/' + entry.total +
      (stale ? ' · chapter changed' : applied ? ' · applied' : complete ? ' · ready' : ' · resume to finish')));
    entry.parts.forEach((part, i) => {
      const box = element('article');
      const original = entry.original.slice(part.start, part.end);
      box.append(element('b', 'Section ' + (i + 1) + ' · Original'), element('p', original, 'original'));
      const label = element('label', 'Proposed text');
      const area = element('textarea');
      area.value = part.text;
      area.readOnly = applied || stale || !!part.skip;
      area.oninput = () => { part.text = area.value; };
      label.append(area);
      const skip = element('button', '', 'btn ghost sm');
      skip.disabled = stale || applied;
      const update = () => {
        skip.textContent = part.skip ? 'Use proposed text' : 'Keep original instead';
        area.disabled = !!part.skip;
        area.readOnly = applied || stale || !!part.skip;
      };
      skip.onclick = () => { part.skip = !part.skip; update(); };
      update();
      box.append(label, skip);
      row.append(box);
    });
    const button = element('button', applied ? 'Undo chapter revision' : 'Apply chapter', 'btn primary');
    button.disabled = stale || !complete;
    button.onclick = () => apply(ch, entry, applied);
    row.append(button);
    container.append(row);
  }
}
