import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { dashboard } from '../src/dashboard.js';

const scripts = [...dashboard.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
const script = scripts[0] ?? '';

test('dashboard has exactly one inline browser script and it parses', () => {
  assert.equal(scripts.length, 1);
  assert.ok(script.length > 1000);
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'dashboard.js' }));
});

test('dashboard offers the "Send answer & resume" control wired to sendAnswers and the resume API', () => {
  assert.match(script, /'Send answer & resume'/);
  assert.match(script, /b\.onclick=sendAnswers/);
  assert.match(script, /async function sendAnswers\(\)/);
  assert.match(script, /'\/jobs\/'\+selected\+'\/resume','POST',\{answers\}/);
});

test('questions DOM is rebuilt only when the pending question key changes (string-level guard)', () => {
  assert.match(script, /qkey=j\.id\+'\|'\+pending\.map\(x=>x\.i\+':'\+x\.q\.question\)\.join\('\|'\)/);
  assert.match(script, /if\(qkey!==questionKey\)\{questionKey=qkey;\$\('questions'\)\.replaceChildren\(\)/);
  // The only replaceChildren on #questions sits behind the guard.
  assert.equal(script.split("$('questions').replaceChildren()").length - 1, 1);
});

// ---- Behaviour: run the script against a minimal fake DOM and API ----
interface FakeEl {
  id: string; tag: string; textContent: string; className: string; hidden: boolean; disabled: boolean; value: string; placeholder: string;
  style: Record<string, string>; dataset: Record<string, string>; children: FakeEl[]; rebuilds: number;
  onclick?: () => unknown; onkeydown?: (e: unknown) => unknown; onsubmit?: (e: unknown) => unknown;
  replaceChildren: (...c: FakeEl[]) => void; append: (...c: FakeEl[]) => void;
}
const el = (tag: string, id = ''): FakeEl => {
  const e: FakeEl = { id, tag, textContent: '', className: '', hidden: false, disabled: false, value: '', placeholder: '', style: {}, dataset: {}, children: [], rebuilds: 0,
    replaceChildren: (...c) => { e.children = c; e.rebuilds++; }, append: (...c) => { e.children.push(...c); } };
  return e;
};

function harness(jobs: () => unknown[]) {
  const els = new Map<string, FakeEl>();
  const byId = (id: string) => { let e = els.get(id); if (!e) { e = el('div', id); els.set(id, e); } return e; };
  const posts: { path: string; body: unknown }[] = [];
  const context = vm.createContext({
    document: {
      getElementById: byId, createElement: (tag: string) => el(tag),
      querySelectorAll: (sel: string) => sel === '[data-question]' ? byId('questions').children.filter(c => c.dataset.question !== undefined) : [],
    },
    fetch: async (url: string, init: { method: string; body?: string }) => {
      if (init.method === 'POST') posts.push({ path: url, body: init.body ? JSON.parse(init.body) : undefined });
      const data = url === '/api/jobs' ? jobs() : url.endsWith('/events') ? [] : {};
      return { ok: true, json: async () => data };
    },
    setTimeout: () => 0, setInterval: () => 0, Date, JSON, Math, String, Number, Promise,
  });
  new vm.Script(script).runInContext(context);
  const refresh = async () => { await (vm.runInContext('refresh()', context) as Promise<void>); };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  return { byId, refresh, settle, posts, context };
}
const job = (status: string, questions: { question: string; answer?: string }[]) => ({
  id: 'job-1', status, phase: 'awaiting-input', revision: 1, input: { requirement: 'Add a feature', repository: '/repo' },
  tasks: [], usage: [], modelCalls: 0, humanInterventions: 0, commits: [], gates: [], reporting: {}, clarifications: questions,
});

test('answer box: built once for a paused job, typed answers survive refreshes, rebuilt when the question set changes', async () => {
  let current = job('paused', [{ question: 'Which database?' }]);
  const h = harness(() => [current]);
  await h.settle();
  const questions = h.byId('questions');
  assert.equal(questions.rebuilds, 1);
  const box = questions.children.find(c => c.tag === 'textarea')!;
  assert.ok(box, 'answer textarea rendered');
  assert.equal(box.dataset.question, '0');
  const button = questions.children.find(c => c.tag === 'button')!;
  assert.equal(button.textContent, 'Send answer & resume');
  assert.equal(h.byId('resume').disabled, true, 'plain resume is disabled while questions are pending');

  box.value = 'PostgreSQL 16';
  await h.refresh(); await h.refresh();
  assert.equal(questions.rebuilds, 1, 'unchanged question set must not rebuild the DOM');
  assert.equal(questions.children.find(c => c.tag === 'textarea'), box);
  assert.equal(box.value, 'PostgreSQL 16');

  current = job('paused', [{ question: 'Which database?' }, { question: 'Which region?' }]);
  await h.refresh();
  assert.equal(questions.rebuilds, 2, 'a new question rebuilds the DOM');
  assert.equal(questions.children.filter(c => c.tag === 'textarea').length, 2);

  // Send answer & resume posts every answer by clarification index.
  const [first, second] = questions.children.filter(c => c.tag === 'textarea');
  first!.value = 'PostgreSQL'; second!.value = ' eu-west-1 ';
  await (questions.children.find(c => c.tag === 'button')!.onclick!() as Promise<void>);
  await h.settle();
  assert.deepEqual(h.posts.at(-1), { path: '/api/jobs/job-1/resume', body: { answers: { 0: 'PostgreSQL', 1: 'eu-west-1' } } });
});

test('answer box: not shown for a running job and cleared once questions are answered', async () => {
  let current = job('running', []);
  const h = harness(() => [current]);
  await h.settle();
  const questions = h.byId('questions');
  assert.equal(questions.children.length, 0);
  current = job('paused', [{ question: 'Proceed?' }]);
  await h.refresh();
  assert.ok(questions.children.some(c => c.tag === 'textarea'));
  current = job('running', [{ question: 'Proceed?', answer: 'yes' }]);
  await h.refresh();
  assert.equal(questions.children.length, 0);
  assert.equal(h.byId('resume').textContent, 'Resume');
});
