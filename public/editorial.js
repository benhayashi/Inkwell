import { estimatedTokens } from './budget.js';
import { diffStats, wordDiff } from './diff.js';

export const LENSES = [
  { id: 'continuity', label: 'Continuity & Canon', short: 'Continuity' },
  { id: 'pacing', label: 'Pacing & Structure', short: 'Pacing' },
  { id: 'voice', label: 'Character & Voice', short: 'Voice' },
  { id: 'line', label: 'Line & Craft', short: 'Line Craft' },
];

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

export async function buildMemory({ book, b, chunks, request, progress, save, onlyMissing = false, scope = '' }) {
  const memory = book.review.memory ||= {};
  let prior = {};
  let chain = fingerprint(JSON.stringify(b));
  for (const [index, ch] of book.outline.chapters.entries()) {
    const parts = chunks(ch);
    if (!parts.length) { delete memory[ch.id]; continue; }
    const source = fingerprint(ch.content);
    chain = fingerprint(JSON.stringify([chain, ch.id, ch.title, source, parts]));
    if (onlyMissing && memory[ch.id]?.facts) {
      prior = memory[ch.id].facts;
      chain = fingerprint(JSON.stringify([chain, prior]));
      if (scope && ch.id === scope) break;
      continue;
    }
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
    if (onlyMissing && scope && ch.id === scope) break;
  }
}

export async function runSpecialistDesk({ book, b, lenses, scope, chunks, contextFor, request, progress, save, basis }) {
  const desk = book.review.desk ||= {};
  const data = book.review;
  const memoryKey = fingerprint(JSON.stringify(data.memory || {}));
  const selected = LENSES.map(l => l.id).filter(id => lenses.includes(id));
  if (!selected.length) return;

  for (const [index, ch] of book.outline.chapters.entries()) {
    if (scope && scope !== ch.id) continue;
    const parts = chunks(ch);
    if (!parts.length) continue;
    const source = fingerprint(ch.content);
    const chapterDesk = desk[ch.id] && desk[ch.id].source === source
      ? desk[ch.id]
      : (desk[ch.id] = { source, basis, model: b.model, brief: data.brief || '', lenses: {} });
    chapterDesk.basis = basis;
    chapterDesk.model = b.model;
    chapterDesk.brief = data.brief || '';

    for (const lens of selected) {
      const sig = fingerprint(JSON.stringify([memoryKey, b, data.brief || '', source, basis, lens, parts]));
      let pass = chapterDesk.lenses[lens];
      if (!pass || pass.signature !== sig) {
        pass = chapterDesk.lenses[lens] = { signature: sig, parts: [], total: parts.length };
      }
      const label = LENSES.find(l => l.id === lens)?.short || lens;
      for (let i = pass.parts.length; i < parts.length; i++) {
        const { start, end } = parts[i];
        progress(label + ' pass ·', ch, i, parts.length);
        const context = contextFor(index, pass.parts);
        const report = await request('agent-pass', {
          model: b.model,
          lens,
          context,
          passage: ch.content.slice(start, end),
        });
        const findings = (report.findings || []).map((f, fi) => ({
          ...f,
          id: `${ch.id}-${lens}-${i}-${fi}`,
          included: true,
        }));
        pass.parts.push({ start, end, summary: report.summary, findings });
        await save(book);
      }
    }
  }
}

export function collectIncludedFindings(book, scope = '') {
  const out = [];
  const desk = book.review?.desk || {};
  for (const [index, ch] of book.outline.chapters.entries()) {
    if (scope && ch.id !== scope) continue;
    const entry = desk[ch.id];
    if (!entry?.lenses) continue;
    for (const [lensId, pass] of Object.entries(entry.lenses)) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (f.included === false || f.resolved === true) continue;
          out.push({
            ...f,
            lens: f.lens || lensId,
            chapterId: ch.id,
            chapterNumber: index + 1,
            chapterTitle: ch.title || 'Untitled',
            start: part.start,
            end: part.end,
          });
        }
      }
    }
  }
  return out;
}

export async function synthesizeRevisionPlan({ book, b, scope = '', request, progress, save }) {
  const data = book.review;
  const findings = collectIncludedFindings(book, scope);
  if (!findings.length) throw new Error('Select at least one specialist finding first.');

  const allChaptersMeta = book.outline.chapters.map((c, i) => ({
    id: c.id,
    number: i + 1,
    title: c.title || 'Untitled',
  }));
  const chapterById = new Map(book.outline.chapters.map((c, i) => [c.id, { ch: c, meta: allChaptersMeta[i] }]));
  const grouped = new Map();
  for (const f of findings) {
    if (!grouped.has(f.chapterId)) grouped.set(f.chapterId, []);
    grouped.get(f.chapterId).push(f);
  }
  const groups = [...grouped.entries()].map(([chapterId, list]) => ({
    chapterId,
    chapter: chapterById.get(chapterId)?.ch || { id: chapterId, title: list[0]?.chapterTitle || 'Chapter' },
    chapterMeta: chapterById.get(chapterId)?.meta || { id: chapterId, number: list[0]?.chapterNumber || 1, title: list[0]?.chapterTitle || 'Chapter' },
    findings: list,
  }));

  if (groups.length === 1 && findings.length <= 20) {
    progress('Synthesizing plan', groups[0].chapter, 0, 1);
    const plan = await request('plan-revisions', {
      model: b.model,
      brief: data.brief || '',
      findings,
      chapters: [groups[0].chapterMeta],
      maxDirectives: 6,
      mode: 'standard',
    });
    data.plan = plan;
    await save(book);
    return plan;
  }

  const strategies = [];
  const mappedDirectives = [];
  for (let idx = 0; idx < groups.length; idx++) {
    const group = groups[idx];
    progress('Synthesizing plan', group.chapter, idx, groups.length);
    const partPlan = await request('plan-revisions', {
      model: b.model,
      brief: data.brief || '',
      findings: group.findings,
      chapters: [group.chapterMeta],
      maxDirectives: 5,
      mode: 'chapter',
    });
    if (partPlan.strategy) strategies.push(group.chapterMeta.title + ': ' + partPlan.strategy);
    for (const d of partPlan.directives || []) mappedDirectives.push(d);
    data.plan = {
      strategy: strategies.slice(0, 3).join(' '),
      directives: [...mappedDirectives],
    };
    await save(book);
  }

  progress('Combining book strategy', { title: 'All chapters' }, 0, 1);
  let strategy = strategies.slice(0, 4).join(' ');
  let globalDirectives = [];
  try {
    const mappedAsFindings = mappedDirectives.map(d => ({
      chapterId: d.chapterId,
      lens: 'plan',
      severity: d.priority,
      category: d.category,
      issue: d.rationale || d.directive,
      suggestion: d.directive,
    }));
    const reduced = await request('plan-revisions', {
      model: b.model,
      brief: data.brief || '',
      findings: mappedAsFindings,
      chapters: allChaptersMeta,
      maxDirectives: 3,
      mode: 'reduce',
    });
    if (reduced.strategy) strategy = reduced.strategy;
    globalDirectives = (reduced.directives || []).map(d => ({ ...d, chapterId: 'all' }));
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
  }

  data.plan = {
    strategy,
    directives: [...globalDirectives, ...mappedDirectives],
  };
  await save(book);
  return data.plan;
}

export function revisionSize(b, size) {
  const noThink = ['false', 'off'].includes(String(b.thinking));
  return Math.max(32, Math.min(size, Math.floor(b.output * (noThink ? 0.7 : 0.46)),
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

function effectiveNotesForChapter(data, chId) {
  const base = (data.revisionBrief || '').trim();
  const directives = (data.plan?.directives || [])
    .filter(d => d.approved !== false && (d.chapterId === chId || d.chapterId === 'all'))
    .map(d => `- [${d.category || 'Edit'}] ${d.directive}`);
  if (!directives.length) return base;
  const planBlock = 'Chapter directives:\n' + directives.join('\n');
  const combined = base ? base + '\n\n' + planBlock : planBlock;
  return combined.slice(0, 2000);
}

export async function prepareRevisions({ book, b, size, scope, split, request, progress, save, basis, verify = false, verifyBudget }) {
  const data = book.review;
  const notes = (data.revisionBrief || '').trim();
  const hasApprovedPlan = (data.plan?.directives || []).some(d => d.approved !== false);
  if (!notes && !hasApprovedPlan) throw new Error('Enter the changes you want or approve directives in Stage 3 first.');
  const selected = book.outline.chapters.filter(ch => !scope || ch.id === scope);
  const selectedKey = selected.map(ch => [ch.id, fingerprint(ch.content || '')]);
  const planKey = hasApprovedPlan ? data.plan.directives.filter(d => d.approved !== false) : [];
  const key = fingerprint(JSON.stringify([b, size, notes, planKey, scope, basis, selectedKey, data.memory, !!verify]));
  if (data.batch?.key !== key) {
    if (data.batch && !confirm('Replace the previous revision preview and its undo history? Applied prose stays in the manuscript.')) return false;
    data.batch = { key, notes: notes || 'Approved Stage 3 editorial directives', model: b.model, chapters: {} };
  }
  const batch = data.batch;
  delete batch.complete;
  let previous = '';
  for (const [index, ch] of book.outline.chapters.entries()) {
    if (scope && ch.id !== scope) continue;
    const chapterNotes = effectiveNotesForChapter(data, ch.id);
    if (!chapterNotes) continue;
    const parts = split(ch.content, revisionSize(b, size));
    if (!parts.length) continue;
    if (!batch.chapters[ch.id] || batch.chapters[ch.id].original !== ch.content) {
      batch.chapters[ch.id] = { original: ch.content, parts: [], total: parts.length };
    }
    const entry = batch.chapters[ch.id];
    for (let i = 0; i < parts.length; i++) {
      const { start, end } = parts[i];
      if (!entry.parts[i]) {
        const passage = ch.content.slice(start, end);
        const room = b.context - b.output - estimatedTokens(chapterNotes + passage) - 1024;
        if (room < 256) throw new Error('Shorten your changes or increase the rewrite context.');
        const context = [
          'Chapter ' + (index + 1) + ' · ' + clip(ch.title, 60),
          ledgerContext(book, index, room * 0.55),
          'Author style: ' + clip(book.bible?.styleGuide || '', room * 0.1),
          'End of preceding revision: ' + clip(previous.slice(-Math.floor(room * 0.42)), room * 0.18),
          'Next passage: ' + clip(ch.content.slice(end, end + 1200), room * 0.1),
        ].join('\n');
        progress('Revising', ch, i, parts.length);
        let { text } = await request('revise', { model: b.model, passage, context, notes: chapterNotes });
        let verification;
        if (verify) {
          progress('Verifying', ch, i, parts.length);
          const check = await request('verify', {
            model: (verifyBudget || b).model,
            notes: chapterNotes,
            original: passage,
            revised: text,
            context: clip(context, 1200),
          });
          if (!check.passed && check.repairNote) {
            progress('Refining', ch, i, parts.length);
            const repairContext = context +
              '\nPREVIOUS REVISION ATTEMPT\n' + clip(text, 1000) +
              '\nVERIFIER FEEDBACK (fix this without inventing facts)\n' + check.repairNote;
            const repaired = await request('revise', {
              model: b.model,
              passage,
              context: repairContext,
              notes: chapterNotes,
            });
            text = repaired.text;
            verification = { status: 'repaired', note: check.repairNote, issues: check.issues || [] };
          } else {
            verification = {
              status: check.passed ? 'passed' : 'attention',
              note: check.repairNote || '',
              issues: check.issues || [],
            };
          }
        }
        entry.parts.push({ start, end, text, ...(verification ? { verification } : {}) });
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

export function renderDeskFindings(book, container, {
  filter = 'all',
  showResolved = false,
  onFilter,
  onToggleResolvedView,
  onToggle,
  onResolve,
  onBulkSelect,
  onEdit,
  onFixWithAi,
  onReReviewChapter,
  busy = false,
} = {}) {
  container.replaceChildren();
  const desk = book.review?.desk || {};
  const allFindings = [];
  let resolvedCount = 0;
  for (const ch of book.outline.chapters) {
    const entry = desk[ch.id];
    if (!entry?.lenses) continue;
    for (const [lensId, pass] of Object.entries(entry.lenses)) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (f.resolved) resolvedCount++;
          if (showResolved || !f.resolved) allFindings.push({ ...f, lens: f.lens || lensId });
        }
      }
    }
  }
  if (!Object.keys(desk).length) return;

  const counts = { high: 0, medium: 0, low: 0 };
  let selectedCount = 0;
  for (const f of allFindings) {
    counts[f.severity] = (counts[f.severity] || 0) + 1;
    if (f.included !== false && !f.resolved) selectedCount++;
  }

  const bar = element('div', '', 'desk-summary');
  const pills = element('div', '', 'desk-filters');
  for (const opt of [{ id: 'all', label: `All (${allFindings.length})` }, ...LENSES.map(l => ({
    id: l.id,
    label: `${l.short} (${allFindings.filter(f => f.lens === l.id).length})`,
  }))]) {
    const btn = element('button', opt.label, 'chipbtn' + (filter === opt.id ? ' on' : ''));
    btn.type = 'button';
    btn.onclick = () => onFilter?.(opt.id);
    pills.append(btn);
  }
  const countsEl = element('div', '', 'desk-counts');
  countsEl.append(
    element('span', `${counts.high} high`, 'sev-badge sev-high'),
    element('span', `${counts.medium} medium`, 'sev-badge sev-medium'),
    element('span', `${counts.low} low`, 'sev-badge sev-low'),
    element('span', `Selected ${selectedCount}/${allFindings.filter(f => !f.resolved).length}`, 'submeta'),
  );
  const bulk = element('div', '', 'desk-filters');
  for (const opt of [
    { id: 'high', label: 'High only' },
    { id: 'high-med', label: 'High + Med' },
    { id: 'all', label: 'Select all' },
    { id: 'none', label: 'Select none' },
  ]) {
    const btn = element('button', opt.label, 'chipbtn');
    btn.type = 'button';
    btn.disabled = busy;
    btn.onclick = () => onBulkSelect?.(opt.id);
    bulk.append(btn);
  }
  if (resolvedCount > 0) {
    const resBtn = element('button', showResolved ? `Hide resolved (${resolvedCount})` : `Show resolved (${resolvedCount})`, 'chipbtn' + (showResolved ? ' on' : ''));
    resBtn.type = 'button';
    resBtn.onclick = () => onToggleResolvedView?.(!showResolved);
    bulk.append(resBtn);
  }
  bar.append(countsEl, pills, bulk);
  container.append(bar);

  for (const ch of book.outline.chapters) {
    const entry = desk[ch.id];
    if (!entry?.lenses) continue;
    const stale = entry.source !== fingerprint(ch.content);
    const items = [];
    for (const [lensId, pass] of Object.entries(entry.lenses)) {
      if (filter !== 'all' && lensId !== filter) continue;
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (!showResolved && f.resolved) continue;
          items.push({ ...f, lens: f.lens || lensId, start: part.start, end: part.end });
        }
      }
    }
    if (!items.length && filter !== 'all') continue;
    const row = element('details', '', 'report');
    row.open = items.some(f => f.severity === 'high' && !f.resolved);
    row.append(element('summary', `${ch.title} · ${items.length} finding${items.length === 1 ? '' : 's'}${stale ? ' · draft edited' : ''}`));
    if (stale) {
      const recheck = element('button', '↻ Re-check this chapter', 'btn ghost sm');
      recheck.type = 'button';
      recheck.disabled = busy;
      recheck.onclick = () => onReReviewChapter?.(ch.id);
      row.append(recheck);
    }
    if (!items.length) {
      row.append(element('p', 'No open issues in the selected lenses.', 'submeta'));
    }
    for (const f of items) {
      const card = element('article', '', 'finding-card' + (f.resolved ? ' resolved' : ''));
      const head = element('div', '', 'finding-head');
      head.append(
        element('span', f.severity, `sev-badge sev-${f.severity}`),
        element('span', LENSES.find(l => l.id === f.lens)?.short || f.lens, 'lens-tag'),
        element('strong', f.category || 'Note', 'finding-cat'),
      );
      if (f.resolved) head.append(element('span', '✓ Resolved', 'verify-badge verify-passed'));
      const toggleLabel = element('label', '', 'finding-include');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = f.included !== false && !f.resolved;
      chk.disabled = busy || !!f.resolved;
      chk.onchange = () => onToggle?.(ch.id, f.id, chk.checked);
      toggleLabel.append(chk, document.createTextNode(' Include in plan'));
      head.append(toggleLabel);
      card.append(head);

      if (f.quote) card.append(element('blockquote', `“${f.quote}”`, 'finding-quote'));
      card.append(
        element('p', f.issue, 'finding-issue'),
        element('p', 'Edit · ' + f.suggestion, 'finding-suggestion'),
      );

      const actionRow = element('div', '', 'finding-actions');
      const payload = {
        start: f.start,
        end: f.end,
        quote: f.quote,
        notes: `[${f.category}] ${f.suggestion}`,
      };
      const openBtn = element('button', 'Open in Write', 'btn ghost sm');
      openBtn.type = 'button';
      openBtn.disabled = busy;
      openBtn.onclick = () => onEdit?.(ch.id, { ...payload, autoRun: false });

      const fixBtn = element('button', '✦ Fix with AI', 'btn gold-ghost sm');
      fixBtn.type = 'button';
      fixBtn.disabled = busy;
      fixBtn.onclick = () => onFixWithAi?.(ch.id, { ...payload, autoRun: true });

      const resBtn = element('button', f.resolved ? '↩ Reopen' : '✓ Resolve', 'btn ghost sm');
      resBtn.type = 'button';
      resBtn.disabled = busy;
      resBtn.onclick = () => onResolve?.(ch.id, f.id, !f.resolved);

      actionRow.append(openBtn, fixBtn, resBtn);
      card.append(actionRow);
      row.append(card);
    }
    container.append(row);
  }
}

export function renderRevisionPlan(book, container, { onChange, onRunStage4, onOpenChapter, busy = false } = {}) {
  container.replaceChildren();
  const plan = book.review?.plan;
  if (!plan?.directives?.length) return;

  const wrap = element('div', '', 'plan-card');
  wrap.append(element('strong', 'Stage 3 · Revision Plan', 'plan-heading'));
  if (plan.strategy) {
    wrap.append(element('p', plan.strategy, 'plan-strategy'));
  }

  const chapterMap = new Map(book.outline.chapters.map((c, i) => [c.id, `${i + 1}. ${c.title}`]));
  for (const [idx, item] of plan.directives.entries()) {
    const row = element('div', '', 'plan-directive');
    const head = element('div', '', 'plan-dir-head');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = item.approved !== false;
    chk.disabled = busy;
    chk.onchange = () => {
      item.approved = chk.checked;
      onChange?.();
    };
    const chLabel = item.chapterId === 'all' ? 'All chapters' : (chapterMap.get(item.chapterId) || 'Chapter');
    head.append(
      chk,
      element('span', item.priority, `sev-badge sev-${item.priority}`),
      element('span', chLabel, 'lens-tag'),
      element('strong', item.category || 'Revision'),
    );
    if (item.chapterId !== 'all') {
      const jump = element('button', 'Open chapter', 'linkbtn');
      jump.type = 'button';
      jump.onclick = () => onOpenChapter?.(item.chapterId);
      head.append(jump);
    }
    const rm = element('button', '✕', 'iconbtn sm');
    rm.type = 'button';
    rm.title = 'Remove directive';
    rm.disabled = busy;
    rm.onclick = () => {
      plan.directives.splice(idx, 1);
      onChange?.();
      renderRevisionPlan(book, container, { onChange, onRunStage4, onOpenChapter, busy });
    };
    head.append(rm);
    const input = document.createElement('textarea');
    input.rows = 2;
    input.value = item.directive;
    input.disabled = busy;
    input.oninput = () => {
      item.directive = input.value;
      onChange?.();
    };
    row.append(head, input);
    if (item.rationale) row.append(element('p', item.rationale, 'submeta'));
    wrap.append(row);
  }

  const actions = element('div', '', 'backup-buttons');
  const addBtn = element('button', '＋ Add directive', 'btn ghost sm');
  addBtn.type = 'button';
  addBtn.disabled = busy;
  addBtn.onclick = () => {
    plan.directives.push({ chapterId: 'all', priority: 'medium', category: 'Custom', directive: '', rationale: '', approved: true });
    onChange?.();
    renderRevisionPlan(book, container, { onChange, onRunStage4, onOpenChapter, busy });
  };
  const sendBtn = element('button', '✦ Prepare verified revisions from plan →', 'btn primary sm');
  sendBtn.type = 'button';
  sendBtn.disabled = busy || !plan.directives.some(d => d.approved !== false && d.directive.trim());
  sendBtn.onclick = () => onRunStage4?.();
  actions.append(addBtn, sendBtn);
  wrap.append(actions);
  container.append(wrap);
}

export function renderBatch(book, container, apply, applyAll, { onOpenChapter } = {}) {
  container.replaceChildren();
  const batch = book.review.batch;
  if (!batch) return;
  const header = element('div', '', 'batch-head');
  header.append(element('strong', 'Stage 4 · Proposed revision markups', 'plan-heading'));
  const pending = book.outline.chapters.filter(ch => {
    const entry = batch.chapters[ch.id];
    return entry && entry.applied === undefined && entry.original === ch.content && entry.parts.length === entry.total;
  });
  if (pending.length > 1 && batch.complete) {
    const all = element('button', 'Apply ' + pending.length + ' ready chapters', 'btn gold-ghost sm');
    all.onclick = () => applyAll(pending);
    header.append(all);
  }
  container.append(header);
  container.append(element('p', 'Revision preview · ' + batch.model + '\n' + batch.notes, 'submeta'));
  let openedFirst = false;
  for (const ch of book.outline.chapters) {
    const entry = batch.chapters[ch.id];
    if (!entry) continue;
    const row = element('details', '', 'report');
    const stale = (entry.applied ?? entry.original) !== ch.content;
    const complete = entry.total === entry.parts.length;
    const applied = entry.applied !== undefined;
    if (!openedFirst && !stale && !applied && entry.parts.length > 0) {
      row.open = true;
      openedFirst = true;
    }
    row.append(element('summary', ch.title + ' · ' + entry.parts.length + '/' + entry.total +
      (stale ? ' · draft changed' : applied ? ' · applied' : complete ? ' · ready to apply' : ' · in progress / resume')));
    entry.parts.forEach((part, i) => {
      const box = element('article');
      const original = entry.original.slice(part.start, part.end);
      const stats = diffStats(original, part.text);
      const metaBar = element('div', '', 'rev-part-head');
      metaBar.append(element('b', 'Section ' + (i + 1)));
      metaBar.append(element('span', `+${stats.added} / -${stats.removed} words`, 'diff-delta'));
      if (part.verification) {
        const v = part.verification;
        const badgeText = v.status === 'passed' ? '✓ Verified'
          : v.status === 'repaired' ? '↻ Self-repaired'
          : '⚠ Check';
        const vBadge = element('span', badgeText, `verify-badge verify-${v.status}`);
        if (v.note) vBadge.title = v.note;
        metaBar.append(vBadge);
      }

      const modeToggle = element('button', 'Edit text', 'btn ghost sm');
      modeToggle.type = 'button';

      const diffView = element('div', '', 'diff-preview');
      diffView.innerHTML = wordDiff(original, part.text);

      const editWrap = element('div', '', 'rev-edit-wrap');
      editWrap.hidden = true;
      editWrap.append(element('p', original, 'original'));
      const label = element('label', 'Proposed text');
      const area = element('textarea');
      area.value = part.text;
      area.readOnly = applied || stale || !!part.skip;
      area.oninput = () => {
        part.text = area.value;
        diffView.innerHTML = wordDiff(original, part.text);
      };
      label.append(area);
      editWrap.append(label);

      modeToggle.onclick = () => {
        const editing = editWrap.hidden;
        editWrap.hidden = !editing;
        diffView.hidden = editing;
        modeToggle.textContent = editing ? 'Show diff' : 'Edit text';
      };

      const skip = element('button', '', 'btn ghost sm');
      skip.disabled = stale || applied;
      const update = () => {
        skip.textContent = part.skip ? 'Use proposed text' : 'Keep original instead';
        area.disabled = !!part.skip;
        area.readOnly = applied || stale || !!part.skip;
        diffView.classList.toggle('skipped', !!part.skip);
      };
      skip.onclick = () => { part.skip = !part.skip; update(); };
      update();

      const partActions = element('div', '', 'backup-buttons');
      partActions.append(modeToggle, skip);
      box.append(metaBar, diffView, editWrap, partActions);
      row.append(box);
    });
    const footerActions = element('div', '', 'backup-buttons');
    const button = element('button', applied ? 'Undo chapter revision' : 'Apply chapter', 'btn primary');
    button.disabled = stale || !complete;
    button.onclick = () => apply(ch, entry, applied);
    footerActions.append(button);
    if (onOpenChapter) {
      const openBtn = element('button', 'Open in Write', 'btn ghost sm');
      openBtn.type = 'button';
      openBtn.onclick = () => onOpenChapter(ch.id);
      footerActions.append(openBtn);
    }
    row.append(footerActions);
    container.append(row);
  }
}
