import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { budget, estimatedTokens } from '../public/budget.js';
import { sections, storyContext } from '../public/review.js';
import { answerFilter, thinkValue, taskFor, checkProfiles } from '../lib/workflow.js';

test('task assignment, thinking choices and input allowance reflect response reservation', () => {
  assert.equal(taskFor('/api/plan/outline'), 'plan');
  assert.equal(taskFor('/api/write', 'continue'), 'draft');
  assert.equal(taskFor('/api/write', 'revise'), 'refine');
  assert.equal(taskFor('/api/review/section'), 'review');
  assert.equal(thinkValue('auto', []), undefined);
  assert.equal(thinkValue('false', [false, true]), false);
  assert.equal(thinkValue('low', ['low', 'high']), 'low');
  assert.throws(() => thinkValue('true', []));
  const draft = { context: 32768, output: 4096, model: 'writer:latest', thinking: 'false' };
  checkProfiles({ draft });
  const b = budget({ profiles: { draft } }, 'draft', 'fallback');
  assert.equal(b.model, draft.model);
  assert.equal(b.outputWords, Math.floor(4096 * 0.7));
  assert.ok(b.inputWords < (32768 - 4096) * 0.7);
  assert.throws(() => checkProfiles({ draft: { ...draft, model: 'cloud:remote' } }));
  assert.throws(() => checkProfiles({ draft: { ...draft, output: 32768 } }));
  assert.ok(budget({ profiles: { draft } }, 'draft', 'fallback', 8192).error);
});

test('streaming templates: hide thinking across split tags and suppress unclosed thoughts', () => {
  const filter = answerFilter();
  const result = ['<thi', 'nk>scratch', ' text</th', 'ink>She ', 'left.'].map(text => filter(text)).join('');
  assert.equal(result + filter('', true), 'She left.');
  assert.equal(answerFilter()('Kept<think>private', true), 'Kept');
  assert.equal(answerFilter()('A < B', true), 'A < B');
});

test('review covers long prose including non-ASCII, tracks events and looks ahead', () => {
  const content = ('A lantern. 🌒 ' + '波'.repeat(100) + '\n').repeat(110) + 'The door opens.';
  const parts = sections(content, 250);
  assert.ok(parts.length > 4);
  assert.equal(parts.map(p => content.slice(p.start, p.end)).join(''), content);
  for (const p of parts) assert.ok(estimatedTokens(content.slice(p.start, p.end)) <= 250);
  const book = {
    review: { brief: 'Follow the key.' }, bible: { fact: 'Keys rust.' },
    outline: { chapters: [{ title: 'Harbor', summary: 'Mara arrives.' }, { title: 'The tower', summary: 'Boat leaves.' }] },
  };
  const context = storyContext(book, [{ recap: 'Mara lost the key.' }], 0, 1600);
  for (const term of ['Keys rust.', 'Mara lost the key.', 'Follow the key.', 'The tower']) assert.ok(context.includes(term));
});

test('portable library round trip preserves notes, review and chapters, omits keys and rejects traversal and collisions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-backup-'));
  const original = process.env.INKWELL_BOOKS;
  process.env.INKWELL_BOOKS = path.join(root, 'books');
  t.after(async () => {
    if (original === undefined) delete process.env.INKWELL_BOOKS;
    else process.env.INKWELL_BOOKS = original;
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = await import('../lib/store.js');
  const { backup, restore } = await import('../lib/backup.js');
  await store.saveSettings({ cloud: { enabled: true, apiKey: 'excluded-secret' } });
  const meta = await store.importBook('Fog', [{ title: 'Harbor', content: 'The boat sailed.', summary: 'Departure', beats: [] }]);
  await store.saveNotes(meta.id, 'Draft notes');
  await store.saveReview(meta.id, { brief: 'Check time.' });
  const chapter = (await store.getBook(meta.id)).outline.chapters[0];
  const doc = await store.chapterDocument(meta.id,chapter.id,{boundaries:[{offset:9}]});
  const annotated = await store.chapterDocument(meta.id,chapter.id,{
    expected:chapter.content,revision:doc.hash,
    metadata:{id:doc.scenes[1].id,pov:'Helm',summary:'Departure.'},
  });
  await assert.rejects(store.saveChapter(meta.id,chapter.id,'replacement','stale'));
  await assert.rejects(store.chapterDocument(meta.id,chapter.id,{expected:'stale'}));
  await store.saveMemorySync(meta.id,{auto:false,chapters:{}});
  const prior = await store.getBook(meta.id);
  const sqlite = await backup(false, undefined, true);
  const one = await backup(false, meta.id, true);
  const prefsOnly = await backup(true, undefined, true);
  assert.equal(one.subarray(0, 15).toString(), 'SQLite format 3');
  assert.ok(!sqlite.includes('excluded-secret'));
  await assert.rejects(restore(sqlite), /empty/);
  const full = await backup(false);
  const prefs = await backup(true);
  assert.ok(!gunzipSync(full).toString().includes('excluded-secret'));
  assert.deepEqual(JSON.parse(gunzipSync(prefs)).books, []);
  await assert.rejects(restore(full), /empty/);
  await fs.rm(root, { recursive: true, force: true });
  const invalid = JSON.parse(gunzipSync(full));
  invalid.books[0].files['../../escaped.md'] = 'YQ==';
  await assert.rejects(restore(gzipSync(JSON.stringify(invalid))));
  assert.equal((await store.listBooks()).length, 0);
  await restore(full);
  assert.deepEqual(await store.getBook(meta.id), prior);
  assert.deepEqual(await store.chapterDocument(meta.id,chapter.id),annotated);
  assert.equal((await store.getSettings()).cloud.apiKey, '');
  await restore(prefs);
  await restore(prefsOnly);
  assert.equal((await store.listBooks()).length, 1);
  await fs.rm(root, { recursive: true, force: true });
  await restore(sqlite);
  assert.deepEqual(await store.getBook(meta.id), prior);
  const { id } = await restore(one);
  assert.notEqual(id, meta.id);
  assert.deepEqual(await store.getBook(id), { ...prior, meta: { ...prior.meta, id } });
  await store.deleteBook(id);
  assert.equal((await store.listBooks()).length, 1);
});
