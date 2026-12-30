import { identifyCards, mergeCards, matchesName } from './canon.js';

const $ = id => document.getElementById(id);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

export function setupCardControls({ state, collect, persist, refresh, toast }) {
  const kind = $('canonKind'), keep = $('canonKeep'), from = $('canonFrom');
  const status = $('canonMessage');
  let undo, preview;

  function open() {
    const bible = identifyCards(state.book.bible);
    const cards = bible[kind.value] || [];
    const selected = keep.value;
    keep.replaceChildren(...cards.map((c,i) => new Option((i+1)+'. '+(c.name || 'Untitled'), c.id)));
    if (cards.some(c => c.id === selected)) keep.value = selected;
    $('mergeUndo').hidden = undo?.book !== state.book;
    $('canonPreview').hidden = true;
    status.textContent = '';
    fields();
  }

  function fields() {
    const cards = state.book.bible[kind.value] || [];
    const current = cards.find(c => c.id === keep.value);
    const locks = $('canonLocks');
    locks.replaceChildren();
    from.replaceChildren(new Option('Select another card…', ''));
    cards.forEach((c,i) => {
      if (c !== current) from.add(new Option((i+1)+'. '+(c.name || 'Untitled'), c.id));
    });
    $('canonPreview').hidden = true;
    $('canonSave').disabled = !current;
    $('canonMerge').disabled = cards.length < 2;
    if (!current) return;
    function check(label, field, checked) {
      const row = document.createElement('label');
      row.className = 'setcheck';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.value = field;
      row.append(input, label);
      locks.append(row);
    }
    check('Lock entire card', '*', !!current.locked);
    for (const key of Object.keys(current)) {
      if (['name','id','locks','aliases','locked','mergedIds'].includes(key)) continue;
      check(key.replace(/[A-Z]/g, c => ' '+c.toLowerCase()), key, current.locks?.includes(key));
    }
    const alias = document.createElement('label');
    alias.textContent = 'Aliases, comma-separated';
    const input = document.createElement('input');
    input.id = 'canonAliases';
    input.value = (current.aliases || []).join(', ');
    alias.append(input);
    locks.append(alias);
  }

  function edited() {
    const bible = identifyCards(collect());
    const list = bible[kind.value];
    const card = list.find(c => c.id === keep.value);
    if (!card) throw new Error('Save the new card first.');
    const locks = [...$('canonLocks').querySelectorAll('input:checked')].map(input => input.value);
    card.locked = locks.includes('*');
    card.locks = locks.filter(name => name !== '*');
    card.aliases = [...new Set($('canonAliases').value.split(',').map(s=>s.trim()).filter(Boolean))];
    if (card.aliases.some(alias => list.some(c => c !== card && c.id !== from.value && matchesName(c,alias)))) {
      throw new Error('This alias belongs to another card. Select it to merge first.');
    }
    return bible;
  }

  async function commit(bible, message) {
    const book = state.book;
    await persist(book,bible);
    if (state.book === book) { refresh(); status.textContent = message; }
  }
  const safe = fn => async () => {
    try { await fn(); } catch (error) { toast(error.message,'err'); status.textContent = error.message; }
  };
  kind.onchange = open;
  keep.onchange = fields;
  from.onchange = () => { $('canonPreview').hidden = true; };
  $('canonSave').onclick = safe(async () => {
    from.value = '';
    await commit(edited(),'Protections and card edits saved.');
  });
  $('canonMerge').onclick = safe(() => {
    const before = edited();
    const after = mergeCards(before,kind.value,keep.value,from.value);
    const result = after[kind.value].find(c => c.id === keep.value);
    preview = { book: state.book, before, after };
    $('canonPreview').querySelector('pre').textContent = JSON.stringify(result,null,2);
    $('canonPreview').hidden = false;
    status.textContent = 'Both versions of conflicting details are shown together. Review before merging.';
  });
  $('canonApply').onclick = safe(async () => {
    if (preview?.book !== state.book || !same(preview.before, edited())) throw new Error('Preview the current cards again.');
    const { book, before, after } = preview;
    undo = { book, before, after };
    await commit(after,'Merged and saved. The earlier names are aliases.');
    undo.visible = collect();
  });
  $('mergeUndo').onclick = safe(async () => {
    if (undo?.book !== state.book || !same(undo.after, state.book.bible) || !same(undo.visible, collect())) throw new Error('The Bible changed since this merge. Undo would overwrite later edits.');
    const {before} = undo;
    await commit(before,'Merge undone.');
    undo = null;
    $('mergeUndo').hidden = true;
  });
  return { open, select(group, i) {
    kind.value = group;
    open();
    keep.selectedIndex = i;
    fields();
    kind.scrollIntoView({block:'center'});
    keep.focus({preventScroll:true});
  } };
}
