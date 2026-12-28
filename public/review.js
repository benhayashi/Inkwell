import {
  buildMemory,
  collectIncludedFindings,
  fingerprint,
  ledgerContext,
  clip,
  prepareRevisions,
  renderBatch,
  renderDeskFindings,
  renderLedger,
  renderRevisionPlan,
  revisedText,
  revisionSize,
  runSpecialistDesk,
  synthesizeRevisionPlan,
} from './editorial.js';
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
  const ledger = ledgerContext(book, position, tokens * 0.52);
  const limit = Math.max(128, tokens * (ledger ? 0.85 : 2));
  const max = Math.max(12, Math.floor(limit * 0.3 / all.length));
  const outline = all.map((ch, i) => (i + 1) + ' ' + ch.title + ' ' + (ch.summary || ''));
  // Retain a small chronological index as well as the detailed previous scene.
  const events = reports.map(r => r.recap || r.summary || '').filter(Boolean);
  const allowance = Math.max(8, Math.floor(limit * 0.15 / Math.max(events.length, 1)));
  const index = events.map(line => line.slice(0, allowance)).join(' · ').slice(0, limit * 0.2);
  const memory = JSON.stringify(book.bible || {});
  return [
    ledger,
    'Reviewing ' + (position + 1) + ' · ' + title.slice(0, 140),
    'Editorial brief: ' + (review.brief || 'Check pacing, continuity and scene transitions.').slice(0, limit * 0.15),
    'Story bible: ' + memory.slice(0, limit * 0.15),
    'Planned outline: ' + outline.map(line => line.slice(0, max)).join('\n').slice(0, limit * 0.35),
    'Earlier sections: ' + index,
    'Most recent event: ' + (events.at(-1) || '').slice(0, limit * 0.12),
    'Next chapter: ' + (outline[position + 1] || 'End of manuscript').slice(0, limit * 0.08),
  ].join('\n');
}

export function setupReview({ state, api, flush, edit, toast, onTask }) {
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
  const notes = $('revisionBrief');
  const batch = $('revisionList');
  const memory = $('memoryList');
  const revise = $('revisionRun');
  const summarize = $('memoryRun');
  const synthesize = $('planRevisionsRun');
  const refine = () => budget(state.settings, 'refine', state.model);
  function limits() { return budget(state.settings, 'review', state.model); }

  function selectedLenses() {
    return [...document.querySelectorAll('#reviewLenses input:checked')].map(el => el.value);
  }

  function chunks(ch) {
    const b = limits();
    return sections(ch.content || '', sectionLimit(b));
  }

  function sectionLimit(b) {
    const available = Math.floor((b.context - b.output - 1024) * 0.55);
    return Math.max(128, Math.min(Number(count.value) || 3000, 131072, available));
  }

  function updateStepper() {
    const book = state.book;
    if (!book) return;
    const data = book.review || {};
    const hasMemory = Object.keys(data.memory || {}).length > 0;
    const hasDesk = Object.keys(data.desk || {}).length > 0 || Object.keys(data.chapters || {}).length > 0;
    const hasPlan = (data.plan?.directives || []).length > 0;
    const hasBatch = Object.keys(data.batch?.chapters || {}).length > 0;
    const done = [hasMemory, hasDesk, hasPlan, hasBatch];
    const firstOpen = done.findIndex(x => !x);
    done.forEach((isDone, idx) => {
      const el = $('stage' + (idx + 1));
      if (!el) return;
      el.classList.toggle('done', isDone);
      el.classList.toggle('active', !isDone && idx === firstOpen);
    });
  }

  function statusLine() {
    const b = limits();
    const all = state.book.outline.chapters;
    const selected = all.filter(ch => !scope.value || ch.id === scope.value);
    const n = selected.reduce((sum, ch) => sum + chunks(ch).length, 0);
    const lenses = selectedLenses();
    const thinkText = b.thinking === 'auto' ? 'auto (off for memory)' : b.thinking;
    $('reviewEstimate').textContent = (b.model || 'Choose an Ollama model') + ' · ' +
      n + (n === 1 ? ' section' : ' sections') + ' · up to ' +
      sectionLimit(b) +
      ' input tokens per section · ' + b.output + ' response tokens · thinking: ' + thinkText;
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
    const size = revisionSize(r, sectionLimit(b));
    const calls = selected.reduce((sum, ch) => sum + sections(ch.content, size).length, 0);
    const hasApprovedPlan = (state.book.review?.plan?.directives || []).some(d => d.approved !== false && d.directive.trim());
    const refineThink = r.thinking === 'auto' ? 'auto (low)' : r.thinking;
    $('revisionEstimate').textContent = (r.model || 'Choose a rewrite model') + ' · ' + calls +
      ' sequential calls after memory · up to ' + size + ' input tokens each · ' +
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
    try {
      await save(book);
      await api('/books/' + book.meta.id + '/chapters/' + ch.id, { method: 'PUT', body: { content, expected } });
      ch.content = content;
      if (undo) delete entry.applied;
      else entry.applied = content;
      await save(book);
      status.textContent = 'Chapter saved. Memory will refresh on your next pass.';
    } finally {
      operation = null;
      form.disabled = batch.inert = list.inert = desk.inert = planList.inert = false;
      if (state.book === book) { results(); statusLine(); }
    }
  }

  function results() {
    const book = state.book;
    const data = book.review;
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
        const entry = data.desk?.[chId];
        for (const pass of Object.values(entry?.lenses || {})) {
          for (const part of pass.parts || []) {
            const found = (part.findings || []).find(f => f.id === findingId);
            if (found) {
              found.resolved = resolved;
              if (resolved) found.included = false;
            }
          }
        }
        await save(book);
        results();
        statusLine();
        toast(resolved ? 'Finding marked resolved.' : 'Finding reopened.', 'ok');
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
    });
    renderBatch(book, batch, applyChapter, applyAll, {
      onOpenChapter: (chId) => edit(chId, null),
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
        const ready = await prepareRevisions({
          ...helpers,
          b: refine(),
          size: sectionLimit(b),
          scope: activeScope,
          split: sections,
          basis: outlineKey,
          verify,
          verifyBudget: b,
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
      $('saveReview').disabled = false;
      $('settingsBtn').disabled = $('modelSelect').disabled = false;
      onTask?.(null, { doneMessage, isError: !controller.signal.aborted && /·/.test(doneMessage) && !doneMessage.startsWith('Stopped') && !doneMessage.startsWith('Revision') && !doneMessage.startsWith('Editorial') && !doneMessage.startsWith('Review') && !doneMessage.startsWith('Story memory') });
      if (book === state.book) { results(); statusLine(); }
    }
  }
  return { render, refresh: statusLine, save, openForChapter, stop: () => operation?.abort(), busy: () => !!operation };
}
