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
  chapterBeatsMessages,
  critiquePassageMessages,
  revisionPlanMessages,
  validateAgentPass,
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
import { collectIncludedFindings, prepareRevisions, runSpecialistDesk } from '../public/editorial.js';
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
