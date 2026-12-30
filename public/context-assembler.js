import { estimatedTokens } from './budget.js';
import { rangeFor, validPoint, textKey } from './document-model.js';
import { resolveBibleAtChapter } from './story-graph.js';

function neighbours(text, count, before) {
  if (!count) return '';
  const words = [...text.matchAll(/\S+/gu)];
  if (words.length <= count) return text;
  return before ? text.slice(words.at(-count).index) : text.slice(0,words[count].index);
}

export function anchorFor(book, chapter, doc, scope) {
  const { start, end } = rangeFor(doc,scope);
  if (!validPoint(chapter.content,start) || !validPoint(chapter.content,end) || end < start ||
      textKey(chapter.content) !== doc.hash || doc.id !== chapter.id) {
    throw new Error('This selection is stale. Reopen the chapter.');
  }
  const scenes = doc.scenes.filter(s => start === end
    ? s.start <= start && (start < s.end || start === chapter.content.length)
    : s.start < end && s.end > start);
  const paragraphs = scenes.flatMap(s => s.paragraphs).filter(p => start === end ?
    p.start <= start && (start < p.end || start === chapter.content.length) : p.start < end && p.end > start);
  return { bookId:book.meta.id, chapterId:chapter.id, source:doc.hash, start,end,
    first:paragraphs[0]?.id, last:paragraphs.at(-1)?.id,
    sceneIds:scenes.map(s=>s.id), target:textKey(chapter.content.slice(start,end)) };
}

export function sceneHeader(chapter, position, doc, scene) {
  const {pov,location,transition} = scene.meta || {};
  return '[' + ['Ch '+(position+1)+' · '+chapter.title,'Scene '+(doc.scenes.indexOf(scene)+1)+' of '+doc.scenes.length,
    pov && 'POV: '+pov,location,transition].filter(Boolean).map(s => s.slice(0,100)).join(' | ') + ']';
}

// The caller renders the actual system and task messages, including the target.
// Only whole optional facts are admitted. The passage is never clipped.
export function assembleContext({ book, chapter, doc, scope, render, maximum, output, buffer = 300,
  includeBible = true, includeSummary = true, measure = estimatedTokens, overhead = 512, priorDraft = '' }) {
  const anchor = anchorFor(book, chapter, doc, scope);
  const {start,end} = anchor;
  const position = book.outline.chapters.findIndex(c=>c.id===chapter.id);
  const target = chapter.content.slice(start,end);
  const scenes = doc.scenes.filter(s => anchor.sceneIds.includes(s.id));
  const scene = scenes[0] || doc.scenes.at(-1);
  const header = sceneHeader(chapter,position,doc,scene) + (scenes.length > 1 ? ' through scene ' + (doc.scenes.indexOf(scenes.at(-1))+1) : '');
  const limit = maximum - output - overhead;
  const included = [], omitted = [];
  const blocks = [header];
  const cost = () => measure(render(blocks.join('\n\n'),target).map(m=>m.content).join('\n'));
  const required = cost();
  if (!Number.isFinite(limit) || required > limit) {
    throw new Error('The full selection and instructions exceed the available context. Select a smaller passage or increase context.');
  }
  function add(label, value) {
    if (!value) return;
    blocks.push(label + '\n' + value);
    if (cost() > limit) { blocks.pop(); omitted.push(label); }
    else included.push(label);
  }
  const bible = book.bible || {};
  if (includeBible) {
    const resolved = resolveBibleAtChapter(bible,book.outline.chapters,chapter.id);
    const local = target || chapter.content.slice(Math.max(0,start-900),start) + chapter.content.slice(end,end+900);
    const hay = local.toLowerCase();
    const pins = [...(chapter.pinnedEntities || []), ...scenes.flatMap(s=>[s.meta?.pov,s.meta?.location,...(s.meta?.characters || [])])]
      .filter(Boolean).map(n=>n.toLowerCase());
    const cards = [...resolved.characters,...resolved.locations,...resolved.themeLinks];
    const ranked = cards.map(card=>{
      const names = [card.name,...(card.aliases || [])].map(n=>n.toLowerCase());
      const rank = names.some(n=>pins.includes(n)) ? 2 : names.some(n=>hay.includes(n)) ? 1 : 0;
      return {card,rank};
    }).filter(e=>e.rank).sort((a,b)=>b.rank-a.rank);
    for (const {card} of ranked) {
      const {chapterStates,chapterNotes,chapterTimelineNotes,mergedIds,linkedChapters,locks,locked,id,...facts} = card;
      add('Bible · '+card.name,JSON.stringify(facts));
    }
    for (const field of ['themes','styleGuide','style','tone','lore','refrain']) {
      const value = bible[field];
      if (value?.length) add(field,Array.isArray(value) ? value.join(', ') : value);
    }
  }
  if (includeSummary) {
    add('Book',[book.meta.title,book.meta.genre].filter(Boolean).join(' · '));
    add('Synopsis',book.meta.synopsis || book.meta.premise);
    add('Picture reference',chapter.art);
    add('Chapter outline',[chapter.summary,...(chapter.beats || [])].filter(Boolean).join('\n'));
    for (const s of scenes.slice(1)) if (s.meta) add('Scene details',JSON.stringify(s.meta));
    for (const s of scenes) if (!s.stale && !s.continuityStale) add('Scene '+(doc.scenes.indexOf(s)+1),s.summary);
    for (const p of scenes.flatMap(s=>s.paragraphs)) {
      if (p.start >= end || p.end <= start) continue;
      if (p.meta) add('Paragraph context',JSON.stringify(p.meta));
      if (!p.stale) add('Paragraph note',p.summary);
    }
    add('Continuity ledger',book.memoryDigest);
    const prior = book.outline.chapters.slice(0,position).reverse();
    const recap = prior.map(ch=>book.review?.memory?.[ch.id]).find(e=>e?.done === e?.total && e?.facts);
    if (recap) add('Continuity through the preceding chapters',JSON.stringify(recap.facts));
    else add('Story so far',bible.runningSummary);
    for (const ch of book.outline.chapters.slice(position+1)) if (ch.summary) add('Upcoming · '+ch.title,ch.summary);
    for (const ch of prior) if (ch.summary) add('Earlier · '+ch.title,ch.summary);
  }
  const before = priorDraft || chapter.content.slice(0,start) || book.outline.chapters[position-1]?.content || '';
  const after = chapter.content.slice(end) || book.outline.chapters[position+1]?.content || '';
  const words = Math.max(0,Math.min(3000,Math.floor(buffer)));
  for (let n = words; n > 0; n = Math.floor(n/2)) {
    const left = neighbours(before,n,true), right = neighbours(after,n,false);
    if (!left && !right) break;
    const original = blocks.length;
    if (left) blocks.push('Before (reference only)\n'+left);
    if (right) blocks.push('After (reference only)\n'+right);
    if (cost() <= limit) { included.push('Adjacent words · up to '+n+' each side'); break; }
    blocks.length = original;
    if (n === words) omitted.push('Full adjacent word buffers');
  }
  const context = blocks.join('\n\n');
  return { anchor, context, messages:render(context,target), included, omitted,
    usage:{input:cost(),required,maximum,output,overhead,estimated:measure===estimatedTokens} };
}
