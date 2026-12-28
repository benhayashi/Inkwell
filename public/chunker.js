// Shared multi-grain, scene/dialogue-aware, cross-chapter chunking and
// active-scene context radar. Pure ES module with zero DOM dependencies so
// both server.js and browser modules reuse the exact same span invariants.
import { estimatedTokens } from './budget.js';

export const CHUNKING_MODES = Object.freeze([
  Object.freeze({ id: 'adaptive', label: 'Adaptive by stage & lens (Recommended)' }),
  Object.freeze({ id: 'cross-chapter', label: 'Cross-chapter stream (pack & bridge chapters)' }),
  Object.freeze({ id: 'scene', label: 'Scene-aligned (split at scene breaks)' }),
  Object.freeze({ id: 'fine', label: 'Fine line-edit (micro-chunks + seam context)' }),
  Object.freeze({ id: 'fixed', label: 'Fixed section size (chapter by chapter)' }),
]);

const SCENE_BREAK_RE = /^\s*(?:\*\s*\*\s*\*+|-{3,}|·\s*·\s*·+|~{3,}|#{1,6}\s+\S.*)\s*$/;
const DIALOGUE_START_RE = /^[\s"“‘'—]/;

function hashText(text = '') {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return text.length + '-' + (value >>> 0).toString(36);
}

function countWords(text = '') {
  const trimmed = String(text).trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function tailWordsRaw(text = '', n = 100) {
  const trimmed = String(text).trim();
  if (!trimmed || n <= 0) return '';
  const words = trimmed.split(/\s+/);
  return words.length <= n ? trimmed : words.slice(-n).join(' ');
}

function headWordsRaw(text = '', n = 75) {
  const trimmed = String(text).trim();
  if (!trimmed || n <= 0) return '';
  const words = trimmed.split(/\s+/);
  return words.length <= n ? trimmed : words.slice(0, n).join(' ');
}

export function isSceneBreakLine(line = '') {
  return SCENE_BREAK_RE.test(String(line));
}

function findSemanticCut(text, start, end, mode) {
  const spanLen = end - start;
  const floorRatio = mode === 'scene' ? 0.18 : 0.42;
  const minCut = start + Math.floor(spanLen * floorRatio);
  const sceneMinCut = start + Math.floor(spanLen * 0.22);
  const slice = text.slice(start, end);

  // Tier 1: Explicit scene break dividers, triple newlines, or markdown headings.
  let bestScene = -1;
  const dividerRe = /(?:^|\n)([ \t]*(?:\*\s*\*\s*\*+|-{3,}|·\s*·\s*·+|~{3,})[ \t]*)(?=\n|$)/g;
  for (const m of slice.matchAll(dividerRe)) {
    let cut = start + m.index + m[0].length;
    if (text[cut] === '\n') cut++;
    if (cut >= sceneMinCut && cut < end && estimatedTokens(text.slice(start, cut)) >= 80) {
      bestScene = cut;
    }
  }
  const gapRe = /\n[ \t]*\n[ \t]*\n+/g;
  for (const m of slice.matchAll(gapRe)) {
    const cut = start + m.index + m[0].length;
    if (cut >= sceneMinCut && cut < end && estimatedTokens(text.slice(start, cut)) >= 80 && cut > bestScene) {
      bestScene = cut;
    }
  }
  const headingRe = /\n(#{1,6}[ \t]+\S)/g;
  for (const m of slice.matchAll(headingRe)) {
    const cut = start + m.index + 1;
    if (cut >= sceneMinCut && cut < end && estimatedTokens(text.slice(start, cut)) >= 80 && cut > bestScene) {
      bestScene = cut;
    }
  }
  if (bestScene > start) return bestScene;

  // Tier 2 & 3: Paragraph breaks (\n\n), preferring breaks outside dialogue volleys.
  let bestNarrativePara = -1;
  let bestAnyPara = -1;
  const paraRe = /\n[ \t]*\n/g;
  for (const m of slice.matchAll(paraRe)) {
    const cut = start + m.index + m[0].length;
    if (cut < minCut || cut >= end) continue;
    bestAnyPara = cut;
    const beforeParaStart = text.lastIndexOf('\n\n', start + m.index - 1);
    const prevPara = text.slice(beforeParaStart >= start ? beforeParaStart + 2 : start, start + m.index);
    const nextPara = text.slice(cut, Math.min(text.length, cut + 80));
    const bothDialogue = DIALOGUE_START_RE.test(prevPara) && DIALOGUE_START_RE.test(nextPara);
    if (!bothDialogue) bestNarrativePara = cut;
  }
  if (bestNarrativePara > start) return bestNarrativePara;
  if (bestAnyPara > start) return bestAnyPara;

  // Tier 4: Single line break in the latter half of the window.
  const halfCut = start + spanLen / 2;
  const lineCut = text.lastIndexOf('\n', end - 1);
  if (lineCut > halfCut) return lineCut + 1;

  // Tier 5: Sentence boundary, then word space.
  let bestSentence = -1;
  const sentRe = /[.!?]["”’')]?\s+/g;
  for (const m of slice.matchAll(sentRe)) {
    const cut = start + m.index + m[0].length;
    if (cut >= minCut && cut < end) bestSentence = cut;
  }
  if (bestSentence > start) return bestSentence;

  const spaceCut = text.lastIndexOf(' ', end - 1);
  if (spaceCut > halfCut) return spaceCut + 1;

  return end;
}

// Lossless semantic splitter: respects scene breaks, dialogue volleys,
// paragraph/sentence boundaries, token caps, and UTF-16 surrogate pairs.
export function semanticSections(text, limit, { mode = 'fixed' } = {}) {
  const result = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit * 4);
    while (end > start && estimatedTokens(text.slice(start, end)) > limit) {
      end = start + Math.floor((end - start) * 0.85);
    }
    if (end < text.length) {
      end = findSemanticCut(text, start, end, mode);
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    if (end <= start) throw new Error('Review context is too small.');
    if (text.slice(start, end).trim()) result.push({ start, end });
    start = end;
  }
  return result;
}

export function grainLimitFor(baseLimit, available, stage, chunkMode = 'adaptive') {
  const avail = Math.max(128, Math.floor(Number(available) || 3000));
  const base = Math.max(128, Math.floor(Number(baseLimit) || 3000));
  if (chunkMode === 'fixed' || chunkMode === 'scene' || chunkMode === 'cross-chapter') {
    return Math.max(128, Math.min(avail, base));
  }
  if (chunkMode === 'fine') {
    if (stage === 'memory') return Math.max(128, Math.min(avail, Math.max(512, Math.min(base, 1600))));
    return Math.max(128, Math.min(avail, Math.max(384, Math.min(base, 950))));
  }
  // 'adaptive'
  if (stage === 'memory' || stage === 'macro-lens') {
    return Math.max(128, Math.min(avail, Math.max(base, Math.min(avail, 3400))));
  }
  if (stage === 'scene-lens') {
    return Math.max(128, Math.min(avail, Math.max(900, Math.min(base, 1800))));
  }
  if (stage === 'micro-lens') {
    return Math.max(128, Math.min(avail, Math.max(550, Math.min(base, 1000))));
  }
  return Math.max(128, Math.min(avail, base));
}

function formatWindowCore(segments) {
  if (segments.length <= 1) return segments[0]?.text || '';
  return segments
    .map(seg => `[SEGMENT ${seg.chapterId} · Chapter ${seg.chapterIndex + 1}: ${seg.chapterTitle}]\n${seg.text}`)
    .join('\n\n');
}

export function packCrossChapterWindows(chapters, limit, {
  scope = '',
  seamWords = 100,
  allowMultiChapter = false,
  sectionMode = 'fixed',
} = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  const atomic = [];
  for (const [chapterIndex, ch] of list.entries()) {
    if (scope && ch.id !== scope) continue;
    const content = ch.content || '';
    if (!content.trim()) continue;
    const parts = semanticSections(content, limit, { mode: sectionMode });
    for (const part of parts) {
      atomic.push({
        chapterId: ch.id,
        chapterIndex,
        chapterTitle: ch.title || 'Untitled',
        start: part.start,
        end: part.end,
        text: content.slice(part.start, part.end),
      });
    }
  }
  if (!atomic.length) return [];

  const groups = [];
  if (allowMultiChapter && !scope) {
    let current = [];
    for (const seg of atomic) {
      const candidate = [...current, seg];
      const uniqueChapters = new Set(candidate.map(s => s.chapterId)).size;
      const fitsCount = uniqueChapters <= 4;
      const fitsTokens = estimatedTokens(formatWindowCore(candidate)) <= limit;
      if (current.length > 0 && (!fitsCount || !fitsTokens)) {
        groups.push(current);
        current = [seg];
      } else {
        current = candidate;
      }
    }
    if (current.length) groups.push(current);
  } else {
    for (const seg of atomic) groups.push([seg]);
  }

  return groups.map(segments => {
    const first = segments[0];
    const last = segments[segments.length - 1];
    const firstCh = list[first.chapterIndex];
    const lastCh = list[last.chapterIndex];

    let seamBefore = '';
    if (seamWords > 0) {
      if (first.start > 0 && firstCh?.content) {
        seamBefore = tailWordsRaw(firstCh.content.slice(0, first.start), seamWords);
      } else if (first.chapterIndex > 0) {
        const prevCh = list[first.chapterIndex - 1];
        const tail = tailWordsRaw(prevCh?.content || '', seamWords);
        if (tail) seamBefore = `(End of ${prevCh.title || 'previous chapter'})\n${tail}`;
      }
    }

    let seamAfter = '';
    const afterWords = Math.round(seamWords * 0.75);
    if (afterWords > 0) {
      if (lastCh?.content && last.end < lastCh.content.length) {
        seamAfter = headWordsRaw(lastCh.content.slice(last.end), afterWords);
      } else if (last.chapterIndex + 1 < list.length) {
        const nextCh = list[last.chapterIndex + 1];
        const head = headWordsRaw(nextCh?.content || '', afterWords);
        if (head) seamAfter = `(Start of ${nextCh.title || 'next chapter'})\n${head}`;
      }
    }

    const coreText = formatWindowCore(segments);
    let passageText = coreText;
    if (seamBefore || seamAfter) {
      const blocks = [];
      if (seamBefore) blocks.push(`[PRECEDING SEAM — CONTEXT ONLY, DO NOT FLAG OR REWRITE]\n…${seamBefore}`);
      blocks.push(`[ACTIVE MANUSCRIPT SECTION]\n${coreText}`);
      if (seamAfter) blocks.push(`[FOLLOWING SEAM — CONTEXT ONLY, DO NOT FLAG OR REWRITE]\n${seamAfter}…`);
      const withSeams = blocks.join('\n\n');
      if (estimatedTokens(withSeams) <= limit + 260) {
        passageText = withSeams;
      }
    }

    const sigParts = segments.map(s => [s.chapterId, s.start, s.end, hashText(s.text)]);
    return {
      segments,
      primaryChapterIndex: first.chapterIndex,
      primaryChapterId: first.chapterId,
      passageText,
      seamBefore,
      seamAfter,
      signature: hashText(JSON.stringify([sigParts, limit, sectionMode, allowMultiChapter])),
    };
  });
}

function findNormalizedSpan(haystack, needle) {
  const normNeedle = String(needle || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (normNeedle.length < 4) return -1;
  const escaped = normNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  const match = new RegExp(escaped, 'i').exec(haystack);
  return match ? match.index : -1;
}

export function locateFindingSpan(segments, finding) {
  const list = Array.isArray(segments) ? segments : [];
  if (!list.length) return { chapterId: finding?.chapterId || '', start: 0, end: 0 };

  const hinted = finding?.chapterId
    ? list.filter(s => s.chapterId === finding.chapterId)
    : [];
  const ordered = [...hinted, ...list.filter(s => !hinted.includes(s))];
  const rawQuote = String(finding?.quote || '').trim();

  if (rawQuote.length >= 4) {
    const qLower = rawQuote.toLowerCase();
    for (const seg of ordered) {
      const idx = seg.text.toLowerCase().indexOf(qLower);
      if (idx >= 0) {
        return {
          chapterId: seg.chapterId,
          start: seg.start,
          end: seg.end,
          matchStart: seg.start + idx,
          matchEnd: seg.start + idx + rawQuote.length,
        };
      }
    }
    for (const seg of ordered) {
      const idx = findNormalizedSpan(seg.text, rawQuote);
      if (idx >= 0) {
        return { chapterId: seg.chapterId, start: seg.start, end: seg.end };
      }
    }
  }

  const fallback = hinted[0] || list[0];
  return { chapterId: fallback.chapterId, start: fallback.start, end: fallback.end };
}

export function chunkNeedsTargetedRewrite(book, ch, start, end) {
  const content = ch?.content || '';
  const deskEntry = book?.review?.desk?.[ch.id];
  const openIncluded = [];
  for (const [lensId, pass] of Object.entries(deskEntry?.lenses || {})) {
    for (const part of pass.parts || []) {
      for (const f of part.findings || []) {
        if (f.resolved || f.included === false) continue;
        openIncluded.push({ ...f, lens: f.lens || lensId, start: f.start ?? part.start, end: f.end ?? part.end });
      }
    }
  }

  const matchedFindings = [];
  for (const f of openIncluded) {
    const quote = String(f.quote || '').trim();
    if (quote.length >= 4) {
      const qIdx = content.toLowerCase().indexOf(quote.toLowerCase());
      if (qIdx >= 0) {
        const qEnd = qIdx + quote.length;
        if (qIdx < end && qEnd > start) matchedFindings.push(f);
        continue;
      }
    }
    const fStart = Number.isFinite(f.start) ? f.start : 0;
    const fEnd = Number.isFinite(f.end) ? f.end : content.length;
    if (fStart < end && fEnd > start) matchedFindings.push(f);
  }

  if (matchedFindings.length > 0) {
    return { needed: true, matchedFindings };
  }

  const chapterDirectives = (book?.review?.plan?.directives || []).filter(
    d => d.approved !== false && !d.completed && d.chapterId === ch.id && (d.directive || '').trim()
  );

  if (openIncluded.length > 0) {
    // Findings exist for this chapter, all in other chunks. Only touch this chunk
    // if a chapter directive directly quotes a passage inside [start, end).
    const chunkLower = content.slice(start, end).toLowerCase();
    const quotedInDirective = chapterDirectives.some(d => {
      const quoted = [...String(d.directive).matchAll(/["“]([^"”]{4,80})["”]/g)].map(m => m[1].toLowerCase());
      return quoted.some(q => chunkLower.includes(q));
    });
    return { needed: quotedInDirective, matchedFindings: [] };
  }

  if (chapterDirectives.length > 0) {
    return { needed: true, matchedFindings: [] };
  }

  return { needed: false, matchedFindings: [] };
}

function blockPreviewText(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= 45) return words.join(' ');
  return `${words.slice(0, 25).join(' ')} … ${words.slice(-20).join(' ')}`;
}

// Lossless segmentation of a chapter into ~90–380 word blocks (max 48) for AI split proposals.
export function splitIntoSceneBlocks(text, { minBlockWords = 90, maxBlockWords = 380 } = {}) {
  const source = String(text || '');
  if (!source.length) return [];

  const paras = [];
  const re = /[^\n]*(?:\n|$)/g;
  let lineStart = 0;
  let paraStart = 0;
  let inBlank = false;
  let pendingBreak = false;

  for (const m of source.matchAll(re)) {
    const rawLine = m[0];
    if (!rawLine) break;
    const stripped = rawLine.replace(/\n$/, '');
    const isBlank = !stripped.trim();
    const isDivider = !isBlank && isSceneBreakLine(stripped);
    const lineEnd = lineStart + rawLine.length;

    if (isDivider) {
      if (lineStart > paraStart) {
        paras.push({ start: paraStart, end: lineStart, hasSceneBreak: pendingBreak });
      }
      paras.push({ start: lineStart, end: lineEnd, hasSceneBreak: true, isDivider: true });
      paraStart = lineEnd;
      inBlank = false;
      pendingBreak = true;
    } else if (isBlank) {
      inBlank = true;
    } else if (inBlank && lineStart > paraStart) {
      paras.push({ start: paraStart, end: lineStart, hasSceneBreak: pendingBreak });
      paraStart = lineStart;
      inBlank = false;
      pendingBreak = false;
    }
    lineStart = lineEnd;
  }
  if (paraStart < source.length) {
    paras.push({ start: paraStart, end: source.length, hasSceneBreak: pendingBreak });
  }

  const blocks = [];
  for (const p of paras) {
    const pText = source.slice(p.start, p.end);
    const pWords = countWords(pText);
    const last = blocks[blocks.length - 1];
    if (!last) {
      blocks.push({ start: p.start, end: p.end, words: pWords, hasSceneBreak: !!p.hasSceneBreak });
      continue;
    }
    if (p.isDivider) {
      last.end = p.end;
      last.words += pWords;
      continue;
    }
    const shouldBreak = (p.hasSceneBreak && last.words >= minBlockWords)
      || (last.words >= minBlockWords && last.words + pWords > maxBlockWords);
    if (shouldBreak) {
      blocks.push({ start: p.start, end: p.end, words: pWords, hasSceneBreak: !!p.hasSceneBreak });
    } else {
      last.end = p.end;
      last.words += pWords;
    }
  }

  while (blocks.length > 48) {
    let minIdx = 0;
    let minSum = Infinity;
    for (let i = 0; i < blocks.length - 1; i++) {
      const sum = blocks[i].words + blocks[i + 1].words;
      if (sum < minSum) { minSum = sum; minIdx = i; }
    }
    blocks[minIdx] = {
      start: blocks[minIdx].start,
      end: blocks[minIdx + 1].end,
      words: minSum,
      hasSceneBreak: blocks[minIdx].hasSceneBreak,
    };
    blocks.splice(minIdx + 1, 1);
  }

  return blocks.map((b, index) => {
    const bText = source.slice(b.start, b.end);
    return {
      index,
      start: b.start,
      end: b.end,
      text: bText,
      words: b.words,
      preview: blockPreviewText(bText),
      hasSceneBreak: !!b.hasSceneBreak,
    };
  });
}

function entityMatchesText(name, haystack, minTokenLen = 3) {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean) return false;
  if (haystack.includes(clean)) return true;
  const parts = clean.split(/[\s,.'-]+/).filter(t => t.length >= minTokenLen);
  return parts.some(tok => haystack.includes(tok));
}

function clipWords(text = '', maxWords = 220) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  return words.length <= maxWords ? words.join(' ') : words.slice(0, maxWords).join(' ') + '…';
}

export function detectActiveEntities(book, chapter, localText = '') {
  const bible = book?.bible || {};
  const haystack = [
    chapter?.title || '',
    chapter?.summary || '',
    ...(chapter?.beats || []),
    localText || chapter?.content || '',
  ].join('\n').toLowerCase();
  const hasProse = !!(localText || chapter?.content || '').trim();
  const pinnedSet = new Set((chapter?.pinnedEntities || []).map(s => String(s || '').trim().toLowerCase()).filter(Boolean));

  const activeCharacters = [];
  const offstageCharacters = [];
  for (const c of bible.characters || []) {
    const name = String(c?.name || '').trim();
    if (!name) continue;
    const pinned = pinnedSet.has(name.toLowerCase());
    const matched = entityMatchesText(name, haystack, 3);
    const defaultLead = !hasProse && /protagonist|lead|main/i.test(c.role || '');
    if (pinned || matched || defaultLead) activeCharacters.push({ ...c, pinned, matched });
    else offstageCharacters.push(c);
  }

  const activeLocations = [];
  const offstageLocations = [];
  for (const l of bible.locations || []) {
    const name = String(l?.name || '').trim();
    if (!name) continue;
    const pinned = pinnedSet.has(name.toLowerCase());
    const matched = entityMatchesText(name, haystack, 4);
    if (pinned || matched) activeLocations.push({ ...l, pinned, matched });
    else offstageLocations.push(l);
  }

  const chapters = book?.outline?.chapters || [];
  const memory = book?.review?.memory || {};
  const targetIdx = chapter?.id ? chapters.findIndex(c => c.id === chapter.id) : chapters.length - 1;
  let memoryFacts = null;
  if (chapters.length && Object.keys(memory).length) {
    const startIdx = targetIdx >= 0 ? targetIdx : chapters.length - 1;
    for (let i = startIdx; i >= 0; i--) {
      const rec = memory[chapters[i].id];
      if (rec?.facts) { memoryFacts = rec.facts; break; }
    }
  }

  let memoryDigest = '';
  if (memoryFacts) {
    const pieces = [];
    if (memoryFacts.characters) pieces.push(`Characters: ${memoryFacts.characters}`);
    if (memoryFacts.plot) pieces.push(`Plot threads: ${memoryFacts.plot}`);
    if (memoryFacts.details) pieces.push(`Props/Details: ${memoryFacts.details}`);
    const timeBits = [memoryFacts.ages, memoryFacts.locations].filter(Boolean).join('; ');
    if (timeBits) pieces.push(`Timeline/Ages: ${timeBits}`);
    if (pieces.length) memoryDigest = clipWords(`Recent canon — ${pieces.join(' | ')}`, 220);
  }

  return {
    activeCharacters,
    offstageCharacters,
    activeLocations,
    offstageLocations,
    memoryFacts,
    memoryDigest,
  };
}
