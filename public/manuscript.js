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

// Open WebUI exports either one chat or an array of saved chats. Walk only
// the active branch so alternative generations never appear twice.
export function chatDrafts(data) {
  const drafts = [];
  for (const record of Array.isArray(data) ? data : [data]) {
    const chat = record?.chat ?? record;
    const history = chat?.history;
    let replies = chat?.messages;
    if (history?.messages && history.currentId) {
      replies = [];
      const seen = new Set();
      let id = history.currentId;
      while (id && !seen.has(id) && Object.hasOwn(history.messages, id)) {
        seen.add(id);
        const item = history.messages[id];
        replies.push(item);
        id = item.parentId;
      }
      replies.reverse();
    }
    if (!Array.isArray(replies)) continue;
    const text = replies.filter(m => m?.role === 'assistant' && typeof m.content === 'string')
      .map(m => m.content.replace(/<(?:think|details\b[^>]*\btype=["']reasoning["'][^>]*)>[\s\S]*?(?:<\/(?:think|details)>|$)/gi, '').trim())
      .filter(Boolean).join('\n\n');
    if (text) drafts.push({ title: String(chat.title || record.title || 'Imported chat'), text });
  }
  if (!drafts.length) throw new Error('No assistant replies in this chat export.');
  return drafts;
}
