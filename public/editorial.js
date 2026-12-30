import { textKey } from './document-model.js';
import { estimatedTokens } from './budget.js';
import {
  chunkNeedsTargetedRewrite,
  grainLimitFor,
  locateFindingSpan,
  packCrossChapterWindows,
  semanticSections,
} from './chunker.js';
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

export async function runSpecialistDesk({
  book,
  b,
  lenses,
  scope,
  chunks,
  contextFor,
  request,
  progress,
  save,
  basis,
  chunkMode = 'fixed',
  batchLenses = false,
  baseLimit = 3000,
}) {
  const desk = book.review.desk ||= {};
  const data = book.review;
  const memoryKey = fingerprint(JSON.stringify(data.memory || {}));
  const selected = LENSES.map(l => l.id).filter(id => lenses.includes(id));
  if (!selected.length) return;

  if (chunkMode === 'fixed' && !batchLenses) {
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
    return;
  }

  const groups = [];
  if (chunkMode === 'adaptive') {
    const macro = selected.filter(l => l === 'continuity' || l === 'pacing');
    const micro = selected.filter(l => l === 'voice' || l === 'line');
    if (macro.length) {
      if (batchLenses || macro.length === 1) groups.push({ lenses: macro, stage: 'macro-lens', allowMultiChapter: !scope });
      else for (const l of macro) groups.push({ lenses: [l], stage: 'macro-lens', allowMultiChapter: !scope });
    }
    if (micro.length) {
      if (batchLenses && micro.length > 1) {
        groups.push({ lenses: micro, stage: micro.includes('line') ? 'micro-lens' : 'scene-lens', allowMultiChapter: false });
      } else {
        for (const l of micro) groups.push({ lenses: [l], stage: l === 'line' ? 'micro-lens' : 'scene-lens', allowMultiChapter: false });
      }
    }
  } else {
    const allowMulti = !scope && chunkMode === 'cross-chapter';
    const stage = chunkMode === 'fine' ? 'micro-lens' : 'scene-lens';
    if (batchLenses && selected.length > 1) groups.push({ lenses: selected, stage, allowMultiChapter: allowMulti });
    else for (const l of selected) groups.push({ lenses: [l], stage, allowMultiChapter: allowMulti });
  }

  const availPassage = Math.max(256, Math.floor((b.context - b.output - 1024) * 0.55));
  const chapterById = new Map(book.outline.chapters.map(c => [c.id, c]));
  const deskGroups = data.deskGroups ||= {};

  for (const { lenses: groupLenses, stage, allowMultiChapter } of groups) {
    const limit = grainLimitFor(baseLimit, availPassage, stage, chunkMode);
    const windows = packCrossChapterWindows(book.outline.chapters, limit, {
      scope,
      allowMultiChapter,
      sectionMode: chunkMode === 'scene' ? 'scene' : 'fixed',
    });
    if (!windows.length) continue;

    const segCounts = new Map();
    for (const win of windows) {
      for (const seg of win.segments) {
        segCounts.set(seg.chapterId, (segCounts.get(seg.chapterId) || 0) + 1);
      }
    }

    for (const chId of segCounts.keys()) {
      const ch = chapterById.get(chId);
      if (!ch) continue;
      const source = fingerprint(ch.content);
      const chapterDesk = desk[chId] && desk[chId].source === source
        ? desk[chId]
        : (desk[chId] = { source, basis, model: b.model, brief: data.brief || '', lenses: {} });
      chapterDesk.basis = basis;
      chapterDesk.model = b.model;
      chapterDesk.brief = data.brief || '';
    }

    const groupKey = `${scope || 'all'}:${groupLenses.join('+')}`;
    const groupSig = fingerprint(JSON.stringify([memoryKey, b, data.brief || '', basis, chunkMode, batchLenses, groupLenses, windows.map(w => w.signature)]));
    const intact = deskGroups[groupKey]?.signature === groupSig && [...segCounts.keys()].every(chId =>
      groupLenses.every(l => desk[chId]?.lenses?.[l]?.signature === groupSig)
    );
    if (!intact) {
      deskGroups[groupKey] = { signature: groupSig, done: 0, total: windows.length, summaries: [] };
      for (const [chId, totalSegs] of segCounts.entries()) {
        if (!desk[chId]) continue;
        for (const l of groupLenses) {
          desk[chId].lenses[l] = { signature: groupSig, parts: [], total: totalSegs };
        }
      }
    }

    const groupState = deskGroups[groupKey];
    const priorSummaries = (groupState.summaries || []).map(s => ({ summary: s }));
    const groupLabel = groupLenses.map(l => LENSES.find(x => x.id === l)?.short || l).join(' + ');

    for (let wIdx = groupState.done; wIdx < windows.length; wIdx++) {
      const win = windows[wIdx];
      const primaryCh = book.outline.chapters[win.primaryChapterIndex] || { id: win.primaryChapterId, title: 'Manuscript' };
      progress(groupLabel + ' pass ·', primaryCh, wIdx, windows.length);
      const context = contextFor(win.primaryChapterIndex, priorSummaries);
      const report = groupLenses.length > 1
        ? await request('agent-batch', {
            model: b.model,
            lenses: groupLenses,
            context,
            passage: win.passageText,
          })
        : await request('agent-pass', {
            model: b.model,
            lens: groupLenses[0],
            context,
            passage: win.passageText,
          });

      const buckets = new Map();
      for (const seg of win.segments) {
        for (const l of groupLenses) {
          buckets.set(`${seg.chapterId}:${seg.start}:${l}`, {
            chapterId: seg.chapterId,
            lens: l,
            part: { start: seg.start, end: seg.end, summary: report.summary, findings: [] },
          });
        }
      }

      for (const [fi, raw] of (report.findings || []).entries()) {
        const targetLens = groupLenses.includes(raw.lens) ? raw.lens : groupLenses[0];
        const loc = locateFindingSpan(win.segments, raw);
        const key = `${loc.chapterId}:${loc.start}:${targetLens}`;
        const fallbackKey = `${win.segments[0].chapterId}:${win.segments[0].start}:${targetLens}`;
        const bucket = buckets.get(key) || buckets.get(fallbackKey);
        if (bucket) {
          const { chapterId: _dropCh, ...cleanFinding } = raw;
          bucket.part.findings.push({
            ...cleanFinding,
            lens: targetLens,
            id: `${bucket.chapterId}-${targetLens}-w${wIdx}-${fi}`,
            included: true,
          });
        }
      }

      for (const { chapterId, lens, part } of buckets.values()) {
        if (desk[chapterId]?.lenses?.[lens]) {
          desk[chapterId].lenses[lens].parts.push(part);
        }
      }
      priorSummaries.push({ summary: report.summary });
      groupState.summaries = priorSummaries.map(p => p.summary);
      groupState.done = wIdx + 1;
      await save(book);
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
    .filter(d => d.approved !== false && !d.completed && (d.directive || '').trim() && (d.chapterId === chId || d.chapterId === 'all'))
    .map(d => `- [${d.category || 'Edit'}] ${d.directive}`);
  if (!directives.length) return base;
  const planBlock = 'Chapter directives:\n' + directives.join('\n');
  const combined = base ? base + '\n\n' + planBlock : planBlock;
  return combined.slice(0, 2000);
}

function batchHasUndoOrPending(book) {
  const chapters = book.review?.batch?.chapters || {};
  const byId = new Map((book.outline?.chapters || []).map(ch => [ch.id, ch]));
  for (const [chId, entry] of Object.entries(chapters)) {
    const ch = byId.get(chId);
    if (ch && (entry.applied ?? entry.original) === ch.content) return true;
  }
  return false;
}

export function setFindingResolved(book, chId, findingId, resolved) {
  const entry = book.review?.desk?.[chId];
  if (!entry?.lenses) return false;
  for (const pass of Object.values(entry.lenses)) {
    for (const part of pass.parts || []) {
      const found = (part.findings || []).find(f => f.id === findingId);
      if (found) {
        if (resolved) {
          found.resolved = true;
          found.included = false;
        } else {
          delete found.resolved;
          delete found.resolvedByRevision;
          found.included = true;
        }
        return true;
      }
    }
  }
  return false;
}

export function markChapterRevisionApplied(book, chId, { undo = false, autoClean = true } = {}) {
  const data = book.review || {};
  const batch = data.batch;
  const entry = batch?.chapters?.[chId];
  const ch = (book.outline?.chapters || []).find(c => c.id === chId);
  if (!entry || !ch) return { resolvedFindings: 0, completedDirectives: 0, clearedReports: 0 };

  if (undo) delete entry.applied;
  else entry.applied = ch.content;

  if (!autoClean) return { resolvedFindings: 0, completedDirectives: 0, clearedReports: 0 };

  const batchKey = batch.key || 'batch';
  let resolvedFindings = 0;
  let completedDirectives = 0;
  let clearedReports = 0;

  if (!undo) {
    const deskEntry = data.desk?.[chId];
    for (const pass of Object.values(deskEntry?.lenses || {})) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (!f.resolved && f.included !== false) {
            f.resolved = true;
            f.included = false;
            f.resolvedByRevision = batchKey;
            resolvedFindings++;
          }
        }
      }
    }

    const directives = data.plan?.directives || [];
    for (const d of directives) {
      if (d.chapterId === chId && d.approved !== false && !d.completed) {
        d.completed = true;
        d.completedByRevision = batchKey;
        d.completedChapter = chId;
        completedDirectives++;
      }
    }
    const nonEmptyChapters = (book.outline?.chapters || []).filter(c => (c.content || '').trim());
    const allApplied = nonEmptyChapters.length > 0 && nonEmptyChapters.every(c => batch.chapters?.[c.id]?.applied === c.content);
    if (allApplied) {
      for (const d of directives) {
        if (d.chapterId === 'all' && d.approved !== false && !d.completed) {
          d.completed = true;
          d.completedByRevision = batchKey;
          d.completedChapter = 'all';
          completedDirectives++;
        }
      }
    }

    if (data.chapters?.[chId]) {
      delete data.chapters[chId];
      clearedReports++;
    }
    if (data.savedNotes?.[chId]) {
      delete data.savedNotes[chId];
      if (!Object.keys(data.savedNotes).length) delete data.savedNotes;
    }
  } else {
    const deskEntry = data.desk?.[chId];
    for (const pass of Object.values(deskEntry?.lenses || {})) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (f.resolvedByRevision === batchKey) {
            delete f.resolved;
            delete f.resolvedByRevision;
            f.included = true;
            resolvedFindings++;
          }
        }
      }
    }
    for (const d of data.plan?.directives || []) {
      if (d.completedByRevision === batchKey && (d.completedChapter === chId || d.completedChapter === 'all')) {
        delete d.completed;
        delete d.completedByRevision;
        delete d.completedChapter;
        completedDirectives++;
      }
    }
  }

  return { resolvedFindings, completedDirectives, clearedReports };
}

function countDeskFindings(entry) {
  let count = 0;
  for (const pass of Object.values(entry?.lenses || {})) {
    for (const part of pass.parts || []) count += (part.findings || []).length;
  }
  return count;
}

function pruneDeskChapter(desk, chId, ch, { removeResolved = false, removeStale = false } = {}) {
  const entry = desk?.[chId];
  if (!entry) return { removedFindings: 0, removedChapter: false };
  if (!ch) {
    const removedFindings = countDeskFindings(entry);
    delete desk[chId];
    return { removedFindings, removedChapter: true };
  }
  const stale = entry.source !== fingerprint(ch.content || '');
  if (removeStale && stale) {
    const removedFindings = countDeskFindings(entry);
    delete desk[chId];
    return { removedFindings, removedChapter: true };
  }
  let removedFindings = 0;
  if (removeResolved) {
    for (const [lensId, pass] of Object.entries(entry.lenses || {})) {
      let openInPass = 0;
      for (const part of pass.parts || []) {
        const list = part.findings || [];
        const kept = list.filter(f => !f.resolved);
        removedFindings += list.length - kept.length;
        part.findings = kept;
        openInPass += kept.length;
      }
      if (openInPass === 0 && (stale || (pass.parts || []).length >= (pass.total || 0))) {
        delete entry.lenses[lensId];
      }
    }
    if (!Object.keys(entry.lenses || {}).length) {
      delete desk[chId];
      return { removedFindings, removedChapter: true };
    }
  }
  return { removedFindings, removedChapter: false };
}

export function reviewClutterStats(book) {
  const data = book.review || {};
  const byId = new Map((book.outline?.chapters || []).map(ch => [ch.id, ch]));
  let appliedRevisions = 0;
  let staleRevisions = 0;
  let pendingRevisions = 0;
  for (const [chId, entry] of Object.entries(data.batch?.chapters || {})) {
    const ch = byId.get(chId);
    if (!ch || (entry.applied ?? entry.original) !== ch.content) staleRevisions++;
    else if (entry.applied !== undefined) appliedRevisions++;
    else pendingRevisions++;
  }

  let completedDirectives = 0;
  let activeDirectives = 0;
  for (const d of data.plan?.directives || []) {
    const orphaned = d.chapterId && d.chapterId !== 'all' && !byId.has(d.chapterId);
    if (d.completed || orphaned) completedDirectives++;
    else activeDirectives++;
  }

  let resolvedFindings = 0;
  let openFindings = 0;
  let staleDeskChapters = 0;
  for (const [chId, entry] of Object.entries(data.desk || {})) {
    const ch = byId.get(chId);
    if (!ch || entry.source !== fingerprint(ch.content || '')) staleDeskChapters++;
    for (const pass of Object.values(entry?.lenses || {})) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (f.resolved) resolvedFindings++;
          else openFindings++;
        }
      }
    }
  }

  let staleClassicReports = 0;
  let classicReports = 0;
  for (const [chId, entry] of Object.entries(data.chapters || {})) {
    const ch = byId.get(chId);
    classicReports++;
    if (!ch || entry.source !== fingerprint(ch.content || '') || entry.brief !== data.brief) staleClassicReports++;
  }

  const savedNotes = Object.keys(data.savedNotes || {}).length;
  const totalCleanable = appliedRevisions + staleRevisions + completedDirectives + resolvedFindings + staleClassicReports + savedNotes;
  const totalAll = appliedRevisions + staleRevisions + pendingRevisions + completedDirectives + activeDirectives + resolvedFindings + openFindings + classicReports + savedNotes;

  return {
    appliedRevisions,
    staleRevisions,
    pendingRevisions,
    completedDirectives,
    activeDirectives,
    resolvedFindings,
    openFindings,
    staleDeskChapters,
    staleClassicReports,
    classicReports,
    savedNotes,
    totalCleanable,
    totalAll,
  };
}

export function dismissBatchChapter(book, chId, { purgeResolved = true } = {}) {
  const data = book.review || {};
  let removedRevisions = 0;
  let removedDirectives = 0;
  let removedFindings = 0;

  if (data.batch?.chapters?.[chId]) {
    delete data.batch.chapters[chId];
    removedRevisions = 1;
    if (!Object.keys(data.batch.chapters).length) delete data.batch;
  }

  if (purgeResolved) {
    const ch = (book.outline?.chapters || []).find(c => c.id === chId);
    if (data.desk?.[chId]) {
      const pruned = pruneDeskChapter(data.desk, chId, ch, { removeResolved: true });
      removedFindings += pruned.removedFindings;
      if (!Object.keys(data.desk).length) delete data.desk;
    }
    if (data.plan?.directives) {
      const before = data.plan.directives.length;
      data.plan.directives = data.plan.directives.filter(d =>
        !(d.completed && (d.chapterId === chId || (d.chapterId === 'all' && !data.batch))));
      removedDirectives += before - data.plan.directives.length;
      if (!data.plan.directives.length) delete data.plan;
    }
  }

  return {
    removedRevisions,
    removedDirectives,
    removedFindings,
    total: removedRevisions + removedDirectives + removedFindings,
  };
}

export function cleanupReview(book, mode = 'finished', scope = '') {
  const data = book.review || {};
  const byId = new Map((book.outline?.chapters || []).map(ch => [ch.id, ch]));
  let removedRevisions = 0;
  let removedDirectives = 0;
  let removedFindings = 0;
  let removedReports = 0;
  let removedSavedNotes = 0;

  if (mode === 'all') {
    removedRevisions = Object.keys(data.batch?.chapters || {}).length;
    removedDirectives = (data.plan?.directives || []).length;
    for (const entry of Object.values(data.desk || {})) removedFindings += countDeskFindings(entry);
    removedReports = Object.keys(data.chapters || {}).length;
    removedSavedNotes = Object.keys(data.savedNotes || {}).length;
    delete data.batch;
    delete data.plan;
    delete data.desk;
    delete data.deskGroups;
    delete data.chapters;
    delete data.savedNotes;
  } else if (mode === 'chapter' && scope) {
    delete data.deskGroups;
    if (data.batch?.chapters?.[scope]) {
      delete data.batch.chapters[scope];
      removedRevisions = 1;
      if (!Object.keys(data.batch.chapters).length) delete data.batch;
    }
    if (data.plan?.directives) {
      const before = data.plan.directives.length;
      data.plan.directives = data.plan.directives.filter(d => d.chapterId !== scope);
      removedDirectives = before - data.plan.directives.length;
      if (!data.plan.directives.length) delete data.plan;
    }
    if (data.desk?.[scope]) {
      removedFindings = countDeskFindings(data.desk[scope]);
      delete data.desk[scope];
      if (!Object.keys(data.desk).length) delete data.desk;
    }
    if (data.chapters?.[scope]) {
      delete data.chapters[scope];
      removedReports = 1;
    }
    if (data.savedNotes?.[scope]) {
      delete data.savedNotes[scope];
      removedSavedNotes = 1;
      if (!Object.keys(data.savedNotes).length) delete data.savedNotes;
    }
  } else if (mode === 'resolved') {
    for (const chId of Object.keys(data.desk || {})) {
      removedFindings += pruneDeskChapter(data.desk, chId, byId.get(chId), { removeResolved: true }).removedFindings;
    }
    if (data.desk && !Object.keys(data.desk).length) delete data.desk;
    if (data.plan?.directives) {
      const before = data.plan.directives.length;
      data.plan.directives = data.plan.directives.filter(d => !d.completed);
      removedDirectives = before - data.plan.directives.length;
      if (!data.plan.directives.length) delete data.plan;
    }
    if (data.savedNotes) {
      removedSavedNotes = Object.keys(data.savedNotes).length;
      delete data.savedNotes;
    }
  } else if (mode === 'stale') {
    if (data.batch?.chapters) {
      for (const [chId, entry] of Object.entries(data.batch.chapters)) {
        const ch = byId.get(chId);
        if (!ch || (entry.applied ?? entry.original) !== ch.content) {
          delete data.batch.chapters[chId];
          removedRevisions++;
        }
      }
      if (!Object.keys(data.batch.chapters).length) delete data.batch;
    }
    if (data.desk) {
      for (const chId of Object.keys(data.desk)) {
        removedFindings += pruneDeskChapter(data.desk, chId, byId.get(chId), { removeStale: true }).removedFindings;
      }
      if (!Object.keys(data.desk).length) delete data.desk;
    }
    if (data.plan?.directives) {
      const before = data.plan.directives.length;
      data.plan.directives = data.plan.directives.filter(d => !(d.chapterId && d.chapterId !== 'all' && !byId.has(d.chapterId)));
      removedDirectives = before - data.plan.directives.length;
      if (!data.plan.directives.length) delete data.plan;
    }
    if (data.chapters) {
      for (const [chId, entry] of Object.entries(data.chapters)) {
        const ch = byId.get(chId);
        if (!ch || entry.source !== fingerprint(ch.content || '') || entry.brief !== data.brief) {
          delete data.chapters[chId];
          removedReports++;
        }
      }
    }
    if (data.savedNotes) {
      removedSavedNotes = Object.keys(data.savedNotes).length;
      delete data.savedNotes;
    }
  } else {
    // 'finished' (default safe 1-click cleanup)
    if (data.batch?.chapters) {
      for (const [chId, entry] of Object.entries(data.batch.chapters)) {
        const ch = byId.get(chId);
        const stale = !ch || (entry.applied ?? entry.original) !== ch.content;
        const applied = entry.applied !== undefined;
        if (applied || stale) {
          delete data.batch.chapters[chId];
          removedRevisions++;
        }
      }
      if (!Object.keys(data.batch.chapters).length) delete data.batch;
    }
    if (data.plan?.directives) {
      const before = data.plan.directives.length;
      data.plan.directives = data.plan.directives.filter(d => {
        const orphaned = d.chapterId && d.chapterId !== 'all' && !byId.has(d.chapterId);
        return !d.completed && !orphaned;
      });
      removedDirectives = before - data.plan.directives.length;
      if (!data.plan.directives.length) delete data.plan;
    }
    if (data.desk) {
      for (const chId of Object.keys(data.desk)) {
        removedFindings += pruneDeskChapter(data.desk, chId, byId.get(chId), { removeResolved: true }).removedFindings;
      }
      if (!Object.keys(data.desk).length) delete data.desk;
    }
    if (data.chapters) {
      for (const [chId, entry] of Object.entries(data.chapters)) {
        const ch = byId.get(chId);
        if (!ch || entry.source !== fingerprint(ch.content || '') || entry.brief !== data.brief) {
          delete data.chapters[chId];
          removedReports++;
        }
      }
    }
    if (data.savedNotes) {
      removedSavedNotes = Object.keys(data.savedNotes).length;
      delete data.savedNotes;
    }
  }

  if (!data.desk) delete data.deskGroups;

  return {
    removedRevisions,
    removedDirectives,
    removedFindings,
    removedReports,
    removedSavedNotes,
    total: removedRevisions + removedDirectives + removedFindings + removedReports + removedSavedNotes,
  };
}

export async function prepareRevisions({
  book,
  b,
  size,
  scope,
  split,
  request,
  progress,
  save,
  basis,
  verify = false,
  verifyBudget,
  chunkMode = 'fixed',
  targeted = false,
}) {
  const data = book.review;
  const notes = (data.revisionBrief || '').trim();
  const activeDirectives = (data.plan?.directives || []).filter(d => d.approved !== false && !d.completed && (d.directive || '').trim());
  const hasApprovedPlan = activeDirectives.length > 0;
  if (!notes && !hasApprovedPlan) throw new Error('Enter the changes you want or approve directives in Stage 3 first.');
  const selected = book.outline.chapters.filter(ch => !scope || ch.id === scope);
  const selectedKey = selected.map(ch => [ch.id, fingerprint(ch.content || '')]);
  const planKey = hasApprovedPlan ? activeDirectives : [];
  const keyPayload = [b, size, notes, planKey, scope, basis, selectedKey, data.memory, !!verify];
  if (chunkMode !== 'fixed' || targeted) keyPayload.push(chunkMode, !!targeted);
  const key = fingerprint(JSON.stringify(keyPayload));
  if (data.batch?.key !== key) {
    if (data.batch && batchHasUndoOrPending(book) && typeof confirm === 'function' && !confirm('Replace the previous revision preview and its undo history? Applied prose stays in the manuscript.')) return false;
    data.batch = { key, notes: notes || 'Approved Stage 3 editorial directives', model: b.model, chapters: {} };
  }
  const batch = data.batch;
  delete batch.complete;
  const effectiveBase = chunkMode === 'adaptive' || chunkMode === 'fine' ? Math.min(size, 1050) : size;
  const revLimit = revisionSize(b, effectiveBase);
  const splitFn = chunkMode === 'scene'
    ? (txt, lim) => semanticSections(txt, lim, { mode: 'scene' })
    : split;
  const targetedActive = !!targeted && !notes;

  let previous = '';
  for (const [index, ch] of book.outline.chapters.entries()) {
    if (scope && ch.id !== scope) continue;
    const chapterNotes = effectiveNotesForChapter(data, ch.id);
    const parts = splitFn(ch.content, revLimit);
    if (!parts.length) continue;

    const partChecks = targetedActive
      ? parts.map(p => chunkNeedsTargetedRewrite(book, ch, p.start, p.end))
      : null;

    if (targetedActive && !partChecks.some(c => c.needed)) continue;
    if (!chapterNotes && !partChecks?.some(c => c.needed)) continue;

    if (index > 0) {
      const prevCh = book.outline.chapters[index - 1];
      const prevEntry = prevCh ? batch.chapters[prevCh.id] : null;
      if (prevEntry && prevEntry.parts.length === prevEntry.total && prevEntry.original === prevCh.content) {
        try { previous = revisedText(prevEntry.original, prevEntry.parts).slice(-800); }
        catch { previous = (prevCh?.content || '').slice(-800); }
      } else {
        previous = (prevCh?.content || '').slice(-800);
      }
    }

    if (!batch.chapters[ch.id] || batch.chapters[ch.id].original !== ch.content) {
      batch.chapters[ch.id] = { original: ch.content, parts: [], total: parts.length };
    }
    const entry = batch.chapters[ch.id];
    for (let i = 0; i < parts.length; i++) {
      const { start, end } = parts[i];
      if (!entry.parts[i]) {
        const passage = ch.content.slice(start, end);
        const checkInfo = partChecks?.[i];
        if (targetedActive && checkInfo && !checkInfo.needed) {
          entry.parts.push({ start, end, text: passage, skip: true, autoSkipped: true });
          previous = passage;
          continue;
        }
        let sectionNotes = chapterNotes;
        if (checkInfo?.matchedFindings?.length) {
          const localNotes = checkInfo.matchedFindings
            .slice(0, 5)
            .map(f => `- [${f.category || f.lens || 'Fix'}] ${f.suggestion}${f.quote ? ` (around "${clip(f.quote, 25)}")` : ''}`)
            .join('\n');
          sectionNotes = ([sectionNotes, 'Section-specific fixes:\n' + localNotes].filter(Boolean).join('\n\n')).slice(0, 2000);
        }
        const room = b.context - b.output - estimatedTokens(sectionNotes + passage) - 1024;
        if (room < 256) throw new Error('Shorten your changes or increase the rewrite context.');
        const nextSlice = end < ch.content.length
          ? ch.content.slice(end, end + 1200)
          : (book.outline.chapters[index + 1]?.content || '').slice(0, 800);
        const context = [
          'Chapter ' + (index + 1) + ' · ' + clip(ch.title, 60),
          ledgerContext(book, index, room * 0.55),
          'Author style: ' + clip(book.bible?.styleGuide || '', room * 0.1),
          'End of preceding revision: ' + clip(previous.slice(-Math.floor(room * 0.42)), room * 0.18),
          'Next passage: ' + clip(nextSlice, room * 0.1),
        ].join('\n');
        progress('Revising', ch, i, parts.length);
        const scopeArgs = { bookId: book.meta?.id, chapterId:ch.id, source:textKey(ch.content),
          scope:{type:'span', start,end}, previous:previous.slice(-3500) };
        let { text } = await request('revise', { model: b.model, passage, context, notes: sectionNotes, ...scopeArgs });
        let verification;
        if (verify) {
          progress('Verifying', ch, i, parts.length);
          const check = await request('verify', {
            model: (verifyBudget || b).model,
            notes: sectionNotes,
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
              ...scopeArgs,
              notes: (sectionNotes + "\nRepair: " + check.repairNote).slice(0,2000),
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
  onPurgeResolved,
  onDismissChapter,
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
  let clearedChapters = 0;
  for (const ch of book.outline.chapters) {
    const entry = desk[ch.id];
    if (!entry?.lenses) continue;
    let chOpen = 0;
    for (const [lensId, pass] of Object.entries(entry.lenses)) {
      for (const part of pass.parts || []) {
        for (const f of part.findings || []) {
          if (f.resolved) resolvedCount++;
          else chOpen++;
          if (showResolved || !f.resolved) allFindings.push({ ...f, lens: f.lens || lensId });
        }
      }
    }
    if (chOpen === 0) clearedChapters++;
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
  if (!showResolved && clearedChapters > 0) {
    countsEl.append(element('span', `${clearedChapters} chapter${clearedChapters === 1 ? '' : 's'} clear`, 'submeta'));
  }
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
    if (onPurgeResolved) {
      const purgeBtn = element('button', `Purge resolved (${resolvedCount})`, 'chipbtn');
      purgeBtn.type = 'button';
      purgeBtn.disabled = busy;
      purgeBtn.onclick = () => onPurgeResolved();
      bulk.append(purgeBtn);
    }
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
    if (!items.length) continue;
    const row = element('details', '', 'report');
    row.open = items.some(f => f.severity === 'high' && !f.resolved);
    row.append(element('summary', `${ch.title} · ${items.length} finding${items.length === 1 ? '' : 's'}${stale ? ' · draft edited' : ''}`));
    if (stale || onDismissChapter) {
      const chActions = element('div', '', 'desk-ch-actions');
      if (stale) {
        const recheck = element('button', '↻ Re-check this chapter', 'btn ghost sm');
        recheck.type = 'button';
        recheck.disabled = busy;
        recheck.onclick = () => onReReviewChapter?.(ch.id);
        chActions.append(recheck);
      }
      if (onDismissChapter) {
        const clearBtn = element('button', '✕ Clear chapter notes', 'btn ghost sm');
        clearBtn.type = 'button';
        clearBtn.disabled = busy;
        clearBtn.onclick = () => onDismissChapter(ch.id);
        chActions.append(clearBtn);
      }
      row.append(chActions);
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
        findingId: f.id,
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

export function renderRevisionPlan(book, container, {
  onChange,
  onRunStage4,
  onOpenChapter,
  onClearCompleted,
  onClearPlan,
  onReopenDirective,
  busy = false,
} = {}) {
  container.replaceChildren();
  const plan = book.review?.plan;
  if (!plan?.directives?.length) return;

  const active = plan.directives.filter(d => !d.completed);
  const completed = plan.directives.filter(d => d.completed);

  const wrap = element('div', '', 'plan-card');
  const headBar = element('div', '', 'plan-head');
  headBar.append(element('strong', 'Stage 3 · Revision Plan', 'plan-heading'));
  const headActions = element('div', '', 'cleanup-actions');
  if (completed.length > 0 && onClearCompleted) {
    const clearDoneBtn = element('button', `Clear completed (${completed.length})`, 'btn ghost sm');
    clearDoneBtn.type = 'button';
    clearDoneBtn.disabled = busy;
    clearDoneBtn.onclick = () => onClearCompleted();
    headActions.append(clearDoneBtn);
  }
  if (onClearPlan) {
    const clearPlanBtn = element('button', 'Clear plan', 'btn ghost sm');
    clearPlanBtn.type = 'button';
    clearPlanBtn.disabled = busy;
    clearPlanBtn.onclick = () => onClearPlan();
    headActions.append(clearPlanBtn);
  }
  if (headActions.childNodes.length) headBar.append(headActions);
  wrap.append(headBar);
  if (plan.strategy) {
    wrap.append(element('p', plan.strategy, 'plan-strategy'));
  }

  const chapterMap = new Map(book.outline.chapters.map((c, i) => [c.id, `${i + 1}. ${c.title}`]));
  for (const item of active) {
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
      const realIdx = plan.directives.indexOf(item);
      if (realIdx >= 0) plan.directives.splice(realIdx, 1);
      onChange?.();
      renderRevisionPlan(book, container, { onChange, onRunStage4, onOpenChapter, onClearCompleted, onClearPlan, onReopenDirective, busy });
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

  if (completed.length > 0) {
    const doneDetails = element('details', '', 'plan-completed');
    doneDetails.append(element('summary', `Completed directives (${completed.length})`));
    for (const item of completed) {
      const doneRow = element('div', '', 'plan-completed-item');
      const chLabel = item.chapterId === 'all' ? 'All chapters' : (chapterMap.get(item.chapterId) || 'Chapter');
      doneRow.append(
        element('span', chLabel, 'lens-tag'),
        element('span', item.directive || item.category || 'Directive', 'plan-completed-text'),
      );
      if (onReopenDirective) {
        const reopen = element('button', '↩ Reopen', 'btn ghost sm');
        reopen.type = 'button';
        reopen.disabled = busy;
        reopen.onclick = () => onReopenDirective(item);
        doneRow.append(reopen);
      }
      doneDetails.append(doneRow);
    }
    wrap.append(doneDetails);
  }

  const actions = element('div', '', 'backup-buttons');
  const addBtn = element('button', '＋ Add directive', 'btn ghost sm');
  addBtn.type = 'button';
  addBtn.disabled = busy;
  addBtn.onclick = () => {
    plan.directives.push({ chapterId: 'all', priority: 'medium', category: 'Custom', directive: '', rationale: '', approved: true });
    onChange?.();
    renderRevisionPlan(book, container, { onChange, onRunStage4, onOpenChapter, onClearCompleted, onClearPlan, onReopenDirective, busy });
  };
  const sendBtn = element('button', '✦ Prepare verified revisions from plan →', 'btn primary sm');
  sendBtn.type = 'button';
  sendBtn.disabled = busy || !active.some(d => d.approved !== false && (d.directive || '').trim());
  sendBtn.onclick = () => onRunStage4?.();
  actions.append(addBtn, sendBtn);
  wrap.append(actions);
  container.append(wrap);
}

export function renderBatch(book, container, apply, applyAll, {
  onOpenChapter,
  onDismissChapter,
  onDismissFinished,
  busy = false,
} = {}) {
  container.replaceChildren();
  const batch = book.review.batch;
  if (!batch?.chapters || !Object.keys(batch.chapters).length) return;

  const byId = new Map(book.outline.chapters.map(ch => [ch.id, ch]));
  const items = [];
  for (const ch of book.outline.chapters) {
    const entry = batch.chapters[ch.id];
    if (!entry) continue;
    const stale = (entry.applied ?? entry.original) !== ch.content;
    const complete = entry.total === entry.parts.length;
    const applied = entry.applied !== undefined;
    items.push({ ch, entry, stale, applied, complete, orphaned: false });
  }
  for (const [chId, entry] of Object.entries(batch.chapters)) {
    if (byId.has(chId)) continue;
    items.push({ ch: { id: chId, title: 'Deleted chapter', content: '' }, entry, stale: true, applied: false, complete: false, orphaned: true });
  }

  const activeItems = items.filter(it => !it.applied && !it.stale);
  const archiveItems = items.filter(it => it.applied || it.stale);
  const pending = activeItems.filter(it => it.complete).map(it => it.ch);

  const header = element('div', '', 'batch-head');
  header.append(element('strong', 'Stage 4 · Proposed revision markups', 'plan-heading'));
  const headActions = element('div', '', 'cleanup-actions');
  if (pending.length > 1 && batch.complete) {
    const all = element('button', 'Apply ' + pending.length + ' ready chapters', 'btn gold-ghost sm');
    all.type = 'button';
    all.disabled = busy;
    all.onclick = () => applyAll(pending);
    headActions.append(all);
  }
  if (archiveItems.length > 0 && onDismissFinished) {
    const clearFin = element('button', `✓ Clear finished (${archiveItems.length})`, 'btn ghost sm');
    clearFin.type = 'button';
    clearFin.disabled = busy;
    clearFin.onclick = () => onDismissFinished();
    headActions.append(clearFin);
  }
  if (headActions.childNodes.length) header.append(headActions);
  container.append(header);
  container.append(element('p', 'Revision preview · ' + batch.model + '\n' + batch.notes, 'submeta'));

  if (!activeItems.length && archiveItems.length > 0) {
    const doneBanner = element('div', '', 'batch-done-banner');
    doneBanner.append(element('span', 'All markups in this batch are applied or superseded. Applied prose is saved in your manuscript; undo stays available below until cleared.'));
    if (onDismissFinished) {
      const doneBtn = element('button', '✓ Clear completed batch', 'btn gold-ghost sm');
      doneBtn.type = 'button';
      doneBtn.disabled = busy;
      doneBtn.onclick = () => onDismissFinished();
      doneBanner.append(doneBtn);
    }
    container.append(doneBanner);
  }

  function renderPartBox(part, i, { entry, applied, stale }) {
    const box = element('article');
    const original = (entry.original || '').slice(part.start, part.end);
    const stats = diffStats(original, part.text);
    const metaBar = element('div', '', 'rev-part-head');
    metaBar.append(element('b', 'Section ' + (i + 1)));
    metaBar.append(element('span', part.autoSkipped ? 'unchanged' : `+${stats.added} / -${stats.removed} words`, 'diff-delta'));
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
      delete part.autoSkipped;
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
    return box;
  }

  function renderBatchChapterRow({ ch, entry, stale, applied, complete, orphaned }, open) {
    const row = element('details', '', 'report');
    row.open = open;
    const editedCount = entry.parts.filter(p => !p.autoSkipped).length;
    const skippedCount = entry.parts.length - editedCount;
    const partCountNote = skippedCount > 0
      ? `${editedCount} edited · ${skippedCount} unchanged`
      : `${entry.parts.length}/${entry.total}`;
    row.append(element('summary', ch.title + ' · ' + partCountNote +
      (orphaned ? ' · chapter removed' : stale ? ' · draft changed' : applied ? ' · applied' : complete ? ' · ready to apply' : ' · in progress / resume')));

    const skippedWrap = skippedCount > 0 ? element('details', '', 'plan-completed') : null;
    if (skippedWrap) {
      skippedWrap.append(element('summary', `${skippedCount} clean section${skippedCount === 1 ? '' : 's'} kept unchanged (no issues flagged)`));
    }
    entry.parts.forEach((part, i) => {
      const box = renderPartBox(part, i, { entry, applied, stale });
      if (part.autoSkipped && skippedWrap) skippedWrap.append(box);
      else row.append(box);
    });
    if (skippedWrap) row.append(skippedWrap);
    const footerActions = element('div', '', 'backup-buttons');
    if (!orphaned) {
      const button = element('button', applied ? 'Undo chapter revision' : 'Apply chapter', 'btn primary');
      button.disabled = stale || !complete || busy;
      button.onclick = () => apply(ch, entry, applied);
      footerActions.append(button);
      if (onOpenChapter) {
        const openBtn = element('button', 'Open in Write', 'btn ghost sm');
        openBtn.type = 'button';
        openBtn.onclick = () => onOpenChapter(ch.id);
        footerActions.append(openBtn);
      }
    }
    if (onDismissChapter) {
      const rmBtn = element('button', '✕ Remove', 'btn ghost sm');
      rmBtn.type = 'button';
      rmBtn.disabled = busy;
      rmBtn.onclick = () => onDismissChapter(ch.id, { applied, stale });
      footerActions.append(rmBtn);
    }
    row.append(footerActions);
    return row;
  }

  let openedFirst = false;
  for (const item of activeItems) {
    const open = !openedFirst && item.entry.parts.length > 0;
    if (open) openedFirst = true;
    container.append(renderBatchChapterRow(item, open));
  }

  if (archiveItems.length > 0) {
    const appliedCount = archiveItems.filter(it => it.applied && !it.stale).length;
    const staleCount = archiveItems.filter(it => it.stale).length;
    const bits = [];
    if (appliedCount) bits.push(`${appliedCount} applied`);
    if (staleCount) bits.push(`${staleCount} draft changed`);
    const archive = element('details', '', 'report batch-archive');
    archive.append(element('summary', `Applied & outdated markups · ${bits.join(' · ')}`));
    for (const item of archiveItems) archive.append(renderBatchChapterRow(item, false));
    container.append(archive);
  }
}
