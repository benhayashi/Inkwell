import { fingerprint } from './editorial.js';
import { factKey, digest, suggestions, cleanupRows, applyRows } from './memory-digest.js';
import { budget } from './budget.js';
import { localModel } from './manuscript.js';
import { identifyCards } from './canon.js';

const $ = id => document.getElementById(id);
const signature = ch => fingerprint(JSON.stringify([ch.title, ch.content]));
const written = book => book.outline.chapters.filter(ch => ch.content?.trim());

export function setupMemory({ state, api, split, persist, flush, go, collect, refresh, busy }) {
  const status = $('memorySyncStatus');
  const start = $('memorySyncNow');
  const enabled = $('memoryAuto');
  const list = $('memoryProposals');
  let timer, controller, current, message = '', paused = false;

  let editing = false;
  const report = $('memorySyncReport');
  const accept = $('memoryAccept');
  const dismiss = $('memoryIgnore');
  const compact = $('memoryDigest');
  const cleanup = $('memoryClean');
  const minimum = $('memoryMinimum');
  const limit = $('memoryLimit');
  const events = $('memoryEvents');
  function remember(sync,rows) {
    sync.reviewed ||= {};
    for (const row of rows) {
      const facts = row.card ? row.details : [row.name];
      for (const fact of facts) sync.reviewed[factKey(row.group,row.name,fact)] = true;
    }
  }

  function render() {
    const book = state.book;
    if (!book) return;
    if (current !== book) {
      controller?.abort();
      current = book;
      paused = editing = false;
      message = '';
    }
    if (state.view !== "bible") editing = false;
    const sync = book.memorySync ||= { chapters:{} };
    enabled.checked = sync.auto ?? !!state.settings.context.autoSummary;
    minimum.value = String(sync.minimum ?? 2);
    limit.value = String(sync.limit ?? 12);
    events.checked = !!sync.events;
    const records = [];
    let todo = 0;
    for (const ch of written(book)) {
      const record = sync.chapters[ch.id];
      if (record?.key !== signature(ch)) { todo++; continue; }
      records.push({title:ch.title,facts:digest(record.facts)});
    }
    const source = state.view === 'bible' ? collect() : book.bible;
    const result = suggestions(source,records,sync);
    const available = result.rows;
    const rows = available.slice(0,Number(limit.value));
    start.textContent = controller ? 'Stop' : 'Rescan all';
    const labels = ['characters','locations','themes','timeline'];
    document.querySelectorAll('#memList .mv').forEach((el,i) => {
      const approved = book.bible[labels[i]]?.length || 0;
      const count = available.filter(row=>row.field===labels[i] && !row.existing).length;
      el.textContent = approved + (count ? ' + ' + count : '');
      el.title = approved + ' approved, ' + count + ' suggested';
    });
    const detail = [message, todo ? todo + ' chapters to scan' : 'Scans current',
      available.length ? available.length + ' pending' : '', result.hidden ? result.hidden+' filtered' : ''].filter(Boolean).join(' · ');
    status.textContent = detail;
    $('memoryJump').textContent = available.length ? 'Review '+available.length+' suggestions' : 'Open memory';
    if (editing && state.view === 'bible') return;
    report.textContent = detail;
    show(book,source,rows,false);
  }

  function show(book,source,rows,cleaning) {
    const sync = book.memorySync;
    const before = JSON.stringify(book.bible);
    const baseline = JSON.stringify(source);
    const sources = JSON.stringify(written(book).map(signature));
    function check() {
      if (state.book !== book || state.view !== 'bible' || before !== JSON.stringify(book.bible) ||
          baseline !== JSON.stringify(collect()) || sources !== JSON.stringify(written(book).map(signature))) {
        throw new Error('The book changed. Reopen the Bible to refresh the preview.');
      }
    }
    list.replaceChildren();
    compact.disabled = cleaning || !!controller || !rows.some(row=>row.card);
    cleanup.disabled = !!controller;
    accept.disabled = dismiss.disabled = !rows.length || !!controller;
    dismiss.textContent = cleaning ? 'Discard preview' : 'Dismiss this batch';
    for (const row of rows) {
      const section = document.createElement('div');
      section.className = 'memory-draft';
      const label = document.createElement('label');
      label.className = 'canon-choice';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = !!row.selected;
      check.onchange = () => { row.selected = check.checked; row.edited = editing = true; };
      const title = row.card ? row.name+' · '+(row.existing ? 'Update' : 'New') : row.field;
      const heading = row.list ? 'Replace '+row.field : title;
      label.append(check,heading);
      const field = document.createElement('textarea');
      field.rows = Math.min(7,Math.max(2,Math.ceil(row.value.length/70)));
      field.value = row.value;
      field.setAttribute('aria-label',heading);
      field.oninput = () => {
        editing = true;
        row.edited = true;
        row.value = field.value;
        row.selected = check.checked = true;
      };
      const evidence = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = row.previous ? 'Compare original and sources' : 'Sources';
      const body = document.createElement('pre');
      body.textContent = [row.previous,...row.details,row.titles.join(' · ')].filter(Boolean).join('\n');
      evidence.append(summary,body);
      section.append(label,field,evidence);
      list.append(section);
    }
    accept.onclick = async () => {
      try {
        check();
        const selected = rows.filter(row=>row.selected);
        if (!selected.length) throw new Error('Select the changes to save.');
        const next = identifyCards(applyRows(source,selected));
        if (baseline !== before) await flush();
        if (state.book !== book || state.view !== 'bible' || baseline !== JSON.stringify(collect())) throw new Error('Refresh the Bible after editing.');
        await persist(book,next,false);
        message = selected.length+' saved';
        if (cleaning) {
          // Mark matching chapter evidence as reviewed when it was already in the saved text.
          for (const row of selected) {
            for (const line of row.previous.split('\n')) {
              const fact = row.field === 'timeline' ? line.replace(/^.*? — /u,'') : line;
              const key = factKey(row.group,row.list ? fact : row.name,fact);
              sync.reviewed ||= {};
              sync.reviewed[key] = true;
            }
          }
        } else remember(sync,selected);
        try { await save(book); }
        catch (error) { message = 'Bible saved. Could not save scan history · '+error.message; }
        editing = false;
        if (book === state.book) refresh();
      } catch (e) { report.textContent = e.message; }
    };
    dismiss.onclick = async () => {
      try {
        check();
        if (!cleaning) {
          remember(sync,rows);
          await save(book);
        }
        editing = false;
        message = '';
        render();
      } catch(e) { report.textContent = e.message; }
    };

    async function condense(saved) {
      if (controller || busy()) return void (report.textContent = 'Finish the active task first.');
      check();
      const limits = budget(state.settings,'review',state.model);
      if (!localModel(limits.model)) throw new Error('Choose a local review model.');
      const batch = saved ? cleanupRows(source).slice(0,Number(limit.value)) : rows.filter(row=>row.card);
      if (!batch.length) throw new Error('No long or repeated entries to condense.');
      clearTimeout(timer);
      const ctl = controller = new AbortController();
      const preview = [];
      let removed = 0;
      const errors = [];
      start.textContent = 'Stop';
      for (const el of [minimum,limit,events]) el.disabled = true;
      list.inert = true;
      editing = true;
      compact.disabled = cleanup.disabled = accept.disabled = dismiss.disabled = true;
      try {
        for (const [i,row] of batch.entries()) {
          report.textContent = 'Condensing '+row.name+' · '+(i+1)+'/'+batch.length;
          try {
            const result = await api('/story/condense',{method:'POST',signal:ctl.signal,body:{
              model:limits.model,field:row.field,name:row.name,content:row.value,
            }});
            check();
            preview.push({...row,value:result.text,selected:false});
            removed += row.value.length-result.text.length;
          } catch (e) {
            ctl.signal.throwIfAborted();
            check();
            errors.push(row.name+' · '+e.message);
          }
        }
      } finally {
        controller = null;
        list.inert = false;
        for (const el of [minimum,limit,events]) el.disabled = false;
        start.textContent = 'Rescan all';
        if (book !== state.book) schedule();
        else {
          editing = cleaning || rows.some(r=>r.edited);
          show(book,source,rows,cleaning);
        }
      }
      if (ctl.signal.aborted) return;
      if (!preview.length) throw new Error(errors[0] || 'No shorter wording returned.');
      editing = true;
      const replacements = new Map(preview.map(row=>[row.details,row]));
      const output = saved ? preview : rows.map(row=>replacements.get(row.details) || row);
      show(book,source,output,saved);
      report.textContent = preview.length+' condensed · '+removed+' fewer characters. Select the wording to keep. '+(errors[0] || '');
    }
    const handle = saved => condense(saved).catch(e=>{
      if (book === state.book) report.textContent = e.name === 'AbortError' ? 'Stopped' : e.message;
    });
    compact.onclick = ()=>handle(false);
    cleanup.onclick = ()=>handle(true);
  }

  function save(book) {
    return api('/books/' + book.meta.id + '/memory-sync',{method:'PUT',body:book.memorySync});
  }

  async function run(force = false) {
    const book = state.book;
    if (!book || controller || (!force && (editing || paused || !enabled.checked))) return;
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
            model: limits.model, compact:true, context: ch.title, passage: ch.content.slice(start,end),
          }}));
          if (state.book !== book || key !== signature(ch) || ctl.signal.aborted) return;
        }
        const old = sync.chapters[ch.id];
        sync.chapters[ch.id] = {key, facts:[digest(facts)]};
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
    if (enabled.checked && !paused && !editing) timer = setTimeout(() => run(), 12000);
  }

  for (const control of [minimum,limit,events]) control.onchange = async () => {
    const book = state.book;
    if (editing && !confirm('Discard preview edits and refresh suggestions?')) {
      render();
      return;
    }
    const sync = book.memorySync;
    sync.minimum = Number(minimum.value);
    sync.limit = Number(limit.value);
    sync.events = events.checked;
    editing = false;
    render();
    try { await save(book); }
    catch (e) { report.textContent = e.message; }
  };
  start.onclick = () => {
    clearTimeout(timer);
    if (controller) { paused = true; controller.abort(); return; }
    if (editing && !confirm('Discard preview edits and rescan all chapters?')) return;
    editing = false;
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
