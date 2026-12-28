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
  critiquePassageMessages,
  revisionPlanMessages,
  validateAgentPass,
  validateBibleEdit,
  validateChapterBeats,
  validateCritique,
  validateRevisionPlan,
  validateVerification,
  verifyRevisionMessages,
} from '../lib/agents.js';
import { buildWriteMessages } from '../lib/context.js';
import { resolveAutoThink, taskFor } from '../lib/workflow.js';
import { budget } from '../public/budget.js';
import { diffStats, wordDiff } from '../public/diff.js';
import { buildMemory, collectIncludedFindings, prepareRevisions, runSpecialistDesk, synthesizeRevisionPlan } from '../public/editorial.js';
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
