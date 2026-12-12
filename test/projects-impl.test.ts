import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ciRuns, detectProjects, withToolchain } from '../src/toolchain.js';
import { composeServices } from '../src/workspace.js';
import { diagnostics, judge, newDir, parseTests, scaffoldWritable, unitScript, type RunRecord } from '../src/projects.js';
import type { Job, RepoAnalysis } from '../src/types.js';

const CI = `name: CI
on:
  push:
    branches: [main]
defaults:
  run:
    working-directory: backend
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: uv sync --frozen
      - run: uv run ruff check .
  test:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: ./api
    steps:
      - name: Tests
        run: |
          uv sync --frozen
          uv run pytest --cov=app
      - run: npm test
        working-directory: web
`;

test('ciRuns: workflow, job and step working directories; block scalars', () => {
  assert.deepEqual(ciRuns(CI), [
    { dir: 'backend', run: 'uv sync --frozen' }, { dir: 'backend', run: 'uv run ruff check .' },
    { dir: 'api', run: 'uv sync --frozen' }, { dir: 'api', run: 'uv run pytest --cov=app' }, { dir: 'web', run: 'npm test' },
  ]);
});

test('composeServices: build vs image services, profiles and env_file forms', () => {
  const yaml = 'services:\n  api:\n    build: ./backend\n    env_file:\n      - ./backend/.env\n  worker:\n    profiles: ["x"]\n    image: w\n    env_file: [a/.env, b/.env]\n  db:\n    image: postgres\n    env_file:\n      - path: ./db/.env\n        required: false\nvolumes:\n  data:\n';
  assert.deepEqual(composeServices(yaml), [
    { name: 'api', build: true, image: false, profiles: false, envFiles: ['./backend/.env'] },
    { name: 'worker', build: false, image: true, profiles: true, envFiles: ['a/.env', 'b/.env'] },
    { name: 'db', build: false, image: true, profiles: false, envFiles: ['./db/.env'] },
  ]);
});

test('parseTests: pytest, vitest and node:test failures and counts', () => {
  const py = parseTests('....F\n=== short test summary info ===\nFAILED tests/test_a.py::test_x - AssertionError\nERROR tests/test_b.py::test_y - boom\n==== 1 failed, 10 passed, 1 error in 2.31s ====\n');
  assert.deepEqual(py.failures, ['tests/test_a.py::test_x', 'tests/test_b.py::test_y']);
  assert.deepEqual(py.counts, { failed: 1, passed: 10, error: 1 });
  const vi = parseTests(' FAIL  src/a.test.ts > adds\n Test Files  1 failed (1)\n      Tests  1 failed | 3 passed (4)\n');
  assert.deepEqual(vi.failures, ['src/a.test.ts > adds']);
  assert.deepEqual(vi.counts, { failed: 1, passed: 3 });
  assert.deepEqual(parseTests('✖ adds integers (7.3ms)\nℹ pass 0\nℹ fail 1\n✖ failing tests:\n✖ adds integers (7.3ms)\n').failures, ['adds integers']);
});

const rec = (over: Partial<RunRecord>): RunRecord => ({ key: 'backend:test', unit: 'backend', verb: 'test', command: 'uv run pytest', code: 1, timedOut: false, outputLimited: false, ok: false, accepted: false, ran: true, output: '', durationMs: 1, ...over });
test('judge: pre-existing failures pass with evidence; new failures, regressions and unattributable failures fail', () => {
  const base = { command: 'uv run pytest', code: 1, ok: false, ran: true, summary: 'exit=1', failures: ['tests/test_a.py::test_x'] };
  const same = judge(rec({ output: 'FAILED tests/test_a.py::test_x - x\n1 failed, 5 passed in 1s' }), base);
  assert.equal(same.passed, true); assert.match(same.text, /pre-existing, not caused by this job: tests\/test_a\.py::test_x/);
  const fresh = judge(rec({ output: 'FAILED tests/test_a.py::test_x - x\nFAILED tests/test_new.py::test_n - y\n2 failed in 1s' }), base);
  assert.equal(fresh.passed, false); assert.match(fresh.text, /1 NEW failing tests: tests\/test_new\.py::test_n/);
  assert.equal(judge(rec({ output: 'FAILED a::b' }), { ...base, ok: true, code: 0 }).passed, false, 'green baseline: any failure is a regression');
  assert.equal(judge(rec({ output: 'FAILED a::b' }), undefined).passed, false, 'no baseline: failure is the job\'s');
  const infra = { ...base, ran: false, failures: undefined, summary: 'exit=-1 (timed out)' };
  assert.equal(judge(rec({ ran: false, code: -1, timedOut: true }), infra).passed, true, 'could not run before or now: no worse than baseline');
  assert.equal(judge(rec({ output: 'FAILED a::b\n1 failed in 1s' }), infra).passed, false, 'runs now and fails: not attributable');
  const lint = judge(rec({ verb: 'lint', key: 'backend:lint', output: 'app/a.py:3:1: F401 unused\napp/b.py:9:2: E711 none\n' }), { command: 'ruff', code: 1, ok: false, ran: true, summary: 'exit=1', diagnostics: ['app/a.py: F401 unused'] });
  assert.equal(lint.passed, false); assert.match(lint.text, /1 NEW diagnostics: app\/b\.py: E711 none/);
  assert.deepEqual(diagnostics('E402 Module level import not at top of file\n  --> app\\main.py:30:1\n   |\napp\\x.py:12: error: Bad  [arg-type]\nWould reformat: app/y.py\n'), ['app/main.py: E402 Module level import not at top of file', 'app/x.py: error: Bad [arg-type]', 'format: app/y.py']);
});

test('scaffold zone: only new directories, never root, tests, env files or existing dirs', () => {
  const baseline = ['backend/app/main.py', 'backend/pyproject.toml', 'README.md'];
  assert.equal(newDir('frontend/package.json', baseline), 'frontend');
  assert.equal(newDir('backend/web/package.json', baseline), 'backend/web');
  assert.equal(newDir('backend/pyproject.toml', baseline), undefined);
  for (const p of ['frontend/package.json', 'frontend/tsconfig.app.json', 'frontend/vite.config.ts', 'frontend/index.html', 'frontend/.npmrc', 'frontend/eslint.config.js']) assert.equal(scaffoldWritable(p, baseline), true, p);
  for (const p of ['package.json', 'backend/pyproject.toml', 'frontend/package-lock.json', 'frontend/.env', 'tests/web/package.json', 'frontend/node_modules/x/package.json', 'frontend/src/main.tsx']) assert.equal(scaffoldWritable(p, baseline), false, p);
});

test('detectProjects/withToolchain: sub-directory projects get per-project scripts; unitScript routes them', async () => {
  const jobDir = await mkdtemp(join(tmpdir(), 'forgeflow-proj-')), root = join(jobDir, 'repo');
  const files: Record<string, string> = { 'api/package.json': '{"scripts":{"build":"tsc","test":"vitest run"},"devDependencies":{"vitest":"1","typescript":"5"}}', 'api/package-lock.json': '{}', 'web/package.json': '{"scripts":{"test":"node --test"}}', 'README.md': '#' };
  try {
    for (const [p, t] of Object.entries(files)) { await mkdir(dirname(join(root, p)), { recursive: true }); await writeFile(join(root, p), t); }
    const found = await detectProjects(Object.keys(files), root);
    assert.deepEqual(found?.projects.map(p => [p.name, p.dir, p.manager, p.language]), [['api', 'api', 'npm', 'TypeScript'], ['web', 'web', 'npm', 'JavaScript']]);
    assert.deepEqual(found?.projects[0]?.install, [['npm', 'ci', '--no-audit', '--no-fund']]);
    assert.deepEqual(found?.projects[1]?.install, [['npm', 'install', '--no-audit', '--no-fund', '--package-lock=false']]);
    const base: RepoAnalysis = { head: 'h', cacheKey: 'k', files: Object.keys(files), scripts: {}, packageManager: 'npm', stack: [], context: {}, protectedHashes: {}, manifest: '{}', warnings: [] };
    const a = await withToolchain(base, root);
    assert.deepEqual(Object.keys(a.scripts).sort(), ['api:build', 'api:test', 'build', 'test', 'web:test']);
    const job = { analysis: a } as Job;
    assert.deepEqual(unitScript(job, 'test'), { verb: 'test' });
    assert.deepEqual(unitScript(job, 'web:test'), { verb: 'test', only: 'web' });
    assert.equal(unitScript(job, 'test:unit'), undefined);
    assert.equal(await detectProjects(['pyproject.toml', 'tools/requirements.txt', 'app/main.py'], root), undefined, 'same-ecosystem sub-directories belong to the root project');
  } finally { await rm(jobDir, { recursive: true, force: true }); }
});
