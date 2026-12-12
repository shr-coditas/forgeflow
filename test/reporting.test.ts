import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema } from '../src/config.js';
import { Reporter, renderTemplate } from '../src/reporting.js';
import { Store } from '../src/store.js';
import type { Job, Status } from '../src/types.js';

function newJob(): Job {
  return {
    id: 'report-job', input: { repository: 'fixture', requirement: 'Implement', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'execution', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    tasks: [], revision: 1, changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0,
    gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
  };
}
async function harness(statuses = [200]) {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-report-'));
  const received: { key: string | string[] | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += String(chunk);
    received.push({ key: req.headers['idempotency-key'], body: JSON.parse(raw) as Record<string, unknown> });
    res.writeHead(statuses[Math.min(received.length - 1, statuses.length - 1)]!);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = ConfigSchema.parse({ dataDir: root, model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' },
    reporting: { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/heartbeat`, intervalMs: 100, timeoutMs: 1000 } });
  const store = new Store(root);
  return { root, config, store, reporter: new Reporter(config, store), received, job: newJob(), cleanup: async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  } };
}

test('heartbeat template preserves numeric/object types and rejects unknown fields', () => {
  const context = { jobId: 'job-1', count: 2, stats: { total: 3 } };
  assert.deepEqual(renderTemplate({ id: '${jobId}', count: '${count}', stats: '${stats}', message: 'Job ${jobId}' }, context), { id: 'job-1', count: 2, stats: { total: 3 }, message: 'Job job-1' });
  assert.throws(() => renderTemplate({ bad: '${missing.value}' }, context), /Unknown report template/);
});

test('all five states use configurable organizer mappings and done requires integration', async () => {
  const h = await harness();
  try {
    h.config.reporting.statuses = { queued: 'WAITING', running: 'WORKING', paused: 'NEEDS_INPUT', failed: 'ERROR', done: 'COMPLETE' };
    for (const status of ['queued', 'running', 'paused', 'failed'] as Status[]) {
      h.job.status = status;
      assert.equal(h.reporter.buildPayload(h.job).status, h.config.reporting.statuses[status]);
    }
    h.job.status = 'done';
    assert.throws(() => h.reporter.buildPayload(h.job), /verified integration/);
  } finally { await h.cleanup(); }
});

test('successful heartbeat is POSTed with a stable idempotency key and removed from the outbox', async () => {
  const h = await harness();
  try {
    await h.reporter.heartbeat(h.job);
    assert.equal(h.received.length, 1);
    assert.equal(h.received[0]?.body.jobId, h.job.id);
    assert.equal(h.received[0]?.body.status, 'running');
    assert.equal(typeof h.received[0]?.key, 'string');
    assert.equal(h.job.reporting.sent, 1);
    assert.deepEqual(JSON.parse(await readFile(join(h.store.jobDir(h.job.id), 'outbox.json'), 'utf8')), []);
  } finally { await h.cleanup(); }
});

test('report failure remains durable and retry reuses the same idempotency key', async () => {
  const h = await harness([503, 200]);
  try {
    await h.reporter.heartbeat(h.job);
    const outbox = JSON.parse(await readFile(join(h.store.jobDir(h.job.id), 'outbox.json'), 'utf8')) as { id: string; attempts: number }[];
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]?.attempts, 1);
    assert.equal(h.job.status, 'running');
    const restartedReporter = new Reporter(h.config, h.store);
    await restartedReporter.flush(h.job);
    assert.equal(h.received.length, 2);
    assert.equal(h.received[0]?.key, h.received[1]?.key);
    assert.equal(h.job.reporting.sent, 1);
    assert.equal(h.job.reporting.failed, 1);
  } finally { await h.cleanup(); }
});

test('report retries are bounded to the initial send and two retries without discarding failure evidence', async () => {
  const h = await harness([503]);
  try {
    await h.reporter.heartbeat(h.job);
    for (let i = 0; i < 5; i++) await h.reporter.flush(h.job);
    assert.equal(h.received.length, 3);
    const outbox = JSON.parse(await readFile(join(h.store.jobDir(h.job.id), 'outbox.json'), 'utf8')) as { attempts: number; error: string }[];
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]?.attempts, 3);
    assert.match(outbox[0]!.error, /503/);
  } finally { await h.cleanup(); }
});

test('heartbeat timer sends repeatedly and stopping it prevents further reports', async () => {
  const h = await harness();
  let stop: (() => void) | undefined;
  try {
    stop = h.reporter.start(h.job);
    const deadline = Date.now() + 3000;
    while (h.received.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
    stop(); stop = undefined;
    await h.reporter.flush(h.job);
    const count = h.received.length;
    assert.ok(count >= 3);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(h.received.length, count);
  } finally { stop?.(); await h.cleanup(); }
});

test('heartbeat accounting does not claim completeness when model calls have no usage record', async () => {
  const h = await harness();
  try {
    h.job.modelCalls = 2;
    h.job.usage.push({ input: 4, output: 2, total: 6, role: 'developer', model: 'fixture', at: new Date().toISOString(), durationMs: 1 });
    const tokens = h.reporter.buildPayload(h.job).tokens as { total: number; unknownCalls: number; complete: boolean };
    assert.equal(tokens.total, 6);
    assert.equal(tokens.unknownCalls, 1);
    assert.equal(tokens.complete, false);
  } finally { await h.cleanup(); }
});
