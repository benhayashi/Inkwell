import { matchesName } from './canon.js';
// Pure shared module for rich Story Context Cards (characters, locations,
// customizable theme links & world cards), per-chapter timeline evolution,
// interactive SVG graph layout, machine-readable model context compilation,
// and chapter-level AI card merging. Zero DOM globals; shared by server & browser.
import { estimatedTokens } from './budget.js';

export const RELATIONSHIP_TYPES = Object.freeze([
  'mom', 'dad', 'kid', 'sibling', 'friend', 'love', 'spouse',
  'mentor', 'ally', 'rival', 'enemy', 'stranger',
]);

export const CARD_CATEGORIES = Object.freeze([
  'Theme', 'Motif / Symbol', 'Faction / Group', 'Artifact / Prop',
  'Subplot / Mystery', 'World Rule',
]);

export const CARD_COLORS = Object.freeze([
  'gold', 'violet', 'teal', 'green', 'amber', 'rose',
]);

const normKey = (s) => String(s ?? '').trim().toLowerCase();

function slugifyId(prefix, name, fallbackIdx = 0) {
  const slug = normKey(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36);
  return `${prefix}:${slug || fallbackIdx}`;
}

function cleanRelList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && String(r.target || '').trim())
    .map((r) => ({
      target: String(r.target).trim(),
      type: String(r.type || 'ally').trim() || 'ally',
      note: String(r.note || '').trim(),
    }));
}

function overlayRelationships(baseRels, deltaRels, chTitle) {
  const merged = cleanRelList(baseRels).map((r) => ({ ...r }));
  for (const d of cleanRelList(deltaRels)) {
    const key = normKey(d.target);
    const existing = merged.find((m) => normKey(m.target) === key);
    if (existing) {
      existing.type = d.type || existing.type;
      existing.note = d.note || existing.note;
      existing.evolved = true;
      if (chTitle) existing.asOfChapter = chTitle;
    } else {
      merged.push({ ...d, evolved: true, ...(chTitle ? { asOfChapter: chTitle } : {}) });
    }
  }
  return merged;
}

function uniqueStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(arr) ? arr : []) {
    const v = String(raw || '').trim();
    const k = normKey(v);
    if (v && !seen.has(k)) {
      seen.add(k);
      out.push(v);
    }
  }
  return out;
}

export function hasRichContextGraph(bible = {}) {
  if (!bible || typeof bible !== 'object') return false;
  for (const c of bible.characters || []) {
    if (!c) continue;
    if (c.age || c.birthYear || c.body || c.mental) return true;
    if (Array.isArray(c.relationships) && c.relationships.length) return true;
    if (c.chapterStates && Object.keys(c.chapterStates).length) return true;
  }
  for (const l of bible.locations || []) {
    if (!l) continue;
    if (l.type || l.features || l.history || l.rules) return true;
    if (Array.isArray(l.links) && l.links.length) return true;
    if (l.chapterStates && Object.keys(l.chapterStates).length) return true;
  }
  if (Array.isArray(bible.themeLinks) && bible.themeLinks.length) return true;
  return false;
}

export function resolveBibleAtChapter(bible = {}, chapters = [], chapterId = '') {
  const list = Array.isArray(chapters) ? chapters : [];
  const targetIdx = chapterId ? list.findIndex((c) => c.id === chapterId) : list.length - 1;
  const walkEnd = chapterId && targetIdx >= 0 ? targetIdx : list.length - 1;
  const traversed = walkEnd >= 0 ? list.slice(0, walkEnd + 1) : [];
  const targetChapter = targetIdx >= 0 ? list[targetIdx] : null;

  const characters = (bible.characters || [])
    .filter((c) => c && String(c.name || '').trim())
    .map((c) => {
      let effectiveAge = String(c.age || '').trim();
      let effectiveLocation = String(c.location || '').trim();
      let effectiveRels = cleanRelList(c.relationships);
      const bodyNotes = c.body ? [String(c.body).trim()] : [];
      const mentalNotes = c.mental ? [String(c.mental).trim()] : [];
      const chapterTimelineNotes = [];
      const states = c.chapterStates && typeof c.chapterStates === 'object' ? c.chapterStates : {};

      for (const ch of traversed) {
        const st = states[ch.id];
        if (!st || typeof st !== 'object') continue;
        const chTitle = ch.title || 'Untitled';
        if (st.age && String(st.age).trim()) effectiveAge = String(st.age).trim();
        if (st.location && String(st.location).trim()) effectiveLocation = String(st.location).trim();
        if (st.bodyChange && String(st.bodyChange).trim()) {
          const val = String(st.bodyChange).trim();
          if (!bodyNotes.includes(val)) bodyNotes.push(val);
        }
        if (st.mentalShift && String(st.mentalShift).trim()) {
          const val = String(st.mentalShift).trim();
          if (!mentalNotes.includes(val)) mentalNotes.push(val);
        }
        if (st.note && String(st.note).trim()) {
          chapterTimelineNotes.push({ chapterId: ch.id, chapterTitle: chTitle, note: String(st.note).trim() });
        }
        if (Array.isArray(st.relationships) && st.relationships.length) {
          effectiveRels = overlayRelationships(effectiveRels, st.relationships, chTitle);
        }
      }

      return {
        ...c,
        name: String(c.name).trim(),
        effectiveAge,
        effectiveLocation,
        bodyNotes,
        mentalNotes,
        effectiveRelationships: effectiveRels,
        chapterTimelineNotes,
      };
    });

  const locations = (bible.locations || [])
    .filter((l) => l && String(l.name || '').trim())
    .map((l) => {
      let effectiveStatus = '';
      let effectiveMood = '';
      const chapterTimelineNotes = [];
      const states = l.chapterStates && typeof l.chapterStates === 'object' ? l.chapterStates : {};

      for (const ch of traversed) {
        const st = states[ch.id];
        if (!st || typeof st !== 'object') continue;
        if (st.status && String(st.status).trim()) effectiveStatus = String(st.status).trim();
        if (st.mood && String(st.mood).trim()) effectiveMood = String(st.mood).trim();
        if (st.note && String(st.note).trim()) {
          chapterTimelineNotes.push({ chapterId: ch.id, chapterTitle: ch.title || 'Untitled', note: String(st.note).trim() });
        }
      }

      return {
        ...l,
        name: String(l.name).trim(),
        effectiveStatus,
        effectiveMood,
        effectiveLinks: cleanRelList(l.links),
        chapterTimelineNotes,
      };
    });

  const themeLinks = (bible.themeLinks || [])
    .filter((t) => t && String(t.name || '').trim())
    .map((t, idx) => {
      const linkedEntities = uniqueStrings(t.linkedEntities);
      const linkedChapters = uniqueStrings(t.linkedChapters);
      const chapterNotes = t.chapterNotes && typeof t.chapterNotes === 'object' ? { ...t.chapterNotes } : {};
      let effectiveNote = '';
      for (const ch of traversed) {
        if (chapterNotes[ch.id] && String(chapterNotes[ch.id]).trim()) {
          effectiveNote = String(chapterNotes[ch.id]).trim();
        }
      }
      const activeInChapter = !chapterId
        || linkedChapters.includes(chapterId)
        || Boolean(chapterNotes[chapterId]);

      return {
        aliases:t.aliases,
        id: t.id || slugifyId('theme', t.name, idx),
        name: String(t.name).trim(),
        category: String(t.category || 'Theme').trim() || 'Theme',
        color: CARD_COLORS.includes(t.color) ? t.color : 'gold',
        motif: String(t.motif || '').trim(),
        statement: String(t.statement || '').trim(),
        linkedEntities,
        linkedChapters,
        chapterNotes,
        effectiveNote,
        activeInChapter,
      };
    });

  return {
    chapterId: chapterId || '',
    chapterTitle: targetChapter?.title || (chapterId ? '' : 'Canonical baseline'),
    chapterNumber: targetIdx >= 0 ? targetIdx + 1 : 0,
    characters,
    locations,
    themeLinks,
  };
}

export function buildStoryGraphModel(book, chapterId = '') {
  const bible = book?.bible || {};
  const chapters = book?.outline?.chapters || [];
  const resolved = resolveBibleAtChapter(bible, chapters, chapterId);
  const saved = bible.graphLayout && typeof bible.graphLayout === 'object' ? bible.graphLayout : {};

  const nodes = [];
  const byName = new Map();
  const addNode = (node) => {
    const pos = saved[node.id];
    const hasSaved = pos && Number.isFinite(+pos.x) && Number.isFinite(+pos.y);
    const finalNode = { ...node, x: hasSaved ? +pos.x : node.x, y: hasSaved ? +pos.y : node.y };
    nodes.push(finalNode);
    const key = normKey(node.name);
    byName.set(key,finalNode);
    for (const alias of node.aliases || []) if (!byName.has(normKey(alias))) byName.set(normKey(alias), finalNode);
    return finalNode;
  };

  // Layout bands: Themes top row, Characters left/center grid, Locations right grid.
  const width = 920;
  resolved.themeLinks.forEach((t, i) => {
    const count = Math.min(5,resolved.themeLinks.length);
    const spacing = Math.min(200, (width - 140) / Math.max(count, 1));
    const startX = (width - spacing * (count - 1)) / 2;
    addNode({
      id: t.id, aliases:t.aliases,
      kind: 'theme',
      index: i,
      name: t.name,
      subtitle: t.category,
      color: t.color,
      detail: [t.statement, t.motif && `Motif: ${t.motif}`, t.effectiveNote && `Ch note: ${t.effectiveNote}`].filter(Boolean).join('\n'),
      active: t.activeInChapter,
      x: startX + (i % 5) * spacing,
      y: 60 + Math.floor(i/5)*90,
    });
  });

  const charTop = 80 + 90*Math.ceil(resolved.themeLinks.length/5);
  resolved.characters.forEach((c, i) => {
    const cols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(resolved.characters.length || 1))));
    const col = i % cols;
    const row = Math.floor(i / cols);
    const subtitleParts = [c.role, c.effectiveAge && `age ${c.effectiveAge}`].filter(Boolean);
    addNode({
      id: c.id || slugifyId('char', c.name, i),
      kind: 'character',
      index: i,
      name: c.name, aliases: c.aliases,
      subtitle: subtitleParts.join(' · ') || 'character',
      color: 'violet',
      detail: [
        c.birthYear && `Timeline: ${c.birthYear}`,
        c.bodyNotes.length && `Body: ${c.bodyNotes.join(' → ')}`,
        c.mentalNotes.length && `Mental: ${c.mentalNotes.join(' → ')}`,
        c.effectiveLocation && `Location: ${c.effectiveLocation}`,
        c.description,
      ].filter(Boolean).join('\n'),
      active: true,
      x: 110 + col * 175,
      y: charTop + row * 120,
    });
  });

  resolved.locations.forEach((l, i) => {
    const cols = Math.max(1, Math.min(2, Math.ceil(Math.sqrt(resolved.locations.length || 1))));
    const col = i % cols;
    const row = Math.floor(i / cols);
    addNode({
      id: l.id || slugifyId('loc', l.name, i),
      kind: 'location',
      index: i,
      name: l.name, aliases: l.aliases,
      subtitle: [l.type, l.effectiveStatus].filter(Boolean).join(' · ') || 'location',
      color: 'teal',
      detail: [
        l.features && `Features: ${l.features}`,
        l.history && `History: ${l.history}`,
        l.rules && `Rules: ${l.rules}`,
        l.description,
      ].filter(Boolean).join('\n'),
      active: true,
      x: 640 + col * 175,
      y: charTop + row * 120,
    });
  });

  const edges = [];
  const edgeKeys = new Set();
  const pushEdge = (from, to, label, kind, color, evolved = false) => {
    if (!from || !to || from === to) return;
    const cleanLabel = String(label || '').trim();
    const key = `${from}->${to}:${normKey(cleanLabel)}:${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: key, from, to, label: cleanLabel, kind, color, evolved });
  };

  for (const c of resolved.characters) {
    const fromNode = nodes.find(n=>n.id===c.id) || byName.get(normKey(c.name));
    if (!fromNode) continue;
    for (const r of c.effectiveRelationships) {
      const toNode = byName.get(normKey(r.target));
      if (toNode) pushEdge(fromNode.id, toNode.id, r.type, 'relationship', r.evolved ? 'gold' : 'violet', !!r.evolved);
    }
    if (c.effectiveLocation) {
      const locNode = byName.get(normKey(c.effectiveLocation));
      if (locNode) pushEdge(fromNode.id, locNode.id, 'at', 'location', 'teal', true);
    }
  }

  for (const l of resolved.locations) {
    const fromNode = nodes.find(n=>n.id===l.id) || byName.get(normKey(l.name));
    if (!fromNode) continue;
    for (const link of l.effectiveLinks) {
      const toNode = byName.get(normKey(link.target));
      if (toNode) pushEdge(fromNode.id, toNode.id, link.type, 'location', 'teal', false);
    }
  }

  for (const t of resolved.themeLinks) {
    for (const ent of t.linkedEntities) {
      const toNode = byName.get(normKey(ent));
      if (toNode) pushEdge(t.id, toNode.id, t.category, 'theme', t.color, false);
    }
  }

  return { nodes, edges, resolved };
}

function entityAppearsIn(name, haystack, minToken = 3) {
  const clean = normKey(name);
  if (!clean) return false;
  if (haystack.includes(clean)) return true;
  return clean.split(/[\s,.'-]+/).filter((t) => t.length >= minToken).some((tok) => haystack.includes(tok));
}

export function compileMachineContext(book, chapterId = '', { localText = '', pinnedEntities = [], memoryDigest = '' } = {}) {
  const bible = book?.bible || {};
  const chapters = book?.outline?.chapters || [];
  const ch = chapterId ? chapters.find((c) => c.id === chapterId) : null;
  const resolved = resolveBibleAtChapter(bible, chapters, chapterId);

  const haystack = [
    ch?.title || '',
    ch?.summary || '',
    ...(ch?.beats || []),
    localText || ch?.content || '',
  ].join('\n').toLowerCase();
  const pinnedSet = new Set((pinnedEntities || []).map(normKey).filter(Boolean));
  const useAll = !chapterId || !haystack.trim();

  const activeCharNames = new Set();
  const activeLocNames = new Set();

  for (const c of resolved.characters) {
    const k = normKey(c.name);
    if (useAll || (c.aliases || []).some(alias => pinnedSet.has(normKey(alias)) || entityAppearsIn(alias, haystack, 3)) || pinnedSet.has(k) || entityAppearsIn(c.name, haystack, 3)) {
      activeCharNames.add(k);
    }
  }
  for (const l of resolved.locations) {
    const k = normKey(l.name);
    if (useAll || (l.aliases || []).some(alias => pinnedSet.has(normKey(alias)) || entityAppearsIn(alias, haystack, 3)) || pinnedSet.has(k) || entityAppearsIn(l.name, haystack, 4)) {
      activeLocNames.add(k);
    }
  }
  // Include theme links that are active in this chapter or linked to an active entity.
  const themeLinks = resolved.themeLinks
    .filter((t) => useAll || t.activeInChapter || entityAppearsIn(t.name, haystack, 4) || t.linkedEntities.some((e) => activeCharNames.has(normKey(e)) || activeLocNames.has(normKey(e))))
    .map((t) => ({
      name: t.name,
      category: t.category,
      ...(t.motif ? { motif: t.motif } : {}),
      ...(t.statement ? { statement: t.statement } : {}),
      ...(t.linkedEntities.length ? { linkedEntities: t.linkedEntities } : {}),
      ...(t.effectiveNote ? { note: t.effectiveNote } : {}),
    }));

  // Expand graph 1 hop from active characters so typed family/love/rival ties stay grounded.
  for (const c of resolved.characters) {
    if (!activeCharNames.has(normKey(c.name))) continue;
    for (const r of c.effectiveRelationships) {
      const tk = normKey(r.target);
      if (resolved.characters.some((x) => normKey(x.name) === tk)) activeCharNames.add(tk);
    }
    if (c.effectiveLocation) activeLocNames.add(normKey(c.effectiveLocation));
  }

  const characters = resolved.characters
    .filter((c) => activeCharNames.has(normKey(c.name)) || !resolved.characters.some((x) => activeCharNames.has(normKey(x.name))))
    .slice(0, 16)
    .map((c) => ({
      name: c.name,
      ...(c.role ? { role: c.role } : {}),
      ...(c.effectiveAge ? { age: c.effectiveAge } : {}),
      ...(c.birthYear ? { birthYear: c.birthYear } : {}),
      ...(c.bodyNotes.length ? { body: c.bodyNotes.join('; ') } : {}),
      ...(c.mentalNotes.length ? { mental: c.mentalNotes.join('; ') } : {}),
      ...(c.effectiveLocation ? { location: c.effectiveLocation } : {}),
      ...(c.effectiveRelationships.length ? {
        relationships: c.effectiveRelationships.map((r) => ({
          target: r.target,
          type: r.type,
          ...(r.note ? { note: r.note } : {}),
          ...(r.evolved ? { evolved: true } : {}),
        })),
      } : {}),
    }));

  const locations = resolved.locations
    .filter((l) => activeLocNames.has(normKey(l.name)) || (!activeLocNames.size && resolved.locations.length <= 6))
    .slice(0, 12)
    .map((l) => ({
      name: l.name,
      ...(l.type ? { type: l.type } : {}),
      ...(l.features ? { features: l.features } : {}),
      ...(l.rules ? { rules: l.rules } : {}),
      ...(l.effectiveStatus ? { status: l.effectiveStatus } : {}),
      ...(l.effectiveLinks.length ? { links: l.effectiveLinks.map((x) => ({ target: x.target, type: x.type })) } : {}),
    }));

  const packet = {
    schema: 'inkwell.context/1',
    chapter: {
      id: ch?.id || chapterId || '',
      number: resolved.chapterNumber || 0,
      title: resolved.chapterTitle || 'All chapters',
    },
    characters,
    locations,
    themeLinks,
    continuityLedger: memoryDigest || '',
  };

  const hasContent = hasRichContextGraph(bible) && (characters.length || locations.length || themeLinks.length);
  const promptBlock = hasContent
    ? `# CONTEXT GRAPH (JSON)\n${JSON.stringify({
        chapter: packet.chapter,
        characters: packet.characters,
        locations: packet.locations,
        themeLinks: packet.themeLinks,
      })}`
    : '';

  const tokens = {
    characters: estimatedTokens(JSON.stringify(characters)),
    locations: estimatedTokens(JSON.stringify(locations)),
    themeLinks: estimatedTokens(JSON.stringify(themeLinks)),
    memory: estimatedTokens(memoryDigest || ''),
    total: estimatedTokens(promptBlock) + estimatedTokens(memoryDigest || ''),
  };

  return { packet, promptBlock, tokens, resolved };
}

function appendUniqueText(existing, addition) {
  const add = String(addition || '').trim();
  const base = String(existing || '').trim();
  if (!add) return base;
  if (!base) return add;
  if (base.toLowerCase().includes(add.toLowerCase())) return base;
  return base + '\n' + add;
}

export function mergeChapterCards(bible = {}, extracted = {}, chapterId = '', _chapterTitle = '', options = {}) {
  const existingOnly = Boolean(options?.existingOnly);
  const next = structuredClone(bible || {});
  next.characters ||= [];
  next.locations ||= [];
  next.themeLinks ||= [];
  next.themes ||= [];
  const changes = [];

  for (const raw of extracted.characters || []) {
    const name = String(raw?.name || '').trim();
    if (!name) continue;
    let entry = next.characters.find((c) => matchesName(c,name));
    if (!entry) {
      if (existingOnly) continue;
      entry = {
        name,
        role: String(raw.role || '').trim(),
        age: String(raw.age || '').trim(),
        birthYear: String(raw.birthYear || '').trim(),
        body: String(raw.body || '').trim(),
        mental: String(raw.mental || '').trim(),
        description: String(raw.description || '').trim(),
        arc: String(raw.arc || '').trim(),
        relationships: cleanRelList(raw.relationships),
        chapterStates: {},
      };
      next.characters.push(entry);
      changes.push(`+ Character: ${name}${entry.age ? ` (age ${entry.age})` : ''}`);
    } else {
      let touched = false;
      for (const field of ['role', 'age', 'birthYear', 'body', 'mental', 'arc']) {
        const val = String(raw[field] || '').trim();
        if (val && !String(entry[field] || '').trim()) {
          entry[field] = val;
          touched = true;
        }
      }
      if (raw.description) {
        const mergedDesc = appendUniqueText(entry.description, raw.description);
        if (mergedDesc !== (entry.description || '').trim()) {
          entry.description = mergedDesc;
          touched = true;
        }
      }
      const existingRels = cleanRelList(entry.relationships);
      for (const rel of cleanRelList(raw.relationships)) {
        if (!existingRels.some((e) => normKey(e.target) === normKey(rel.target))) {
          existingRels.push(rel);
          touched = true;
        }
      }
      entry.relationships = existingRels;
      if (touched) changes.push(`~ Character updated: ${entry.name}`);
    }

    if (chapterId) {
      const delta = {};
      if (raw.age && String(raw.age).trim()) delta.age = String(raw.age).trim();
      if (raw.location && String(raw.location).trim()) delta.location = String(raw.location).trim();
      if (raw.body && String(raw.body).trim() && normKey(raw.body) !== normKey(entry.body)) delta.bodyChange = String(raw.body).trim();
      if (raw.mental && String(raw.mental).trim() && normKey(raw.mental) !== normKey(entry.mental)) delta.mentalShift = String(raw.mental).trim();
      if (raw.chapterNote && String(raw.chapterNote).trim()) delta.note = String(raw.chapterNote).trim();
      if (Array.isArray(raw.relationships) && raw.relationships.length) {
        delta.relationships = cleanRelList(raw.relationships);
      }
      if (Object.keys(delta).length) {
        entry.chapterStates ||= {};
        const prevState = entry.chapterStates[chapterId] || {};
        const mergedRels = delta.relationships
          ? overlayRelationships(prevState.relationships || [], delta.relationships, '')
            .map(({ evolved: _e, asOfChapter: _a, ...r }) => r)
          : prevState.relationships;
        entry.chapterStates[chapterId] = {
          ...prevState,
          ...delta,
          ...(mergedRels ? { relationships: mergedRels } : {}),
        };
      }
    }
  }

  for (const raw of extracted.locations || []) {
    const name = String(raw?.name || '').trim();
    if (!name) continue;
    let entry = next.locations.find((l) => matchesName(l,name));
    if (!entry) {
      if (existingOnly) continue;
      entry = {
        name,
        type: String(raw.type || '').trim(),
        features: String(raw.features || '').trim(),
        history: String(raw.history || '').trim(),
        rules: String(raw.rules || '').trim(),
        description: String(raw.description || '').trim(),
        links: cleanRelList(raw.links),
        chapterStates: {},
      };
      next.locations.push(entry);
      changes.push(`+ Location: ${name}${entry.type ? ` (${entry.type})` : ''}`);
    } else {
      let touched = false;
      for (const field of ['type', 'features', 'history', 'rules', 'description']) {
        const val = String(raw[field] || '').trim();
        if (val) {
          const merged = field === 'type' ? (entry.type || val) : appendUniqueText(entry[field], val);
          if (merged !== (entry[field] || '').trim()) {
            entry[field] = merged;
            touched = true;
          }
        }
      }
      const existingLinks = cleanRelList(entry.links);
      for (const lnk of cleanRelList(raw.links)) {
        if (!existingLinks.some((e) => normKey(e.target) === normKey(lnk.target) && normKey(e.type) === normKey(lnk.type))) {
          existingLinks.push(lnk);
          touched = true;
        }
      }
      entry.links = existingLinks;
      if (touched) changes.push(`~ Location updated: ${entry.name}`);
    }

    if (chapterId && (raw.status || raw.chapterNote)) {
      entry.chapterStates ||= {};
      entry.chapterStates[chapterId] = {
        ...(entry.chapterStates[chapterId] || {}),
        ...(raw.status ? { status: String(raw.status).trim() } : {}),
        ...(raw.chapterNote ? { note: String(raw.chapterNote).trim() } : {}),
      };
    }
  }

  for (const raw of extracted.themeLinks || []) {
    const name = String(raw?.name || '').trim();
    if (!name) continue;
    let entry = next.themeLinks.find((t) => matchesName(t,name));
    if (!entry) {
      if (existingOnly) continue;
      const cat = String(raw.category || 'Theme').trim() || 'Theme';
      const color = CARD_COLORS[next.themeLinks.length % CARD_COLORS.length];
      entry = {
        id: slugifyId('theme', name, next.themeLinks.length),
        name,
        category: cat,
        color,
        motif: String(raw.motif || '').trim(),
        statement: String(raw.statement || '').trim(),
        linkedEntities: uniqueStrings(raw.linkedEntities),
        linkedChapters: chapterId ? [chapterId] : [],
        chapterNotes: chapterId && raw.chapterNote ? { [chapterId]: String(raw.chapterNote).trim() } : {},
      };
      next.themeLinks.push(entry);
      changes.push(`+ Context link (${cat}): ${name}`);
    } else {
      let touched = false;
      if (raw.motif && !entry.motif) { entry.motif = String(raw.motif).trim(); touched = true; }
      if (raw.statement) {
        const merged = appendUniqueText(entry.statement, raw.statement);
        if (merged !== (entry.statement || '').trim()) { entry.statement = merged; touched = true; }
      }
      const nextEnts = uniqueStrings([...(entry.linkedEntities || []), ...(raw.linkedEntities || [])]);
      if (nextEnts.length !== (entry.linkedEntities || []).length) { entry.linkedEntities = nextEnts; touched = true; }
      if (chapterId) {
        const nextChs = uniqueStrings([...(entry.linkedChapters || []), chapterId]);
        if (nextChs.length !== (entry.linkedChapters || []).length) { entry.linkedChapters = nextChs; touched = true; }
        if (raw.chapterNote) {
          entry.chapterNotes ||= {};
          entry.chapterNotes[chapterId] = String(raw.chapterNote).trim();
          touched = true;
        }
      }
      if (touched) changes.push(`~ Context link updated: ${entry.name}`);
    }
    if (!next.themes.some((t) => normKey(t) === normKey(name)) && /theme/i.test(entry.category)) {
      next.themes.push(name);
    }
  }

  return { bible: next, changes };
}
