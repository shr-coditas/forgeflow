import test from 'node:test';
import assert from 'node:assert/strict';
import type { Job } from '../src/types.js';
import { heartbeatEvent, pipelineEvent, stageFor, statusFor, STAGES, testCounts, usageByModel } from '../src/factoryFloor.js';

function job(over: Partial<Job> = {}): Job {
  return {
    id: 'j1', input: { repository: 'https://github.com/o/r.git', requirement: 'x', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'development', createdAt: '', updatedAt: '', tasks: [], revision: 1, changes: [], clarifications: [],
    humanInterventions: 0, usage: [], modelCalls: 0, gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 }, ...over,
  };
}

test('pipeline stages satisfy organizer limits (1-20 names, <=30 chars, unique)', () => {
  const e = pipelineEvent('probe');
  const stages = e.stages as string[];
  assert.equal(e.type, 'pipeline');
  assert.ok(stages.length >= 1 && stages.length <= 20);
  assert.ok(stages.every(s => s.length <= 30));
  assert.equal(new Set(stages).size, stages.length);
});

test('every phase maps to a declared stage; off-pipeline phases keep the previous stage', () => {
  for (const phase of ['model-probe', 'repository-analysis', 'specification', 'planning', 'development', 'independent-review', 'quality-gates', 'integrating', 'complete']) {
    assert.ok((STAGES as readonly string[]).includes(stageFor(phase)), phase);
  }
  assert.equal(stageFor('awaiting-input', 'implement'), 'implement');
  assert.equal(stageFor('failed', 'verify'), 'verify');
});

test('status uses only the four organizer words', () => {
  assert.equal(statusFor(job({ status: 'queued' })), 'working');
  assert.equal(statusFor(job({ status: 'running' })), 'working');
  assert.equal(statusFor(job({ status: 'paused' })), 'waiting_on_human');
  assert.equal(statusFor(job({ status: 'failed' })), 'blocked');
  assert.equal(statusFor(job({ status: 'done' })), 'done');
});

test('usage is aggregated as running totals per model', () => {
  const j = job({ usage: [
    { role: 'dev', model: 'qwen', at: '', durationMs: 1, input: 10, output: 5, total: 15 },
    { role: 'rev', model: 'qwen', at: '', durationMs: 1, input: 7, output: null, total: null },
    { role: 'dev', model: 'other', at: '', durationMs: 1, input: 1, output: 1, total: 2 },
  ] });
  assert.deepEqual(usageByModel(j), [
    { model: 'qwen', input_tokens: 17, output_tokens: 5 },
    { model: 'other', input_tokens: 1, output_tokens: 1 },
  ]);
});

test('test counts are parsed from node:test and vitest output, with gate fallback', () => {
  assert.deepEqual(testCounts(job({ gates: [{ name: 'test', passed: false, durationMs: 1, evidence: '# tests 44\n# pass 41\n# fail 3' }] })), { passed: 41, failed: 3 });
  assert.deepEqual(testCounts(job({ gates: [{ name: 'test', passed: true, durationMs: 1, evidence: 'Tests  12 passed (12)' }] })), { passed: 12, failed: 0 });
  assert.deepEqual(testCounts(job({ gates: [{ name: 'test', passed: true, durationMs: 1, evidence: 'ok' }] })), { passed: 1, failed: 0 });
});

test('heartbeat carries required fields; message stays within 200 chars', () => {
  const body = heartbeatEvent(job({ tasks: [
    { id: 't1', title: 'A'.repeat(300), instructions: 'i', dependsOn: [], criteriaIds: ['c'], files: ['f'], state: 'running', attempts: 0 },
    { id: 't2', title: 'B', instructions: 'i', dependsOn: [], criteriaIds: ['c'], files: ['f'], state: 'completed', attempts: 0 },
  ] }), 'implement');
  assert.equal(body.type, 'heartbeat');
  assert.equal(body.stage, 'implement');
  assert.equal(body.status, 'working');
  assert.ok((body.now as string).length <= 200);
  assert.deepEqual(body.progress, { done: 1, total: 2 });
  assert.equal(body.agents_active, 1);
  assert.deepEqual(body.links, { repo: 'https://github.com/o/r' });
});

test('done job produces a done event with a message', () => {
  const body = heartbeatEvent(job({ status: 'done', phase: 'complete', integratedCommit: 'abcdef1234567890' }), 'ship');
  assert.equal(body.type, 'done');
  assert.equal(body.status, 'done');
  assert.match(body.message as string, /abcdef123456/);
});

test('one-line model switch via env, base URL normalised, frontier models refused', async () => {
  const { ConfigSchema, applyModelOverrides } = await import('../src/config.js');
  const base = () => ConfigSchema.parse({ model: { protocol: 'openai-chat', endpoint: 'http://localhost:1/v1/chat/completions', model: 'm', approvedOpenWeightModels: ['m'] } });
  const c = base();
  applyModelOverrides(c, { FACTORY_MODEL_URL: 'https://openrouter.ai/api/v1/', FACTORY_MODEL: 'qwen/qwen3-coder:free' });
  assert.equal(c.model.endpoint, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(c.model.model, 'qwen/qwen3-coder:free');
  assert.ok(c.model.approvedOpenWeightModels.includes('qwen/qwen3-coder:free'));
  for (const banned of ['anthropic/claude-sonnet-4', 'openai/gpt-4o', 'google/gemini-2.5-pro']) {
    assert.throws(() => applyModelOverrides(base(), { FACTORY_MODEL: banned }), /frontier/);
  }
});
