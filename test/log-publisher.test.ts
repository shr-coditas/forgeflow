import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema } from '../src/config.js';
import { LogPublisher } from '../src/logPublisher.js';
import { git } from '../src/repository.js';
import { Store } from '../src/store.js';
import type { Job } from '../src/types.js';

const SECRET = 'sk-fixture-SUPERSECRET-0123456789';
const TOKEN_ENV = 'FF_LOGPUB_TEST_TOKEN';
const TOKEN = 'ghp_fixtureTokenForLogPublisher42';
const ID = (n: string) => `logjob-${n}`;

function makeJob(id: string, repo: string | undefined, push = true): Job {
  return {
    id, input: { repository: repo ?? '/nowhere', requirement: 'Add a multiply function\nwith tests', baseBranch: 'main', acceptance: [], push },
    status: 'running', phase: 'development', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:01:00.000Z', startedAt: '2026-01-01T00:00:00.000Z',
    repositoryPath: repo, branch: `factory/${id}`,
    tasks: [{ id: 'T1', title: 'Implement multiply', instructions: 'i', dependsOn: [], criteriaIds: ['AC-1'], files: ['src/math.py'], state: 'running', attempts: 1 }],
    revision: 1, changes: [], clarifications: [{ question: 'Should multiply accept floats?' }, { question: 'Which locale?', answer: 'en-US' }],
    humanInterventions: 0,
    usage: [{ role: 'developer', model: 'qwen', at: '', durationMs: 1, input: 1200, output: 340, total: 1540 }],
    modelCalls: 1, gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
  };
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-logs-'));
  const origin = join(root, 'origin.git'), repo = join(root, 'repo');
  await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  await git(root, 'clone', '--quiet', origin, repo);
  await writeFile(join(repo, 'app.py'), 'print("hi")\n');
  await git(repo, 'add', '--all');
  await git(repo, '-c', 'user.name=Dev', '-c', 'user.email=dev@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'initial');
  await git(repo, 'push', '--quiet', 'origin', 'main');
  const mainHead = await git(origin, 'rev-parse', 'refs/heads/main');
  const config = ConfigSchema.parse({ dataDir: join(root, 'state'), worktreeRoot: join(root, 'wt'),
    model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' },
    github: { tokenEnv: TOKEN_ENV } });
  const store = new Store(config.dataDir, [SECRET]);
  const publisher = new LogPublisher(config, store);
  // Raw files as a job would leave them: events with a leaked secret, an artifact, and private files that must stay local.
  const seed = async (id: string) => {
    const dir = store.jobDir(id);
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'events.jsonl'), `${JSON.stringify({ at: 'now', jobId: id, type: 'model.call', details: { header: `Authorization uses ${SECRET}` } })}\n`);
    await appendFile(join(dir, 'prompts.jsonl'), `${JSON.stringify({ prompt: `key ${SECRET}`, response: 'ok' })}\n`);
    await store.artifact(id, 'analysis.json', { language: 'Python', files: ['app.py'] });
    await writeFile(join(dir, 'outbox.json'), JSON.stringify([{ pending: 'heartbeat' }]));
    await writeFile(join(dir, 'heartbeat.json'), JSON.stringify({ at: 'now' }));
  };
  return { root, origin, repo, mainHead, config, store, publisher, seed, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const events = async (store: Store, id: string) => (await readFile(join(store.jobDir(id), 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l) as { type: string; details: Record<string, unknown> });

test('publish commits redacted logs to an orphan factory-logs branch by Factory Bot and pushes it; throttles non-forced calls', async () => {
  process.env[TOKEN_ENV] = TOKEN;
  const h = await harness();
  try {
    const id = ID('one'), job = makeJob(id, h.repo);
    await h.seed(id);
    await h.store.save(job);
    await h.publisher.publish(job, 'started', true);

    const first = await git(h.origin, 'rev-parse', 'refs/heads/factory-logs');
    assert.match(first, /^[0-9a-f]{40}$/);
    assert.equal(await git(h.repo, 'rev-parse', 'refs/heads/factory-logs'), first, 'local branch matches the pushed one');
    const files = (await git(h.origin, 'ls-tree', '-r', '--name-only', 'factory-logs')).split('\n').sort();
    assert.deepEqual(files, ['README.md', `${id}/STATUS.md`, `${id}/analysis.json`, `${id}/events.jsonl`, `${id}/prompts.jsonl`]);
    for (const name of ['outbox.json', 'heartbeat.json', 'state.json']) assert.ok(!files.includes(`${id}/${name}`), name);

    const show = (path: string) => git(h.origin, 'show', `factory-logs:${path}`);
    const ev = await show(`${id}/events.jsonl`), prompts = await show(`${id}/prompts.jsonl`);
    assert.ok(!ev.includes(SECRET) && !prompts.includes(SECRET), 'secret redacted');
    assert.match(ev, /\[REDACTED\]/);
    assert.match(prompts, /\[REDACTED\]/);
    assert.ok(!/"type":"logs\./.test(ev), 'publisher events are not published');

    const status = await show(`${id}/STATUS.md`);
    assert.match(status, /^# Job logjob-one/);
    assert.match(status, /\*\*Status:\*\* running · \*\*Phase:\*\* development/);
    assert.match(status, /## Unanswered questions\n\n- Should multiply accept floats\?\n/);
    assert.ok(!status.includes('Which locale?'), 'answered questions are not listed as unanswered');
    assert.match(status, /\| T1 \| Implement multiply \| running \| 1 \| — \|/);
    assert.match(status, /tokens: 1,200 input \+ 340 output = 1,540 total/);
    const readme = await show('README.md');
    assert.match(readme, /Factory Bot/);
    assert.match(readme, /\| \[logjob-one\]\(logjob-one\/STATUS\.md\) \| Status: running · Phase: development/);

    const meta = await git(h.origin, 'log', '--format=%an <%ae>|%cn|%P', 'factory-logs');
    assert.deepEqual(meta.split('\n'), ['Factory Bot <factory@localhost>|Factory Bot|']);
    await assert.rejects(git(h.origin, 'merge-base', 'main', 'factory-logs'), 'no shared history with main');
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/main'), h.mainHead, 'main untouched');
    assert.equal(await git(h.repo, 'rev-parse', 'refs/heads/main'), h.mainHead);
    assert.equal(await git(h.repo, 'status', '--porcelain'), '', 'target clone working tree untouched');
    const published = (await events(h.store, id)).filter(e => e.type === 'logs.published');
    assert.equal(published.length, 1);
    assert.equal(published[0]!.details.pushed, true);
    assert.ok(!(await readFile(join(h.store.jobDir(id), 'events.jsonl'), 'utf8')).includes(TOKEN));

    // State change, forced publish: a second Factory Bot commit on top of the first.
    job.status = 'paused'; job.phase = 'awaiting-input'; job.tasks[0]!.state = 'completed';
    await h.store.save(job);
    await h.publisher.publish(job, 'paused', true);
    const second = await git(h.origin, 'rev-parse', 'refs/heads/factory-logs');
    assert.notEqual(second, first);
    assert.equal(await git(h.origin, 'rev-parse', `${second}^`), first);
    assert.deepEqual((await git(h.origin, 'log', '--format=%an|%cn', 'factory-logs')).split('\n'), ['Factory Bot|Factory Bot', 'Factory Bot|Factory Bot']);
    assert.match(await show(`${id}/STATUS.md`), /\*\*Status:\*\* paused · \*\*Phase:\*\* awaiting-input/);
    assert.match(await show('README.md'), /Status: paused/);
    await assert.rejects(git(h.origin, 'merge-base', 'main', 'factory-logs'));
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/main'), h.mainHead);

    // Non-forced publish within 60 s is skipped even though the job changed.
    job.status = 'running'; job.phase = 'development';
    await h.publisher.publish(job, 'interval');
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/factory-logs'), second, 'throttled');
    assert.equal(await git(h.repo, 'rev-parse', 'refs/heads/factory-logs'), second, 'throttled locally too');

    // Forced publish with no change in content creates no commit.
    job.status = 'paused'; job.phase = 'awaiting-input';
    await h.publisher.publish(job, 'paused again', true);
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/factory-logs'), second, 'identical tree: no new commit');
  } finally { delete process.env[TOKEN_ENV]; await h.cleanup(); }
});

test('job.input.push=false commits locally but never pushes; other jobs stay listed in README', async () => {
  process.env[TOKEN_ENV] = TOKEN;
  const h = await harness();
  try {
    const pushed = makeJob(ID('pushed'), h.repo), local = makeJob(ID('local'), h.repo, false);
    await h.seed(pushed.id); await h.seed(local.id);
    await h.publisher.publish(pushed, 'started', true);
    const remoteTip = await git(h.origin, 'rev-parse', 'refs/heads/factory-logs');
    await h.publisher.publish(local, 'started', true);
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/factory-logs'), remoteTip, 'origin unchanged');
    const localTip = await git(h.repo, 'rev-parse', 'refs/heads/factory-logs');
    assert.notEqual(localTip, remoteTip);
    assert.equal(await git(h.repo, 'rev-parse', `${localTip}^`), remoteTip, 'local commit builds on the shared branch');
    const files = (await git(h.repo, 'ls-tree', '-r', '--name-only', 'refs/heads/factory-logs')).split('\n');
    assert.ok(files.includes('logjob-local/STATUS.md') && files.includes('logjob-pushed/STATUS.md'));
    const readme = await git(h.repo, 'show', 'refs/heads/factory-logs:README.md');
    assert.match(readme, /\[logjob-local\]/);
    assert.match(readme, /\[logjob-pushed\]/);
    const published = (await events(h.store, local.id)).filter(e => e.type === 'logs.published');
    assert.equal(published.length, 1);
    assert.equal(published[0]!.details.pushed, false);
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/main'), h.mainHead);
  } finally { delete process.env[TOKEN_ENV]; await h.cleanup(); }
});

test('publish never throws when the repository path is missing, absent or not a git repository', async () => {
  process.env[TOKEN_ENV] = TOKEN;
  const h = await harness();
  try {
    const noPath = makeJob(ID('nopath'), undefined), gone = makeJob(ID('gone'), join(h.root, 'does-not-exist'));
    const notGit = join(h.root, 'plain-dir'); await mkdir(notGit);
    const plain = makeJob(ID('plain'), notGit);
    for (const j of [noPath, gone, plain]) {
      await assert.doesNotReject(h.publisher.publish(j, 'started', true));
      await assert.doesNotReject(h.publisher.publish(j, 'again', true));
    }
    for (const j of [noPath, gone]) {
      const skipped = (await events(h.store, j.id)).filter(e => e.type === 'logs.skipped');
      assert.equal(skipped.length, 1, `${j.id}: skip recorded once`);
      assert.match(String(skipped[0]!.details.reason), /not prepared/);
    }
    const errors = (await events(h.store, plain.id)).filter(e => e.type === 'logs.publish_error');
    assert.ok(errors.length >= 1, 'failure recorded as an event');
    // Invalid job ids are rejected inside the publisher, not thrown to the caller.
    await assert.doesNotReject(h.publisher.publish({ ...makeJob(ID('x'), h.repo), id: '../escape' }, 'bad id', true));
    assert.equal(await git(h.origin, 'rev-parse', 'refs/heads/main'), h.mainHead);
  } finally { delete process.env[TOKEN_ENV]; await h.cleanup(); }
});
