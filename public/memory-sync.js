import { fingerprint } from './editorial.js';
import { mergeOutlineFacts } from './outline-facts.js';
import { budget } from './budget.js';
import { localModel } from './manuscript.js';
import { proposal } from './canon.js';

const $ = id => document.getElementById(id);
const signature = ch => fingerprint(JSON.stringify([ch.title, ch.content]));
const written = book => book.outline.chapters.filter(ch => ch.content?.trim());

export function setupMemory({ state, api, split, persist, flush, go, collect, refresh, busy }) {
  const status = $('memorySyncStatus');
  const start = $('memorySyncNow');
  const enabled = $('memoryAuto');
  const list = $('memoryProposals');
  let timer, controller, current, message = '', paused = false;

  function render() {
    const book = state.book;
    if (!book) return;
    if (current !== book) {
      controller?.abort();
      current = book;
      paused = false;
      message = '';
    }
    const sync = book.memorySync ||= { chapters:{} };
    enabled.checked = sync.auto ?? !!state.settings.context.autoSummary;
    const todo = written(book).filter(ch => sync.chapters[ch.id]?.key !== signature(ch));
    const sourceBible = state.view === 'bible' ? collect() : book.bible;
    const next = structuredClone(sourceBible);
    const evidence = [];
    for (const ch of written(book)) {
      const record = sync.chapters[ch.id];
      if (!record || record.key !== signature(ch)) continue;
      for (const facts of record.facts) {
        if (mergeOutlineFacts(next,facts,ch.title).length) evidence.push(ch.title);
      }
    }
    const draft = proposal(sourceBible, next);
    start.textContent = controller ? 'Stop scan' : 'Refresh now';
    const labels = ['characters','locations','themes','timeline'];
    const counts = labels.map(key => (next[key]?.length || 0) - (book.bible[key]?.length || 0));
    document.querySelectorAll('#memList .mv').forEach((el,i) => {
      const approved = book.bible[labels[i]]?.length || 0;
      el.textContent = approved + (counts[i] > 0 ? ' + ' + counts[i] : '');
      el.title = approved + ' approved, ' + (counts[i] || 0) + ' suggested';
    });
    const detail = [message, todo.length ? todo.length + ' chapters to scan' : 'Scans current',
      draft.changes.length ? draft.changes.length + ' pending' : ''].filter(Boolean).join(' · ');
    status.textContent = detail;
    $('memorySyncReport').textContent = detail;
    $('memoryJump').textContent = draft.changes.length ? 'Review ' + draft.changes.length + ' additions' : 'Open memory';
    list.replaceChildren();
    $('memoryAccept').disabled = $('memoryIgnore').disabled = !draft.changes.length;
    if (!draft.changes.length) return;
    const from = document.createElement('p');
    from.textContent = 'From ' + [...new Set(evidence)].join(', ');
    list.append(from);
    for (const change of draft.changes) {
      const row = document.createElement('label');
      row.className = 'canon-choice';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = change.selected;
      input.onchange = () => { change.selected = input.checked; };
      const span = document.createElement('span');
      span.textContent = change.label + ' · ' + (typeof change.value === 'string' ? change.value : change.value.description || change.value.name);
      row.append(input,span);
      list.append(row);
    }
    const before = JSON.stringify(book.bible);
    const sources = JSON.stringify(written(book).map(ch => signature(ch)));
    const baseline = state.view === 'bible' ? JSON.stringify(collect()) : '';
    $('memoryAccept').onclick = async () => {
      if (state.book !== book || JSON.stringify(book.bible) !== before) return;
      if (baseline !== JSON.stringify(collect()) || sources !== JSON.stringify(written(book).map(ch => signature(ch)))) {
        $('memorySyncReport').textContent = 'Save your edits first to refresh the suggestions.';
        return;
      }
      try {
        const result = draft.apply();
        if (JSON.stringify(sourceBible) !== before) await flush();
        if (book !== state.book || state.view !== 'bible') return;
        await persist(book, result, false);
      } catch (error) { $('memorySyncReport').textContent = error.message; return; }
      if (book === state.book) { refresh(); render(); }
    };
    $('memoryIgnore').onclick = async () => {
      if (state.book !== book) return;
      if (!confirm('Dismiss the remaining suggestions until those chapters change?')) return;
      for (const entry of Object.values(sync.chapters)) entry.facts = [];
      await save(book);
      render();
    };
  }

  function save(book) {
    return api('/books/' + book.meta.id + '/memory-sync',{method:'PUT',body:book.memorySync});
  }

  async function run(force = false) {
    const book = state.book;
    if (!book || controller || (!force && (paused || !enabled.checked))) return;
    if (!force && written(book).every(ch => signature(ch) === book.memorySync.chapters[ch.id]?.key)) {
      message = '';
      return render();
    }
    const limits = budget(state.settings,'review',state.model);
    if (!localModel(limits.model) || !state.models.some(m => m.name === limits.model)) {
      message = 'Choose an online local review model';
      return render();
    }
    if (busy()) {
      message = 'Waiting for the editor';
      render();
      return schedule();
    }
    const sync = book.memorySync;
    const ctl = controller = new AbortController();
    const size = Math.min(state.settings.chunkTokens || 3000, limits.context - limits.output - 1400);
    let changed = false;
    try {
      if (size < 128) throw new Error('Increase the review context.');
      for (const ch of written(book)) {
        const key = signature(ch);
        if (!force && key === sync.chapters[ch.id]?.key) continue;
        const facts = [];
        const parts = split(ch.content,size);
        for (const [i,{start,end}] of parts.entries()) {
          ctl.signal.throwIfAborted();
          if (busy()) { schedule(); return; }
          message = ch.title + ' · ' + (i+1) + '/' + parts.length;
          status.textContent = $('memorySyncReport').textContent = message;
          facts.push(await api('/review/outline-facts',{method:'POST',signal:ctl.signal,body:{
            model: limits.model, context: ch.title, passage: ch.content.slice(start,end),
          }}));
          if (state.book !== book || key !== signature(ch) || ctl.signal.aborted) return;
        }
        const old = sync.chapters[ch.id];
        sync.chapters[ch.id] = {key, facts};
        try { await save(book); }
        catch (error) {
          if (old) sync.chapters[ch.id] = old;
          else delete sync.chapters[ch.id];
          throw error;
        }
        changed = true;
      }
      message = '';
    } catch (e) {
      message = ctl.signal.aborted ? 'Paused' : e.message;
    } finally {
      if (controller === ctl) controller = null;
      if (state.book !== book) schedule();
      else {
        render();
        if ((changed || !message) && enabled.checked && !paused && written(book).some(ch => signature(ch) !== sync.chapters[ch.id]?.key)) schedule();
      }
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!state.book) return;
    render();
    if (enabled.checked && !paused) timer = setTimeout(() => run(), 12000);
  }

  start.onclick = () => {
    clearTimeout(timer);
    if (controller) { paused = true; controller.abort(); return; }
    paused = false;
    run(true);
    render();
  };
  enabled.onchange = async () => {
    const book = state.book;
    book.memorySync.auto = enabled.checked;
    if (!enabled.checked) controller?.abort();
    paused = false;
    await save(book);
    schedule();
  };
  $('memoryJump').onclick = () => { go('bible'); $('memoryInbox').scrollIntoView({block:'start'}); };
  return { schedule, render };
}
