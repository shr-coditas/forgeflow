import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safePath, isSensitive, isProtected, redact } from '../src/util.js';
import { Store } from '../src/store.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-security-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'main.ts'), 'export const value = 1;');
  return root;
}

test('safePath allows ordinary source files and new nested source paths', async () => {
  const root = await fixture();
  try {
    assert.equal(await safePath(root, 'src/main.ts'), resolve(root, 'src/main.ts'));
    assert.equal(await safePath(root, 'src/new/feature.ts', true), resolve(root, 'src/new/feature.ts'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('safePath rejects traversal, absolute paths, ambiguous separators and null bytes', async () => {
  const root = await fixture();
  try {
    for (const path of ['', '../secret', 'src/../../secret', './src/main.ts', '/etc/passwd',
      'C:/Windows/System32/config', 'C:\\Windows\\System32', '\\\\host\\share\\file',
      'src\\..\\outside', 'src//main.ts', 'src/./main.ts', 'src/main.ts\0']) {
      await assert.rejects(safePath(root, path, true), undefined, path);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows-normalized names cannot bypass protected files or target device handles', async () => {
  const root = await fixture();
  try {
    for (const path of ['package.json.', 'package.json ', '.git./config', '.git /config',
      'test ./unit.ts', 'src/CON', 'src/NUL.txt', 'src/COM1', 'src/LPT1.log']) {
      await assert.rejects(safePath(root, path, true), undefined, path);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('developer cannot modify tests, package commands, lockfiles or validation configuration', async () => {
  const root = await fixture();
  try {
    for (const path of ['test/unit.ts', 'tests/api.ts', '__tests__/main.ts', 'src/main.test.ts',
      'src/main.spec.ts', 'fixtures/expected.json', 'package.json', 'package-lock.json',
      'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'eslint.config.js', 'vitest.config.ts',
      'jest.config.js', '.github/workflows/check.yml', 'AGENTS.md']) {
      assert.equal(isProtected(path), true, path);
      await assert.rejects(safePath(root, path, true), /Protected/, path);
    }
    assert.equal(await safePath(root, 'src/main.test.ts'), resolve(root, 'src/main.test.ts'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('secret and execution metadata paths cannot be read or written by model tools', async () => {
  const root = await fixture();
  try {
    for (const path of ['.env', '.env.production', '.git/config', '.npmrc', '.aws/credentials',
      '.ssh/id_rsa', 'nested/.env.local', 'secrets/private.key', 'cert/client.pem',
      '.factory/jobs/job/state.json', 'node_modules/pkg/index.js']) {
      assert.equal(isSensitive(path), true, path);
      await assert.rejects(safePath(root, path), /Protected/, path);
      await assert.rejects(safePath(root, path, true), /Protected/, path);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('safePath rejects directory links even when link targets are inside the workspace', async () => {
  const root = await fixture();
  try {
    await symlink(join(root, 'src'), join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(safePath(root, 'shortcut/main.ts'), /Symbolic|escapes/);
    await assert.rejects(safePath(root, 'shortcut/new.ts', true), /Symbolic|escapes/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('safePath rejects links that escape the workspace', async () => {
  const root = await fixture();
  const outside = await fixture();
  try {
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(safePath(root, 'escape/src/main.ts'), /Symbolic|escapes/);
    await assert.rejects(safePath(root, 'escape/new.ts', true), /Symbolic|escapes/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('redaction strips explicit secrets, authorization, assignments and embedded URL credentials', () => {
  const output = redact('long-live-secret Bearer abc.def.ghi api_key=abc123 password=hunter2 https://alice:pass123@example.test', ['long-live-secret']);
  for (const secret of ['long-live-secret', 'abc.def.ghi', 'abc123', 'hunter2', 'alice:pass123']) {
    assert.equal(output.includes(secret), false, secret);
  }
});

test('JSON event fields containing secret names are redacted without breaking JSON', async () => {
  const root = await fixture();
  try {
    const store = new Store(root);
    await store.event('job-1', 'http.error', { api_key: 'credential-abcdef', password: 'password-abcdef', token: 'token-abcdef' });
    const raw = await readFile(join(root, 'jobs', 'job-1', 'events.jsonl'), 'utf8');
    for (const value of ['credential-abcdef', 'password-abcdef', 'token-abcdef']) assert.equal(raw.includes(value), false, value);
    const parsed = JSON.parse(raw) as { details: Record<string, string> };
    assert.equal(parsed.details.api_key, '[REDACTED]');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Store identifiers and artifact names cannot escape their job directories', async () => {
  const root = await fixture();
  try {
    const store = new Store(root);
    assert.throws(() => store.jobDir('../../escape'));
    await assert.rejects(store.artifact('job-1', '../../escape.json', {}));
    await assert.rejects(store.artifact('job-1', 'C:/escape.json', {}));
  } finally { await rm(root, { recursive: true, force: true }); }
});
