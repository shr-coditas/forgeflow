import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { deliveryOnlyChange, renderFactoryMd, truncateLog, writeDelivery } from '../src/delivery.js';
import { Store } from '../src/store.js';
import type { Job } from '../src/types.js';

function job(over: Partial<Job> = {}): Job {
  return {
    id: 'j1', input: { repository: '/tmp/r', requirement: 'Add a | multiply function\nwith tests', baseBranch: 'main', acceptance: [], push: false },
    status: 'done', phase: 'complete', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:01:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:05.000Z',
    tasks: [{ id: 'T1', title: 'Implement', instructions: 'i', dependsOn: [], criteriaIds: ['AC-1'], files: ['src/math.mjs'], state: 'completed', attempts: 1, commit: 'abcdef1234567890' }],
    revision: 1, changes: [], clarifications: [{ question: 'Which rounding?', answer: 'Banker rounding' }, { question: 'Locale?' }],
    humanInterventions: 1,
    usage: [
      { role: 'developer', model: 'qwen-coder', at: '', durationMs: 1, input: 10, output: 5, total: 15 },
      { role: 'reviewer', model: 'qwen-coder', at: '', durationMs: 1, input: 7, output: null, total: null },
    ],
    modelCalls: 2,
    gates: [{ name: 'test', passed: true, durationMs: 1500, evidence: '\n# pass 3\n# fail 0' }, { name: 'lint', passed: false, durationMs: 200, evidence: 'error | bad' }],
    commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
    specification: { title: 'Multiply', summary: 'Export multiply', criteria: [{ id: 'AC-1', description: 'multiply exported', checks: [{ kind: 'script', script: 'test' }] }], constraints: [], questions: [], decisions: ['Chose integer-only inputs'] },
    ...over,
  };
}

test('deliveryOnlyChange accepts only FACTORY.md and factory-logs/**', () => {
  assert.equal(deliveryOnlyChange([]), true);
  assert.equal(deliveryOnlyChange(['FACTORY.md', 'factory-logs/j1/events.jsonl', 'factory-logs/j1/sub/x.json']), true);
  assert.equal(deliveryOnlyChange(['factory-logs\\j1\\events.jsonl', '"FACTORY.md"']), true);
  for (const bad of [['src/a.ts'], ['FACTORY.md', 'package.json'], ['factory-logs/../src/a.ts'], ['factory-logs/j1/../../x'], ['docs/FACTORY.md'], ['FACTORY.md.bak'], ['factory-logs'], ['factory-logsX/a'], ['factory.md']])
    assert.equal(deliveryOnlyChange(bad), false, bad.join(','));
});

test('truncateLog leaves small logs untouched', () => {
  assert.equal(truncateLog('a\nb\n', 100), 'a\nb\n');
  const exact = 'x'.repeat(100);
  assert.equal(truncateLog(exact, 100), exact);
});

test('truncateLog keeps the newest lines within the limit with an accurate marker', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `{"line":${i}}`);
  const text = lines.join('\n');
  const out = truncateLog(text, 1000);
  assert.ok(Buffer.byteLength(out) <= 1000, `size ${Buffer.byteLength(out)}`);
  const [first, ...rest] = out.split('\n');
  const marker = JSON.parse(first!) as { truncated: boolean; droppedOldestLines: number; note: string };
  assert.equal(marker.truncated, true);
  assert.match(marker.note, /1000 bytes/);
  assert.equal(marker.droppedOldestLines + rest.length, lines.length);
  assert.deepEqual(rest, lines.slice(marker.droppedOldestLines));
  assert.equal(rest.at(-1), '{"line":199}');
});

test('truncateLog bounds a single oversized line by keeping its tail', () => {
  const text = 'a'.repeat(5000) + 'END';
  const out = truncateLog(text, 1000);
  assert.ok(Buffer.byteLength(out) <= 1000);
  assert.ok(out.endsWith('END'));
  assert.equal(JSON.parse(out.split('\n')[0]!).droppedOldestLines, 0);
});

test('renderFactoryMd records requirement, decisions, clarifications, gates and usage', () => {
  const md = renderFactoryMd(job(), undefined, ['analysis.json']);
  assert.ok(md.startsWith('# FACTORY.md'));
  assert.ok(md.includes('**Factory Bot**'));
  assert.ok(md.includes('`qwen-coder`'));
  assert.ok(md.includes('## Job j1\n'));
  assert.ok(md.includes('> Add a | multiply function\n> with tests'));
  assert.ok(md.includes('- Chose integer-only inputs'));
  assert.ok(md.includes('**Q:** Which rounding?') && md.includes('**A:** Banker rounding'));
  assert.ok(md.includes('**Q:** Locale?') && md.includes('_unanswered_'));
  assert.ok(md.includes('Human interventions: **1**'));
  assert.ok(md.includes('| test | PASS | 2s | # pass 3 |'), md);
  assert.ok(md.includes('| lint | FAIL | 200ms | error \\| bad |'));
  assert.ok(md.includes('2 model calls; 17 input + 5 output = 15 total tokens (some calls reported no usage).'));
  assert.ok(md.includes('| developer | 1 | 10 | 5 | 15 |'));
  assert.ok(md.includes('| qwen-coder | 2 | 17 | 5 | 15 |'));
  assert.ok(md.includes('| T1 | Implement | completed | 1 | `abcdef12` | src/math.mjs |'));
  assert.ok(md.includes('- Duration: 1m 5s'));
  assert.ok(md.includes('factory-logs/j1/analysis.json'));
  assert.ok(md.includes('factory-logs/j1/events.jsonl'));
});

test('renderFactoryMd keeps older job sections and replaces the same job section', () => {
  const previous = [
    '# FACTORY.md — autonomous delivery record', '', 'old header text', '',
    '## Job j1', '', 'STALE j1 CONTENT', '',
    '## Job j10', '', 'j10 content', '',
    '## Job older', '', 'older content', '',
  ].join('\n');
  const md = renderFactoryMd(job(), previous);
  assert.equal(md.split('# FACTORY.md').length - 1, 1, 'single header');
  assert.ok(!md.includes('old header text'));
  assert.ok(!md.includes('STALE j1 CONTENT'));
  assert.equal(md.match(/^## Job j1$/gm)?.length, 1);
  assert.ok(md.includes('## Job j10\n\nj10 content'));
  assert.ok(md.includes('## Job older\n\nolder content'));
  assert.ok(md.indexOf('## Job j1\n') < md.indexOf('## Job j10'), 'newest job first');
  const crlf = renderFactoryMd(job(), '# FACTORY.md\r\n\r\n## Job j1\r\n\r\nSTALE CRLF\r\n');
  assert.ok(!crlf.includes('STALE CRLF'));
});

async function deliveryHarness(secret: string) {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-delivery-'));
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, 'README.md'), '# target\n');
  const sh = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  sh('add', '-A'); sh('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'baseline');
  const store = new Store(join(root, 'state'), [secret]);
  const dir = store.jobDir('job-1');
  await mkdir(dir, { recursive: true });
  // Raw files (bypassing Store's own redaction) so delivery redaction is what is tested.
  await writeFile(join(dir, 'events.jsonl'), `{"type":"x","details":"key=${secret} plain"}\n`);
  await writeFile(join(dir, 'prompts.jsonl'), `{"prompt":"use ${secret}"}\n`);
  await writeFile(join(dir, 'analysis.json'), JSON.stringify({ note: secret }));
  await writeFile(join(dir, 'state.json'), '{"internal":true}');
  await writeFile(join(dir, 'notes.txt'), 'not copied');
  const j = job({
    id: 'job-1', worktree: repo,
    issues: [
      { number: 7, title: 'Seven', url: 'https://github.com/o/r/issues/7', state: 'initial', receivedAt: '' },
      { number: 9, title: 'Nine', url: 'https://github.com/o/r/issues/9', state: 'change', changeId: 'c1', receivedAt: '' },
      { number: 7, title: 'Seven again', url: 'https://github.com/o/r/issues/7', state: 'follow-up', receivedAt: '' },
    ],
  });
  return { root, repo, store, job: j, sh, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 3 }) };
}

test('writeDelivery commits redacted logs and FACTORY.md as Factory Bot, closing issues', async () => {
  const secret = 'S3cretValue-xyz-987';
  const h = await deliveryHarness(secret);
  try {
    const base = h.sh('rev-parse', 'HEAD');
    const commit = await writeDelivery(h.job, h.store);
    assert.ok(commit && commit !== base);
    assert.equal(h.sh('rev-parse', 'HEAD'), commit);
    assert.equal(h.sh('log', '-1', '--format=%an <%ae>'), 'Factory Bot <factory@localhost>');
    const message = h.sh('log', '-1', '--format=%B');
    assert.ok(message.startsWith('factory: delivery record for job-1'));
    assert.equal(message.match(/^Closes #7$/gm)?.length, 1);
    assert.equal(message.match(/^Closes #9$/gm)?.length, 1);
    const changed = h.sh('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
    assert.deepEqual(changed, ['FACTORY.md', 'factory-logs/job-1/analysis.json', 'factory-logs/job-1/events.jsonl', 'factory-logs/job-1/prompts.jsonl', 'factory-logs/job-1/summary.json']);
    for (const f of ['events.jsonl', 'prompts.jsonl', 'analysis.json']) {
      const text = await readFile(join(h.repo, 'factory-logs', 'job-1', f), 'utf8');
      assert.ok(!text.includes(secret), `${f} leaks secret`);
      assert.ok(text.includes('[REDACTED]'), f);
    }
    assert.ok(!existsSync(join(h.repo, 'factory-logs', 'job-1', 'state.json')));
    assert.ok(!existsSync(join(h.repo, 'factory-logs', 'job-1', 'notes.txt')));
    const summary = JSON.parse(await readFile(join(h.repo, 'factory-logs', 'job-1', 'summary.json'), 'utf8')) as { issues: number[]; jobId: string };
    assert.equal(summary.jobId, 'job-1');
    const md = await readFile(join(h.repo, 'FACTORY.md'), 'utf8');
    assert.ok(md.includes('## Job job-1') && md.includes('[#9](https://github.com/o/r/issues/9)'));
    assert.equal(h.sh('status', '--porcelain'), '');
    assert.ok((await readFile(join(h.store.jobDir('job-1'), 'events.jsonl'), 'utf8')).includes('delivery.written'));
  } finally { await h.cleanup(); }
});

test('writeDelivery refuses when the worktree has a stray change and commits nothing', async () => {
  const h = await deliveryHarness('AnotherSecret-123');
  try {
    const base = h.sh('rev-parse', 'HEAD');
    await writeFile(join(h.repo, 'stray.txt'), 'oops');
    await assert.rejects(writeDelivery(h.job, h.store), /Delivery refused.*stray\.txt/);
    assert.equal(h.sh('rev-parse', 'HEAD'), base);
    await rm(join(h.repo, 'stray.txt'));
    await writeFile(join(h.repo, 'README.md'), 'modified\n');
    await assert.rejects(writeDelivery(h.job, h.store), /Delivery refused.*README\.md/);
    assert.equal(h.sh('rev-parse', 'HEAD'), base);
  } finally { await h.cleanup(); }
});

test('writeDelivery requires a worktree', async () => {
  await assert.rejects(writeDelivery(job({ worktree: undefined }), new Store(join(tmpdir(), 'forgeflow-unused'))), /worktree/);
});
