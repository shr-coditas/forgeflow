import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import { Agents, ClarificationNeeded } from '../src/agents.js';
import { ConfigSchema } from '../src/config.js';
import { ModelClient } from '../src/model.js';
import { Executor } from '../src/process.js';
import { Store } from '../src/store.js';
import type { Job, Task } from '../src/types.js';

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-tools-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/main.ts'), 'export const value = 1;\n');
  await writeFile(join(root, 'src/other.ts'), 'export const untouched = true;\n');
  const config = ConfigSchema.parse({ dataDir: join(root, 'state'), model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host' } });
  const store = new Store(config.dataDir);
  const job: Job = {
    id: 'tools-job', input: { repository: root, requirement: 'Implement', baseBranch: 'main', acceptance: [], push: false },
    status: 'running', phase: 'execution', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    worktree: root, tasks: [], revision: 1, changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0,
    gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
    analysis: { head: 'head', cacheKey: 'cache', files: ['src/main.ts', 'src/other.ts'], scripts: {}, packageManager: 'npm', stack: [], context: {}, protectedHashes: {}, manifest: '{}', warnings: [] },
  };
  const task: Task = { id: 'task-1', title: 'Implement', instructions: 'Change value', dependsOn: [], criteriaIds: ['AC-1'], files: ['src/main.ts'], state: 'running', attempts: 1 };
  return { root, job, task, config, agents: new Agents(config, store, new ModelClient(config, store), new Executor(config)), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('developer tools read bounded context and write only assigned source files', async () => {
  const h = await harness();
  try {
    assert.equal(await h.agents.executeTool(h.job, h.task, { tool: 'read', path: 'src/main.ts', offset: 0, length: 6 }), 'export');
    await h.agents.executeTool(h.job, h.task, { tool: 'write', path: 'src/main.ts', content: 'export const value = 2;\n' });
    assert.equal(await readFile(join(h.root, 'src/main.ts'), 'utf8'), 'export const value = 2;\n');
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'write', path: 'src/other.ts', content: 'changed' }), /outside assigned/);
    assert.equal(await readFile(join(h.root, 'src/other.ts'), 'utf8'), 'export const untouched = true;\n');
  } finally { await h.cleanup(); }
});

test('assigning a protected test or package path does not bypass write protection', async () => {
  const h = await harness();
  try {
    h.task.files = ['test/main.test.ts', 'package.json', '.env'];
    for (const path of h.task.files) await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'write', path, content: '{}' }), /Protected/);
  } finally { await h.cleanup(); }
});

test('replacement requires exactly one match and does not silently edit multiple occurrences', async () => {
  const h = await harness();
  try {
    await writeFile(join(h.root, 'src/main.ts'), 'first repeat second repeat');
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'replace', path: 'src/main.ts', oldText: 'repeat', newText: 'replacement' }), /exactly once/);
    assert.equal(await readFile(join(h.root, 'src/main.ts'), 'utf8'), 'first repeat second repeat');
  } finally { await h.cleanup(); }
});

test('replacement inserts the requested text literally, including dollar replacement tokens', async () => {
  const h = await harness();
  try {
    await h.agents.executeTool(h.job, h.task, { tool: 'replace', path: 'src/main.ts', oldText: '1', newText: '"$&"' });
    assert.equal(await readFile(join(h.root, 'src/main.ts'), 'utf8'), 'export const value = "$&";\n');
  } finally { await h.cleanup(); }
});

test('oversized file output is rejected before changing the source', async () => {
  const h = await harness();
  try {
    h.config.limits.maxFileBytes = 100;
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'write', path: 'src/main.ts', content: '😀'.repeat(26) }), /write limit/);
    assert.equal(await readFile(join(h.root, 'src/main.ts'), 'utf8'), 'export const value = 1;\n');
  } finally { await h.cleanup(); }
});

test('a clarification action raises a typed pause signal', async () => {
  const h = await harness();
  try {
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'clarify', question: 'Which authentication role is required?' }), ClarificationNeeded);
    assert.equal(await readFile(join(h.root, 'src/main.ts'), 'utf8'), 'export const value = 1;\n');
  } finally { await h.cleanup(); }
});

test('developer cannot execute an arbitrary or absent repository script', async () => {
  const h = await harness();
  try {
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'check', script: 'anything' }), /Unknown repository script/);
    h.job.analysis!.scripts.deploy = 'echo dangerous';
    await assert.rejects(h.agents.executeTool(h.job, h.task, { tool: 'check', script: 'deploy' }), /not allowed/);
  } finally { await h.cleanup(); }
});

test('a model response that arrives after the task deadline cannot finish the task successfully', async () => {
  const h = await harness();
  try {
    h.config.limits.taskMs = 1000;
    h.agents.model.structured = async <T>(_job: Job, _role: string, _system: string, _user: string, schema: ZodType<T>): Promise<T> => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return schema.parse({ tool: 'finish', summary: 'Finished after the limit' });
    };
    await assert.rejects(h.agents.develop(h.job, h.task), /timeout|deadline/i);
  } finally { await h.cleanup(); }
});
