import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envFilePath, findComposeFile, loadUiKnowledge, parseWorkspaceGlobs, workspacePackageManifests } from '../src/workspace.js';

test('parseWorkspaceGlobs reads a block list with quotes and comments, skipping negations', () => {
  const yaml = [
    '# workspace',
    'packages:',
    "  - 'apps/*'   # applications",
    '  - "packages/**"',
    '  - tools',
    "  - '!**/test/**'",
    '',
    'catalog:',
    '  - not-a-package',
  ].join('\n');
  assert.deepEqual(parseWorkspaceGlobs(yaml), ['apps/*', 'packages/**', 'tools']);
});

test('parseWorkspaceGlobs handles CRLF, BOM, quoted key and duplicates', () => {
  const yaml = '﻿"packages":\r\n  - apps/*\r\n  - apps/*\r\n  - libs/*\r\n';
  assert.deepEqual(parseWorkspaceGlobs(yaml), ['apps/*', 'libs/*']);
});

test('parseWorkspaceGlobs reads an inline flow list', () => {
  assert.deepEqual(parseWorkspaceGlobs("packages: [apps/*, 'libs/b', \"pkgs/**\", '!apps/legacy'] # inline"), ['apps/*', 'libs/b', 'pkgs/**']);
  assert.deepEqual(parseWorkspaceGlobs('packages: []'), []);
});

test('parseWorkspaceGlobs returns [] without a packages key', () => {
  assert.deepEqual(parseWorkspaceGlobs('onlyBuiltDependencies:\n  - esbuild\n'), []);
  assert.deepEqual(parseWorkspaceGlobs(''), []);
});

test('workspacePackageManifests matches dir/*, dir/**, exact dirs and honours exclusions', () => {
  const files = [
    'package.json',
    'apps/web/package.json',
    'apps/api/package.json',
    'apps/legacy/package.json',
    'apps/web/nested/package.json',
    'packages/a/package.json',
    'packages/a/b/package.json',
    'tools/package.json',
    'tools/sub/package.json',
    'other/x/package.json',
    'apps/web/node_modules/dep/package.json',
    'apps/web/src/index.ts',
  ];
  const result = workspacePackageManifests(files, ['apps/*', 'packages/**', 'tools', '!apps/legacy']);
  assert.deepEqual(result.sort(), [
    'apps/api/package.json', 'apps/web/package.json',
    'packages/a/b/package.json', 'packages/a/package.json',
    'tools/package.json',
  ]);
});

test('workspacePackageManifests accepts ./ prefixes and trailing slashes; ** prefix globs', () => {
  const files = ['apps/web/package.json', 'deep/x/svc/package.json', 'svc/package.json'];
  assert.deepEqual(workspacePackageManifests(files, ['./apps/*/']), ['apps/web/package.json']);
  assert.deepEqual(workspacePackageManifests(files, ['**/svc']).sort(), ['deep/x/svc/package.json', 'svc/package.json']);
  assert.deepEqual(workspacePackageManifests(files, []), []);
});

test('workspacePackageManifests treats glob metacharacters literally', () => {
  assert.deepEqual(workspacePackageManifests(['appsXweb/package.json', 'apps.web/package.json'], ['apps.web']), ['apps.web/package.json']);
});

test('findComposeFile prefers compose.yaml naming order and only root files', () => {
  assert.equal(findComposeFile(['docker-compose.yml', 'compose.yaml', 'compose.yml']), 'compose.yaml');
  assert.equal(findComposeFile(['docker-compose.yml', 'docker-compose.yaml']), 'docker-compose.yaml');
  assert.equal(findComposeFile(['infra/compose.yaml', 'README.md']), undefined);
  assert.equal(findComposeFile([]), undefined);
});

async function tempRoot() { return mkdtemp(join(tmpdir(), 'forgeflow-ws-')); }
const agentsDir = (root: string, dir: string) => join(root, dir, 'node_modules', '@anyscope', 'sunset-ui', 'agents');

test('loadUiKnowledge prefers llms.txt over llms-full.txt in a workspace dir', async () => {
  const root = await tempRoot();
  try {
    await mkdir(agentsDir(root, 'apps/web'), { recursive: true });
    await writeFile(join(agentsDir(root, 'apps/web'), 'llms.txt'), 'SHORT RULES');
    await writeFile(join(agentsDir(root, 'apps/web'), 'llms-full.txt'), 'FULL RULES');
    const out = await loadUiKnowledge(root, ['apps/web']);
    assert.deepEqual(out, [{ source: 'apps/web/node_modules/@anyscope/sunset-ui/agents/llms.txt', text: 'SHORT RULES' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('loadUiKnowledge falls back to llms-full.txt and clips to 15000 chars', async () => {
  const root = await tempRoot();
  try {
    await mkdir(agentsDir(root, 'apps/web'), { recursive: true });
    await writeFile(join(agentsDir(root, 'apps/web'), 'llms-full.txt'), 'a'.repeat(15000) + 'TAIL');
    const out = await loadUiKnowledge(root, ['apps/web']);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.source, 'apps/web/node_modules/@anyscope/sunset-ui/agents/llms-full.txt');
    assert.equal(out[0]!.text.length, 15000);
    assert.ok(!out[0]!.text.includes('TAIL'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('loadUiKnowledge returns [] when absent and dedupes repeated dirs; root is also scanned', async () => {
  const root = await tempRoot();
  try {
    assert.deepEqual(await loadUiKnowledge(root, ['apps/web', 'missing']), []);
    await mkdir(agentsDir(root, 'apps/web'), { recursive: true });
    await writeFile(join(agentsDir(root, 'apps/web'), 'llms.txt'), 'WEB');
    await mkdir(agentsDir(root, ''), { recursive: true });
    await writeFile(join(agentsDir(root, ''), 'llms.txt'), 'ROOT');
    const out = await loadUiKnowledge(root, ['apps/web', 'apps/web']);
    assert.deepEqual(out.map(o => [o.source, o.text]), [
      ['node_modules/@anyscope/sunset-ui/agents/llms.txt', 'ROOT'],
      ['apps/web/node_modules/@anyscope/sunset-ui/agents/llms.txt', 'WEB'],
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('envFilePath returns regular env files only and rejects unsafe dirs', async () => {
  const root = await tempRoot();
  try {
    await mkdir(join(root, 'apps', 'api'), { recursive: true });
    await writeFile(join(root, '.env.example'), 'A=1');
    await writeFile(join(root, 'apps', 'api', '.env.example'), 'B=1');
    await mkdir(join(root, 'dirlike', '.env.example'), { recursive: true });
    assert.equal(await envFilePath(root, '', '.env.example'), join(root, '.env.example'));
    assert.equal(await envFilePath(root, 'apps/api', '.env.example'), join(root, 'apps', 'api', '.env.example'));
    assert.equal(await envFilePath(root, 'apps', '.env.example'), undefined);
    assert.equal(await envFilePath(root, 'dirlike', '.env.example'), undefined);
    await assert.rejects(envFilePath(root, '..', '.env.example'));
    await assert.rejects(envFilePath(root, 'apps/../..', '.env.example'));
    await assert.rejects(envFilePath(root, 'node_modules', '.env.example'), /Protected/);
    await assert.rejects(envFilePath(root, join(root, 'apps'), '.env.example'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('envFilePath refuses a symlinked env file', async (t) => {
  const root = await tempRoot();
  try {
    const outside = await tempRoot();
    await writeFile(join(outside, 'secret'), 'S=1');
    try { await symlink(join(outside, 'secret'), join(root, '.env.example'), 'file'); }
    catch { t.skip('symlinks not permitted on this host'); await rm(outside, { recursive: true, force: true }); return; }
    assert.equal(await envFilePath(root, '', '.env.example'), undefined);
    await rm(outside, { recursive: true, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});
