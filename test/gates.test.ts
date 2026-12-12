import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema } from '../src/config.js';
import { QualityGates, scanSecurity } from '../src/gates.js';
import { git, analyzeRepository, commitTask, integrate } from '../src/repository.js';
import { Executor } from '../src/process.js';
import { Store } from '../src/store.js';
import type { Job, GateResult } from '../src/types.js';

const mandatoryNames = ['protected-files', 'build', 'test', 'lint', 'acceptance', 'security', 'clean-worktree', 'independent-review'];
const passedGates = (): GateResult[] => mandatoryNames.map(name => ({ name, passed: true, durationMs: 1, evidence: 'Fixture evidence' }));

async function harness(options: { source?: string; scripts?: Record<string, string>; separateCandidate?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-gates-'));
  const repo = join(root, 'repository');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, 'test'));
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module', scripts: options.scripts ?? { build: 'node --check src/main.mjs', test: 'node --test test/main.test.mjs', lint: 'node --check src/main.mjs' } }));
  await writeFile(join(repo, 'src/main.mjs'), 'export const sum = (a,b) => 0;\n');
  await writeFile(join(repo, 'test/main.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import {sum} from "../src/main.mjs"; test("adds integers",()=>assert.equal(sum(2,3),5));\n');
  await git(repo, 'init', '--initial-branch=main');
  await git(repo, 'add', '--all');
  await git(repo, '-c', 'user.name=Factory Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture baseline');
  const baseHead = await git(repo, 'rev-parse', 'HEAD');
  let candidate = repo;
  if (options.separateCandidate) {
    candidate = join(root, 'candidate');
    await git(root, 'clone', '--no-local', repo, candidate);
    await git(candidate, 'checkout', '-b', 'factory/fixture');
  }
  const config = ConfigSchema.parse({ dataDir: join(root, 'state'), model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host', installDependencies: false } });
  const store = new Store(config.dataDir);
  const job: Job = {
    id: 'gate-job', input: { repository: repo, requirement: 'Add integers correctly', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'quality', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    worktree: candidate, repositoryPath: repo, baseHead, branch: 'factory/fixture', tasks: [], revision: 1,
    changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0, gates: [], commits: [],
    pauseRequested: false, reporting: { sent: 0, failed: 0 },
    specification: { title: 'Sum', summary: 'Add integers', constraints: [], questions: [], criteria: [{ id: 'AC-1', description: 'sum(2,3) is 5', checks: [{ kind: 'script', script: 'test' }] }] },
  };
  job.analysis = await analyzeRepository(job, config, store);
  await writeFile(join(candidate, 'src/main.mjs'), options.source ?? 'export const sum = (a,b) => a+b;\n');
  await commitTask(job, 'implement-sum', store);
  if (options.separateCandidate) await git(repo, 'fetch', candidate, 'factory/fixture:factory/fixture');
  return { root, repo, candidate, config, store, job, gates: new QualityGates(config, store, new Executor(config)), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('quality gates run real build, tests, lint and acceptance commands and bind success to the committed HEAD', async () => {
  const h = await harness();
  try {
    const results = await h.gates.run(h.job);
    for (const name of mandatoryNames.filter(name => name !== 'independent-review')) assert.equal(results.find(g => g.name === name)?.passed, true, name);
    assert.match(results.find(g => g.name === 'test')!.evidence, /tests 1/);
    assert.equal(h.job.verifiedHead, await git(h.candidate, 'rev-parse', 'HEAD'));
    assert.equal(await readFile(join(h.candidate, 'test/main.test.mjs'), 'utf8'), 'import test from "node:test"; import assert from "node:assert/strict"; import {sum} from "../src/main.mjs"; test("adds integers",()=>assert.equal(sum(2,3),5));\n');
  } finally { await h.cleanup(); }
});

test('a real behavioral test failure prevents a verified commit even if build passes', async () => {
  const h = await harness({ source: 'export const sum = (a,b) => a-b;\n' });
  try {
    const results = await h.gates.run(h.job);
    assert.equal(results.find(g => g.name === 'build')?.passed, true);
    assert.equal(results.find(g => g.name === 'test')?.passed, false);
    assert.equal(results.find(g => g.name === 'acceptance')?.passed, false);
    assert.equal(h.job.verifiedHead, undefined);
    await assert.rejects(integrate(h.job, h.store), /mandatory passing gates/);
  } finally { await h.cleanup(); }
});

test('missing mandatory scripts and a zero-tests report fail quality gates', async () => {
  const h = await harness({ scripts: { test: 'node -e "console.log(\'# tests 0\')"' } });
  try {
    const results = await h.gates.run(h.job);
    assert.equal(results.find(g => g.name === 'build')?.passed, false);
    assert.equal(results.find(g => g.name === 'test')?.passed, false);
    assert.match(results.find(g => g.name === 'test')!.evidence, /no tests executed/);
    assert.equal(h.job.verifiedHead, undefined);
  } finally { await h.cleanup(); }
});

test('tampering with a baseline test blocks verification before any build commands run', async () => {
  const h = await harness();
  try {
    await writeFile(join(h.candidate, 'test/main.test.mjs'), '/* removed test */');
    const results = await h.gates.run(h.job);
    assert.equal(results[0]?.name, 'protected-files');
    assert.equal(results[0]?.passed, false);
    assert.equal(results.some(g => g.name === 'build'), false);
  } finally { await h.cleanup(); }
});

test('security scanner examines added lines and rejects critical risky additions', () => {
  const diff = 'diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n- eval(old);\n+ const execute = eval(input);\n+ process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";\n+ prisma.$queryRawUnsafe(query);\n';
  const issues = scanSecurity(diff);
  assert.ok(issues.some(issue => issue.includes('Dynamic code evaluation')));
  assert.ok(issues.some(issue => issue.includes('Disabled TLS verification')));
  assert.ok(issues.some(issue => issue.includes('Unsafe raw SQL')));
  assert.deepEqual(scanSecurity('--- a/src/main.ts\n+++ b/src/main.ts\n- eval(input);\n const safe = true;'), []);
});

test('integration rejects an omitted mandatory gate even if independent review passed', async () => {
  const h = await harness({ separateCandidate: true });
  try {
    h.job.gates = [{ name: 'independent-review', passed: true, durationMs: 1, evidence: 'Approved' }];
    h.job.verifiedHead = await git(h.candidate, 'rev-parse', 'HEAD');
    await assert.rejects(integrate(h.job, h.store), /mandatory passing gates/);
    assert.equal(await git(h.repo, 'rev-parse', 'HEAD'), h.job.baseHead);
  } finally { await h.cleanup(); }
});

test('integration refuses a commit that changed after gates were evaluated', async () => {
  const h = await harness({ separateCandidate: true });
  try {
    h.job.gates = passedGates();
    h.job.verifiedHead = await git(h.candidate, 'rev-parse', 'HEAD');
    await writeFile(join(h.candidate, 'src/late.mjs'), 'export const unreviewed = true;\n');
    await commitTask(h.job, 'late-change', h.store);
    await assert.rejects(integrate(h.job, h.store), /Verified commit changed/);
    assert.equal(await git(h.repo, 'rev-parse', 'HEAD'), h.job.baseHead);
  } finally { await h.cleanup(); }
});

test('integration preserves concurrent commits on target main', async () => {
  const h = await harness({ separateCandidate: true });
  try {
    h.job.gates = passedGates();
    h.job.verifiedHead = await git(h.candidate, 'rev-parse', 'HEAD');
    await writeFile(join(h.repo, 'concurrent.txt'), 'another process changed main');
    await git(h.repo, 'add', '--all');
    await git(h.repo, '-c', 'user.name=Factory Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'concurrent fixture commit');
    const concurrent = await git(h.repo, 'rev-parse', 'HEAD');
    await assert.rejects(integrate(h.job, h.store), /Target branch advanced/);
    assert.equal(await git(h.repo, 'rev-parse', 'HEAD'), concurrent);
  } finally { await h.cleanup(); }
});

test('integration fast-forwards main only after all required verified gates pass', async () => {
  const h = await harness({ separateCandidate: true });
  try {
    await h.gates.run(h.job);
    h.job.gates.push({ name: 'independent-review', passed: true, durationMs: 1, evidence: 'Fixture independent approval' });
    await integrate(h.job, h.store);
    assert.equal(await git(h.repo, 'rev-parse', 'HEAD'), h.job.verifiedHead);
    assert.equal(h.job.integratedCommit, h.job.verifiedHead);
    assert.equal(await git(h.repo, 'branch', '--show-current'), 'main');
    assert.equal(await readFile(join(h.repo, 'src/main.mjs'), 'utf8'), 'export const sum = (a,b) => a+b;\n');
    assert.equal(await git(h.repo, 'log', '-1', '--format=%an'), 'Factory Bot');
  } finally { await h.cleanup(); }
});
