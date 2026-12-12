import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ConfigSchema } from '../src/config.js';
import { ModelClient, normalizeUsage } from '../src/model.js';
import { Store } from '../src/store.js';
import type { Job } from '../src/types.js';

function newJob(): Job {
  return {
    id: 'model-job', input: { repository: 'fixture', requirement: 'Implement', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'probe', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    tasks: [], revision: 1, changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0,
    gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
  };
}

async function harness(responses: { status?: number; body: unknown; delay?: number }[]) {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-model-'));
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += String(chunk);
    requests.push(JSON.parse(body) as Record<string, unknown>);
    const reply = responses[Math.min(requests.length - 1, responses.length - 1)]!;
    if (reply.delay) await new Promise(resolve => setTimeout(resolve, reply.delay));
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = ConfigSchema.parse({ dataDir: root, model: {
    protocol: 'openai-chat', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/custom`,
    model: 'open-fixture', approvedOpenWeightModels: ['open-fixture'], auth: 'none', timeoutMs: 1000,
  } });
  const client = new ModelClient(config, new Store(root));
  return { config, client, requests, job: newJob(), cleanup: async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  } };
}
const response = (content: string) => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });

test('normalizing missing or malformed usage never fabricates zero token consumption', () => {
  assert.deepEqual(normalizeUsage('openai-chat', {}), { input: null, output: null, total: null });
  assert.deepEqual(normalizeUsage('ollama-chat', {}), { input: null, output: null, total: null });
  assert.deepEqual(normalizeUsage('openai-chat', { usage: { prompt_tokens: -1, completion_tokens: '5', total_tokens: 1.5 } }), { input: null, output: null, total: null });
  assert.deepEqual(normalizeUsage('openai-chat', { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }), { input: 0, output: 0, total: 0 });
});

test('usage preserves provider counts and derives totals only from actual counts', () => {
  assert.deepEqual(normalizeUsage('openai-chat', { usage: { prompt_tokens: 11, completion_tokens: 5 } }), { input: 11, output: 5, total: 16 });
  assert.deepEqual(normalizeUsage('ollama-chat', { prompt_eval_count: 9, eval_count: 4 }), { input: 9, output: 4, total: 13 });
  assert.deepEqual(normalizeUsage('ollama-chat', { prompt_eval_count: 9 }), { input: 9, output: null, total: null });
});

test('structured responses are validated, retried no more than twice and every returned usage is recorded', async () => {
  const h = await harness([{ body: response('not JSON') }, { body: response('{"ok":false}') }, { body: response('{"ok":true}') }]);
  try {
    assert.deepEqual(await h.client.structured(h.job, 'specification', 'Return JSON', 'test', z.object({ ok: z.literal(true) })), { ok: true });
    assert.equal(h.requests.length, 3);
    assert.equal(h.job.modelCalls, 3);
    assert.equal(h.job.usage.reduce((total, item) => total + (item.total ?? 0), 0), 30);
    assert.equal(h.requests[0]?.stream, false);
    assert.equal(h.requests[0]?.model, 'open-fixture');
  } finally { await h.cleanup(); }
});

test('an endlessly invalid model output stops after the initial call plus two retries', async () => {
  const h = await harness([{ body: response('invalid') }]);
  try {
    await assert.rejects(h.client.structured(h.job, 'planner', 'Return JSON', 'test', z.object({ ok: z.literal(true) })), /failed after/);
    assert.equal(h.requests.length, 3);
    assert.equal(h.job.modelCalls, 3);
  } finally { await h.cleanup(); }
});

test('missing provider usage fails closed without retries and remains unknown in accounting', async () => {
  const h = await harness([{ body: { choices: [{ message: { content: '{"ok":true}' } }] } }]);
  try {
    await assert.rejects(h.client.structured(h.job, 'probe', 'Return JSON', 'test', z.object({ ok: z.literal(true) })), /did not report token usage/);
    assert.equal(h.requests.length, 1);
    assert.equal(h.job.usage[0]?.total, null);
  } finally { await h.cleanup(); }
});

test('authorization errors are not repeatedly sent to the provider', async () => {
  const h = await harness([{ status: 401, body: { error: 'Invalid credential' } }]);
  try {
    await assert.rejects(h.client.structured(h.job, 'probe', 'Return JSON', 'test', z.object({ ok: z.literal(true) })), /HTTP 401/);
    assert.equal(h.requests.length, 1);
  } finally { await h.cleanup(); }
});

test('exhausted model-call and token budgets prevent outbound requests', async () => {
  const h = await harness([{ body: response('{"ok":true}') }]);
  try {
    h.job.modelCalls = h.config.limits.maxModelCalls;
    await assert.rejects(h.client.request(h.job, 'developer', []), /call budget/);
    h.job.modelCalls = 0;
    h.job.usage.push({ input: 1, output: 1, total: h.config.limits.maxTokens, role: 'developer', model: 'open-fixture', at: new Date().toISOString(), durationMs: 1 });
    await assert.rejects(h.client.request(h.job, 'developer', []), /Token budget/);
    assert.equal(h.requests.length, 0);
  } finally { await h.cleanup(); }
});

test('requests have an enforced timeout', async () => {
  const h = await harness([{ body: response('{"ok":true}'), delay: 350 }]);
  try {
    h.config.model.timeoutMs = 100;
    const started = Date.now();
    await assert.rejects(h.client.request(h.job, 'developer', []), /abort|timeout/i);
    assert.ok(Date.now() - started < 1000);
  } finally { await h.cleanup(); }
});
