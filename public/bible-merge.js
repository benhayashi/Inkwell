import { identifyCards, mergeCards, matchesName, identity } from './canon.js';

const $ = id => document.getElementById(id);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

export function setupCardControls({ state, api, collect, persist, refresh, toast }) {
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
  $('canonDuplicates').onclick = safe(() => {
    const cards = identifyCards(collect()).characters || [];
    const list = $('canonCandidates');
    list.replaceChildren();
    for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
      const a = identity(cards[i].name), b = identity(cards[j].name);
      if (!a || !b || !(a === b || ($('canonSensitivity').value === 'broad' && a.split(' ')[0] === b.split(' ')[0]))) continue;
      const button = document.createElement('button');
      button.className = 'btn ghost sm';
      button.textContent = cards[i].name + ' ↔ ' + cards[j].name;
      button.onclick = () => { kind.value = 'characters'; open(); keep.value = cards[i].id; fields(); from.value = cards[j].id; $('canonMerge').click(); };
      list.append(button);
    }
    status.textContent = list.children.length ? 'Select a pair to preview the merge.' : 'No matching pairs found.';
  });
  $('canonExact').onclick = safe(() => {
    kind.value = 'characters';
    open();
    const before = edited();
    let after = before, count = 0;
    if (!after.characters?.length) throw new Error('There are no character cards to merge.');
    for (let i = 0; i < after.characters.length; i++) {
      const card = after.characters[i];
      if (!identity(card.name)) continue;
      let duplicate;
      while ((duplicate = after.characters.slice(i + 1).find(c => identity(c.name) === identity(card.name)))) {
        after = mergeCards(after,'characters',card.id,duplicate.id);
        count++;
      }
    }
    if (!count) throw new Error('No characters share the same name.');
    preview = {book:state.book,before,after};
    $('canonPreview').querySelector('pre').textContent = JSON.stringify(after.characters,null,2);
    $('canonPreview').hidden = false;
    status.textContent = count + ' same-name merges ready for review.';
  });
  $('canonAiMerge').onclick = safe(async () => {
    const before = edited(), book = state.book, group = kind.value;
    const keepId = keep.value, fromId = from.value;
    const after = mergeCards(before,group,keepId,fromId);
    const card = after[group].find(c => c.id === keepId);
    if (group !== 'characters') throw new Error('AI-assisted merge currently supports characters.');
    status.textContent = 'Preparing an AI merge preview…';
    const result = await api('/bible/ai-edit',{method:'POST',body:{model:state.model,meta:book.meta,
      bible:{characters:[card],locations:[],themes:[],timeline:[]},context:JSON.stringify(card),outlineSummary:'',
      instruction:'Combine the character descriptions, roles and arcs into concise consistent wording. Preserve every fact and identify contradictions. Do not invent details.'}});
    if (state.book !== book || !same(before,edited())) throw new Error('Cards changed. Preview again.');
    const ai = result.bible.characters.find(c => identity(c.name) === identity(card.name));
    if (!ai) throw new Error('The model did not return the selected character.');
    for (const field of ['description','role','arc']) {
      if (ai[field] && !card.locked && !card.locks?.includes(field)) card[field] = [card[field],ai[field]].filter(Boolean).join('\n\nAI synthesis: ');
    }
    preview = {book,before,after};
    $('canonPreview').querySelector('pre').textContent = JSON.stringify(card,null,2);
    $('canonPreview').hidden = false;
    status.textContent = 'Review the AI synthesis and original facts before saving.';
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
