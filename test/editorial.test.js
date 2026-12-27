import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMemory, ledgerContext, prepareRevisions, revisedText } from '../public/editorial.js';
import { sections } from '../public/review.js';
import { chatDrafts } from '../public/manuscript.js';
import { memoryResult } from '../lib/editor.js';

const story = () => ({
  review: { revisionBrief: 'Change red to blue.' }, bible: {},
  outline: { chapters: [
    { id: 'a', title: 'Early', content: 'The red key.\n\n' },
    { id: 'b', title: 'Later', content: 'A red lock.' },
  ] },
});
const b = { model: 'local', output: 2048, context: 8192 };
const helpers = { b, save: async () => {}, progress() {}, chunks: ch => sections(ch.content, 200) };

test('story ledger checkpoints each section and refreshes dependent chapters after same-length edits', async () => {
  const book = story();
  const requests = [];
  const request = async (mode, body) => {
    requests.push(body);
    return memoryResult({ summary: body.passage, characters: 'Jin', ages: 'age 20', locations: 'harbor',
      details: 'key', plot: 'lock', style: 'past' });
  };
  const run = () => buildMemory({ ...helpers, book, request });
  await run();
  assert.equal(requests.length, 2);
  assert.match(requests[1].context, /age 20/);
  assert.match(ledgerContext(book, 0, 1024), /red lock/);
  await run();
  assert.equal(requests.length, 2);
  book.outline.chapters[0].content = 'The tan key.\n\n';
  await run();
  assert.equal(requests.length, 4);
  assert.throws(() => memoryResult({ summary: 'Missing fields' }));
});

test('sequential notes pass resumes after failure, carries revisions forward and leaves source unchanged', async () => {
  const book = story();
  const calls = [];
  async function request(mode, body) {
    calls.push(body);
    if (calls.length === 2) throw new Error('interrupted');
    return { text: body.passage.trim().replace('red', 'blue') };
  }
  const run = () => prepareRevisions({ ...helpers, book, request, split: sections, size: 500 });
  await assert.rejects(run(), /interrupted/);
  assert.equal(book.review.batch.complete, undefined);
  await run();
  assert.equal(calls.length, 3);
  assert.match(calls[2].context, /blue key/);
  assert.equal(calls[2].notes, book.review.revisionBrief);
  assert.deepEqual(book.outline, story().outline);
  const entry = book.review.batch.chapters.a;
  assert.equal(revisedText(entry.original, entry.parts), 'The blue key.\n\n');
  entry.parts[0].skip = true;
  assert.equal(revisedText(entry.original, entry.parts), entry.original);
  assert.throws(() => revisedText('hello', [{ start: 0, end: 6, text: 'x' }]));
});

test('Open WebUI reads only assistant text from the selected branch and skips reasoning', () => {
  const record = { chat: { title: 'Pier', history: { currentId: 'b', messages: {
    a: { role: 'user', content: 'private instruction' },
    b: { role: 'assistant', parentId: 'a', content: '<think>ignored</think><details type="reasoning">skip</details>At the pier.' },
    c: { role: 'assistant', parentId: 'a', content: 'different branch' },
  } } } };
  assert.deepEqual(chatDrafts([record]), [{ title: 'Pier', text: 'At the pier.' }]);
  assert.throws(() => chatDrafts({}));
});

test('outline updates enrich existing entries and repeated extraction preserves the bible', async () => {
  const { mergeOutlineFacts } = await import('../public/outline-facts.js');
  const bible = { characters: [{ name: 'Nia', arc: 'Find her brother', description: 'Pilot' }] };
  const facts = { characters: [{ name: 'nia', description: 'Owns a key' }], locations: [{ name: 'Wharf', description: 'Tidal' }], themes: ['Home'], events: ['Nia returns'] };
  mergeOutlineFacts(bible, facts, 'Arrival');
  assert.deepEqual(bible.characters, [{ name: 'Nia', arc: 'Find her brother', description: 'Pilot\nOwns a key' }]);
  assert.deepEqual(bible.timeline, ['Arrival — Nia returns']);
  assert.deepEqual(mergeOutlineFacts(bible, facts, 'Arrival'), []);
});
