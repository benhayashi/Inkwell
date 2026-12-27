export function mergeOutlineFacts(result, facts, chapterTitle) {
  const lines = [];
  for (const key of ['characters','locations']) {
    const entries = result[key] ||= [];
    for (const item of facts[key]) {
      const name = item.name.trim();
      if (!name) continue;
      let entry = entries.find(e => e.name?.trim().toLowerCase() === name.toLowerCase());
      if (!entry) {
        entry = {name, description:''};
        entries.push(entry);
        lines.push(name);
      }
      const detail = item.description.trim();
      if (detail && !(entry.description || '').split('\n').includes(detail)) {
        entry.description = [entry.description, detail].filter(Boolean).join('\n');
        lines.push(name + ' — ' + detail);
      }
    }
  }
  for (const [key, values] of [['themes',facts.themes],['timeline',facts.events]]) {
    const entries = result[key] ||= [];
    for (const value of values) {
      const line = key === 'timeline' ? chapterTitle + ' — ' + value.trim() : value.trim();
      if (value.trim() && !entries.some(e => typeof e === 'string' && e.toLowerCase() === line.toLowerCase())) {
        entries.push(line); lines.push(line);
      }
    }
  }
  return lines;
}
