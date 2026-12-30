import { indexChapter, textKey } from '../public/document-model.js';
import { enforceLocks } from '../public/canon.js';
// File-based storage. Every book is a folder on disk so your work is portable,
// backup-able, and git-able — nothing is trapped in a browser or a database.
//
//   books/
//     <bookId>/
//       book.json        meta (title, author, premise, POV, tense, settings)
//       bible.json       characters, locations, lore, themes, style, runningSummary
//       outline.json     { acts: [...], chapters: [{ id, title, summary, beats, actId, x, y }] }
//       plan.json        the interview transcript, so Plan mode can be resumed
//       notes.md         freeform project notes
//       design.json      page design (trim, margins, type, furniture, paper)
//       art.json         where pictures sit in the prose + the asset manifest
//       assets/
//         <assetId>.png  uploaded art and fonts, kept beside the book
//       chapters/
//         <chapterId>.md the actual prose

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeDesign, normalizeArt, DEFAULT_DESIGN, presetDesign } from './design.js';
import { KINDS } from './kinds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BOOKS_DIR = process.env.INKWELL_BOOKS || path.join(__dirname, '..', 'books');

function id(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function ensureDir(p) { await fs.mkdir(p, { recursive: true }); }
async function readJson(p, fallback) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return fallback; }
}
async function writeJson(p, obj) {
  await ensureDir(path.dirname(p));
  await replaceFile(p, JSON.stringify(obj, null, 2));
}
async function replaceFile(p, text) {
  const temporary = p + '.' + id('saving');
  try {
    await fs.writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temporary, p);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
function bookDir(bookId) {
  if (typeof bookId !== 'string' || !/^[\w-]+$/.test(bookId)) throw new Error('Invalid book ID.');
  return path.join(BOOKS_DIR, bookId);
}

// The four-act spine Inkwell defaults to. Colours drive the act bar and the
// card borders in Map view.
export const DEFAULT_ACTS = [
  { id: 'act-1', title: 'Act I', subtitle: 'Setup', color: 'violet' },
  { id: 'act-2', title: 'Act II', subtitle: 'Complication', color: 'teal' },
  { id: 'act-3', title: 'Act III', subtitle: 'Escalation', color: 'green' },
  { id: 'act-4', title: 'Act IV', subtitle: 'Resolution', color: 'gold' },
];

export async function listBooks() {
  await ensureDir(BOOKS_DIR);
  const entries = await fs.readdir(BOOKS_DIR, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.import-')) continue;
    const meta = await readJson(path.join(BOOKS_DIR, e.name, 'book.json'), null);
    if (!meta) continue;
    const outline = await readJson(path.join(BOOKS_DIR, e.name, 'outline.json'), { chapters: [] });
    out.push({
      id: meta.id, title: meta.title, author: meta.author, kind: meta.kind || 'novel',
      updatedAt: meta.updatedAt, chapterCount: (outline.chapters || []).length,
    });
  }
  return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

function bookMetadata({ title, author, premise, genre, pov, tense, wordTarget, kind, ageBand }) {
  const bookId = id('book');
  const now = new Date().toISOString();
  const meta = {
    id: bookId, title: title || 'Untitled', author: author || '', genre: genre || '',
    premise: premise || '', synopsis: '',
    pov: pov || 'Third person limited', tense: tense || 'Past',
    // What kind of book this is decides its structure, its interview and its
    // page design. See lib/kinds.js.
    kind: kind === 'picture' ? 'picture' : 'novel',
    ageBand: ageBand || 'picture',
    wordTarget: wordTarget || 0, createdAt: now, updatedAt: now,
  };
  return meta;
}

async function initializeBook(dir, meta) {
  await writeJson(path.join(dir, 'book.json'), meta);
  await writeJson(path.join(dir, 'bible.json'), {
    characters: [], locations: [], lore: [], themes: [], timeline: [],
    styleGuide: '', tone: '', runningSummary: '',
    // Illustrated books: one locked style line for every picture, plus the
    // palette. Per-character looks hang off each character entry.
    visualStyle: '', palette: [], refrain: '',
  });
  await writeJson(path.join(dir, 'outline.json'), { acts: DEFAULT_ACTS, chapters: [] });
  await writeJson(path.join(dir, 'plan.json'), { messages: [], suggested: null });
  await fs.writeFile(path.join(dir, 'notes.md'), '', 'utf8');
  await ensureDir(path.join(dir, 'chapters'));

  // A picture book that opens as a 6×9 justified novel page is wrong before
  // you've typed a word, so give it the square illustrated design up front.
  // Novels keep having no design.json until you change something.
  const preset = KINDS[meta.kind]?.designPreset;
  if (preset && preset !== 'classic') {
    await writeJson(path.join(dir, 'design.json'), presetDesign(preset));
  }
}

export async function createBook(fields) {
  const meta = bookMetadata(fields);
  await initializeBook(bookDir(meta.id), meta);
  return meta;
}

// Stage the book beside its destination. A failed import never appears in the
// library and the client cannot supply file names or existing book IDs.
export async function importBook(title, chapters) {
  const meta = bookMetadata({ title });
  await ensureDir(BOOKS_DIR);
  const staging = await fs.mkdtemp(path.join(BOOKS_DIR, '.import-'));
  try {
    await initializeBook(staging, meta);
    const acts = [{ ...DEFAULT_ACTS[0], title: 'Manuscript', subtitle: 'Original order' }];
    const outline = [];
    for (const { title, content, summary, beats } of chapters) {
      const chapterId = id('ch');
      await fs.writeFile(path.join(staging, 'chapters', chapterId + '.md'), content, 'utf8');
      outline.push({ id: chapterId, actId: acts[0].id, title, summary, beats, status: 'draft', x: null, y: null });
    }
    await writeJson(path.join(staging, 'outline.json'), { acts, chapters: outline });
    await fs.rename(staging, bookDir(meta.id));
    return meta;
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function indexedBook(bookId) {
  const book = await getBook(bookId);
  if (!book) throw new Error('Open the book again.');
  let priorHash = '';
  for (const [i,ch] of book.outline.chapters.entries()) {
    ch.document = await chapterDocument(bookId,ch.id,{expected:ch.content,priorHash});
    priorHash = textKey(priorHash+ch.id+ch.document.hash);
    ch.parent = bookId;
    ch.previous = book.outline.chapters[i-1]?.id || null;
    ch.next = book.outline.chapters[i+1]?.id || null;
  }
  return book;
}

export async function getBook(bookId) {
  const meta = await readJson(path.join(bookDir(bookId), 'book.json'), null);
  if (!meta) return null;
  const bible = await readJson(path.join(bookDir(bookId), 'bible.json'), {});
  const outline = await readJson(path.join(bookDir(bookId), 'outline.json'), { acts: DEFAULT_ACTS, chapters: [] });
  const plan = await readJson(path.join(bookDir(bookId), 'plan.json'), { messages: [], suggested: null });
  let notes = '';
  try { notes = await fs.readFile(path.join(bookDir(bookId), 'notes.md'), 'utf8'); } catch {}

  const chapters = [];
  for (const ch of outline.chapters || []) {
    chapters.push({ ...ch, content: await readChapter(bookId, ch.id) });
  }
  return {
    meta, bible, plan, notes,
    memorySync: await readJson(path.join(bookDir(bookId), 'memory-sync.json'), { chapters: {} }),
    review: await readJson(path.join(bookDir(bookId), 'review.json'), {}),
    design: await getDesign(bookId),
    art: await getArt(bookId),
    assets: await listAssets(bookId),
    outline: { acts: outline.acts?.length ? outline.acts : DEFAULT_ACTS, chapters },
  };
}

export async function updateMeta(bookId, patch) {
  const p = path.join(bookDir(bookId), 'book.json');
  const meta = await readJson(p, null);
  if (!meta) throw new Error('book not found');
  const next = { ...meta, ...patch, id: meta.id, updatedAt: new Date().toISOString() };
  await writeJson(p, next);
  return next;
}

const bibleWrites = new Map();
export async function saveBible(bookId, bible, { author = false, expected } = {}) {
  const file = path.join(bookDir(bookId), 'bible.json');
  const write = (bibleWrites.get(bookId) || Promise.resolve()).catch(() => {}).then(async () => {
    const current = await readJson(file, {});
    if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected)) {
      throw Object.assign(new Error('The Story Bible changed. Reopen the book before applying.'), {statusCode:409});
    }
    if (!author) enforceLocks(current, bible);
    await writeJson(file, bible);
    await touch(bookId);
    return bible;
  });
  bibleWrites.set(bookId, write);
  try { return await write; }
  finally { if (bibleWrites.get(bookId) === write) bibleWrites.delete(bookId); }
}

// Structure only — prose lives in the chapter files.
const outlineWrites = new Map();
export function saveOutline(bookId, outline, entries = []) {
  const pending = outlineWrites.get(bookId) || Promise.resolve();
  const write = pending.catch(()=>{}).then(async ()=>{
    if (!entries.length) return writeOutline(bookId,outline);
    const dir = bookDir(bookId);
    const current = await readJson(path.join(dir,'outline.json'),{chapters:[]});
    const ids = list=>JSON.stringify(list.map(ch=>ch.id));
    if (ids(current.chapters)!==ids(outline.chapters)) throw new Error('The chapter list changed. Reopen the book before importing.');
    const files = [];
    try {
      for (const {title,content} of entries) {
        const chapterId = id('ch');
        const file = path.join(dir,'chapters',chapterId+'.md');
        await fs.writeFile(file,content,{flag:'wx'});
        files.push(file);
        outline.chapters.push({id:chapterId,title,status:'draft'});
      }
      return await writeOutline(bookId,outline);
    } catch(error) {
      await Promise.allSettled(files.map(file=>fs.unlink(file)));
      throw error;
    }
  });
  outlineWrites.set(bookId,write);
  return write.finally(()=>{ if (outlineWrites.get(bookId)===write) outlineWrites.delete(bookId); });
}

async function writeOutline(bookId, outline) {
  const acts = (outline.acts?.length ? outline.acts : DEFAULT_ACTS).map((a, i) => ({
    id: a.id || `act-${i + 1}`,
    title: a.title || `Act ${i + 1}`,
    subtitle: a.subtitle || '',
    color: a.color || DEFAULT_ACTS[i % 4].color,
  }));
  if (outline.chapters?.some(c => c.id && (!/^[\w-]+$/.test(c.id) || Object.hasOwn(Object.prototype, c.id)))) {
    throw new Error('Invalid chapter ID.');
  }
  const chapters = (outline.chapters || []).map((c) => ({
    id: c.id || id('ch'),
    title: c.title || 'Untitled chapter',
    summary: c.summary || '',
    beats: c.beats || [],
    beatDone: Array.isArray(c.beatDone) ? c.beatDone.slice(0, (c.beats || []).length).map(Boolean) : [],
    actId: c.actId || acts[0].id,
    status: c.status || 'planned',
    wordTarget: c.wordTarget || 0,
    // Word count at the last time this chapter was folded into the running
    // summary — how Inkwell knows what its memory is still missing.
    summarizedWords: Number.isFinite(+c.summarizedWords) ? +c.summarizedWords : 0,
    // Illustrated books: what this spread's picture shows, and the prompt last
    // used to render it, so it can be regenerated or nudged.
    art: typeof c.art === 'string' ? c.art : '',
    artPrompt: typeof c.artPrompt === 'string' ? c.artPrompt : '',
    // Map-view node position. null means "auto-arrange me".
    x: typeof c.x === 'number' ? c.x : null,
    y: typeof c.y === 'number' ? c.y : null,
    ...(Array.isArray(c.pinnedEntities) && c.pinnedEntities.length
      ? { pinnedEntities: [...new Set(c.pinnedEntities.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 30) }
      : {}),
  }));
  await writeJson(path.join(bookDir(bookId), 'outline.json'), { acts, chapters });
  await touch(bookId);
  return { acts, chapters };
}

export async function savePlan(bookId, plan) {
  await writeJson(path.join(bookDir(bookId), 'plan.json'), plan || { messages: [], suggested: null });
  await touch(bookId);
  return plan;
}

export async function saveNotes(bookId, notes) {
  await fs.writeFile(path.join(bookDir(bookId), 'notes.md'), notes ?? '', 'utf8');
  await touch(bookId);
  return true;
}

export async function readChapter(bookId, chapterId) {
  try { return await fs.readFile(path.join(bookDir(bookId), 'chapters', `${chapterId}.md`), 'utf8'); }
  catch { return ''; }
}

// All disk comparisons and writes for one chapter run under the same queue.
const chapterWrites = new Map();
async function chapterCommit(bookId, chapterId, action) {
  if (!/^[\w-]+$/.test(chapterId)) throw new Error('Invalid chapter.');
  const base = path.join(bookDir(bookId), 'chapters', chapterId);
  const write = (chapterWrites.get(base) || Promise.resolve()).catch(() => {}).then(() => action(base));
  chapterWrites.set(base,write);
  try { return await write; }
  finally { if (chapterWrites.get(base) === write) chapterWrites.delete(base); }
}

function conflict() {
  throw Object.assign(new Error('This chapter changed on disk. Reload and review the newer text.'), { statusCode:409 });
}

export function chapterDocument(bookId, chapterId, options = {}) {
  return chapterCommit(bookId, chapterId, async base => {
    const content = await fs.readFile(base+'.md','utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (options.expected !== undefined && options.expected !== content) conflict();
    const old = await readJson(base+'.index.json',{});
    let doc = indexChapter({id:chapterId,content},old);
    if (options.revision && options.revision !== doc.hash) conflict();
    if (options.reset) doc = indexChapter({id:chapterId,content},{...doc,boundaries:[],unresolved:[]});
    for (const point of options.boundaries || []) doc = indexChapter({id:chapterId,content},doc,point);
    if (options.priorHash !== undefined) {
      if (old.priorHash !== undefined && old.priorHash !== options.priorHash) {
        for (const scene of doc.scenes) scene.continuityStale = true;
      }
      doc.priorHash = options.priorHash;
    }
    if (options.metadata) {
      const target = doc.scenes.flatMap(scene=>[scene,...scene.paragraphs]).find(n=>n.id===options.metadata.id);
      if (!target) conflict();
      const {pov,location,transition,characters,summary} = options.metadata;
      const short = value => String(value || '').trim().slice(0,600);
      target.meta = {pov:short(pov),location:short(location),transition:short(transition),
        characters:(characters || []).slice(0,60).map(short).filter(Boolean)};
      target.summary = short(summary);
      target.stale = false;
      delete target.continuityStale;
    }
    if (JSON.stringify(old) !== JSON.stringify(doc)) await writeJson(base+'.index.json',doc);
    return doc;
  });
}

export function saveChapter(bookId, chapterId, content, expected, anchor) {
  return chapterCommit(bookId,chapterId,async base => {
    await ensureDir(path.dirname(base));
    const before = await readChapter(bookId,chapterId);
    if (expected !== undefined && expected !== before) conflict();
    const old = await readJson(base+'.index.json',null);
    if (anchor) {
      const {start,end,sceneIds,source,target} = anchor;
      const scene = old?.scenes.find(s=>s.id===sceneIds?.[0]);
      if (before!==expected || !scene || old.hash!==source || source!==textKey(before) ||
          !Number.isInteger(start) || !Number.isInteger(end) || start>=end ||
          scene.start>start || scene.end<end || sceneIds.length!==1 ||
          textKey(before.slice(start,end))!==target ||
          !content.startsWith(before.slice(0,start)) || !content.endsWith(before.slice(end)) ||
          content.length<=before.length-(end-start)) conflict();
    }
    const index = old && indexChapter({id:chapterId,content},old,null,before);
    await replaceFile(base+'.md',content ?? '');
    // The source hash allows interrupted index writes to recover on next open.
    if (index) await writeJson(base+'.index.json',index);
    await touch(bookId);
    return true;
  });
}

async function touch(bookId) { try { await updateMeta(bookId, {}); } catch {} }

export async function deleteBook(bookId) {
  await fs.rm(bookDir(bookId), { recursive: true, force: true });
}

// ---------- page design ----------
// Books made before the Pages view have no design.json; they inherit the
// default and only get a file once you change something.
export async function getDesign(bookId) {
  return normalizeDesign(await readJson(path.join(bookDir(bookId), 'design.json'), DEFAULT_DESIGN));
}

export async function saveDesign(bookId, design) {
  const next = normalizeDesign(design);
  await writeJson(path.join(bookDir(bookId), 'design.json'), next);
  await touch(bookId);
  return next;
}

// ---------- art placements ----------
export async function getArt(bookId) {
  return normalizeArt(await readJson(path.join(bookDir(bookId), 'art.json'), { placements: [] }));
}

export async function saveArt(bookId, art) {
  const next = normalizeArt(art);
  await writeJson(path.join(bookDir(bookId), 'art.json'), next);
  await touch(bookId);
  return next;
}

// ---------- assets (uploaded art + fonts) ----------
// Files live in the book folder so "back up the folder" still backs up
// everything. The manifest is assets/index.json.
function assetsDir(bookId) { return path.join(bookDir(bookId), 'assets'); }
function manifestPath(bookId) { return path.join(assetsDir(bookId), 'index.json'); }

const EXT_BY_MIME = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/svg+xml': '.svg', 'image/avif': '.avif',
  'font/woff2': '.woff2', 'font/woff': '.woff', 'font/ttf': '.ttf', 'font/otf': '.otf',
  'application/font-woff': '.woff', 'application/x-font-ttf': '.ttf', 'application/x-font-otf': '.otf',
};

export async function listAssets(bookId) {
  const items = await readJson(manifestPath(bookId), []);
  return Array.isArray(items) ? items : [];
}

export async function addAsset(bookId, { name, kind, mime, buffer, w, h }) {
  const ext = EXT_BY_MIME[mime] || path.extname(String(name || '')).slice(0, 6) || '.bin';
  const assetId = id(kind === 'font' ? 'font' : 'img').replace(/[^a-z0-9_-]/gi, '');
  await ensureDir(assetsDir(bookId));
  await fs.writeFile(path.join(assetsDir(bookId), assetId + ext), buffer);
  const item = {
    id: assetId, file: assetId + ext, kind: kind === 'font' ? 'font' : 'image',
    name: String(name || 'untitled').replace(/[^\w .,'()-]+/g, '_').slice(0, 120) || 'untitled',
    mime, bytes: buffer.length,
    w: Number.isFinite(+w) ? Math.round(+w) : 0,
    h: Number.isFinite(+h) ? Math.round(+h) : 0,
    addedAt: new Date().toISOString(),
  };
  const items = await listAssets(bookId);
  items.push(item);
  await writeJson(manifestPath(bookId), items);
  await touch(bookId);
  return item;
}

export async function getAsset(bookId, assetId) {
  const item = (await listAssets(bookId)).find((a) => a.id === assetId);
  if (!item) return null;
  // item.file was generated by us, but re-check it can't escape the folder.
  const full = path.join(assetsDir(bookId), path.basename(item.file));
  return { item, buffer: await fs.readFile(full) };
}

export async function deleteAsset(bookId, assetId) {
  const items = await listAssets(bookId);
  const item = items.find((a) => a.id === assetId);
  if (!item) return false;
  await fs.rm(path.join(assetsDir(bookId), path.basename(item.file)), { force: true });
  await writeJson(manifestPath(bookId), items.filter((a) => a.id !== assetId));
  // Drop any placements that pointed at it, so pages don't render holes.
  const art = await getArt(bookId);
  await saveArt(bookId, { placements: art.placements.filter((p) => p.assetId !== assetId) });
  await touch(bookId);
  return true;
}

// ---------- app settings (settings.json beside the books folder) ----------
const SETTINGS_PATH = path.join(BOOKS_DIR, '..', 'settings.json');

export const DEFAULT_SETTINGS = {
  defaultOllamaEnabled: true,
  network: { enabled: false, type: 'ollama', baseUrl: '', apiKey: '' },
  defaultModel: '',
  profiles: {},
  chunkTokens: 3000,
  generation: { temperature: 0.8, top_p: 0.9, repeat_penalty: 1.1, num_ctx: 8192, num_predict: 700 },
  context: { localWords: 350, includeBible: true, includeSummary: true, autoSummary: true },
  appearance: { theme: 'inkwell' },
  editor: { fontSize: 18, lineHeight: 1.78, measure: 72, fullWidth: true, spellcheck: true },
  modelAdvisor: { category: 'auto' },
  // Speech in and out, both on-device only. See public/voice.js.
  voice: { voiceURI: '', rate: 1, lang: 'en-US', speakQuestions: false, fixNames: true },
  // Local image generation for illustrated books. Off until you point it at a
  // running ComfyUI or AUTOMATIC1111.
  // Drawing is off until you ask for it. When you do, the default is the engine
  // Inkwell installs itself rather than something you have to go and set up.
  image: { enabled: false, backend: 'bundled', baseUrl: '', model: '', size: 'square', steps: 0, negative: '', workflow: '' },
  // Optional escape hatch for machines that can't run a model. Off by default —
  // the whole point of Inkwell is that it doesn't need this.
  cloud: { enabled: false, service: 'openai', baseUrl: '', apiKey: '' },
};

// The key stays on this machine. The browser is told whether one is set, never
// what it is, so it can't leak through a screenshot or a shared LAN session.
export const KEY_MASK = '__saved__';
export function redactSettings(s) {
  return { ...s, network: { ...s.network, apiKey: s.network?.apiKey ? KEY_MASK : '' }, cloud: { ...s.cloud, apiKey: s.cloud.apiKey ? KEY_MASK : '' } };
}

export async function getSettings() {
  const s = await readJson(SETTINGS_PATH, {});
  return {
    ...DEFAULT_SETTINGS, ...s,
    generation: { ...DEFAULT_SETTINGS.generation, ...(s.generation || {}) },
    context: { ...DEFAULT_SETTINGS.context, ...(s.context || {}) },
    appearance: { ...DEFAULT_SETTINGS.appearance, ...(s.appearance || {}) },
    editor: { ...DEFAULT_SETTINGS.editor, ...(s.editor || {}) },
    modelAdvisor: { ...DEFAULT_SETTINGS.modelAdvisor, ...(s.modelAdvisor || {}) },
    voice: { ...DEFAULT_SETTINGS.voice, ...(s.voice || {}) },
    image: { ...DEFAULT_SETTINGS.image, ...(s.image || {}) },
    cloud: { ...DEFAULT_SETTINGS.cloud, ...(s.cloud || {}) },
  };
}

export function networkSettings(current, patch) {
  const network = { ...DEFAULT_SETTINGS.network, ...current, ...patch };
  network.apiKey = String(network.apiKey || '').trim();
  if (network.apiKey === KEY_MASK) network.apiKey = current?.apiKey || '';
  if (!network.enabled && !network.apiKey) return network;
  let url;
  try { url = new URL(network.baseUrl); } catch { throw new Error('Enter a valid network model URL including http:// or https://.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !['ollama','openai'].includes(network.type)) {
    throw new Error('Choose Ollama or OpenAI and an HTTP(S) URL without embedded credentials.');
  }
  if (current?.apiKey && network.apiKey === current.apiKey && new URL(current.baseUrl).origin !== url.origin) {
    throw new Error('The server address changed. Clear the API key for Ollama or enter a key for this server.');
  }
  let path = url.pathname.replace(/\/+$/, '');
  if (network.type === 'openai') {
    path = path.replace(/\/(chat\/completions|models)$/, '');
    if (!path || path === '/api/tags') path = '/v1';
  } else {
    path = path.replace(/\/(api(\/(tags|chat))?|v1(\/(models|chat\/completions))?)$/, '');
  }
  network.baseUrl = url.origin + path;
  return network;
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const cloud = { ...DEFAULT_SETTINGS.cloud, ...(patch.cloud || {}) };
  // The client sends the mask back when the key was left untouched.
  if (!patch.cloud || patch.cloud.apiKey === KEY_MASK || patch.cloud.apiKey === undefined) {
    cloud.apiKey = current.cloud.apiKey;
  }
  const network = networkSettings(current.network, patch.network);
  const next = {
    ...DEFAULT_SETTINGS, ...patch, network,
    generation: { ...DEFAULT_SETTINGS.generation, ...(patch.generation || {}) },
    context: { ...DEFAULT_SETTINGS.context, ...(patch.context || {}) },
    appearance: { ...DEFAULT_SETTINGS.appearance, ...(patch.appearance || {}) },
    editor: { ...DEFAULT_SETTINGS.editor, ...(patch.editor || {}) },
    voice: { ...DEFAULT_SETTINGS.voice, ...(patch.voice || {}) },
    image: { ...DEFAULT_SETTINGS.image, ...(patch.image || {}) },
    cloud,
  };
  await writeJson(SETTINGS_PATH, next);
  return next;
}

export { id };

export async function saveMemorySync(bookId, data) {
  if (!/^book-[\w-]+$/.test(bookId) || !data?.chapters || typeof data.chapters !== 'object') throw new Error('Invalid memory record.');
  await fs.access(path.join(bookDir(bookId), 'book.json'));
  await writeJson(path.join(bookDir(bookId), 'memory-sync.json'), data);
}

export async function saveReview(bookId, review) {
  if (!/^book-[\w-]+$/.test(bookId)) throw new Error('Invalid book.');
  await fs.access(path.join(bookDir(bookId), 'book.json'));
  await writeJson(path.join(bookDir(bookId), 'review.json'), review);
}
