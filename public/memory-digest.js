import { fingerprint } from './editorial.js';
import { identity, matchesName } from './canon.js';

const clean = s => s.trim().replace(/\s+/g,' ');
const normalized = s => identity(s).replace(/[\p{P}\s]+$/gu,'');
const eventText = s => s.replace(/^.*? — /u,'');
export const factKey = (group,name,detail) => fingerprint(JSON.stringify([group,normalized(name),normalized(detail)]));
const categories = ['characters','locations','themes','events'];

// Keep short, distinct observations in chapter order. Never truncate a fact mid-sentence.
export function digest(parts) {
  const result = {characters:[],locations:[],themes:[],events:[]};
  for (const group of categories) {
    const seen = new Map();
    for (const part of parts) {
      for (const raw of part[group] || []) {
        const text = clean(typeof raw === 'string' ? raw : raw.name);
        const key = normalized(text);
        if (!key) continue;
        if (typeof raw === 'string') {
          if (!seen.has(key)) seen.set(key,text);
          continue;
        }
        if (!seen.has(key)) seen.set(key,{name:text,description:''});
        const card = seen.get(key);
        const detail = clean(raw.description);
        const prior = card.description.split('\n');
        if (detail && !prior.some(line=>normalized(line)===normalized(detail))) {
          card.description = [...prior.filter(Boolean),detail].join('\n');
        }
      }
    }
    result[group] = [...seen.values()];
  }
  return result;
}

export function suggestions(bible, records, {minimum=2, events=false, reviewed={}} = {}) {
  const rows = [];
  let hidden = 0;
  for (const group of categories) {
    if (group === 'events' && !events) continue;
    const field = group === 'events' ? 'timeline' : group;
    if (bible.locks?.includes(field)) continue;
    const entries = bible[field] || [];
    const grouped = new Map();
    for (const {title,facts} of records) {
      const chapter = new Set();
      for (const item of facts[group]) {
        const card = typeof item !== 'string';
        const name = card ? item.name : item;
        const matches = card ? entries.filter(e=>matchesName(e,name)) : [];
        const existing = matches[0];
        if (matches.length > 1 || existing?.locked || existing?.locks?.includes('description')) continue;
        if (!card && entries.some(e=>typeof e === 'string' && normalized(group==='events' ? eventText(e) : e) === normalized(name))) continue;
        const key = card ? identity(existing?.name || name) : normalized(name);
        if (!card && reviewed[factKey(group,key,name)]) continue;
        if (!grouped.has(key)) grouped.set(key,{group,field,name:existing?.name || name,existing,
          previous:existing?.description || '',details:new Set(),seen:new Set(),titles:[]});
        const row = grouped.get(key);
        if (!chapter.has(key)) row.titles.push(title);
        chapter.add(key);
        if (card) {
          if (!row.seen.size) row.seen = new Set(row.previous.split('\n').map(normalized));
          for (const detail of item.description.split('\n')) {
            const label = normalized(detail);
            if (!label || row.seen.has(label) || reviewed[factKey(group,key,detail)]) continue;
            row.seen.add(label);
            row.details.add(detail);
          }
        }
      }
    }
    for (const row of grouped.values()) {
      const {name,titles,previous,existing,details} = row;
      if (existing && !details.size) continue;
      if (group !== 'events' && !existing && titles.length < minimum) { hidden++; continue; }
      const card = group === 'characters' || group === 'locations';
      const evidence = [...details];
      if (card && !previous && !evidence.length) { hidden++; continue; }
      const value = card ? [previous,...evidence].filter(Boolean).join('\n') :
        group === 'events' ? titles[0]+' — '+name : name;
      rows.push({...row,card,value,selected:!existing && evidence.length <= 1 && value.length <= 300});
    }
  }
  rows.sort((a,b)=>b.titles.length-a.titles.length);
  return {rows,hidden};
}

export function cleanupRows(bible) {
  const rows = [];
  for (const group of ['characters','locations']) {
    for (const card of bible[group] || []) {
      const previous = card.description || '';
      if (card.locked || card.locks?.includes('description') || !previous.trim()) continue;
      if (previous.length < 160 && !previous.includes('\n')) continue;
      rows.push({field:group,group,name:card.name,existing:card,previous,value:previous,card:true,titles:[],details:new Set()});
    }
  }
  for (const card of bible.themeLinks || []) {
    const previous = card.statement || '';
    if (card.locked || card.locks?.includes('statement') || !previous.trim()) continue;
    if (previous.length < 160 && !previous.includes('\n')) continue;
    rows.push({field:'themeLinks',group:'themeLinks',name:card.name,existing:card,previous,value:previous,card:true,titles:[],details:new Set()});
  }
  for (const field of ['themes','timeline']) {
    if (bible.locks?.includes(field)) continue;
    const entries = bible[field] || [];
    if (entries.length < 2 || entries.some(e=>typeof e !== 'string')) continue;
    const previous = entries.join('\n');
    rows.push({field,group:field,name:field,previous,value:previous,list:true,titles:[],details:new Set()});
  }
  return rows.sort((a,b)=>b.previous.length-a.previous.length);
}

export function applyRows(bible, rows) {
  const next = structuredClone(bible);
  for (const row of rows.filter(r=>r.selected)) {
    const value = row.value.trim();
    if (next.locks?.includes(row.field)) throw new Error('This field is protected.');
    if (!value) throw new Error('Enter a value or deselect '+row.name+'.');
    const entries = next[row.field] ||= [];
    if (row.list) {
      next[row.field] = [...new Set(value.split('\n').map(s=>s.trim()).filter(Boolean))];
    } else if (row.existing) {
      const card = entries[bible[row.field].indexOf(row.existing)];
      const targetField = row.field === 'themeLinks' ? 'statement' : 'description';
      if (!card || card.locked || card.locks?.includes(targetField)) throw new Error('Reopen the card before editing.');
      card[targetField] = value;
    } else if (row.card) entries.push({name:row.name,description:value});
    else entries.push(value);
  }
  return next;
}
