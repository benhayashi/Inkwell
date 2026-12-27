import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { splitManuscript, passages, PASSAGE_SIZE } from '../public/manuscript.js';
import { validManuscript, validAnalysis } from '../lib/manuscript.js';

test('detect mixed chapter headings, retain opening prose and nested scenes', () => {
  const text = 'Foreword\r\n\r\n# Chapter I: Rain\r\nThe rain fell.\r\n## Scene\r\nAgain.\r\nChapter 2\r\nSun.';
  const chapters = splitManuscript(text);
  assert.deepEqual(chapters.map(ch => ch.title), ['Opening', 'Chapter I: Rain', 'Chapter 2']);
  assert.equal(chapters[0].content, 'Foreword\n');
  assert.equal(chapters[1].content, 'The rain fell.\n## Scene\nAgain.');
  assert.equal(chapters[2].content, 'Sun.');
  assert.equal(splitManuscript(text, 'single')[0].content, text.replaceAll('\r\n', '\n'));
});

test('handle unheaded prose, duplicate titles and non-text files', () => {
  assert.equal(splitManuscript('A short tale.').length, 1);
  assert.equal(splitManuscript('# North\nA\n# North\nB').length, 2);
  assert.throws(() => splitManuscript(' \r\n'));
  assert.throws(() => splitManuscript('a\0b'));
  assert.throws(() => splitManuscript('# Heading\nText\n'.repeat(501)));
});

test('sections retain the final scene and keep surrogate pairs together', () => {
  const text = 'a'.repeat(PASSAGE_SIZE - 1) + '📖' + ' rain'.repeat(3200) + '\nLast scene.';
  const sections = passages(text);
  assert.ok(sections.length > 2);
  assert.equal(sections.join(''), text);
  assert.ok(sections.every(s => s.length <= PASSAGE_SIZE && !/[\uD800-\uDBFF]$/.test(s)));
});

test('validate both the model response and the reviewed book before import', () => {
  const chapter = splitManuscript('One.')[0];
  assert.ok(validManuscript('Draft', [chapter]));
  assert.ok(!validManuscript('Draft', [{ ...chapter, content: '' }]));
  assert.ok(!validManuscript('Draft', [{ ...chapter, beats: [null] }]));
  assert.ok(!validManuscript('Draft', [null]));
  assert.ok(!validAnalysis({ summary: '', beats: [] }));
  assert.ok(!validAnalysis({ summary: 'Rain.', beats: [{}] }));
  assert.ok(validAnalysis({ summary: 'Rain.', beats: ['A storm breaks.'] }));
});

test('import preserves reading order, prose and reviewed beats independently of existing books', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'book-import-'));
  const original = process.env.INKWELL_BOOKS;
  process.env.INKWELL_BOOKS = path.join(tmp, 'books');
  t.after(async () => {
    if (original === undefined) delete process.env.INKWELL_BOOKS;
    else process.env.INKWELL_BOOKS = original;
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const store = await import('../lib/store.js');
  const old = await store.createBook({ title: 'Draft' });
  const chapters = splitManuscript('# Home\nBefore.\n# Home\nAfter.\n');
  chapters[1].summary = 'The return.';
  chapters[1].beats = ['Arrival'];
  const book = await store.importBook('Draft', chapters);
  const { outline } = await store.getBook(book.id);
  assert.notEqual(book.id, old.id);
  assert.equal((await store.getBook(old.id)).outline.chapters.length, 0);
  assert.deepEqual(outline.chapters.map(ch => ch.content), ['Before.', 'After.\n']);
  assert.equal(new Set(outline.chapters.map(ch => ch.id)).size, 2);
  assert.equal(outline.chapters[1].summary, 'The return.');
  assert.deepEqual(outline.chapters[1].beats, ['Arrival']);
  await assert.rejects(store.importBook('Broken', [chapters[0], { content: null }]));
  assert.equal((await store.listBooks()).length, 2);
  assert.equal((await fs.readdir(store.BOOKS_DIR)).length, 2);
});
