export const groups = ['characters', 'locations', 'themeLinks'];
export const identity = name => String(name || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export function matchesName(card, name) {
  return [card.name, ...(card.aliases || [])].some(value => identity(value) === identity(name));
}
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const protectedKeys = ['id','aliases','locked','locks','name','mergedIds'];
function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2,'0')).join('');
}

export function identifyCards(bible) {
  for (const key of groups) {
    for (const [index, card] of (bible[key] || []).entries()) {
      if (card.id) continue;
      const prefix = {characters:'char', locations:'loc', themeLinks:'theme'}[key];
      const slug = identity(card.name).replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,36);
      const legacy = prefix + ':' + (slug || index);
      card.id = newId();
      if (bible.graphLayout?.[legacy]) bible.graphLayout[card.id] = bible.graphLayout[legacy];
    }
  }
  return bible;
}

// Keep scalar conflicts visible. Arrays retain separate evidence and typed relationships.
function combine(left, right) {
  if (same(left,right) || right == null || right === '') return left;
  if (left == null || left === '') return right;
  if (Array.isArray(left) && Array.isArray(right)) {
    return [...new Map([...left,...right].map(v => [typeof v === 'string' ? identity(v) : JSON.stringify(v),v])).values()];
  }
  if (typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    const merged = { ...left };
    for (const [key,value] of Object.entries(right)) {
      if (Object.hasOwn(Object.prototype,key)) continue;
      merged[key] = combine(left[key],value);
    }
    return merged;
  }
  return [...new Set((String(left)+'\n'+String(right)).split('\n'))].join('\n');
}

export function mergeCards(source, group, keepId, removeId) {
  if (!groups.includes(group) || keepId === removeId) throw new Error('Choose two different cards of the same kind.');
  const bible = structuredClone(source);
  const keep = bible[group].find(card => card.id === keepId);
  const removed = bible[group].find(card => card.id === removeId);
  if (!keep?.name?.trim() || !removed?.name?.trim()) throw new Error('Name both cards first.');
  const names = [removed.name,...(removed.aliases || [])];
  for (const [key,value] of Object.entries(removed)) {
    if (!protectedKeys.includes(key)) keep[key] = combine(keep[key],value);
  }
  keep.locked = !!(keep.locked || removed.locked);
  keep.locks = combine(keep.locks || [],removed.locks || []);
  keep.aliases = combine(keep.aliases || [],names).filter(n => identity(n) !== identity(keep.name));
  keep.mergedIds = combine(keep.mergedIds || [], [removed.id,...(removed.mergedIds || [])]);
  bible[group] = bible[group].filter(card => card !== removed);
  const resolve = name => names.some(n => identity(n) === identity(name)) ? keep.name : name;
  for (const card of [...(bible.characters || []), ...(bible.locations || []), ...(bible.themeLinks || [])]) {
    for (const layer of [card,...Object.values(card.chapterStates || {})]) {
      for (const field of ['relationships','links']) {
        if (layer[field]) layer[field] = combine([],layer[field].map(r => ({...r,target:resolve(r.target)}))
          .filter(r => card !== keep || identity(r.target) !== identity(keep.name)));
      }
      if (group === 'locations' && layer.location) layer.location = resolve(layer.location);
      if (layer.linkedEntities) layer.linkedEntities = combine([],layer.linkedEntities.map(resolve));
    }
  }
  if (group === 'themeLinks') bible.themes = combine([], (bible.themes || []).map(resolve));
  if (bible.graphLayout) {
    bible.graphLayout[keep.id] ||= bible.graphLayout[removed.id];
    delete bible.graphLayout[removed.id];
  }
  return bible;
}

export function proposal(before, candidate) {
  const next = structuredClone(before);
  const changes = [];
  const blocked = [];
  function offer(target, field, value, label, locked = false) {
    if (value == null || value === '' || same(target[field],value)) return;
    if (locked) { blocked.push(label); return; }
    const previous = target[field];
    changes.push({ label, previous, value, selected: previous == null || previous === '',
      apply() { target[field] = structuredClone(value); } });
  }
  for (const key of groups) {
    if (!candidate[key]?.length) continue;
    const cards = next[key] ||= [];
    const additions = [];
    for (const raw of candidate[key] || []) {
      if (!raw?.name?.trim()) continue;
      const matches = cards.filter(c => matchesName(c,raw.name));
      const card = cards.find(c => c.id && c.id === raw.id) || (matches.length === 1 && matches[0]);
      if (!card) {
        if (matches.length) { blocked.push('Ambiguous name · '+raw.name); continue; }
        if (additions.some(c => matchesName(c, raw.name))) continue;
        const item = structuredClone(raw);
        for (const k of protectedKeys) if (k !== 'name') delete item[k];
        item.id = newId();
        additions.push(item);
        changes.push({ label:key+' · '+item.name, value:item, selected:true, apply(){ cards.push(item); } });
        continue;
      }
      for (const [field,value] of Object.entries(raw)) {
        if (protectedKeys.includes(field) || Object.hasOwn(Object.prototype, field)) continue;
        offer(card, field, value, card.name+' · '+field, card.locked || card.locks?.includes(field));
      }
    }
  }
  for (const key of ['themes','timeline']) {
    if (!candidate[key]) continue;
    const array = next[key] ||= [];
    for (const value of combine([],candidate[key])) {
      if (array.some(v => typeof v === 'string' ? identity(v) === identity(value) : same(v,value))) continue;
      changes.push({ label:key, value, selected:true, apply(){ array.push(value); } });
    }
  }
  for (const field of ['runningSummary','styleGuide','tone','visualStyle','palette','refrain']) {
    offer(next,field,candidate[field],field,before.locks?.includes(field));
  }
  return { changes, blocked, apply() {
    for (const change of changes) if (change.selected) change.apply();
    return next;
  } };
}

// Also guard older clients and stale proposals at the persistence boundary.
export function enforceLocks(before, next) {
  for (const group of groups) {
    for (const card of before[group] || []) {
      const match = next[group]?.find(e => card.id ? e.id === card.id : matchesName(card, e.name));
      if (!card.id && !card.locked && !card.locks?.length) continue;
      if (!match && !card.locked && !card.locks?.length) continue;
      if (!match || (card.locked && !same(card,match)) ||
          (card.locks || []).some(field => !same(card[field], match[field])) ||
          !same(card.locks,match.locks) || !!card.locked !== !!match.locked) {
        throw new Error('Protected card changed: ' + card.name + '. Reload the Bible and review the proposal.');
      }
    }
  }
}

export function applyBibleCullPlan(sourceBible, plan = {}) {
  let next = identifyCards(structuredClone(sourceBible || {}));
  let merged = 0;
  let culled = 0;
  let condensed = 0;

  for (const m of (plan.merges || []).filter((item) => item && item.selected !== false)) {
    if (!groups.includes(m.group) || !m.keepId) continue;
    let keep = (next[m.group] || []).find((c) => c.id === m.keepId);
    if (!keep) continue;
    let didMerge = false;
    for (const rid of m.removeIds || []) {
      const target = (next[m.group] || []).find((c) => c.id === rid);
      if (!target || target.id === m.keepId || target.locked || target.locks?.length) continue;
      next = mergeCards(next, m.group, m.keepId, rid);
      merged++;
      didMerge = true;
    }
    if (!didMerge) continue;
    keep = (next[m.group] || []).find((c) => c.id === m.keepId);
    if (!keep) continue;
    const locks = new Set(keep.locks || []);
    if (m.mergedName && !keep.locked && identity(m.mergedName) !== identity(keep.name)) {
      const oldName = keep.name;
      const nextName = String(m.mergedName).trim();
      if (nextName) {
        keep.name = nextName;
        keep.aliases = combine(keep.aliases || [], [oldName]).filter((a) => identity(a) !== identity(nextName));
        for (const card of [...(next.characters || []), ...(next.locations || []), ...(next.themeLinks || [])]) {
          for (const layer of [card, ...Object.values(card.chapterStates || {})]) {
            for (const field of ['relationships', 'links']) {
              if (layer[field]) layer[field] = layer[field].map((r) => (identity(r.target) === identity(oldName) ? { ...r, target: nextName } : r));
            }
            if (m.group === 'locations' && identity(layer.location) === identity(oldName)) layer.location = nextName;
            if (layer.linkedEntities) layer.linkedEntities = combine([], layer.linkedEntities.map((e) => (identity(e) === identity(oldName) ? nextName : e)));
          }
        }
      }
    }
    const descField = m.group === 'themeLinks' ? 'statement' : 'description';
    if (m.mergedDescription && !keep.locked && !locks.has(descField)) {
      keep[descField] = String(m.mergedDescription).trim();
    }
  }

  for (const item of (plan.condenses || []).filter((c) => c && c.selected !== false)) {
    if (!groups.includes(item.group) || !item.id) continue;
    const card = (next[item.group] || []).find((c) => c.id === item.id);
    if (!card || card.locked) continue;
    const locks = new Set(card.locks || []);
    let changed = false;
    for (const field of ['description', 'role', 'arc', 'body', 'mental', 'features', 'history', 'rules', 'statement', 'motif']) {
      if (locks.has(field)) continue;
      if (typeof item[field] === 'string' && item[field].trim() && item[field].trim() !== String(card[field] || '').trim()) {
        card[field] = item[field].trim();
        changed = true;
      }
    }
    if (changed) condensed++;
  }

  for (const item of (plan.culls || []).filter((c) => c && c.selected !== false)) {
    if (!groups.includes(item.group) || !item.id) continue;
    const arr = next[item.group] || [];
    const idx = arr.findIndex((c) => c.id === item.id);
    if (idx < 0) continue;
    const card = arr[idx];
    if (card.locked || card.locks?.length) continue;
    arr.splice(idx, 1);
    culled++;
    if (next.graphLayout) delete next.graphLayout[card.id];
    const removedNames = [card.name, ...(card.aliases || [])].map(identity).filter(Boolean);
    for (const tl of next.themeLinks || []) {
      if (Array.isArray(tl.linkedEntities)) {
        tl.linkedEntities = tl.linkedEntities.filter((e) => !removedNames.includes(identity(e)));
      }
    }
    if (item.group === 'themeLinks' && Array.isArray(next.themes) && /theme/i.test(card.category || 'Theme')) {
      next.themes = next.themes.filter((t) => !removedNames.includes(identity(t)));
    }
  }

  if (plan.applyThemes && Array.isArray(plan.themes) && plan.themes.length && !next.locks?.includes('themes')) {
    next.themes = [...new Set(plan.themes.map((t) => String(t || '').trim()).filter(Boolean))];
  }

  return { bible: next, stats: { merged, culled, condensed } };
}
