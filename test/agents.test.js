import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

import {
  AGENT_LENSES,
  agentPassMessages,
  bibleEditMessages,
  chapterBeatsMessages,
  chapterCardsMessages,
  chapterSplitMessages,
  critiquePassageMessages,
  multiLensPassMessages,
  nextDirectionsMessages,
  revisionPlanMessages,
  validateAgentPass,
  validateBibleEdit,
  validateChapterBeats,
  validateChapterCards,
  validateChapterSplit,
  validateCritique,
  validateMultiLensPass,
  validateNextDirections,
  validateRevisionPlan,
  validateVerification,
  verifyRevisionMessages,
} from '../lib/agents.js';
import { buildWriteMessages } from '../lib/context.js';
import { classifyModel, MODEL_CATEGORIES } from '../lib/model-advisor.js';
import { DEFAULT_SETTINGS } from '../lib/store.js';
import { clearPerfLogs, formatDiagnosticMarkdown, readPerfEntries, recordPerf, summarizePerf } from '../lib/telemetry.js';
import { resolveAutoThink, taskFor } from '../lib/workflow.js';
import { budget, estimatedTokens } from '../public/budget.js';
import {
  grainLimitFor,
  locateFindingSpan,
  packCrossChapterWindows,
  semanticSections,
  splitIntoSceneBlocks,
} from '../public/chunker.js';
import {
  buildStoryGraphModel,
  compileMachineContext,
  mergeChapterCards,
  resolveBibleAtChapter,
} from '../public/story-graph.js';
import { diffStats, wordDiff } from '../public/diff.js';
import {
  buildMemory,
  cleanupReview,
  collectIncludedFindings,
  dismissBatchChapter,
  fingerprint,
  markChapterRevisionApplied,
  prepareRevisions,
  reviewClutterStats,
  runSpecialistDesk,
  setFindingResolved,
  synthesizeRevisionPlan,
} from '../public/editorial.js';
import { sections } from '../public/review.js';

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, child) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Inkwell exited early (${child.exitCode})`);
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 75));
  }
  throw new Error('Timed out waiting for Inkwell');
}

test('agentic prompt contracts and validators enforce strict editorial shapes', () => {
  for (const lens of Object.keys(AGENT_LENSES)) {
    const msgs = agentPassMessages({ lens, context: 'Chapter 1 context', passage: 'Mara opened the door.' });
    assert.equal(msgs.length, 2);
    assert.match(msgs[0].content, new RegExp(AGENT_LENSES[lens].label));
    const parsed = validateAgentPass({
      summary: 'Mara enters the archive.',
      findings: [{ severity: 'HIGH', category: 'Canon', quote: 'opened the door', issue: 'Door was locked.', suggestion: 'Unlock it first.' }],
    }, lens);
    assert.equal(parsed.findings[0].severity, 'high');
    assert.equal(parsed.findings[0].lens, lens);
  }
  assert.throws(() => agentPassMessages({ lens: 'unknown', context: '', passage: 'hi' }), /valid editorial lens/);

  const planMsgs = revisionPlanMessages({
    brief: 'Tighten pacing.',
    chapters: [{ id: 'ch-1', number: 1, title: 'Harbor' }],
    findings: [{ chapterId: 'ch-1', lens: 'pacing', severity: 'high', category: 'Hook', issue: 'Slow start', suggestion: 'Start with the storm.' }],
  });
  assert.match(planMsgs[1].content, /ch-1/);
  const plan = validateRevisionPlan({
    strategy: 'Start scenes later.',
    directives: [
      { chapterId: 'ch-1', priority: 'high', category: 'Hook', directive: 'Open on the storm.', rationale: 'Immediate tension' },
      { chapterId: 'missing', priority: 'low', category: 'Style', directive: 'Keep active voice.', rationale: 'Clarity' },
    ],
  }, ['ch-1']);
  assert.equal(plan.directives[0].chapterId, 'ch-1');
  assert.equal(plan.directives[1].chapterId, 'all');

  const vMsgs = verifyRevisionMessages({ notes: 'Rename key to lantern', original: 'A red key.', revised: 'A red lantern.', context: 'Harbor' });
  assert.match(vMsgs[1].content, /A red lantern/);
  assert.equal(validateVerification({ passed: true, verdict: 'passed', issues: [], repairNote: '' }).passed, true);
  const failed = validateVerification({ passed: false, verdict: 'needs_repair', issues: ['Missed rename'], repairNote: 'Change key to lantern.' });
  assert.equal(failed.passed, false);
  assert.equal(failed.repairNote, 'Change key to lantern.');

  const cMsgs = critiquePassageMessages({ meta: { title: 'Fog', pov: 'First', tense: 'Past' }, bible: {}, chapter: { title: 'One' }, selection: 'He walked slowly.' });
  assert.match(cMsgs[1].content, /He walked slowly/);
  const crit = validateCritique({ strengths: 'Clear action.', notes: [{ category: 'Line', issue: 'Adverb', directive: 'Replace walked slowly with limped.' }] });
  assert.equal(crit.notes.length, 1);

  const bMsgs = chapterBeatsMessages({ meta: { title: 'Fog' }, bible: {}, chapter: { title: 'Two' }, previousSummary: 'Arrival.' });
  assert.match(bMsgs[1].content, /Arrival\./);
  const beats = validateChapterBeats({ summary: 'Mara searches the vault.', beats: ['Finds the ledger', 'Hears footsteps'] });
  assert.equal(beats.beats.length, 2);
});

test('diff utility escapes HTML, computes word deltas, and falls back for heavy rewrites', () => {
  const inline = wordDiff('The <red> key sat here.', 'The <blue> key sat here.');
  assert.match(inline, /<del>&lt;red&gt;<\/del><ins>&lt;blue&gt;<\/ins>/);
  const block = wordDiff('One two three four five.', 'Completely unrelated sentence with new words.');
  assert.match(block, /diffblock/);
  assert.deepEqual(diffStats('The red key', 'The blue lantern'), { added: 2, removed: 2, unchanged: 1 });
});

test('context engine marks completed vs remaining beats when beatDone is present', () => {
  const msgs = buildWriteMessages({
    meta: { title: 'Fog', pov: 'Third', tense: 'Past' },
    bible: {},
    chapter: { title: 'One', summary: 'Harbor', beats: ['Arrive', 'Find key'], beatDone: [true, false] },
    action: 'continue',
  });
  assert.match(msgs[0].content, /\[done\] Arrive/);
  assert.match(msgs[0].content, /\[remaining\] Find key/);
});

test('specialist desk checkpoints findings and bounded verifier performs at most one repair', async () => {
  const book = {
    review: { brief: 'Check continuity.', revisionBrief: 'Change red to blue.' },
    bible: {},
    outline: { chapters: [{ id: 'ch-1', title: 'Early', content: 'The red key.\n\n' }] },
  };
  const b = { model: 'local', output: 2048, context: 8192 };
  const calls = [];
  let deskFail = true;
  await assert.rejects(runSpecialistDesk({
    book, b, lenses: ['continuity', 'pacing'], scope: '',
    chunks: ch => sections(ch.content, 200),
    contextFor: () => 'context',
    save: async () => {},
    progress() {},
    basis: 'b1',
    request: async (_mode, body) => {
      calls.push(body);
      if (body.lens === 'pacing' && deskFail) { deskFail = false; throw new Error('transient'); }
      return {
        summary: 'Short scene.',
        findings: [{ severity: 'high', category: 'Canon', quote: 'red key', issue: 'Should be blue', suggestion: 'Use blue' }],
      };
    },
  }), /transient/);
  assert.equal(calls.length, 2);
  await runSpecialistDesk({
    book, b, lenses: ['continuity', 'pacing'], scope: '',
    chunks: ch => sections(ch.content, 200),
    contextFor: () => 'context',
    save: async () => {},
    progress() {},
    basis: 'b1',
    request: async (_mode, body) => {
      calls.push(body);
      return {
        summary: 'Short scene.',
        findings: [{ severity: 'high', category: 'Canon', quote: 'red key', issue: 'Should be blue', suggestion: 'Use blue' }],
      };
    },
  });
  // Only the failed pacing pass re-ran; continuity was checkpointed.
  assert.equal(calls.length, 3);
  const included = collectIncludedFindings(book);
  assert.equal(included.length, 2);

  let reviseCount = 0;
  await prepareRevisions({
    book, b, size: 500, scope: '', split: sections, basis: 'b1',
    verify: true, verifyBudget: b,
    save: async () => {},
    progress() {},
    request: async (action) => {
      if (action === 'revise') {
        reviseCount++;
        return { text: reviseCount === 1 ? 'The red key.' : 'The blue key.' };
      }
      if (action === 'verify') {
        return { passed: false, verdict: 'needs_repair', issues: ['Still red'], repairNote: 'Replace red with blue.' };
      }
      throw new Error('Unexpected action ' + action);
    },
  });
  assert.equal(reviseCount, 2);
  assert.equal(book.review.batch.chapters['ch-1'].parts[0].text, 'The blue key.');
  assert.equal(book.review.batch.chapters['ch-1'].parts[0].verification.status, 'repaired');
});

test('workflow task routing and HTTP boundary endpoints for agentic review and write tools', async (t) => {
  assert.equal(taskFor('/api/review/agent-pass'), 'review');
  assert.equal(taskFor('/api/review/plan-revisions'), 'review');
  assert.equal(taskFor('/api/review/verify'), 'review');
  assert.equal(taskFor('/api/write/critique'), 'review');
  assert.equal(taskFor('/api/plan/chapter-beats'), 'plan');

  const stubPort = await freePort();
  const appPort = await freePort();
  const booksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-agents-'));

  const stub = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ models: [{ name: 'stand-in:latest' }] }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const sys = body.messages?.[0]?.content || '';
    res.setHeader('Content-Type', 'application/json');
    let payload;
    if (sys.includes('You are a specialist')) {
      payload = { summary: 'Mara arrives.', findings: [{ severity: 'medium', category: 'Voice', quote: 'wet stones', issue: 'Repetitive', suggestion: 'Vary noun' }] };
    } else if (sys.includes('managing editor')) {
      payload = { strategy: 'Tighten diction.', directives: [{ chapterId: 'ch-1', priority: 'medium', category: 'Voice', directive: 'Vary stones.', rationale: 'Avoid echo' }] };
    } else if (sys.includes('editorial verifier')) {
      payload = { passed: true, verdict: 'passed', issues: [], repairNote: '' };
    } else if (sys.includes('critiquing a selected passage')) {
      payload = { strengths: 'Strong imagery.', notes: [{ category: 'Line', issue: 'Echo', directive: 'Cut second stones.' }] };
    } else if (sys.includes('scene beats')) {
      payload = { summary: 'Mara lands.', beats: ['Steps ashore', 'Hides map'] };
    } else {
      payload = { recap: 'Mara arrives.', flow: 'Sets up harbor.', continuity: '', edit: 'Tighten opening.' };
    }
    res.end(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(payload) }, done_reason: 'stop', eval_count: 42 }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(appPort),
      INKWELL_HOST: '127.0.0.1',
      OLLAMA_HOST: `http://127.0.0.1:${stubPort}`,
      INKWELL_BOOKS: path.join(booksDir, 'books'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill();
    stub.close();
    await fs.rm(booksDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models`, child);

  const post = (p, body) => fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const passRes = await post('/api/review/agent-pass', { model: 'stand-in:latest', lens: 'voice', context: 'Ctx', passage: 'Wet stones.' });
  assert.equal(passRes.status, 200, await passRes.clone().text());
  assert.equal((await passRes.json()).findings[0].lens, 'voice');

  const planRes = await post('/api/review/plan-revisions', {
    model: 'stand-in:latest', brief: 'Tighten',
    chapters: [{ id: 'ch-1', number: 1, title: 'Harbor' }],
    findings: [{ chapterId: 'ch-1', lens: 'voice', severity: 'medium', category: 'Voice', issue: 'Echo', suggestion: 'Vary' }],
  });
  assert.equal(planRes.status, 200);
  assert.equal((await planRes.json()).directives[0].chapterId, 'ch-1');

  const verifyRes = await post('/api/review/verify', { model: 'stand-in:latest', notes: 'Vary', original: 'Wet stones.', revised: 'Slick stones.', context: '' });
  assert.equal(verifyRes.status, 200);
  assert.equal((await verifyRes.json()).passed, true);

  const critRes = await post('/api/write/critique', { model: 'stand-in:latest', meta: {}, bible: {}, chapter: {}, selection: 'Wet stones.' });
  assert.equal(critRes.status, 200);
  assert.equal((await critRes.json()).notes[0].category, 'Line');

  const beatsRes = await post('/api/plan/chapter-beats', { model: 'stand-in:latest', meta: {}, bible: {}, chapter: { title: 'Harbor' } });
  assert.equal(beatsRes.status, 200);
  assert.equal((await beatsRes.json()).beats.length, 2);

  const secRes = await post('/api/review/section', { model: 'stand-in:latest', context: 'Ctx', passage: 'Wet stones.' });
  assert.equal(secRes.status, 200);
  assert.equal((await secRes.json()).recap, 'Mara arrives.');
});

test('review budget defaults to 4096, respects higher num_predict, and auto-think suppresses thinking on memory', async (t) => {
  assert.equal(budget({}, 'review', 'qwen4:latest').output, 4096);
  assert.equal(budget({}, 'refine', 'qwen4:latest').output, 4096);
  assert.equal(budget({}, 'refine', 'qwen4:latest').context, 16384);
  assert.equal(budget({}, 'draft', 'qwen4:latest').output, 700);
  assert.equal(budget({ generation: { num_predict: 8192 } }, 'review', 'qwen4:latest').output, 8192);
  assert.equal(budget({ profiles: { review: { context: 30000, output: 2000, model: 'qwen4:latest', thinking: 'auto' } } }, 'review', 'qwen4:latest').output, 2000);

  const qwen4Info = { thinking: [false, 'off', 'low', 'high', 'xhigh'], defaultThink: 'high' };
  assert.equal(resolveAutoThink(qwen4Info, { preferNoThink: true }), false);
  assert.equal(resolveAutoThink(qwen4Info, { preferLowThink: true }), 'low');
  assert.equal(resolveAutoThink(qwen4Info, {}), undefined);

  const stubPort = await freePort();
  const appPort = await freePort();
  const booksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-think-'));
  const chatCalls = [];

  const stub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen4:latest' }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({
        capabilities: ['completion', 'thinking'],
        thinking: { values: qwen4Info.thinking, default: qwen4Info.defaultThink },
        model_info: { 'general.architecture': 'qwen4exp', 'qwen4exp.context_length': 1048576 },
      }));
    }
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    chatCalls.push(body);
    if (body.think !== false) {
      return res.end(JSON.stringify({
        message: { role: 'assistant', content: '', thinking: 'long internal reasoning...' },
        done_reason: 'length',
        eval_count: 2000,
      }));
    }
    const isRevise = body.messages?.[0]?.content?.includes('line editor');
    if (isRevise) {
      return res.end(JSON.stringify({
        message: { role: 'assistant', content: 'Mara stepped onto the rain-slicked pier.' },
        done_reason: 'stop',
        eval_count: 14,
      }));
    }
    const mem = { summary: 'Mara arrives.', characters: 'Mara', ages: '', locations: 'Harbor', details: 'Map', plot: 'Arrival', style: 'Third past' };
    return res.end(JSON.stringify({
      message: { role: 'assistant', content: JSON.stringify(mem) },
      done_reason: 'stop',
      eval_count: 180,
    }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(appPort),
      INKWELL_HOST: '127.0.0.1',
      OLLAMA_HOST: `http://127.0.0.1:${stubPort}`,
      INKWELL_BOOKS: path.join(booksDir, 'books'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill();
    stub.close();
    await fs.rm(booksDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models`, child);

  // Under auto mode, /api/review/memory automatically sends think:false for qwen4
  const memOk = await fetch(`${base}/api/review/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen4:latest', context: 'Chapter 1', passage: 'Mara stepped onto the pier.' }),
  });
  assert.equal(memOk.status, 200);
  assert.equal((await memOk.json()).summary, 'Mara arrives.');
  assert.equal(chatCalls.at(-1).think, false);

  // Under auto mode, /api/review/revise caps thinking to 'low' first, then retries once with think:false if truncated
  const beforeRevise = chatCalls.length;
  const revOk = await fetch(`${base}/api/review/revise`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen4:latest',
      context: 'Chapter 1',
      notes: 'Make the pier rain-slicked.',
      passage: 'Mara stepped onto the pier.',
    }),
  });
  assert.equal(revOk.status, 200);
  assert.equal((await revOk.json()).text, 'Mara stepped onto the rain-slicked pier.');
  const revCalls = chatCalls.slice(beforeRevise);
  assert.equal(revCalls.length, 2);
  assert.equal(revCalls[0].think, 'low');
  assert.equal(revCalls[1].think, false);

  // If the user explicitly set thinking: 'high' with low output tokens, surface a clear 502 diagnostic
  const saveRes = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profiles: { review: { model: 'qwen4:latest', context: 30000, output: 2000, thinking: 'high' } },
    }),
  });
  assert.equal(saveRes.status, 200);
  const memFail = await fetch(`${base}/api/review/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen4:latest', context: 'Chapter 1', passage: 'Mara stepped onto the pier.' }),
  });
  const errText = await memFail.text();
  assert.equal(memFail.status, 502, errText);
  const errBody = JSON.parse(errText);
  assert.match(errBody.error, /thinking consumed/i);
});

test('large finding sets (236 across 8 chapters) prioritize high severity and run map-reduce plan synthesis', async (t) => {
  const findings236 = Array.from({ length: 236 }, (_, i) => ({
    chapterId: `ch-${(i % 8) + 1}`,
    lens: 'pacing',
    severity: i === 235 ? 'high' : i % 3 === 0 ? 'medium' : 'low',
    category: i === 235 ? 'CriticalCanon' : 'Pacing',
    issue: `Issue ${i}`,
    suggestion: `Fix ${i}`,
  }));
  const msg = revisionPlanMessages({
    brief: 'Tighten.',
    chapters: [{ id: 'ch-8', number: 8, title: 'Ch 8' }],
    findings: findings236,
    maxDirectives: 5,
    mode: 'chapter',
  });
  // Critical finding #235 must be prioritized ahead of low/medium findings
  assert.match(msg[1].content, /CriticalCanon/);
  assert.match(msg[0].content, /at most 5 merged/);

  const book = {
    review: { brief: 'Tighten arc.', desk: {} },
    outline: { chapters: Array.from({ length: 8 }, (_, i) => ({ id: `ch-${i + 1}`, title: `Chapter ${i + 1}`, content: 'x' })) },
  };
  for (let c = 0; c < 8; c++) {
    const chId = `ch-${c + 1}`;
    const count = c < 4 ? 30 : 29;
    book.review.desk[chId] = {
      lenses: {
        pacing: {
          parts: [{
            start: 0, end: 1, summary: 's',
            findings: Array.from({ length: count }, (_, j) => ({
              id: `${chId}-${j}`, lens: 'pacing', severity: j === 0 ? 'high' : 'medium',
              category: 'Hook', quote: 'q', issue: `i-${c}-${j}`, suggestion: `s-${c}-${j}`, included: true,
            })),
          }],
        },
      },
    };
  }
  const reqs = [];
  const plan = await synthesizeRevisionPlan({
    book,
    b: { model: 'qwen4:latest' },
    scope: '',
    progress() {},
    save: async () => {},
    request: async (action, body) => {
      assert.equal(action, 'plan-revisions');
      reqs.push(body);
      if (body.mode === 'chapter') {
        return {
          strategy: `Focus ${body.chapters[0].title}`,
          directives: [{ chapterId: body.chapters[0].id, priority: 'high', category: 'Hook', directive: `Fix ${body.chapters[0].id}`, rationale: 'arc', approved: true }],
        };
      }
      assert.equal(body.mode, 'reduce');
      return {
        strategy: 'Cohesive book-wide tightening.',
        directives: [{ chapterId: 'all', priority: 'high', category: 'Voice', directive: 'Cut filter words globally.', rationale: 'pace', approved: true }],
      };
    },
  });
  assert.equal(reqs.filter(r => r.mode === 'chapter').length, 8);
  assert.equal(reqs.filter(r => r.mode === 'reduce').length, 1);
  assert.equal(plan.strategy, 'Cohesive book-wide tightening.');
  assert.equal(plan.directives.length, 9);
  assert.equal(plan.directives[0].chapterId, 'all');
  assert.ok(plan.directives.some(d => d.chapterId === 'ch-8'));

  // HTTP boundary: /api/review/plan-revisions sends think:false under auto on qwen4 and allows empty directives in reduce mode
  const stubPort = await freePort();
  const appPort = await freePort();
  const booksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-plan-reduce-'));
  const chatCalls = [];
  const stub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen4:latest' }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({
        capabilities: ['completion', 'thinking'],
        thinking: { values: [false, 'off', 'low', 'high', 'xhigh'], default: 'high' },
        model_info: { 'general.architecture': 'qwen4exp', 'qwen4exp.context_length': 1048576 },
      }));
    }
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    chatCalls.push(body);
    return res.end(JSON.stringify({
      message: { role: 'assistant', content: JSON.stringify({ strategy: 'Overall pacing tightened.', directives: [] }) },
      done_reason: 'stop',
      eval_count: 25,
    }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(appPort),
      INKWELL_HOST: '127.0.0.1',
      OLLAMA_HOST: `http://127.0.0.1:${stubPort}`,
      INKWELL_BOOKS: path.join(booksDir, 'books'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill();
    stub.close();
    await fs.rm(booksDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models`, child);

  const res = await fetch(`${base}/api/review/plan-revisions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen4:latest',
      brief: 'Tighten.',
      mode: 'reduce',
      maxDirectives: 3,
      chapters: [{ id: 'ch-1', number: 1, title: 'Harbor' }],
      findings: [{ chapterId: 'ch-1', lens: 'plan', severity: 'high', category: 'Hook', issue: 'Slow', suggestion: 'Start later' }],
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const out = await res.json();
  assert.equal(out.strategy, 'Overall pacing tightened.');
  assert.deepEqual(out.directives, []);
  assert.equal(chatCalls[0].think, false);
  assert.equal(chatCalls[0].format.properties.directives.maxItems, 3);
});

test('onlyMissing memory skips edited earlier chapters, stale revisions refresh cleanly, resolved findings stay excluded, and AI Bible editor preserves looks', async (t) => {
  // 1. buildMemory with onlyMissing: true and scope skips already-memorized Chapter 1 even if edited
  const book = {
    review: {
      revisionBrief: 'Tighten prose.',
      memory: {
        'ch-1': { key: 'old', source: 'stale', done: 1, total: 1, facts: { summary: 'Existing ch1', characters: 'Mara', ages: '', locations: 'Pier', details: '', plot: '', style: '' } },
      },
      desk: {
        'ch-1': {
          lenses: {
            pacing: {
              parts: [{
                start: 0, end: 10, summary: 's',
                findings: [
                  { id: 'f1', lens: 'pacing', severity: 'high', category: 'Hook', quote: 'a', issue: 'i1', suggestion: 's1', included: true, resolved: true },
                  { id: 'f2', lens: 'pacing', severity: 'medium', category: 'Flow', quote: 'b', issue: 'i2', suggestion: 's2', included: true },
                ],
              }],
            },
          },
        },
      },
    },
    bible: {},
    outline: {
      chapters: [
        { id: 'ch-1', title: 'Ch 1', content: 'Edited chapter one prose.' },
        { id: 'ch-2', title: 'Ch 2', content: 'Chapter two prose.' },
      ],
    },
  };
  assert.deepEqual(collectIncludedFindings(book).map(f => f.id), ['f2']);

  const memCalls = [];
  await buildMemory({
    book,
    b: { model: 'local', context: 8192, output: 2048 },
    chunks: ch => sections(ch.content, 500),
    save: async () => {},
    progress() {},
    onlyMissing: true,
    scope: 'ch-2',
    request: async (_mode, body) => {
      memCalls.push(body);
      return { summary: 'Ch2 summary', characters: 'Mara, Iven', ages: '', locations: 'Tower', details: '', plot: '', style: '' };
    },
  });
  assert.equal(memCalls.length, 1);
  assert.match(memCalls[0].passage, /Chapter two prose/);

  // 2. prepareRevisions automatically refreshes a chapter entry when its text changed (no thrown error)
  book.review.batch = {
    key: 'old-key',
    notes: 'Old',
    model: 'local',
    complete: true,
    chapters: {
      'ch-2': { original: 'Previous draft text.', parts: [{ start: 0, end: 20, text: 'Old rev' }], total: 1 },
    },
  };
  const origConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  try {
    await prepareRevisions({
      book,
      b: { model: 'local', context: 8192, output: 2048 },
      size: 500,
      scope: 'ch-2',
      split: sections,
      basis: 'b1',
      save: async () => {},
      progress() {},
      request: async () => ({ text: 'Freshly revised chapter two prose.' }),
    });
  } finally {
    globalThis.confirm = origConfirm;
  }
  assert.equal(book.review.batch.chapters['ch-2'].original, 'Chapter two prose.');
  assert.equal(book.review.batch.chapters['ch-2'].parts[0].text, 'Freshly revised chapter two prose.');

  // 3. AI Story Bible contracts preserve picture-book character look & route via review task
  assert.equal(taskFor('/api/bible/ai-edit'), 'review');
  const existingBible = {
    characters: [{ name: 'Mila', role: 'protagonist', description: 'Curious girl', look: 'red rain boots and yellow scarf' }],
    locations: [],
    themes: ['Home'],
    timeline: [],
    tone: 'Warm',
  };
  const msgs = bibleEditMessages({ meta: { title: 'Rain' }, bible: existingBible, instruction: 'Add her brother Tomas.' });
  assert.match(msgs[1].content, /Add her brother Tomas/);
  const updated = validateBibleEdit({
    summary: 'Added Tomas.',
    characters: [
      { name: 'mila', role: 'protagonist', description: 'Brave girl', arc: 'Learns trust' },
      { name: 'Tomas', role: 'supporting', description: 'Older brother', arc: 'Protects Mila' },
    ],
    locations: [{ name: 'Staircase', description: 'Winding oak stairs' }],
    themes: ['Home', 'Trust'],
    timeline: ['Ch 1 — Storm begins'],
    tone: 'Warm and crisp',
    styleGuide: 'Short sentences',
    runningSummary: 'Mila and Tomas climb.',
  }, existingBible);
  assert.equal(updated.bible.characters[0].look, 'red rain boots and yellow scarf');
  assert.equal(updated.bible.characters.length, 2);

  // HTTP boundary test for POST /api/bible/ai-edit
  const stubPort = await freePort();
  const appPort = await freePort();
  const booksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-bible-ai-'));
  const stub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'stand-in:latest' }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion'] }));
    for await (const _ of req) {}
    return res.end(JSON.stringify({
      message: {
        role: 'assistant',
        content: JSON.stringify({
          summary: 'Added Iven.',
          characters: [
            { name: 'Mila', role: 'protagonist', description: 'Curious girl', arc: '' },
            { name: 'Iven', role: 'supporting', description: 'Mapkeeper', arc: '' },
          ],
          locations: [{ name: 'Harbor', description: 'Tidal wharf' }],
          themes: ['Memory'],
          timeline: ['Ch 1 — Arrival'],
          tone: 'Quiet',
          styleGuide: 'Lean prose',
          runningSummary: 'Mila meets Iven.',
        }),
      },
      done_reason: 'stop',
      eval_count: 60,
    }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: { ...process.env, PORT: String(appPort), INKWELL_HOST: '127.0.0.1', OLLAMA_HOST: `http://127.0.0.1:${stubPort}`, INKWELL_BOOKS: path.join(booksDir, 'books') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { child.kill(); stub.close(); await fs.rm(booksDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models`, child);

  const res = await fetch(`${base}/api/bible/ai-edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'stand-in:latest', meta: { title: 'Harbor' }, bible: existingBible, instruction: 'Add Iven and Harbor.' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const data = await res.json();
  assert.equal(data.summary, 'Added Iven.');
  assert.equal(data.bible.characters[0].look, 'red rain boots and yellow scarf');
  assert.equal(data.bible.characters[1].name, 'Iven');
});

test('editorial cleanup lifecycle handles post-apply resolution, undo, pruning, stale replacement, and memory safety', async () => {
  const ch1Text = 'Chapter one original.';
  const ch2Text = 'Chapter two original.';
  const ch3Text = 'Chapter three original.';
  const memSnapshot = { 'ch-1': { source: fingerprint(ch1Text), done: 1, total: 1, facts: { summary: 'Ch1 memory' } } };
  const book = {
    bible: {},
    outline: {
      chapters: [
        { id: 'ch-1', title: 'One', content: ch1Text },
        { id: 'ch-2', title: 'Two', content: ch2Text },
        { id: 'ch-3', title: 'Three', content: ch3Text },
      ],
    },
    review: {
      brief: 'Keep voice tight.',
      revisionBrief: 'Tighten prose.',
      memory: structuredClone(memSnapshot),
      desk: {
        'ch-1': {
          source: fingerprint(ch1Text),
          lenses: {
            continuity: {
              total: 1,
              parts: [{
                start: 0,
                end: ch1Text.length,
                findings: [
                  { id: 'f-1', severity: 'high', category: 'Canon', issue: 'Issue 1', suggestion: 'Fix 1', included: true },
                  { id: 'f-2', severity: 'low', category: 'Style', issue: 'Excluded', suggestion: 'Ignore', included: false },
                  { id: 'f-3', severity: 'medium', category: 'Note', issue: 'Manual', suggestion: 'Done', included: false, resolved: true },
                ],
              }],
            },
            pacing: {
              total: 1,
              parts: [{
                start: 0,
                end: ch1Text.length,
                findings: [
                  { id: 'f-4', severity: 'medium', category: 'Pacing', issue: 'Slow', suggestion: 'Trim', included: true },
                ],
              }],
            },
          },
        },
        'ch-2': {
          source: fingerprint(ch2Text),
          lenses: {
            voice: {
              total: 1,
              parts: [{
                start: 0,
                end: ch2Text.length,
                findings: [
                  { id: 'f-5', severity: 'high', category: 'Voice', issue: 'Flat', suggestion: 'Sharpen', included: true },
                ],
              }],
            },
          },
        },
      },
      plan: {
        strategy: 'Tighten scenes.',
        directives: [
          { chapterId: 'ch-1', priority: 'high', category: 'Canon', directive: 'Fix ch1 canon', approved: true },
          { chapterId: 'ch-2', priority: 'high', category: 'Voice', directive: 'Sharpen ch2', approved: true },
          { chapterId: 'all', priority: 'medium', category: 'Style', directive: 'Trim adverbs', approved: true },
          { chapterId: 'deleted-ch', priority: 'low', category: 'Old', directive: 'Orphaned', approved: true },
        ],
      },
      batch: {
        key: 'batch-1',
        notes: 'Tighten prose.',
        model: 'local',
        chapters: {
          'ch-1': { original: ch1Text, total: 1, parts: [{ start: 0, end: ch1Text.length, text: 'Chapter one revised.' }] },
          'ch-2': { original: ch2Text, total: 1, parts: [{ start: 0, end: ch2Text.length, text: 'Chapter two revised.' }] },
          'ch-3': { original: 'Old outdated text.', total: 1, parts: [{ start: 0, end: 18, text: 'Outdated revision.' }] },
        },
      },
      chapters: {
        'ch-1': { source: fingerprint(ch1Text), brief: 'Keep voice tight.', parts: [], total: 1 },
        'ch-2': { source: fingerprint('stale ch2'), brief: 'Keep voice tight.', parts: [], total: 1 },
      },
      savedNotes: {
        'ch-1': 'Old note 1',
        'ch-2': 'Old note 2',
      },
    },
  };

  // Apply Chapter 1: resolves included ch-1 findings, leaves excluded & manual untouched,
  // completes ch-1 directive, keeps 'all' directive active until all chapters applied, clears classic/savedNotes.
  book.outline.chapters[0].content = 'Chapter one revised.';
  const c1 = markChapterRevisionApplied(book, 'ch-1', { undo: false, autoClean: true });
  assert.equal(c1.resolvedFindings, 2);
  assert.equal(c1.completedDirectives, 1);
  assert.equal(c1.clearedReports, 1);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].resolved, true);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].resolvedByRevision, 'batch-1');
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[1].resolved, undefined);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[2].resolvedByRevision, undefined);
  assert.equal(book.review.plan.directives[0].completed, true);
  assert.equal(book.review.plan.directives[2].completed, undefined);
  assert.equal(book.review.chapters['ch-1'], undefined);
  assert.equal(book.review.savedNotes['ch-1'], undefined);

  // Undo Chapter 1: reopens only findings/directives tied to batch-1.
  book.outline.chapters[0].content = ch1Text;
  const u1 = markChapterRevisionApplied(book, 'ch-1', { undo: true, autoClean: true });
  assert.equal(u1.resolvedFindings, 2);
  assert.equal(u1.completedDirectives, 1);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].resolved, undefined);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].included, true);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[2].resolved, true);
  assert.equal(book.review.plan.directives[0].completed, undefined);

  // Re-apply ch-1, ch-2, and ch-3 to verify 'all' directive completes when all non-empty chapters are applied.
  book.review.batch.chapters['ch-3'] = { original: ch3Text, total: 1, parts: [{ start: 0, end: ch3Text.length, text: 'Chapter three revised.' }] };
  book.outline.chapters[0].content = 'Chapter one revised.';
  markChapterRevisionApplied(book, 'ch-1', { undo: false, autoClean: true });
  book.outline.chapters[1].content = 'Chapter two revised.';
  markChapterRevisionApplied(book, 'ch-2', { undo: false, autoClean: true });
  assert.equal(book.review.chapters['ch-2'], undefined);
  assert.equal(book.review.savedNotes, undefined);
  assert.equal(book.review.plan.directives[2].completed, undefined);
  book.outline.chapters[2].content = 'Chapter three revised.';
  markChapterRevisionApplied(book, 'ch-3', { undo: false, autoClean: true });
  assert.equal(book.review.plan.directives[2].completed, true);

  // Undo ch-1 again so 'all' directive reopens while ch-2 remains applied and ch-3 becomes stale.
  book.outline.chapters[0].content = ch1Text;
  markChapterRevisionApplied(book, 'ch-1', { undo: true, autoClean: true });
  assert.equal(book.review.plan.directives[2].completed, undefined);
  book.outline.chapters[2].content = 'Chapter three edited by hand.';
  // Seed a stale classic report and saved note on ch-3 to verify cleanupReview('finished') clears them.
  book.review.chapters['ch-3'] = { source: fingerprint('stale ch3'), brief: 'Keep voice tight.', parts: [], total: 1 };
  book.review.savedNotes = { 'ch-3': 'Old note 3' };

  // Check clutter stats before cleanup.
  const stats = reviewClutterStats(book);
  assert.equal(stats.appliedRevisions, 1); // ch-2
  assert.equal(stats.staleRevisions, 1); // ch-3
  assert.equal(stats.pendingRevisions, 1); // ch-1
  assert.equal(stats.completedDirectives, 2); // ch-2 + orphaned deleted-ch
  assert.equal(stats.activeDirectives, 2); // ch-1 + all
  assert.equal(stats.resolvedFindings, 2); // f-3 (manual) + f-5 (applied ch-2)
  assert.equal(stats.openFindings, 3); // f-1, f-2, f-4
  assert.equal(stats.staleClassicReports, 1); // ch-3
  assert.equal(stats.savedNotes, 1); // ch-3

  // cleanupReview('finished') removes applied/stale revisions, completed/orphaned directives,
  // resolved findings, stale classic reports, and savedNotes — while keeping pending ch-1,
  // active directives, open findings, pass.parts slots, and Story Memory.
  const cleaned = cleanupReview(book, 'finished');
  assert.equal(cleaned.removedRevisions, 2);
  assert.equal(cleaned.removedDirectives, 2);
  assert.equal(cleaned.removedFindings, 2);
  assert.equal(cleaned.removedReports, 1);
  assert.equal(cleaned.removedSavedNotes, 1);
  assert.ok(book.review.batch.chapters['ch-1']);
  assert.equal(book.review.batch.chapters['ch-2'], undefined);
  assert.equal(book.review.batch.chapters['ch-3'], undefined);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts.length, 1); // part slot preserved!
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings.length, 2); // f-1 & f-2 kept
  assert.equal(book.review.desk['ch-2'], undefined); // cleared chapter removed
  assert.equal(book.review.plan.directives.length, 2); // ch-1 & all kept
  assert.equal(book.review.savedNotes, undefined);
  assert.deepEqual(book.review.memory, memSnapshot);

  // setFindingResolved toggles resolved cleanly.
  assert.equal(setFindingResolved(book, 'ch-1', 'f-1', true), true);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].resolved, true);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].included, false);
  assert.equal(setFindingResolved(book, 'ch-1', 'f-1', false), true);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].resolved, undefined);
  assert.equal(book.review.desk['ch-1'].lenses.continuity.parts[0].findings[0].included, true);
  assert.equal(setFindingResolved(book, 'ch-1', 'missing-id', true), false);

  // dismissBatchChapter removes single entry and prunes resolved findings / drops empty batch.
  setFindingResolved(book, 'ch-1', 'f-1', true);
  const dismissed = dismissBatchChapter(book, 'ch-1', { purgeResolved: true });
  assert.equal(dismissed.removedRevisions, 1);
  assert.equal(dismissed.removedFindings, 1);
  assert.equal(book.review.batch, undefined);

  // prepareRevisions skips completed directives and silently replaces a stale batch without confirm.
  const origConfirm = globalThis.confirm;
  globalThis.confirm = () => { throw new Error('Should not prompt for stale-only batch'); };
  try {
    book.review.batch = {
      key: 'old-stale',
      notes: 'Old',
      model: 'local',
      chapters: { 'ch-1': { original: 'no longer matching', total: 1, parts: [{ start: 0, end: 18, text: 'x' }] } },
    };
    book.review.plan.directives.push({ chapterId: 'ch-1', priority: 'low', category: 'Done', directive: 'SKIP_ME', approved: true, completed: true });
    let capturedNotes = '';
    await prepareRevisions({
      book,
      b: { model: 'local', output: 2048, context: 8192 },
      size: 500,
      scope: 'ch-1',
      split: sections,
      basis: 'b1',
      save: async () => {},
      progress() {},
      request: async (_action, body) => {
        capturedNotes = body.notes;
        return { text: 'Updated.' };
      },
    });
    assert.doesNotMatch(capturedNotes, /SKIP_ME/);
    assert.match(capturedNotes, /Fix ch1 canon/);
  } finally {
    globalThis.confirm = origConfirm;
  }

  // cleanupReview('chapter') clears only target chapter while keeping memory and other chapters.
  book.review.desk['ch-2'] = {
    source: fingerprint(book.outline.chapters[1].content),
    lenses: { voice: { total: 1, parts: [{ start: 0, end: 5, findings: [{ id: 'f-keep', severity: 'low', issue: 'Keep', suggestion: 'Keep' }] }] } },
  };
  const chCleared = cleanupReview(book, 'chapter', 'ch-1');
  assert.equal(chCleared.removedRevisions, 1);
  assert.ok(book.review.desk['ch-2']);
  assert.equal(book.review.desk['ch-1'], undefined);
  assert.deepEqual(book.review.memory, memSnapshot);

  // cleanupReview('all') resets desk/plan/batch/chapters/savedNotes while keeping brief & memory.
  const allCleared = cleanupReview(book, 'all');
  assert.ok(allCleared.total > 0);
  assert.equal(book.review.batch, undefined);
  assert.equal(book.review.plan, undefined);
  assert.equal(book.review.desk, undefined);
  assert.equal(book.review.chapters, undefined);
  assert.equal(book.review.brief, 'Keep voice tight.');
  assert.deepEqual(book.review.memory, memSnapshot);
});

test('editor fullWidth defaults to true and merges cleanly with legacy settings.json', async (t) => {
  assert.equal(DEFAULT_SETTINGS.editor.fullWidth, true);

  const appPort = await freePort();
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-width-'));
  const booksDir = path.join(tempRoot, 'books');
  await fs.mkdir(booksDir, { recursive: true });
  await fs.writeFile(path.join(tempRoot, 'settings.json'), JSON.stringify({ editor: { measure: 84 } }));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: { ...process.env, PORT: String(appPort), INKWELL_HOST: '127.0.0.1', INKWELL_BOOKS: booksDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/settings`, child);

  const initial = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(initial.editor.fullWidth, true);
  assert.equal(initial.editor.measure, 84);

  const updated = await (await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...initial, editor: { ...initial.editor, fullWidth: false } }),
  })).json();
  assert.equal(updated.editor.fullWidth, false);
  assert.equal(updated.editor.measure, 84);
});

test('semantic multi-grain chunking, cross-chapter packing, lens batching, targeted rewrites, and smart context work end-to-end', async (t) => {
  // 1. semanticSections respects scene breaks, protects dialogue volleys, stays lossless, and preserves surrogate pairs.
  const prose = [
    'Opening scene with enough narrative setup to pass the minimum cut threshold before a scene break.',
    'More harbor atmosphere as the wind shifts across the piers and lanterns swing above wet cobbles.',
    'Third sentence adding extra length so the scene divider sits comfortably past twenty-two percent.',
    '* * *',
    '"Where is the key?" asked Mara.',
    '',
    '"I left it by the dock," Iven replied.',
    '',
    '"You never leave anything behind," she whispered.',
    '',
    'The gull cried above the mast as the mist rolled over the quay and hid the stern lantern.',
    'A final line closes the scene with a surrogate emoji 📖 intact.',
  ].join('\n');
  const sceneParts = semanticSections(prose, 160, { mode: 'scene' });
  assert.equal(sceneParts.map(p => prose.slice(p.start, p.end)).join(''), prose);
  assert.ok(sceneParts.every(p => estimatedTokens(prose.slice(p.start, p.end)) <= 160));
  assert.ok(sceneParts.some(p => prose.slice(p.start, p.end).includes('* * *') && prose.slice(p.start, p.end).trimEnd().endsWith('* * *')));
  assert.ok(sceneParts.every(p => !/[\uD800-\uDBFF]$/.test(prose.slice(p.start, p.end))));

  assert.ok(grainLimitFor(2000, 8000, 'macro-lens', 'adaptive') >= 3000);
  assert.ok(grainLimitFor(2000, 8000, 'micro-lens', 'adaptive') <= 1000);
  assert.ok(grainLimitFor(2000, 8000, 'scene-lens', 'fine') <= 950);

  // 2. packCrossChapterWindows packs 3 short chapters into 1 window with seams and locateFindingSpan routes accurately.
  const shortBook = {
    review: { brief: 'Track the lantern.', desk: {} },
    bible: {},
    outline: {
      chapters: [
        { id: 'c1', title: 'Dock', content: 'Mara found the brass lantern on the wet dock.' },
        { id: 'c2', title: 'Stair', content: 'Iven climbed the crooked stair with a torn chart.' },
        { id: 'c3', title: 'Bell', content: 'The harbor bell rang three times before dawn.' },
      ],
    },
  };
  const packed = packCrossChapterWindows(shortBook.outline.chapters, 1200, { allowMultiChapter: true, seamWords: 40 });
  assert.equal(packed.length, 1);
  assert.equal(packed[0].segments.length, 3);
  assert.match(packed[0].passageText, /\[SEGMENT c2/);
  const routed = locateFindingSpan(packed[0].segments, { chapterId: 'c3', quote: 'harbor bell rang' });
  assert.equal(routed.chapterId, 'c3');
  assert.equal(routed.start, 0);

  // 3. runSpecialistDesk in adaptive + batchLenses mode uses agent-batch and routes findings per chapter.
  const deskCalls = [];
  await runSpecialistDesk({
    book: shortBook,
    b: { model: 'local', output: 2048, context: 8192 },
    lenses: ['continuity', 'pacing', 'voice', 'line'],
    scope: '',
    chunks: ch => semanticSections(ch.content, 500),
    contextFor: () => 'context',
    save: async () => {},
    progress() {},
    basis: 'b1',
    chunkMode: 'adaptive',
    batchLenses: true,
    baseLimit: 1200,
    request: async (action, body) => {
      deskCalls.push({ action, lenses: body.lenses });
      if (action === 'agent-batch' && body.lenses.includes('continuity')) {
        return {
          summary: 'Three short openings packed.',
          findings: [
            { lens: 'continuity', chapterId: 'c1', severity: 'high', category: 'Prop', quote: 'brass lantern', issue: 'Was iron earlier.', suggestion: 'Make it iron.' },
            { lens: 'pacing', chapterId: 'c3', severity: 'medium', category: 'Hook', quote: 'harbor bell rang', issue: 'Delayed sound.', suggestion: 'Open with the bell.' },
          ],
        };
      }
      return {
        summary: 'Craft check.',
        findings: [
          { lens: 'line', severity: 'low', category: 'Echo', quote: 'wet dock', issue: 'Generic adjective.', suggestion: 'Use slick.' },
        ],
      };
    },
  });
  // 1 macro batch call across all 3 chapters + 3 micro batch calls (voice+line per chapter) = 4 calls instead of 12!
  assert.equal(deskCalls.length, 4);
  assert.equal(deskCalls[0].action, 'agent-batch');
  assert.equal(shortBook.review.desk.c1.lenses.continuity.parts[0].findings[0].quote, 'brass lantern');
  assert.equal(shortBook.review.desk.c3.lenses.pacing.parts[0].findings[0].quote, 'harbor bell rang');

  // 4. prepareRevisions with targeted: true skips clean sections with 0 LLM calls.
  const secA = 'Mara walked into the silent archive and picked up the iron key on the desk. '.repeat(25);
  const secB = 'The rain hammered the tall glass roof while the clock struck midnight over the empty courtyard. '.repeat(25);
  const secC = 'Outside the northern gate, a lone watchman checked his pocket watch and turned back toward the bridge. '.repeat(25);
  const targetContent = secA + '\n\n' + secB + '\n\n' + secC;
  const targetBook = {
    bible: {},
    outline: { chapters: [{ id: 'ch-t', title: 'Archive', content: targetContent }] },
    review: {
      revisionBrief: '',
      desk: {
        'ch-t': {
          source: fingerprint(targetContent),
          lenses: {
            continuity: {
              total: 1,
              parts: [{
                start: 0,
                end: targetContent.length,
                findings: [{ id: 'ft-1', severity: 'high', category: 'Prop', quote: 'hammered the tall glass roof', issue: 'Roof is slate.', suggestion: 'Change glass roof to slate roof.', included: true }],
              }],
            },
          },
        },
      },
      plan: {
        strategy: 'Fix material continuity.',
        directives: [{ chapterId: 'ch-t', priority: 'high', category: 'Prop', directive: 'Change glass roof to slate roof.', approved: true }],
      },
    },
  };
  let targetCalls = 0;
  await prepareRevisions({
    book: targetBook,
    b: { model: 'local', output: 1800, context: 8192, thinking: 'false' },
    size: 500,
    scope: 'ch-t',
    split: semanticSections,
    basis: 'b1',
    targeted: true,
    chunkMode: 'adaptive',
    save: async () => {},
    progress() {},
    request: async (_action, body) => {
      targetCalls++;
      return { text: body.passage.replaceAll('glass roof', 'slate roof') };
    },
  });
  assert.equal(targetCalls, 1);
  const tParts = targetBook.review.batch.chapters['ch-t'].parts;
  assert.equal(tParts.filter(p => p.autoSkipped).length, tParts.length - 1);
  assert.equal(tParts.filter(p => !p.autoSkipped).length, 1);

  // 5. Smart Bible entity filtering (>12 characters) keeps active + pinned cast and injects memoryDigest.
  const manyChars = Array.from({ length: 16 }, (_, i) => ({
    name: i === 14 ? 'Zora Vance' : `Minor${i + 1}`,
    role: 'supporting',
    description: `Detail for character ${i + 1}.`,
  }));
  manyChars[15] = { name: 'PinnedHero', role: 'supporting', description: 'Must stay in context.' };
  const writePrompt = buildWriteMessages({
    meta: { title: 'Big Cast', genre: 'mystery', pov: 'Third', tense: 'Past' },
    bible: { characters: manyChars, locations: [] },
    chapter: { title: 'Clue', summary: 'Zora arrives.' },
    priorText: 'Zora Vance opened the envelope.',
    action: 'continue',
    includeBible: true,
    includeSummary: true,
    memoryDigest: 'Recent canon — Props/Details: silver compass.',
    pinnedEntities: ['PinnedHero'],
  })[0].content;
  assert.match(writePrompt, /Zora Vance/);
  assert.match(writePrompt, /PinnedHero/);
  assert.match(writePrompt, /Off-stage cast:/);
  assert.match(writePrompt, /silver compass/);

  // 6. splitIntoSceneBlocks is lossless across multi-paragraph prose.
  const splitSource = ('Paragraph one has several words of narrative prose. '.repeat(8) + '\n\n* * *\n\n' + 'Paragraph two moves the story to the harbor pier. '.repeat(8)).repeat(3);
  const blocks = splitIntoSceneBlocks(splitSource);
  assert.ok(blocks.length >= 3);
  assert.equal(blocks.map(b => splitSource.slice(b.start, b.end)).join(''), splitSource);

  // 7. HTTP boundary tests for agent-batch, directions, split-chapter, and unprofiled /api/write refine budget.
  assert.equal(taskFor('/api/review/agent-batch'), 'review');
  assert.equal(taskFor('/api/write/directions'), 'review');
  assert.equal(taskFor('/api/plan/split-chapter'), 'review');
  assert.equal(validateMultiLensPass({ summary: 'Ok', findings: [{ lens: 'pacing', chapterId: 'c1', severity: 'low', category: 'Hook', quote: 'a b c d', issue: 'Slow', suggestion: 'Cut' }] }, ['continuity', 'pacing']).findings[0].lens, 'pacing');
  assert.equal(validateNextDirections({ directions: [{ label: 'Twist', angle: 'Reveal', direction: 'Show the letter.' }] }).directions.length, 1);
  assert.equal(validateChapterSplit({ rationale: 'Natural break.', parts: [{ startBlock: 1, title: 'One', summary: 'A', beats: [] }, { startBlock: 2, title: 'Two', summary: 'B', beats: [] }] }, 3).parts.length, 2);

  const stubPort = await freePort();
  const appPort = await freePort();
  const booksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-multi-'));
  let lastWritePredict = null;
  const stub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'stand-in:latest' }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion'] }));
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const sys = body.messages?.[0]?.content || '';
    if (body.stream) {
      lastWritePredict = body.options?.num_predict;
      res.setHeader('Content-Type', 'application/x-ndjson');
      return res.end(JSON.stringify({ message: { role: 'assistant', content: 'Revised line.' }, done: true }) + '\n');
    }
    if (sys.includes('editorial panel')) {
      return res.end(JSON.stringify({
        message: { role: 'assistant', content: JSON.stringify({ summary: 'Batch done.', findings: [{ lens: 'pacing', chapterId: 'c1', severity: 'high', category: 'Hook', quote: 'wet dock', issue: 'Slow', suggestion: 'Cut opening' }] }) },
        done_reason: 'stop', eval_count: 50,
      }));
    }
    if (sys.includes('3 contrasting')) {
      return res.end(JSON.stringify({
        message: { role: 'assistant', content: JSON.stringify({ directions: [{ label: 'Conflict', angle: 'Confrontation', direction: 'Have Iven question the map.' }, { label: 'Interior', angle: 'Doubt', direction: 'Stay in Mara\'s hesitation.' }, { label: 'Reveal', angle: 'Clue', direction: 'Notice a forged seal.' }] }) },
        done_reason: 'stop', eval_count: 50,
      }));
    }
    if (sys.includes('dividing one long chapter')) {
      return res.end(JSON.stringify({
        message: { role: 'assistant', content: JSON.stringify({ rationale: 'Clean scene turn.', parts: [{ startBlock: 1, title: 'Harbor', summary: 'Arrival.', beats: ['Lands'] }, { startBlock: 2, title: 'Tower', summary: 'Climb.', beats: ['Finds door'] }] }) },
        done_reason: 'stop', eval_count: 50,
      }));
    }
    return res.end(JSON.stringify({ message: { role: 'assistant', content: '{}' }, done_reason: 'stop', eval_count: 10 }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: { ...process.env, PORT: String(appPort), INKWELL_HOST: '127.0.0.1', OLLAMA_HOST: `http://127.0.0.1:${stubPort}`, INKWELL_BOOKS: path.join(booksDir, 'books') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { child.kill(); stub.close(); await fs.rm(booksDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models`, child);

  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const batchRes = await post('/api/review/agent-batch', { model: 'stand-in:latest', lenses: ['continuity', 'pacing'], context: 'Ctx', passage: 'At the wet dock.' });
  assert.equal(batchRes.status, 200, await batchRes.clone().text());
  assert.equal((await batchRes.json()).findings[0].lens, 'pacing');

  const dirRes = await post('/api/write/directions', { model: 'stand-in:latest', meta: { title: 'Fog' }, bible: {}, chapter: { title: 'One' }, priorText: 'She waited.' });
  assert.equal(dirRes.status, 200, await dirRes.clone().text());
  assert.equal((await dirRes.json()).directions.length, 3);

  const splitRes = await post('/api/plan/split-chapter', {
    model: 'stand-in:latest', meta: { title: 'Fog' }, chapter: { title: 'One' },
    blocks: [{ words: 200, preview: 'First block', hasSceneBreak: false }, { words: 220, preview: 'Second block', hasSceneBreak: true }],
  });
  assert.equal(splitRes.status, 200, await splitRes.clone().text());
  assert.equal((await splitRes.json()).parts.length, 2);

  const writeRes = await post('/api/write', {
    model: 'stand-in:latest', meta: { title: 'Fog', pov: 'Third', tense: 'Past' }, bible: {},
    chapter: { title: 'One' }, selection: 'Old line.', notes: 'Sharpen.', action: 'revise',
  });
  assert.equal(writeRes.status, 200);
  await writeRes.text();
  assert.equal(lastWritePredict, 4096);
});

test('rich context cards, per-chapter evolution graph, model advisor, and diagnostic logs work end-to-end', async (t) => {
  // 1. resolveBibleAtChapter tracks chronological ages, body/mental changes, locations, and evolving relationships.
  const chapters = [
    { id: 'c1', title: 'Dock', summary: 'Mara meets Iven.', content: 'Mara met Iven at the Harbor.' },
    { id: 'c2', title: 'Storm', summary: 'Mara injured.', content: 'Mara sheltered at the Harbor.' },
    { id: 'c3', title: 'Dawn', summary: 'They reconcile.', content: 'Mara and Iven trust each other.' },
  ];
  const bible = {
    characters: [
      {
        name: 'Mara', role: 'protagonist', age: '26', birthYear: 'Year 974',
        body: 'dark braid', mental: 'guarded', look: 'red boots',
        relationships: [{ target: 'Iven', type: 'stranger', note: 'First meeting' }],
        chapterStates: {
          c2: { age: '27', location: 'Harbor', bodyChange: 'scarred palm', mentalShift: 'determined' },
          c3: { relationships: [{ target: 'Iven', type: 'love', note: 'Confessed on the pier' }] },
        },
      },
      { name: 'Iven', role: 'supporting', age: '29', body: 'tall', mental: 'calm', relationships: [] },
    ],
    locations: [
      { name: 'Harbor', type: 'Port', features: 'salt fog, iron bollards', history: 'Old smuggling wharf', rules: 'Curfew at dusk', links: [{ target: 'Mara', type: 'home' }], chapterStates: { c2: { status: 'flooded' } } },
    ],
    themeLinks: [
      { id: 'theme:memory', name: 'Memory vs Truth', category: 'Theme', color: 'gold', motif: 'Cracked compass', statement: 'Maps erase memory.', linkedEntities: ['Mara', 'Harbor'], linkedChapters: ['c1', 'c3'], chapterNotes: { c3: 'Mara keeps the truth.' } },
    ],
  };

  const atC1 = resolveBibleAtChapter(bible, chapters, 'c1');
  assert.equal(atC1.characters[0].effectiveAge, '26');
  assert.equal(atC1.characters[0].effectiveRelationships[0].type, 'stranger');

  const atC3 = resolveBibleAtChapter(bible, chapters, 'c3');
  assert.equal(atC3.characters[0].effectiveAge, '27');
  assert.equal(atC3.characters[0].effectiveLocation, 'Harbor');
  assert.deepEqual(atC3.characters[0].bodyNotes, ['dark braid', 'scarred palm']);
  assert.equal(atC3.characters[0].effectiveRelationships[0].type, 'love');
  assert.equal(atC3.characters[0].effectiveRelationships[0].evolved, true);
  assert.equal(atC3.locations[0].effectiveStatus, 'flooded');

  // 2. buildStoryGraphModel emits typed character, location, and theme-link nodes + edges.
  const graph = buildStoryGraphModel({ bible, outline: { chapters } }, 'c3');
  assert.equal(graph.nodes.length, 4);
  assert.ok(graph.edges.some(e => e.label === 'love' && e.evolved === true));
  assert.ok(graph.edges.some(e => e.kind === 'theme' && e.label === 'Theme'));

  // 3. mergeChapterCards preserves look & prior chapterStates and stays idempotent.
  const extracted = {
    summary: 'New ally introduced.',
    characters: [{ name: 'mara', age: '28', body: 'dark braid', relationships: [{ target: 'Nia', type: 'mom', note: 'Reunited' }] }],
    locations: [{ name: 'Lighthouse', type: 'Tower', features: 'spiral stair', status: 'lit', links: [{ target: 'Harbor', type: 'overlooks' }] }],
    themeLinks: [{ name: 'Memory vs Truth', category: 'Theme', linkedEntities: ['Nia'], chapterNote: 'Passed to daughter.' }],
  };
  const m1 = mergeChapterCards(bible, extracted, 'c3', 'Dawn');
  assert.equal(m1.bible.characters[0].look, 'red boots');
  assert.equal(m1.bible.characters[0].chapterStates.c2.bodyChange, 'scarred palm');
  assert.ok(m1.bible.characters[0].relationships.some(r => r.target === 'Nia' && r.type === 'mom'));
  assert.ok(m1.bible.locations.some(l => l.name === 'Lighthouse'));
  const m2 = mergeChapterCards(m1.bible, extracted, 'c3', 'Dawn');
  assert.equal(m2.bible.locations.length, m1.bible.locations.length);

  // 4. compileMachineContext + buildWriteMessages emit # CONTEXT GRAPH (JSON) for rich bibles.
  const compiled = compileMachineContext({ bible: m1.bible, outline: { chapters } }, 'c3', { localText: 'Mara held the compass.' });
  assert.equal(compiled.packet.schema, 'inkwell.context/1');
  assert.ok(compiled.tokens.total > 0);
  const prompt = buildWriteMessages({
    meta: { title: 'Fog', pov: 'Third', tense: 'Past' },
    bible: m1.bible,
    chapter: chapters[2],
    chapterId: 'c3',
    outlineChapters: chapters,
    priorText: 'Mara looked at Iven.',
    action: 'continue',
    includeBible: true,
    includeSummary: true,
  })[0].content;
  assert.match(prompt, /# CONTEXT GRAPH \(JSON\)/);
  assert.match(prompt, /"type":"love"/);
  assert.match(prompt, /Memory vs Truth/);

  // 5. validateBibleEdit preserves rich fields & themeLinks when AI edits Story Bible text.
  const edited = validateBibleEdit({
    summary: 'Updated desc.',
    characters: [{ name: 'Mara', role: 'protagonist', description: 'Cartographer.', arc: 'Acceptance' }],
    locations: [{ name: 'Harbor', description: 'Busy port.' }],
    themes: ['Memory'],
    timeline: [],
    tone: 'Crisp',
    styleGuide: '',
    runningSummary: '',
  }, m1.bible);
  assert.equal(edited.bible.characters[0].age, '26');
  assert.equal(edited.bible.characters[0].look, 'red boots');
  assert.equal(edited.bible.locations[0].type, 'Port');
  assert.equal(edited.bible.themeLinks.length, 1);

  // 6. Model capability advisor classifies gemma4:26b, llama3:8b, and qwen4:latest accurately.
  assert.ok(MODEL_CATEGORIES.length >= 5);
  const gemma = classifyModel({ name: 'gemma4:26b', parameterSize: '26B', family: 'gemma4', maximum: 131072 });
  assert.equal(gemma.categoryId, 'heavy');
  assert.equal(gemma.recommended.chunkMode, 'adaptive');
  assert.equal(gemma.recommended.batchLenses, true);
  assert.equal(gemma.recommended.grains.macro, 3600);
  assert.equal(gemma.recommended.grains.micro, 1000);
  assert.equal(gemma.recommended.profiles.review.context, 32768);

  const small = classifyModel({ name: 'llama3:8b', parameterSize: '8B', family: 'llama', maximum: 8192 });
  assert.equal(small.categoryId, 'compact');
  assert.equal(small.recommended.chunkMode, 'fine');
  assert.equal(small.recommended.batchLenses, false);
  assert.equal(small.recommended.profiles.review.context, 8192);

  const qwen = classifyModel({ name: 'qwen4:latest', thinking: [false, 'off', 'low', 'high'], defaultThink: 'high' });
  assert.equal(qwen.isReasoning, true);
  assert.equal(qwen.categoryId, 'reasoning');

  const forced = classifyModel({ name: 'custom-model', categoryOverride: 'heavy' });
  assert.equal(forced.categoryId, 'heavy');

  // 7. Telemetry strictly sanitizes secrets/prose, writes JSONL to temp logs dir, summarizes, exports Markdown, and clears.
  const origBooks = process.env.INKWELL_BOOKS;
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-diag-'));
  process.env.INKWELL_BOOKS = path.join(tempRoot, 'books');
  await clearPerfLogs();
  t.after(async () => {
    await clearPerfLogs();
    if (origBooks === undefined) delete process.env.INKWELL_BOOKS;
    else process.env.INKWELL_BOOKS = origBooks;
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const rec = recordPerf({
    route: '/api/review/agent-batch',
    task: 'review',
    model: 'gemma4:26b',
    status: 'truncated',
    reason: 'length',
    inputTokens: 1200,
    generatedTokens: 4096,
    loadMs: 3200,
    genTokPerSec: 38.4,
    promptTokPerSec: 18.2,
    prompt: 'SECRET_MANUSCRIPT_PROSE',
    thinking: 'SECRET_THOUGHT',
    apiKey: 'SECRET_KEY',
  });
  assert.equal(rec.prompt, undefined);
  assert.equal(rec.thinking, undefined);
  assert.equal(rec.apiKey, undefined);
  await new Promise(r => setTimeout(r, 80));
  const entries = await readPerfEntries(50);
  assert.equal(entries.length, 1);
  const sum = summarizePerf(entries);
  assert.equal(sum.truncations, 1);
  assert.ok(sum.flags.length >= 2);
  const md = formatDiagnosticMarkdown({ entries, settings: { cloud: { apiKey: 'NEVER_LEAK' } }, models: [{ name: 'gemma4:26b' }], ollamaHost: 'http://127.0.0.1:11434' });
  assert.doesNotMatch(md, /NEVER_LEAK|SECRET_MANUSCRIPT_PROSE|SECRET_KEY/);
  assert.match(md, /gemma4:26b/);

  // 8. HTTP boundary tests for extract-chapter-cards, model advisor, and diagnostic log endpoints.
  assert.equal(taskFor('/api/bible/extract-chapter-cards'), 'review');
  assert.ok(chapterCardsMessages({ meta: { title: 'Fog' }, bible, chapter: chapters[0], passage: 'Mara stood on the dock.' }).length === 2);
  assert.equal(validateChapterCards(extracted).locations[0].name, 'Lighthouse');

  const stubPort = await freePort();
  const appPort = await freePort();
  const stub = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'gemma4:26b', details: { family: 'gemma4', parameter_size: '26B' } }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion'], model_info: { 'general.architecture': 'gemma4', 'gemma4.context_length': 131072 } }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    for await (const _ of req) {}
    return res.end(JSON.stringify({
      message: { role: 'assistant', content: JSON.stringify(extracted) },
      done_reason: 'stop',
      prompt_eval_count: 100,
      eval_count: 80,
      prompt_eval_duration: 1e9,
      eval_duration: 2e9,
      total_duration: 3e9,
    }));
  });
  await new Promise(resolve => stub.listen(stubPort, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve('.'),
    env: { ...process.env, PORT: String(appPort), INKWELL_HOST: '127.0.0.1', OLLAMA_HOST: `http://127.0.0.1:${stubPort}`, INKWELL_BOOKS: path.join(tempRoot, 'books') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { child.kill(); stub.close(); });
  const base = `http://127.0.0.1:${appPort}`;
  await waitFor(`${base}/api/models/categories`, child);

  const cats = await (await fetch(`${base}/api/models/categories`)).json();
  assert.ok(cats.categories.some(c => c.id === 'heavy'));

  const adv = await (await fetch(`${base}/api/models/recommend`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemma4:26b' }),
  })).json();
  assert.equal(adv.categoryId, 'heavy');
  assert.equal(adv.recommended.chunkTokens, 3200);

  const cardRes = await fetch(`${base}/api/bible/extract-chapter-cards`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemma4:26b', meta: { title: 'Fog' }, bible, chapter: chapters[2], passage: 'Mara reached the Lighthouse.' }),
  });
  assert.equal(cardRes.status, 200, await cardRes.clone().text());
  assert.equal((await cardRes.json()).locations[0].name, 'Lighthouse');

  const logSum = await (await fetch(`${base}/api/logs/summary`)).json();
  assert.ok(logSum.totalEntries >= 1);

  const logMd = await fetch(`${base}/api/logs/export?format=markdown`);
  assert.equal(logMd.status, 200);
  assert.match(await logMd.text(), /Inkwell AI Performance Diagnostics/);

  const logJsonl = await fetch(`${base}/api/logs/export?format=jsonl`);
  assert.equal(logJsonl.status, 200);
  assert.match(await logJsonl.text(), /extract-chapter-cards/);

  const delRes = await fetch(`${base}/api/logs`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal((await (await fetch(`${base}/api/logs/summary`)).json()).totalEntries, 0);
});
