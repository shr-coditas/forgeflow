import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ConfigSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { analyzeRepository } from '../src/repository.js';
import type { Job } from '../src/types.js';

test('analyzeRepository discovers pnpm workspaces, compose file and workspace stack', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-repo-ws-'));
  const repo = join(root, 'repo');
  try {
    await mkdir(join(repo, 'apps', 'api'), { recursive: true });
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'mono', private: true, packageManager: 'pnpm@9.12.0', scripts: { build: 'pnpm -r build', test: 'pnpm -r test' } }, null, 2));
    await writeFile(join(repo, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    await writeFile(join(repo, 'compose.yaml'), 'services:\n  db:\n    image: postgres:16\n');
    await writeFile(join(repo, 'apps', 'api', 'package.json'), JSON.stringify({ name: '@mono/api', scripts: { build: 'tsc', test: 'vitest run', 'db:migrate': 'drizzle-kit migrate' }, dependencies: { fastify: '^5.0.0', 'drizzle-orm': '^0.36.0' }, devDependencies: { vitest: '^2.0.0' } }, null, 2));
    await writeFile(join(repo, 'apps', 'api', '.env.example'), 'DATABASE_URL=postgres://localhost/db\n');
    const sh = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    sh('add', '-A'); sh('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'baseline');

    const config = ConfigSchema.parse({ dataDir: join(root, 'state'), worktreeRoot: join(root, 'wt'), model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host' } });
    const store = new Store(config.dataDir);
    const job: Job = {
      id: 'ws-job', input: { repository: repo, requirement: 'x', baseBranch: 'main', acceptance: [], push: false },
      status: 'running', phase: 'repository-analysis', createdAt: '', updatedAt: '', worktree: repo, tasks: [], revision: 1, changes: [], clarifications: [],
      humanInterventions: 0, usage: [], modelCalls: 0, gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
    };
    const a = await analyzeRepository(job, config, store);
    assert.equal(a.packageManager, 'pnpm');
    assert.equal(a.composeFile, 'compose.yaml');
    assert.deepEqual(a.workspaces, [{ path: 'apps/api', name: '@mono/api', scripts: { build: 'tsc', test: 'vitest run', 'db:migrate': 'drizzle-kit migrate' }, dependencies: ['fastify', 'drizzle-orm', 'vitest'] }]);
    assert.ok(a.stack.includes('drizzle-orm@^0.36.0'), a.stack.join(','));
    assert.ok(a.stack.includes('fastify@^5.0.0'));
    assert.ok(a.stack.includes('vitest@^2.0.0'));
    assert.deepEqual(a.scripts, { build: 'pnpm -r build', test: 'pnpm -r test' });
    assert.deepEqual(a.warnings, []);
    for (const p of ['pnpm-workspace.yaml', 'compose.yaml', 'apps/api/package.json', 'apps/api/.env.example']) assert.ok(p in a.context, `context missing ${p}`);
    assert.ok('package.json' in a.protectedHashes && 'apps/api/package.json' in a.protectedHashes);
    assert.ok(!a.files.includes('apps/api/.env.example'), 'env files are sensitive and not listed as model-visible files');
    const artifact = JSON.parse(await readFile(join(store.jobDir(job.id), 'analysis.json'), 'utf8')) as { composeFile?: string };
    assert.equal(artifact.composeFile, 'compose.yaml');

    // Same HEAD: served from cache.
    const again = await analyzeRepository(job, config, store);
    assert.deepEqual(again, a);
    assert.ok((await readFile(join(store.jobDir(job.id), 'events.jsonl'), 'utf8')).includes('analysis.cache_hit'));
    assert.ok(existsSync(join(config.dataDir, 'cache', `${a.cacheKey}.json`)));
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});
