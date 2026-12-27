// Shared word-level diff and escaping utilities for Write and Review.

export const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const MAX_LCS_TOKENS = 2500;

export function diffSegments(a, b) {
  const A = String(a ?? '').split(/(\s+)/);
  const B = String(b ?? '').split(/(\s+)/);
  const n = A.length;
  const m = B.length;
  if (n > MAX_LCS_TOKENS || m > MAX_LCS_TOKENS) return null;

  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const segs = [];
  const push = (type, text) => {
    const last = segs[segs.length - 1];
    if (last && last.type === type) last.text += text;
    else segs.push({ type, text });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      push('same', A[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('del', A[i]);
      i++;
    } else {
      push('ins', B[j]);
      j++;
    }
  }
  while (i < n) { push('del', A[i]); i++; }
  while (j < m) { push('ins', B[j]); j++; }
  return segs;
}

const wordCount = (s) => (s.trim() ? s.trim().split(/\s+/).length : 0);

// A word-level diff is only readable when the revision still resembles the
// original. Heavy rewrites or very long passages fall back to clean Before/After blocks.
export function wordDiff(a, b) {
  const segs = diffSegments(a, b);
  if (!segs) {
    return `<div class="diffblock"><span class="dlabel">Before</span><del>${esc(String(a ?? '').trim())}</del></div>
            <div class="diffblock"><span class="dlabel">After</span><ins>${esc(String(b ?? '').trim())}</ins></div>`;
  }
  const kept = segs.filter((s) => s.type === 'same').reduce((t, s) => t + wordCount(s.text), 0);
  const longest = Math.max(wordCount(String(a ?? '')), wordCount(String(b ?? ''))) || 1;
  const changes = segs.filter((s) => s.type !== 'same' && s.text.trim()).length;

  if (kept / longest < 0.35 || changes > 14) {
    return `<div class="diffblock"><span class="dlabel">Before</span><del>${esc(String(a ?? '').trim())}</del></div>
            <div class="diffblock"><span class="dlabel">After</span><ins>${esc(String(b ?? '').trim())}</ins></div>`;
  }
  return segs
    .map((s) => {
      const t = esc(s.text);
      if (s.type === 'same' || !s.text.trim()) return t;
      return s.type === 'del' ? `<del>${t}</del>` : `<ins>${t}</ins>`;
    })
    .join('');
}

export function diffStats(a, b) {
  const segs = diffSegments(a, b);
  if (!segs) {
    const oldW = wordCount(String(a ?? ''));
    const newW = wordCount(String(b ?? ''));
    return { added: Math.max(0, newW - oldW), removed: Math.max(0, oldW - newW), unchanged: Math.min(oldW, newW) };
  }
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const s of segs) {
    const w = wordCount(s.text);
    if (!w) continue;
    if (s.type === 'ins') added += w;
    else if (s.type === 'del') removed += w;
    else unchanged += w;
  }
  return { added, removed, unchanged };
}
