import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ZodType } from 'zod';
import { Agents } from '../src/agents.js';
import { ConfigSchema } from '../src/config.js';
import { ModelClient } from '../src/model.js';
import { Executor } from '../src/process.js';
import { Store } from '../src/store.js';
import { protectedIntegrity } from '../src/repository.js';
import { hash, isTestPath, safeNewTestPath } from '../src/util.js';
import type { Job, Task } from '../src/types.js';

const BASE_TEST = "import test from 'node:test';\ntest('base', () => {});\n";

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-test-author-'));
  await mkdir(join(root, 'src')); await mkdir(join(root, 'test'));
  await writeFile(join(root, 'src/main.mjs'), 'export const value = 1;\n');
  await writeFile(join(root, 'test/main.test.mjs'), BASE_TEST);
  await writeFile(join(root, 'package.json'), '{"name":"x"}\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('-c', 'user.name=F', '-c', 'user.email=f@localhost', 'commit', '-qm', 'base');
  const config = ConfigSchema.parse({ dataDir: `${root}-state`, model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host' } });
  const store = new Store(config.dataDir);
  const protectedHashes = { 'test/main.test.mjs': hash(BASE_TEST), 'package.json': hash('{"name":"x"}\n') };
  const job: Job = {
    id: 'author-job', input: { repository: root, requirement: 'Implement', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'test-authoring', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    worktree: root, baseHead: git('rev-parse', 'HEAD'), tasks: [], revision: 1, changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0,
    gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
    analysis: { head: 'head', cacheKey: 'cache', files: ['src/main.mjs', 'test/main.test.mjs', 'package.json'], scripts: {}, packageManager: 'npm', stack: [], context: {}, protectedHashes, manifest: '{}', warnings: [] },
  };
  const task: Task = { id: 'tests-r1', title: 'Author new tests', instructions: 'Add tests', dependsOn: [], criteriaIds: ['AC-1'], files: [], state: 'running', attempts: 1 };
  return { root, job, task, agents: new Agents(config, store, new ModelClient(config, store), new Executor(config)), cleanup: async () => { await rm(root, { recursive: true, force: true }); await rm(`${root}-state`, { recursive: true, force: true }); } };
}

test('isTestPath accepts new test sources and rejects manifests, configs, fixtures and non-code', () => {
  for (const p of ['test/a.test.mjs', 'src/a.spec.ts', 'apps/api/tests/user.ts', 'src/__tests__/x.tsx', 'tests/helpers/b.cjs']) assert.equal(isTestPath(p), true, p);
  for (const p of ['src/a.ts', 'test/package.json', 'tests/vitest.config.ts', 'test/fixtures/a.js', 'tests/jest.setup.js', 'test/snap.txt', '.github/a.test.js', 'test/.env', 'node_modules/x/a.test.js', 'tsconfig.test.json']) assert.equal(isTestPath(p), false, p);
});

test('safeNewTestPath rejects baseline files (case-insensitive), traversal and sensitive paths', async () => {
  const h = await harness();
  try {
    assert.equal(await safeNewTestPath(h.root, 'test/new.test.mjs', h.job.analysis!.files), join(h.root, 'test/new.test.mjs'));
    await assert.rejects(safeNewTestPath(h.root, 'test/main.test.mjs', h.job.analysis!.files), /read-only/);
    await assert.rejects(safeNewTestPath(h.root, 'TEST/Main.Test.mjs', h.job.analysis!.files), /read-only/);
    await assert.rejects(safeNewTestPath(h.root, 'test/../src/main.test.mjs', []), /Unsafe/);
    await assert.rejects(safeNewTestPath(h.root, 'package.json', []), /Not a new test/);
  } finally { await h.cleanup(); }
});

test('test author writes only new test files, records them, and never alters baseline tests', async () => {
  const h = await harness();
  const actions: unknown[] = [
    { tool: 'write', path: 'test/main.test.mjs', content: 'weakened' },
    { tool: 'write', path: 'package.json', content: '{}' },
    { tool: 'write', path: 'src/main.mjs', content: 'export const value = 2;\n' },
    { tool: 'read', path: 'src/main.mjs' },
    { tool: 'write', path: 'test/value.test.mjs', content: "test('value', () => assert.equal(value, 1));\n" },
    { tool: 'replace', path: 'test/value.test.mjs', oldText: 'value, 1', newText: 'value, 1, "AC-1"' },
    { tool: 'delete', path: 'test/main.test.mjs' },
    { tool: 'finish', summary: 'Added test/value.test.mjs' },
  ];
  try {
    h.agents.model.structured = async <T>(_job: Job, role: string, _system: string, _user: string, schema: ZodType<T>): Promise<T> => {
      assert.equal(role, 'test-author');
      for (;;) { const r = schema.safeParse(actions.shift()); if (r.success) return r.data; } // delete is not a test-author tool
    };
    assert.equal(await h.agents.writeTests(h.job, h.task), 'Added test/value.test.mjs');
    assert.deepEqual(h.job.testFiles, ['test/value.test.mjs']);
    assert.equal(await readFile(join(h.root, 'test/main.test.mjs'), 'utf8'), BASE_TEST);
    assert.equal(await readFile(join(h.root, 'package.json'), 'utf8'), '{"name":"x"}\n');
    assert.equal(await readFile(join(h.root, 'src/main.mjs'), 'utf8'), 'export const value = 1;\n');
    assert.match(await readFile(join(h.root, 'test/value.test.mjs'), 'utf8'), /"AC-1"/);
  } finally { await h.cleanup(); }
});

test('test author cannot overwrite test files created in an earlier run', async () => {
  const h = await harness();
  try {
    await writeFile(join(h.root, 'test/earlier.test.mjs'), 'earlier');
    h.job.testFiles = ['test/earlier.test.mjs'];
    const actions: unknown[] = [{ tool: 'write', path: 'test/earlier.test.mjs', content: 'weakened' }, { tool: 'finish', summary: 'done' }];
    h.agents.model.structured = async <T>(_job: Job, _role: string, _system: string, _user: string, schema: ZodType<T>): Promise<T> => schema.parse(actions.shift());
    await h.agents.writeTests(h.job, h.task);
    assert.equal(await readFile(join(h.root, 'test/earlier.test.mjs'), 'utf8'), 'earlier');
  } finally { await h.cleanup(); }
});

test('protectedIntegrity allows authored test files but not unlisted tests, listed manifests or modified baseline tests', async () => {
  const h = await harness();
  try {
    await writeFile(join(h.root, 'test/authored.test.mjs'), 'new');
    h.job.testFiles = ['test/authored.test.mjs'];
    assert.deepEqual(await protectedIntegrity(h.job), []);
    await writeFile(join(h.root, 'test/stray.test.mjs'), 'new');
    await writeFile(join(h.root, 'package-lock.json'), '{}');
    await mkdir(join(h.root, 'test/fixtures')); await writeFile(join(h.root, 'test/fixtures/data.js'), 'x');
    h.job.testFiles.push('package-lock.json', 'test/fixtures/data.js');
    await writeFile(join(h.root, 'test/main.test.mjs'), 'weakened');
    const issues = await protectedIntegrity(h.job);
    assert.ok(issues.includes('Protected file added: test/stray.test.mjs'), issues.join('\n'));
    assert.ok(issues.includes('Protected file added: package-lock.json'), issues.join('\n'));
    assert.ok(issues.includes('Protected file added: test/fixtures/data.js'), issues.join('\n'));
    assert.ok(issues.includes('Protected file modified: test/main.test.mjs'), issues.join('\n'));
    assert.ok(!issues.some(i => i.includes('authored.test.mjs')));
  } finally { await h.cleanup(); }
});
