export const PASSAGE_SIZE = 6000;
export function localModel(name) {
  return typeof name === 'string' && !!name.trim() && !/(?:^cloud:|[-:]cloud(?::latest)?$)/i.test(name.trim());
}

export const MAX_CHAPTERS = 500;

// Prefer explicit chapter markers over subheadings within chapters.
export function splitManuscript(source, mode = 'auto') {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!text.trim() || text.includes('\0')) throw new Error('Choose a non-empty UTF-8 text file.');
  const numberWords = [
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
    'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
    'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty', 'sixty',
    'seventy', 'eighty', 'ninety', 'hundred'
  ].join('|');
  const chapter = new RegExp(
    String.raw`^(?:#{1,6}[ \t]+)?(?:chapter[ \t]+(?:\d+|[ivxlcdm]+|${numberWords})\b|(?:prologue|epilogue)(?=[ \t]*(?:$|[:.–—-])))`, 'i'
  );
  const heading = /^#{1,6}[ \t]+\S/;
  const lines = text.split('\n');
  const rule = mode === 'auto' && lines.some(line => chapter.test(line)) ? chapter : heading;
  const chapters = [];
  let title = 'Chapter 1';
  let start = 0;
  function append(end) {
    if (chapters.length >= MAX_CHAPTERS) throw new Error('Too many chapters. Try a different split or import in volumes.');
    chapters.push({ title, content: lines.slice(start, end).join('\n'), summary: '', beats: [] });
  }
  if (mode !== 'single') {
    for (const [i, line] of lines.entries()) {
      if (!rule.test(line)) continue;
      if (start) append(i);
      else if (lines.slice(0, i).join('\n').trim()) {
        title = 'Opening';
        append(i);
      }
      title = line.replace(/^#{1,6}[ \t]+/, '').trim();
      start = i + 1;
    }
  }
  append(lines.length);
  return chapters;
}

// Keep the entire text, including the end of long chapters, in reading order.
export function passages(text) {
  const parts = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + PASSAGE_SIZE, text.length);
    if (end < text.length) {
      const boundary = Math.max(text.lastIndexOf('\n', end - 1), text.lastIndexOf(' ', end - 1));
      if (boundary > start + PASSAGE_SIZE / 2) end = boundary + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const part = text.slice(start, end);
    if (part.trim()) parts.push(part);
    start = end;
  }
  return parts;
}
