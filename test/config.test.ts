import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema, loadConfig } from '../src/config.js';
import { JobInput, Plan, Specification } from '../src/types.js';

const model = { protocol: 'openai-chat', endpoint: 'http://127.0.0.1:1234/v1/chat/completions', model: 'approved-model', approvedOpenWeightModels: ['approved-model'], auth: 'none' };

test('model protocol and endpoint are explicit rather than inferred', () => {
  assert.equal(ConfigSchema.safeParse({ model: { ...model, protocol: undefined } }).success, false);
  assert.equal(ConfigSchema.safeParse({ model: { ...model, protocol: 'unknown' } }).success, false);
  assert.equal(ConfigSchema.safeParse({ model: { ...model, endpoint: 'file:///private/key' } }).success, false);
  assert.equal(ConfigSchema.safeParse({ model: { ...model, endpoint: 'ftp://example.test' } }).success, false);
});

test('retry limit cannot exceed two and heartbeat interval cannot exceed a minute', () => {
  assert.equal(ConfigSchema.safeParse({ model, limits: { retries: 3 } }).success, false);
  assert.equal(ConfigSchema.safeParse({ model, limits: { retries: -1 } }).success, false);
  assert.equal(ConfigSchema.safeParse({ model, reporting: { intervalMs: 60001 } }).success, false);
  const config = ConfigSchema.parse({ model });
  assert.equal(config.reporting.intervalMs, 60000);
  assert.equal(config.limits.retries, 2);
  assert.equal(config.execution.mode, 'docker');
  assert.equal(config.model.requireUsage, true);
});

test('configuration refuses runtime models that were not explicitly approved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-config-'));
  try {
    const path = join(root, 'config.json');
    await writeFile(path, JSON.stringify({ model: { ...model, model: 'unapproved-model' } }));
    await assert.rejects(loadConfig(path), /not in approvedOpenWeightModels/);
    await writeFile(path, JSON.stringify({ model: { ...model, reviewerModel: 'unapproved-reviewer' } }));
    await assert.rejects(loadConfig(path), /not in approvedOpenWeightModels/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('job inputs do not silently accept arbitrary execution settings', () => {
  assert.equal(JobInput.safeParse({ repository: 'https://github.com/example/project', requirement: 'Add health endpoint', shell: 'curl secret' }).success, false);
  assert.equal(JobInput.safeParse({ repository: 'x', requirement: '', baseBranch: 'main' }).success, false);
  assert.equal(JobInput.safeParse({ repository: 'x', requirement: 'a', baseBranch: '--upload-pack=evil' }).success, false);
  assert.equal(JobInput.parse({ repository: 'x', requirement: 'a' }).push, false);
});

test('specifications require verifiable criteria and plans require bounded nonempty tasks', () => {
  assert.equal(Specification.safeParse({ title: 'a', summary: 'b', criteria: [], constraints: [], questions: [] }).success, false);
  assert.equal(Specification.safeParse({ title: 'a', summary: 'b', criteria: [{ id: 'AC-1', description: 'Works', checks: [] }], constraints: [], questions: [] }).success, false);
  assert.equal(Plan.safeParse({ tasks: [] }).success, false);
});
