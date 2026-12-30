import {
  buildMemory,
  cleanupReview,
  collectIncludedFindings,
  dismissBatchChapter,
  fingerprint,
  ledgerContext,
  clip,
  markChapterRevisionApplied,
  prepareRevisions,
  renderBatch,
  renderDeskFindings,
  renderLedger,
  renderRevisionPlan,
  reviewClutterStats,
  revisedText,
  revisionSize,
  runSpecialistDesk,
  setFindingResolved,
  synthesizeRevisionPlan,
} from './editorial.js';
import { budget, estimatedTokens } from './budget.js';
import { CHUNKING_MODES, grainLimitFor, semanticSections } from './chunker.js';
import { compileMachineContext, hasRichContextGraph } from './story-graph.js';
import { localModel } from './manuscript.js';

const $ = id => document.getElementById(id);

// Respect scene breaks, dialogue volleys, paragraph breaks, then word boundaries.
// Offsets map directly to the editor selection so the author can inspect evidence before rewriting.
export function sections(text, limit, opts) {
  return semanticSections(text, limit, opts);
}

// Keep static book-level prefix first (brief, story bible, outline, memory ledger)
// so Ollama / llama.cpp reuses the prompt KV cache across sequential sections,
// and append dynamic section state at the end right above the manuscript passage.
export function storyContext(book, reports, position, tokens) {
  const all = book.outline.chapters;
  const review = book.review;
  const title = all[position].title || 'Untitled';
  const ledger = ledgerContext(book, position, tokens * 0.52);
  const limit = Math.max(128, tokens * (ledger ? 0.85 : 2));
  const max = Math.max(12, Math.floor(limit * 0.3 / all.length));
  const outline = all.map((ch, i) => (i + 1) + ' ' + ch.title + ' ' + (ch.summary || ''));
  const events = reports.map(r => r.recap || r.summary || '').filter(Boolean);
  const allowance = Math.max(8, Math.floor(limit * 0.15 / Math.max(events.length, 1)));
  const index = events.map(line => line.slice(0, allowance)).join(' · ').slice(0, limit * 0.2);
  const memory = JSON.stringify(book.bible || {});
  const graphNote = hasRichContextGraph(book.bible)
    ? compileMachineContext(book, all[position]?.id || '', { memoryDigest: '' }).promptBlock
    : '';
  return [
    'Editorial brief: ' + (review.brief || 'Check pacing, continuity and scene transitions.').slice(0, limit * 0.15),
    'Story bible: ' + memory.slice(0, limit * 0.15),
    graphNote ? graphNote.slice(0, Math.max(160, limit * 0.25)) : '',
    'Planned outline: ' + outline.map(line => line.slice(0, max)).join('\n').slice(0, limit * 0.35),
    ledger,
    'Earlier sections: ' + index,
    'Most recent event: ' + (events.at(-1) || '').slice(0, limit * 0.12),
    'Reviewing ' + (position + 1) + ' · ' + title.slice(0, 140),
    'Next chapter: ' + (outline[position + 1] || 'End of manuscript').slice(0, limit * 0.08),
  ].filter(Boolean).join('\n');
}

export function setupReview({ state, api, flush, edit, toast, onTask, onChapterSaved }) {
  let operation;
  let deskFilter = 'all';
  let showResolved = false;
  const list = $('reviewList');
  const desk = $('deskList');
  const planList = $('revisionPlanList');
  const status = $('reviewStatus');
  const start = $('reviewRun');
  const stop = $('reviewStop');
  const form = $('reviewForm');
  const brief = $('reviewBrief');
  const count = $('reviewSize');
  const scope = $('reviewScope');
  const chunkModeEl = $('reviewChunkMode');
  const batchLensesEl = $('reviewBatchLenses');
  const targetedBox = $('reviewTargeted');
  const notes = $('revisionBrief');
  const batch = $('revisionList');
  const memory = $('memoryList');
  const cleanupBar = $('reviewCleanupBar');
  const autoCleanBox = $('reviewAutoClean');
  const revise = $('revisionRun');
  const summarize = $('memoryRun');
  const synthesize = $('planRevisionsRun');
  const refine = () => budget(state.settings, 'refine', state.model);
  function limits() { return budget(state.settings, 'review', state.model); }

  function selectedLenses() {
    return [...document.querySelectorAll('#reviewLenses input:checked')].map(el => el.value);
  }

  function activeChunkMode() {
    return chunkModeEl?.value || state.book?.review?.chunkMode || 'adaptive';
  }

  function chunks(ch, stage = 'scene-lens') {
    const b = limits();
    const avail = Math.max(128, Math.floor((b.context - b.output - 1024) * 0.55));
    const mode = activeChunkMode();
    const lim = grainLimitFor(sectionLimit(b), avail, stage, mode);
    return sections(ch.content || '', lim, { mode: mode === 'scene' ? 'scene' : 'fixed' });
  }

  function sectionLimit(b) {
    const available = Math.floor((b.context - b.output - 1024) * 0.55);
    return Math.max(128, Math.min(Number(count.value) || 3000, 131072, available));
  }

  function updateStepper() {
    const book = state.book;
    if (!book) return;
    const data = book.review || {};
    const stats = reviewClutterStats(book);
    const hasMemory = Object.keys(data.memory || {}).length > 0;
    const hasDesk = stats.openFindings > 0 || stats.classicReports > 0;
    const hasPlan = stats.activeDirectives > 0;
    const hasBatch = (stats.pendingRevisions + stats.appliedRevisions) > 0;
    const done = [hasMemory, hasDesk, hasPlan, hasBatch];
    const firstOpen = done.findIndex(x => !x);
    done.forEach((isDone, idx) => {
      const el = $('stage' + (idx + 1));
      if (!el) return;
      el.classList.toggle('done', isDone);
      el.classList.toggle('active', !isDone && idx === firstOpen);
    });
  }

  function formatCleanupToast(res) {
    if (!res?.total) return 'Nothing to clean up.';
    const bits = [];
    if (res.removedRevisions) bits.push(`${res.removedRevisions} revision${res.removedRevisions === 1 ? '' : 's'}`);
    if (res.removedDirectives) bits.push(`${res.removedDirectives} directive${res.removedDirectives === 1 ? '' : 's'}`);
    if (res.removedFindings) bits.push(`${res.removedFindings} finding${res.removedFindings === 1 ? '' : 's'}`);
    if (res.removedReports) bits.push(`${res.removedReports} report${res.removedReports === 1 ? '' : 's'}`);
    if (res.removedSavedNotes) bits.push(`${res.removedSavedNotes} saved note${res.removedSavedNotes === 1 ? '' : 's'}`);
    return `Cleaned up ${bits.join(', ')}.`;
  }

  async function runCleanup(mode, targetScope = '') {
    const book = state.book;
    if (!book || operation) return;
    const res = cleanupReview(book, mode, targetScope);
    await save(book);
    const msg = formatCleanupToast(res);
    status.textContent = msg;
    results();
    statusLine();
    toast(msg, 'ok');
  }

  function chapterHasReviewData(book, chId) {
    const data = book.review || {};
    return !!(
      data.batch?.chapters?.[chId] ||
      data.desk?.[chId] ||
      data.chapters?.[chId] ||
      data.savedNotes?.[chId] ||
      (data.plan?.directives || []).some(d => d.chapterId === chId)
    );
  }

  function chapterHasOpenOrPending(book, chId) {
    const data = book.review || {};
    const ch = book.outline.chapters.find(c => c.id === chId);
    const entry = data.batch?.chapters?.[chId];
    if (entry && ch && entry.applied === undefined && entry.original === ch.content) return true;
    for (const pass of Object.values(data.desk?.[chId]?.lenses || {})) {
      for (const part of pass.parts || []) {
        if ((part.findings || []).some(f => !f.resolved)) return true;
      }
    }
    return (data.plan?.directives || []).some(d => d.chapterId === chId && !d.completed);
  }

  function renderCleanupBar() {
    if (!cleanupBar) return;
    const book = state.book;
    const stats = reviewClutterStats(book);
    if (!stats.totalAll) {
      cleanupBar.hidden = true;
      cleanupBar.replaceChildren();
      return;
    }
    cleanupBar.hidden = false;
    cleanupBar.replaceChildren();

    const summary = document.createElement('div');
    summary.className = 'cleanup-summary';
    const parts = [];
    if (stats.appliedRevisions) parts.push(`${stats.appliedRevisions} applied`);
    if (stats.staleRevisions) parts.push(`${stats.staleRevisions} outdated markup${stats.staleRevisions === 1 ? '' : 's'}`);
    if (stats.completedDirectives) parts.push(`${stats.completedDirectives} completed directive${stats.completedDirectives === 1 ? '' : 's'}`);
    if (stats.resolvedFindings) parts.push(`${stats.resolvedFindings} resolved note${stats.resolvedFindings === 1 ? '' : 's'}`);
    if (stats.staleClassicReports) parts.push(`${stats.staleClassicReports} stale report${stats.staleClassicReports === 1 ? '' : 's'}`);
    if (stats.savedNotes) parts.push(`${stats.savedNotes} saved note${stats.savedNotes === 1 ? '' : 's'}`);
    if (parts.length) {
      const strong = document.createElement('strong');
      strong.textContent = 'Ready to clean: ';
      summary.append(strong, document.createTextNode(parts.join(' · ')));
    } else {
      const activeParts = [];
      if (stats.pendingRevisions) activeParts.push(`${stats.pendingRevisions} pending markup${stats.pendingRevisions === 1 ? '' : 's'}`);
      if (stats.activeDirectives) activeParts.push(`${stats.activeDirectives} active directive${stats.activeDirectives === 1 ? '' : 's'}`);
      if (stats.openFindings) activeParts.push(`${stats.openFindings} open finding${stats.openFindings === 1 ? '' : 's'}`);
      if (stats.classicReports) activeParts.push(`${stats.classicReports} report${stats.classicReports === 1 ? '' : 's'}`);
      summary.textContent = 'Active desk: ' + activeParts.join(' · ') + ' (Story Memory is always kept)';
    }

    const actions = document.createElement('div');
    actions.className = 'cleanup-actions';
    if (stats.totalCleanable > 0) {
      const cleanBtn = document.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.className = 'btn gold-ghost sm';
      cleanBtn.disabled = !!operation;
      cleanBtn.textContent = `Clear finished & stale (${stats.totalCleanable})`;
      cleanBtn.onclick = () => runCleanup('finished');
      actions.append(cleanBtn);
    }
    if (scope.value && chapterHasReviewData(book, scope.value)) {
      const chBtn = document.createElement('button');
      chBtn.type = 'button';
      chBtn.className = 'btn ghost sm';
      chBtn.disabled = !!operation;
      chBtn.textContent = 'Clear selected chapter';
      chBtn.onclick = () => {
        if (chapterHasOpenOrPending(book, scope.value) && !confirm('Clear all notes, directives, and revision markups for the selected chapter? Applied prose and Story Memory will be kept.')) return;
        runCleanup('chapter', scope.value);
      };
      actions.append(chBtn);
    }
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'btn ghost sm';
    allBtn.disabled = !!operation;
    allBtn.textContent = 'Clear desk…';
    allBtn.onclick = () => {
      if (!confirm('Clear all specialist findings, revision plans, proposed markups, and classic reports? Applied prose and Story Memory will be kept.')) return;
      runCleanup('all');
    };
    actions.append(allBtn);

    cleanupBar.append(summary, actions);
  }

  function statusLine() {
    const b = limits();
    const all = state.book.outline.chapters;
    const selected = all.filter(ch => !scope.value || ch.id === scope.value);
    const mode = activeChunkMode();
    const avail = Math.max(128, Math.floor((b.context - b.output - 1024) * 0.55));
    const baseLim = sectionLimit(b);
    const macroLim = grainLimitFor(baseLim, avail, 'macro-lens', mode);
    const microLim = grainLimitFor(baseLim, avail, 'micro-lens', mode);
    const n = selected.reduce((sum, ch) => sum + chunks(ch).length, 0);
    const lenses = selectedLenses();
    const thinkText = b.thinking === 'auto' ? 'auto (off for memory)' : b.thinking;
    const grainText = mode === 'adaptive'
      ? `adaptive grain (macro ${macroLim} / craft ${microLim} tok)`
      : mode === 'cross-chapter'
        ? `cross-chapter stream (${baseLim} tok)`
        : `${mode} (${macroLim} tok)`;
    const batchText = (batchLensesEl ? batchLensesEl.checked : state.book.review?.batchLenses !== false) ? ' · batched lenses' : '';
    $('reviewEstimate').textContent = (b.model || 'Choose an Ollama model') + ' · ' +
      n + (n === 1 ? ' base section' : ' base sections') + ' · ' + grainText + batchText +
      ' · ' + b.output + ' response tokens · thinking: ' + thinkText;
    start.disabled = !n || !localModel(b.model) || !!operation || !lenses.length;
    summarize.disabled = !localModel(b.model) || !all.some(ch => ch.content.trim()) || !!operation;

    const included = collectIncludedFindings(state.book, scope.value);
    if (synthesize) {
      synthesize.disabled = !localModel(b.model) || !included.length || !!operation;
      synthesize.textContent = included.length
        ? `Synthesize revision plan (${included.length} finding${included.length === 1 ? '' : 's'})`
        : 'Synthesize revision plan';
    }

    const r = refine();
    const effectiveBase = mode === 'adaptive' || mode === 'fine' ? Math.min(baseLim, 1050) : baseLim;
    const size = revisionSize(r, effectiveBase);
    const calls = selected.reduce((sum, ch) => sum + sections(ch.content, size, { mode: mode === 'scene' ? 'scene' : 'fixed' }).length, 0);
    const hasApprovedPlan = (state.book.review?.plan?.directives || []).some(d => d.approved !== false && !d.completed && (d.directive || '').trim());
    const refineThink = r.thinking === 'auto' ? 'auto (low)' : r.thinking;
    const targetedOn = (targetedBox ? targetedBox.checked : state.book.review?.targetedRewrite !== false) && !notes.value.trim();
    const targetNote = targetedOn ? 'targeted sections only (clean sections skipped)' : `up to ${calls} sequential calls`;
    $('revisionEstimate').textContent = (r.model || 'Choose a rewrite model') + ' · ' + targetNote +
      ' · up to ' + size + ' input tokens each · ' +
      r.output + ' response tokens · thinking: ' + refineThink + '. Check the saved preview and apply by chapter.';
    revise.disabled = !n || !localModel(r.model) || !!operation || (!notes.value.trim() && !hasApprovedPlan);
    updateStepper();
  }

  function render() {
    const book = state.book;
    const all = book.outline.chapters;
    book.review ||= {};
    const data = book.review;
    list.replaceChildren();
    brief.value = data.brief || '';
    notes.value = data.revisionBrief || '';
    if (autoCleanBox) autoCleanBox.checked = data.autoClean !== false;
    if (batchLensesEl) batchLensesEl.checked = data.batchLenses !== false;
    if (targetedBox) targetedBox.checked = data.targetedRewrite !== false;
    if (chunkModeEl) {
      if (!chunkModeEl.options.length) {
        for (const opt of CHUNKING_MODES) chunkModeEl.add(new Option(opt.label, opt.id));
      }
      chunkModeEl.value = CHUNKING_MODES.some(m => m.id === data.chunkMode) ? data.chunkMode : 'adaptive';
    }
    $('rewritePanel').open = !!notes.value || !!(data.plan?.directives?.length) || !!(data.batch?.chapters && Object.keys(data.batch.chapters).length);
    count.value = data.size || state.settings.chunkTokens || 3000;
    scope.replaceChildren(new Option('Entire manuscript', ''));
    all.forEach((ch, i) => scope.add(new Option((i + 1) + '. ' + ch.title, ch.id)));
    if (all.some(ch => ch.id === data.scope)) scope.value = data.scope;
    // Keep live progress visible if returning to Review while a background job runs.
    if (!operation) status.textContent = '';
    statusLine();
    results();
  }

  function openForChapter(chapterId) {
    if (!state.book) return;
    state.book.review ||= {};
    state.book.review.scope = chapterId || '';
    render();
  }

  function basis(book) {
    return fingerprint(JSON.stringify([book.bible, book.outline.chapters.map(ch =>
      [ch.id, ch.title, ch.summary, fingerprint(ch.content || '')])]));
  }

  async function applyAll(chapters) {
    const book = state.book;
    if (!confirm('Apply the preview in order to ' + chapters.length + ' chapters? Each chapter can be undone until you replace this preview.')) return;
    for (const ch of chapters) {
      if (state.book !== book || state.view !== 'review') break;
      await applyChapter(ch, book.review.batch.chapters[ch.id], false, true);
    }
  }

  async function applyChapter(ch, entry, undo, approved = false) {
    if (operation) return;
    const book = state.book;
    const expected = undo ? entry.applied : entry.original;
    if (ch.content !== expected) throw new Error('The draft changed. Refresh the preview.');
    const content = undo ? entry.original : revisedText(entry.original, entry.parts);
    if (!approved && !confirm((undo ? 'Restore the original text of ' : 'Replace the draft of ') + ch.title + '?')) return;
    operation = new AbortController();
    form.disabled = batch.inert = list.inert = desk.inert = planList.inert = true;
    if (cleanupBar) cleanupBar.inert = true;
    try {
      await save(book);
      await api('/books/' + book.meta.id + '/chapters/' + ch.id, { method: 'PUT', body: { content, expected } });
      ch.content = content;
      onChapterSaved?.(ch);
      const cleaned = markChapterRevisionApplied(book, ch.id, {
        undo,
        autoClean: book.review.autoClean !== false,
      });
      await save(book);
      if (undo) {
        status.textContent = 'Original chapter restored.' +
          ((cleaned.resolvedFindings || cleaned.completedDirectives) ? ' Addressed notes & directives reopened.' : '');
      } else if (cleaned.resolvedFindings || cleaned.completedDirectives || cleaned.clearedReports) {
        status.textContent = 'Chapter saved & addressed notes cleared. Undo stays available under Applied markups until cleared.';
      } else {
        status.textContent = 'Chapter saved. Memory will refresh on your next pass.';
      }
    } finally {
      operation = null;
      form.disabled = batch.inert = list.inert = desk.inert = planList.inert = false;
      if (cleanupBar) cleanupBar.inert = false;
      if (state.book === book) { results(); statusLine(); }
    }
  }

  function results() {
    const book = state.book;
    const data = book.review;
    renderCleanupBar();
    renderLedger(book, memory, () => {
      status.textContent = 'Memory edited. Save review to keep it. Run Stage 1 to refresh dependent chapters.';
    });
    const staleMemCount = book.outline.chapters.filter(ch => {
      const m = data.memory?.[ch.id];
      return m?.facts && m.source !== fingerprint(ch.content);
    }).length;
    if (staleMemCount > 0) {
      const note = document.createElement('p');
      note.className = 'submeta';
      note.textContent = `${staleMemCount} chapter${staleMemCount === 1 ? '' : 's'} edited since memory was built — click "1. Build story memory" when you want to refresh cross-chapter memory.`;
      memory.prepend(note);
    }
    renderDeskFindings(book, desk, {
      filter: deskFilter,
      showResolved,
      busy: !!operation,
      onFilter: (next) => { deskFilter = next; results(); },
      onToggleResolvedView: (next) => { showResolved = next; results(); },
      onToggle: (chId, findingId, checked) => {
        const entry = data.desk?.[chId];
        for (const pass of Object.values(entry?.lenses || {})) {
          for (const part of pass.parts || []) {
            const found = (part.findings || []).find(f => f.id === findingId);
            if (found) found.included = checked;
          }
        }
        save(book).catch(() => {});
        statusLine();
      },
      onResolve: async (chId, findingId, resolved) => {
        setFindingResolved(book, chId, findingId, resolved);
        await save(book);
        results();
        statusLine();
        toast(resolved ? 'Finding marked resolved.' : 'Finding reopened.', 'ok');
      },
      onPurgeResolved: () => runCleanup('resolved'),
      onDismissChapter: async (chId) => {
        if (operation) return;
        const hasOpen = Object.values(data.desk?.[chId]?.lenses || {}).some(pass =>
          (pass.parts || []).some(part => (part.findings || []).some(f => !f.resolved)));
        if (hasOpen && !confirm('Remove all specialist findings for this chapter?')) return;
        delete data.desk[chId];
        if (!Object.keys(data.desk).length) delete data.desk;
        await save(book);
        results();
        statusLine();
        toast('Cleared chapter findings.', 'ok');
      },
      onBulkSelect: (mode) => {
        for (const ch of book.outline.chapters) {
          if (scope.value && ch.id !== scope.value) continue;
          const entry = data.desk?.[ch.id];
          for (const pass of Object.values(entry?.lenses || {})) {
            for (const part of pass.parts || []) {
              for (const f of part.findings || []) {
                if (f.resolved) continue;
                f.included = mode === 'all' ? true
                  : mode === 'none' ? false
                  : mode === 'high' ? f.severity === 'high'
                  : f.severity === 'high' || f.severity === 'medium';
              }
            }
          }
        }
        save(book).catch(() => {});
        results();
        statusLine();
      },
      onEdit: async (chId, part) => {
        await save(book);
        edit(chId, part);
      },
      onFixWithAi: async (chId, part) => {
        await save(book);
        edit(chId, { ...part, autoRun: true });
      },
      onReReviewChapter: (chId) => run('review', chId),
    });
    renderRevisionPlan(book, planList, {
      busy: !!operation,
      onChange: () => { statusLine(); },
      onOpenChapter: (chId) => edit(chId, null),
      onRunStage4: () => run('revise'),
      onClearCompleted: async () => {
        if (operation || !data.plan?.directives) return;
        data.plan.directives = data.plan.directives.filter(d => !d.completed);
        if (!data.plan.directives.length) delete data.plan;
        await save(book);
        results();
        statusLine();
        toast('Cleared completed directives.', 'ok');
      },
      onClearPlan: async () => {
        if (operation || !data.plan) return;
        const hasActive = (data.plan.directives || []).some(d => !d.completed);
        if (hasActive && !confirm('Clear the entire Stage 3 revision plan?')) return;
        delete data.plan;
        await save(book);
        results();
        statusLine();
        toast('Cleared revision plan.', 'ok');
      },
      onReopenDirective: async (item) => {
        if (operation) return;
        delete item.completed;
        delete item.completedByRevision;
        delete item.completedChapter;
        item.approved = true;
        await save(book);
        results();
        statusLine();
      },
    });
    renderBatch(book, batch, applyChapter, applyAll, {
      busy: !!operation,
      onOpenChapter: (chId) => edit(chId, null),
      onDismissChapter: async (chId, { applied, stale }) => {
        if (operation) return;
        if (!applied && !stale && !confirm('Discard this unapplied chapter revision preview?')) return;
        const res = dismissBatchChapter(book, chId, { purgeResolved: true });
        await save(book);
        results();
        statusLine();
        toast(formatCleanupToast(res), 'ok');
      },
      onDismissFinished: () => runCleanup('finished'),
    });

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
        const notesEl = section.querySelector('textarea');
        notesEl.value = part.notes;
        notesEl.oninput = () => { part.notes = notesEl.value; };
        const open = section.querySelector('button');
        open.disabled = stale || !!operation;
        open.onclick = async () => {
          await save(book);
          edit(ch.id, part);
        };
        row.append(section);
      }
      const rowActions = document.createElement('div');
      rowActions.className = 'backup-buttons';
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
        rowActions.append(use);
      }
      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'btn ghost sm';
      dismissBtn.textContent = '✕ Dismiss report';
      dismissBtn.disabled = !!operation;
      dismissBtn.onclick = async () => {
        if (operation) return;
        delete data.chapters[ch.id];
        if (data.savedNotes?.[ch.id]) {
          delete data.savedNotes[ch.id];
          if (!Object.keys(data.savedNotes).length) delete data.savedNotes;
        }
        await save(book);
        results();
        statusLine();
        toast('Dismissed report.', 'ok');
      };
      rowActions.append(dismissBtn);
      row.append(rowActions);
      list.append(row);
    }
    updateStepper();
  }

  const saves = new WeakMap();
  async function save(book = state.book) {
    if (!book?.review) return;
    const body = structuredClone(book.review);
    const write = (saves.get(book) || Promise.resolve()).catch(() => {}).then(() =>
      api('/books/' + book.meta.id + '/review', { method: 'PUT', body }));
    saves.set(book, write);
    await write;
  }

  function update() {
    state.book.review.brief = brief.value;
    state.book.review.size = +count.value;
    state.book.review.revisionBrief = notes.value;
    statusLine();
  }

  brief.oninput = notes.oninput = update;
  brief.onchange = results;
  count.oninput = update;
  if (autoCleanBox) {
    autoCleanBox.onchange = () => {
      state.book.review.autoClean = autoCleanBox.checked;
      save(state.book).catch(() => {});
    };
  }
  if (chunkModeEl) {
    chunkModeEl.onchange = () => {
      state.book.review.chunkMode = chunkModeEl.value;
      statusLine();
      save(state.book).catch(() => {});
    };
  }
  if (batchLensesEl) {
    batchLensesEl.onchange = () => {
      state.book.review.batchLenses = batchLensesEl.checked;
      statusLine();
      save(state.book).catch(() => {});
    };
  }
  if (targetedBox) {
    targetedBox.onchange = () => {
      state.book.review.targetedRewrite = targetedBox.checked;
      statusLine();
      save(state.book).catch(() => {});
    };
  }
  scope.onchange = () => { state.book.review.scope = scope.value; statusLine(); results(); };
  $('reviewLenses')?.addEventListener('change', statusLine);
  $('saveReview').onclick = async () => { await save(); toast('Review saved.', 'ok'); };
  stop.onclick = () => operation?.abort();
  start.onclick = () => run('review');
  summarize.onclick = () => run('memory');
  if (synthesize) synthesize.onclick = () => run('plan');
  revise.onclick = () => run('revise');

  async function run(mode, overrideScope) {
    if (operation) return;
    const book = state.book;
    const activeScope = overrideScope !== undefined ? overrideScope : scope.value;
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
    memory.inert = list.inert = batch.inert = desk.inert = planList.inert = true;
    if (cleanupBar) cleanupBar.inert = true;
    $('saveReview').disabled = true;
    $('settingsBtn').disabled = $('modelSelect').disabled = true;
    const previous = [];
    const emit = (label) => {
      status.textContent = label;
      onTask?.({ label, view: 'review', stop: () => controller.abort() });
    };
    let doneMessage = '';

    try {
      await flush();
      await save(book);
      const helpers = {
        book, save, chunks, b,
        progress(action, ch, i, total) {
          emit(action + ' ' + ch.title + ' · section ' + (i + 1) + ' of ' + total);
        },
        async request(action, body) {
          controller.signal.throwIfAborted();
          const result = await api('/review/' + action, { method: 'POST', body, signal: controller.signal });
          controller.signal.throwIfAborted();
          return result;
        },
      };

      if (mode === 'plan') {
        await synthesizeRevisionPlan({
          book,
          b,
          scope: activeScope,
          request: helpers.request,
          progress: helpers.progress,
          save,
        });
        $('rewritePanel').open = true;
        doneMessage = 'Revision plan ready. Review directives or click Prepare verified revisions.';
        status.textContent = doneMessage;
        return;
      }

      // Stage 1 explicitly rebuilds changed chapters; Stages 2 & 4 only fill missing memory
      // so revising Chapter 2 never loops back to re-summarize Chapter 1.
      await buildMemory({
        ...helpers,
        chunks: (ch) => chunks(ch, 'memory'),
        onlyMissing: mode !== 'memory',
        scope: mode === 'memory' ? '' : activeScope,
      });
      controller.signal.throwIfAborted();
      const memoryKey = fingerprint(JSON.stringify(data.memory));
      if (mode === 'memory') {
        doneMessage = 'Story memory is up to date.';
        status.textContent = doneMessage + ' Open a chapter below to inspect it.';
        return;
      }
      if (mode === 'revise') {
        const verify = $('reviewVerify')?.checked ?? false;
        const chunkMode = activeChunkMode();
        const targeted = targetedBox ? targetedBox.checked : data.targetedRewrite !== false;
        const ready = await prepareRevisions({
          ...helpers,
          b: refine(),
          size: sectionLimit(b),
          scope: activeScope,
          split: sections,
          basis: outlineKey,
          verify,
          verifyBudget: b,
          chunkMode,
          targeted,
        });
        doneMessage = ready ? 'Revision markups ready to inspect and apply.' : 'Kept the existing preview.';
        status.textContent = doneMessage;
        if (ready && state.book === book && state.view === 'review') {
          results();
          $('revisionList').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }

      const lenses = selectedLenses();
      const specialistLenses = lenses.filter(l => l !== 'classic');
      if (specialistLenses.length) {
        const available = Math.floor((b.context - b.output - 1024) * 0.39);
        await runSpecialistDesk({
          ...helpers,
          lenses: specialistLenses,
          scope: activeScope,
          basis: outlineKey,
          chunkMode: activeChunkMode(),
          batchLenses: batchLensesEl ? batchLensesEl.checked : data.batchLenses !== false,
          baseLimit: sectionLimit(b),
          contextFor: (idx, prevParts) => clip(storyContext(book, prevParts, idx, available), available),
        });
      }

      if (lenses.includes('classic')) {
        for (const [index, ch] of all.entries()) {
          const parts = chunks(ch);
          if (!parts.length) continue;
          const source = fingerprint(ch.content);
          const signature = JSON.stringify([memoryKey, b, count.value, data.brief, source, outlineKey]);
          let entry = data.chapters[ch.id];
          if (activeScope && activeScope !== ch.id) {
            if (index < all.findIndex(c => c.id === activeScope) && entry?.source === source) previous.push(...entry.parts);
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
            emit('Reviewing ' + ch.title + ' · section ' + (i + 1) + ' of ' + parts.length);
            const available = Math.floor((b.context - b.output - 1024) * 0.39);
            const context = clip(storyContext(book, previous, index, available), available);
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
      }
      doneMessage = specialistLenses.length
        ? 'Editorial desk passes complete. Review findings or synthesize a revision plan.'
        : 'Review complete.';
      status.textContent = doneMessage;
    } catch (e) {
      doneMessage = controller.signal.aborted ? 'Stopped. Saved sections are ready to resume.' : status.textContent + ' · ' + e.message;
      status.textContent = doneMessage;
    } finally {
      operation = null;
      form.disabled = false;
      stop.hidden = true;
      memory.inert = list.inert = batch.inert = desk.inert = planList.inert = false;
      if (cleanupBar) cleanupBar.inert = false;
      $('saveReview').disabled = false;
      $('settingsBtn').disabled = $('modelSelect').disabled = false;
      onTask?.(null, { doneMessage, isError: !controller.signal.aborted && /·/.test(doneMessage) && !doneMessage.startsWith('Stopped') && !doneMessage.startsWith('Revision') && !doneMessage.startsWith('Editorial') && !doneMessage.startsWith('Review') && !doneMessage.startsWith('Story memory') });
      if (book === state.book) { results(); statusLine(); }
    }
  }
  async function markFindingResolved(chId, findingId, resolved) {
    const book = state.book;
    if (!book || !setFindingResolved(book, chId, findingId, resolved)) return false;
    if (!operation) await save(book);
    if (book === state.book && state.view === 'review') {
      results();
      statusLine();
    }
    return true;
  }

  return { render, refresh: statusLine, save, openForChapter, setFindingResolved: markFindingResolved, stop: () => operation?.abort(), busy: () => !!operation };
}
