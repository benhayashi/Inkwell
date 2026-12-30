import { estimatedTokens } from './budget.js';
import { isSceneBreakLine } from './chunker.js';

const uuid = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  return Array.from(bytes,(byte,index) =>
    ([4,6,8,10].includes(index) ? '-' : '') + byte.toString(16).padStart(2,'0')).join('');
};

export function textKey(text) {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b,33) ^ text.charCodeAt(i);
  }
  return [text.length,a>>>0,b>>>0].join('-');
}

export function validPoint(text, at) {
  return Number.isInteger(at) && at >= 0 && at <= text.length &&
    !(at && /[\uD800-\uDBFF]/.test(text[at-1]) && /[\uDC00-\uDFFF]/.test(text[at])) &&
    !(text[at-1]==='\r' && text[at]==='\n');
}

function structuralCuts(text) {
  const cuts = new Set([0]);
  let fenced = '';
  for (const m of text.matchAll(/^([^\n]*)(?:\n|$)/gm)) {
    const line = m[1].trim();
    if (fenced) {
      if (line.startsWith(fenced)) fenced = '';
    } else if (/^(?:\x60{3}|~{3})/.test(line)) fenced = line.slice(0,3);
    else if (/^#{2,6}\s/.test(line) || isSceneBreakLine(line)) cuts.add(m.index);
  }
  return cuts;
}

function align(records, old) {
  const lookup = new Map();
  for (const node of old) {
    const group = lookup.get(node.hash) || [];
    group.push(node);
    lookup.set(node.hash,group);
  }
  const used = new Set();
  for (const node of records) {
    const group = lookup.get(node.hash);
    if (group?.length) {
      const match = group.shift();
      node.id = match.id;
      used.add(node.id);
      if (match.meta) node.meta = match.meta;
      if (match.summary) { node.summary = match.summary; node.stale = !!match.stale; }
    }
  }
  // Reuse IDs for edited paragraphs bounded by unchanged neighbours.
  const index = new Map(old.map((item,i) => [item.id,i]));
  let previous = -1;
  for (let i = 0; i < records.length;) {
    if (records[i].id) { previous = index.get(records[i++].id); continue; }
    const begin = i;
    while (i < records.length && !records[i].id) i++;
    const end = i < records.length ? index.get(records[i].id) : old.length;
    const count = end - previous - 1;
    const edit = count === i-begin || (count > 0 && (count === 1 || i-begin === 1));
    for (let j = begin; j < i; j++) {
      const prior = edit && j-begin < count && old[previous+1+j-begin];
      const node = records[j];
      if (prior && !used.has(prior.id)) {
        used.add(prior.id);
        node.id = prior.id;
        if (prior.meta) node.meta = prior.meta;
        if (prior.summary) { node.summary = prior.summary; node.stale = true; }
      } else node.id = uuid();
    }
  }
}

function link(nodes, parent) {
  nodes.forEach((node,i) => {
    node.parent = parent;
    node.previous = nodes[i-1]?.id || null;
    node.next = nodes[i+1]?.id || null;
  });
}

// Remap positions outside a single changed span, including edits that
// touch the 32-character context stored with a manual scene break.
function positionMap(before,after) {
  let left=0, right=0;
  while (left<before.length && before[left]===after[left]) left++;
  while (right<Math.min(before.length,after.length)-left && before.at(-1-right)===after.at(-1-right)) right++;
  return offset=>offset<=left ? offset : offset>=before.length-right ? offset+after.length-before.length : null;
}

export function indexChapter(chapter, old = {}, boundary = null, before) {
  const text = chapter.content || '';
  const hash = textKey(text);
  const map = hash!==old.hash && typeof before==='string' && textKey(before)===old.hash
    ? positionMap(before,text) : null;
  const automatic = structuralCuts(text);
  const manual = new Set();
  const suppressed = new Set();
  let pending = false;
  for (const anchor of old.boundaries || []) {
    let offset = map ? map(anchor.offset) : anchor.offset;
    if (hash !== old.hash && (!map || offset == null)) {
      const needle = anchor.left + anchor.right;
      const match = text.indexOf(needle);
      if (!needle || match < 0 || match !== text.lastIndexOf(needle)) {
        pending = true;
        continue;
      }
      offset = match + anchor.left.length;
    }
    if (offset > 0 && offset < text.length && validPoint(text,offset)) (anchor.merge ? suppressed : manual).add(offset);
  }
  if (boundary) {
    const {offset,merge} = boundary;
    if (!validPoint(text,offset) || !offset || offset === text.length) throw new Error('Choose a boundary within the chapter.');
    (merge ? manual : suppressed).delete(offset);
    if (merge && automatic.has(offset)) suppressed.add(offset);
    if (!merge && !automatic.has(offset)) manual.add(offset);
  }
  const boundaries = [...manual,...suppressed].map(offset => ({
    offset, merge:suppressed.has(offset), left:text.slice(Math.max(0,offset-32),offset), right:text.slice(offset,offset+32),
  }));
  const starts = new Set([0,...manual]);
  for (const cut of automatic) if (!suppressed.has(cut) && cut < text.length) starts.add(cut);
  const lines = new Set(starts);
  for (const m of text.matchAll(/\r?\n(?:[ \t]*\r?\n)+/g)) {
    const end = m.index + m[0].length;
    if (end < text.length) lines.add(end);
  }
  const node = (start,end) => {
    const part = text.slice(start,end);
    return {start,end,hash:textKey(part),tokens:estimatedTokens(part)};
  };
  const positions = [...lines].sort((a,b)=>a-b);
  const paragraphs = positions.map((start,i)=>node(start,positions[i+1] ?? text.length));
  const previous = old.scenes || [];
  align(paragraphs, previous.flatMap(s => s.paragraphs));
  const scenes = [];
  const seen = new Set();
  const owners = new Map(previous.flatMap(s=>s.paragraphs.map(p=>[p.id,s])));
  for (const paragraph of paragraphs) {
    if (starts.has(paragraph.start)) scenes.push({paragraphs:[],start:paragraph.start});
    const scene = scenes.at(-1);
    scene.paragraphs.push(paragraph);
    scene.end = paragraph.end;
  }
  const retained = new Map();
  if (map) for (const scene of previous) {
    const at = map(scene.start);
    if (at!==null && !retained.has(at)) retained.set(at,scene);
  }
  let earlierChanged = false;
  for (const scene of scenes) {
    const match = retained.get(scene.start) || scene.paragraphs.map(p=>owners.get(p.id)).find(s=>s && !seen.has(s.id) && !retained.has(map?.(s.start)));
    scene.id = match?.id || uuid();
    seen.add(scene.id);
    Object.assign(scene,node(scene.start,scene.end));
    if (match?.meta) scene.meta = match.meta;
    if (match?.summary) { scene.summary = match.summary; scene.stale = match.stale || scene.hash !== match.hash; }
    if (match?.continuityStale || earlierChanged) scene.continuityStale = true;
    if (match?.hash !== scene.hash && previous.length) {
      scene.stale = true;
      earlierChanged = true;
    }
    if (match?.stale) scene.stale = true;
    link(scene.paragraphs,scene.id);
    scene.origin = manual.has(scene.start) ? 'manual' : 'structural';
  }
  link(scenes,chapter.id);
  return {version:1,id:chapter.id,hash,scenes,priorHash:old.priorHash,boundaries,tokens:estimatedTokens(text),estimated:true,
    unresolved:pending ? old.boundaries : old.unresolved || []};
}

export function rangeFor(doc, scope) {
  const scenes = doc.scenes;
  if (scope.type === 'chapter') return {start:0,end:scenes.at(-1).end};
  if (scope.type === 'span') return {start:scope.start,end:scope.end};
  const first = scenes.findIndex(s=>s.id === scope.first);
  const last = scenes.findIndex(s=>s.id === (scope.last || scope.first));
  if (first < 0 || last < first) throw new Error('Select scenes in reading order.');
  return {start:scenes[first].start,end:scenes[last].end};
}
