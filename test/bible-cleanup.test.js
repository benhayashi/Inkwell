import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { identifyCards, applyBibleCullPlan } from '../public/canon.js';
import { cleanupRows, applyRows } from '../public/memory-digest.js';
import { mergeChapterCards } from '../public/story-graph.js';
import { computePanelMetrics } from '../public/panels.js';
import { validateBibleCull, chapterCardsMessages } from '../lib/agents.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitFor(url, child) {
  for (let i = 0; i < 40; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode})`);
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not start in time');
}

test('validateBibleCull and applyBibleCullPlan merge, condense, and cull across characters, locations, and themeLinks while respecting locks', () => {
  const bible = identifyCards({
    characters: [
      { id: 'c-mara', name: 'Mara', role: 'Cartographer', description: 'Long verbose description about Mara.', relationships: [{ target: 'Old Harbor', type: 'ally' }] },
      { id: 'c-mara2', name: 'Mara Vale', role: 'Mapmaker', description: 'Alias entry from chapter 2.' },
      { id: 'c-guard', name: 'Dock Guard', description: 'Appeared once at the gate.' },
      { id: 'c-locked', name: 'Soren', locked: true, description: 'Protected canon.' },
    ],
    locations: [
      { id: 'l-harbor', name: 'Harbor', type: 'Port', description: 'Foggy quay with brass lanterns.' },
      { id: 'l-harbor2', name: 'Old Harbor', type: 'Dock', description: 'Same harbor.' },
    ],
    themeLinks: [
      { id: 't-debt', name: 'Debt of Maps', category: 'Theme', statement: 'Every forged line extracts a real price.', linkedEntities: ['Mara Vale', 'Dock Guard', 'Old Harbor'] },
      { id: 't-echo', name: 'Cost of Forgery', category: 'Theme', statement: 'Forgetting costs twice.', linkedEntities: ['Mara'] },
      { id: 't-minor', name: 'Passing Rain', category: 'Motif / Symbol', statement: 'Wet cobbles.' },
    ],
    themes: ['Debt of Maps', 'Cost of Forgery', 'Passing Rain'],
    graphLayout: { 'c-mara2': { x: 100, y: 120 }, 't-minor': { x: 50, y: 60 } },
  });

  const validated = validateBibleCull({
    summary: 'Merged aliases and pruned minor cameo cards.',
    merges: [
      { group: 'characters', keepId: 'c-mara', removeIds: ['c-mara2'], mergedName: 'Mara Vale', mergedDescription: 'Disgraced royal cartographer.', reason: 'Same character' },
      { group: 'locations', keepId: 'l-harbor', removeIds: ['l-harbor2'], mergedName: '', mergedDescription: 'Fog-bound port with brass lanterns.', reason: 'Duplicate place' },
      { group: 'themeLinks', keepId: 't-debt', removeIds: ['t-echo'], mergedName: '', mergedDescription: 'Every forged map extracts a real price.', reason: 'Overlapping theme' },
      { group: 'characters', keepId: 'c-mara', removeIds: ['c-mara'], mergedName: '', mergedDescription: '', reason: 'Invalid self-merge' },
    ],
    culls: [
      { group: 'characters', id: 'c-guard', reason: 'One-off cameo' },
      { group: 'characters', id: 'c-locked', reason: 'Should be blocked by lock' },
      { group: 'themeLinks', id: 't-minor', reason: 'Incidental motif' },
    ],
    condenses: [
      { group: 'characters', id: 'c-locked', description: 'Should be ignored because locked', reason: 'Locked' },
    ],
    themes: ['Debt of Maps'],
  }, bible, 'all');

  assert.equal(validated.merges.length, 3);
  assert.equal(validated.culls.length, 2);
  assert.ok(!validated.culls.some((c) => c.id === 'c-locked'));
  assert.equal(validated.condenses.length, 0);

  const { bible: next, stats } = applyBibleCullPlan(bible, { ...validated, applyThemes: true });
  assert.equal(stats.merged, 3);
  assert.equal(stats.culled, 2);

  // Characters: Mara Vale kept with Mara as alias, Dock Guard culled, Soren untouched.
  assert.equal(next.characters.length, 2);
  const mara = next.characters.find((c) => c.id === 'c-mara');
  assert.equal(mara.name, 'Mara Vale');
  assert.ok(mara.aliases.includes('Mara'));
  assert.equal(mara.description, 'Disgraced royal cartographer.');
  assert.equal(mara.relationships[0].target, 'Harbor');
  assert.deepEqual(next.graphLayout['c-mara'], { x: 100, y: 120 });
  assert.equal(next.graphLayout['t-minor'], undefined);

  // Locations: merged cleanly.
  assert.equal(next.locations.length, 1);
  assert.deepEqual(next.locations[0].aliases, ['Old Harbor']);

  // Theme links: merged, Dock Guard removed from linkedEntities, Passing Rain culled from themeLinks and themes.
  assert.equal(next.themeLinks.length, 1);
  assert.ok(next.themeLinks[0].linkedEntities.includes('Mara Vale'));
  assert.ok(next.themeLinks[0].linkedEntities.includes('Harbor'));
  assert.ok(!next.themeLinks[0].linkedEntities.includes('Dock Guard'));
  assert.deepEqual(next.themes, ['Debt of Maps']);
});

test('mergeChapterCards respects existingOnly and chapterCardsMessages enforces strict adherence', () => {
  const bible = {
    characters: [{ id: 'c1', name: 'Mara', role: 'Cartographer' }],
    locations: [{ id: 'l1', name: 'Harbor', type: 'Port' }],
    themeLinks: [{ id: 't1', name: 'Debt', category: 'Theme', statement: 'Maps cost blood.' }],
  };
  const { bible: updated } = mergeChapterCards(bible, {
    characters: [
      { name: 'Mara', age: '29', chapterNote: 'Found the compass' },
      { name: 'Unnamed Porter', role: 'Extra' },
    ],
    locations: [{ name: 'Back Alley', type: 'Street' }],
    themeLinks: [{ name: 'Wet Cobbles', category: 'Motif / Symbol' }],
  }, 'ch-2', 'Chapter 2', { existingOnly: true });

  assert.equal(updated.characters.length, 1);
  assert.equal(updated.characters[0].chapterStates['ch-2'].note, 'Found the compass');
  assert.equal(updated.locations.length, 1);
  assert.equal(updated.themeLinks.length, 1);

  const msgs = chapterCardsMessages({
    meta: { title: 'Debt' },
    bible,
    chapter: { title: 'Ch 2' },
    passage: 'Mara walked down the alley.',
    adherence: 'strict',
    existingOnly: true,
  });
  assert.match(msgs[0].content, /STRICT MINIMAL MODE/);
  assert.match(msgs[0].content, /EXISTING CARDS ONLY/);
});

test('cleanupRows and applyRows support themeLinks statements while preserving locked themeLinks', () => {
  const longText = 'A'.repeat(180);
  const bible = {
    themeLinks: [
      { id: 't1', name: 'Debt', statement: longText },
      { id: 't2', name: 'Locked', locked: true, statement: longText },
    ],
  };
  const rows = cleanupRows(bible);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].field, 'themeLinks');
  assert.equal(rows[0].name, 'Debt');

  const next = applyRows(bible, [{ ...rows[0], selected: true, value: 'Short debt rule.' }]);
  assert.equal(next.themeLinks[0].statement, 'Short debt rule.');
  assert.equal(next.themeLinks[1].statement, longText);
});

test('computePanelMetrics handles desktop dock, collapsed edge tab, and narrow drawer transitions', () => {
  const leftDocked = computePanelMetrics({
    room: 1400, available: 960, active: true, narrow: false, left: true, preference: { width: 260, closed: false },
  });
  assert.equal(leftDocked.docked, true);
  assert.equal(leftDocked.state, 'dock');
  assert.equal(leftDocked.showEdgeTab, false);
  assert.equal(leftDocked.nextAvailable, 700);

  const leftCollapsed = computePanelMetrics({
    room: 1400, available: 960, active: true, narrow: false, left: true, preference: { width: 260, closed: true },
  });
  assert.equal(leftCollapsed.docked, false);
  assert.equal(leftCollapsed.state, 'off');
  assert.equal(leftCollapsed.showEdgeTab, true);
  assert.equal(leftCollapsed.nextAvailable, 960);

  const rightDrawer = computePanelMetrics({
    room: 700, available: 260, active: true, narrow: true, left: false, preference: { width: 350, closed: true },
  });
  assert.equal(rightDrawer.drawer, true);
  assert.equal(rightDrawer.state, 'drawer');
  assert.equal(rightDrawer.showEdgeTab, false);
});

test('HTTP endpoints forward adherence/temperature and support /api/bible/cull and themeLinks condense', async (t) => {
  const ollamaPort = await freePort();
  const appPort = await freePort();
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-cull-'));
  const booksDir = path.join(tempRoot, 'books');
  await fs.mkdir(booksDir, { recursive: true });

  const captured = [];
  const ollama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'test-model' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ model_info: { 'llama.context_length': 16384 }, capabilities: ['completion'] }));
    }
    if (req.url === '/api/chat') {
      captured.push(body);
      const sys = body.messages?.[0]?.content || '';
      let content = '';
      if (sys.includes('Condense Story Bible evidence')) {
        content = 'Short thematic rule.';
      } else if (sys.includes('optimizing canon')) {
        content = JSON.stringify({
          summary: 'Condensed 1 card.',
          merges: [],
          culls: [{ group: 'characters', id: 'c-extra', reason: 'Cameo' }],
          condenses: [],
          themes: ['Debt'],
        });
      } else {
        content = JSON.stringify({ summary: 'Extracted', characters: [], locations: [], themeLinks: [] });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: { content } }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => ollama.listen(ollamaPort, '127.0.0.1', r));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(appPort),
      INKWELL_HOST: '127.0.0.1',
      OLLAMA_HOST: `http://127.0.0.1:${ollamaPort}`,
      INKWELL_BOOKS: booksDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill();
    ollama.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/settings`, child);

  const cullRes = await fetch(`${base}/api/bible/cull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'test-model',
      meta: { title: 'Test' },
      scope: 'all',
      adherence: 'strict',
      temperature: 0.05,
      bible: {
        characters: [{ id: 'c-extra', name: 'Extra', description: 'Walked by.' }],
        locations: [],
        themeLinks: [],
        themes: ['Debt', 'Walking'],
      },
    }),
  });
  const cullData = await cullRes.json();
  assert.equal(cullRes.status, 200, JSON.stringify(cullData));
  assert.equal(cullData.culls.length, 1);
  assert.equal(cullData.culls[0].id, 'c-extra');
  assert.equal(captured[0].options.temperature, 0.05);

  const extractRes = await fetch(`${base}/api/bible/extract-chapter-cards`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'test-model',
      meta: { title: 'Test' },
      bible: { characters: [{ name: 'Mara' }] },
      chapter: { id: 'c1', title: 'Ch 1' },
      passage: 'Mara walked in.',
      adherence: 'strict',
      temperature: 0.05,
      existingOnly: true,
    }),
  });
  assert.equal(extractRes.status, 200);
  assert.equal(captured[1].options.temperature, 0.05);
  assert.match(captured[1].messages[0].content, /EXISTING CARDS ONLY/);

  const condenseRes = await fetch(`${base}/api/story/condense`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'test-model',
      field: 'themeLinks',
      name: 'Debt',
      content: 'This is a very long statement that should be shortened by the condense endpoint.',
      temperature: 0.05,
    }),
  });
  assert.equal(condenseRes.status, 200);
  const condensed = await condenseRes.json();
  assert.equal(condensed.text, 'Short thematic rule.');
  assert.equal(captured[2].options.temperature, 0.05);
  assert.ok(captured[2].options.num_predict >= 1024);
});
