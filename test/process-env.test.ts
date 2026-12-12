import test from 'node:test';
import assert from 'node:assert/strict';
import { commandEnv } from '../src/process.js';
import { ConfigSchema } from '../src/config.js';

const model = { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' } as const;

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('commandEnv passes listed names and withholds unlisted secrets', () => {
  withEnv({ FF_TEST_DATABASE_URL: 'postgres://db', FF_TEST_ABSENT: undefined, FACTORY_MODEL_KEY: 'model-secret', FACTORY_CONTROL_KEY: 'ctl-secret', GITHUB_TOKEN: 'gh-secret', FF_TEST_UNLISTED: 'nope' }, () => {
    const config = ConfigSchema.parse({ model, execution: { mode: 'host', passEnv: ['FF_TEST_DATABASE_URL', 'FF_TEST_ABSENT'] } });
    const env = commandEnv(config);
    assert.equal(env.FF_TEST_DATABASE_URL, 'postgres://db');
    assert.ok(!('FF_TEST_ABSENT' in env));
    for (const name of ['FACTORY_MODEL_KEY', 'FACTORY_CONTROL_KEY', 'GITHUB_TOKEN', 'FF_TEST_UNLISTED']) assert.ok(!(name in env), name);
    assert.ok(!Object.values(env).some(v => v === 'model-secret' || v === 'gh-secret' || v === 'ctl-secret'));
    assert.equal(env.CI, 'true');
    assert.equal(env.COREPACK_ENABLE_DOWNLOAD_PROMPT, '0');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  });
});

test('commandEnv with empty passEnv carries only the base allowlist', () => {
  withEnv({ FACTORY_MODEL_KEY: 'model-secret', FF_TEST_DATABASE_URL: 'postgres://db' }, () => {
    const env = commandEnv(ConfigSchema.parse({ model, execution: { mode: 'host' } }));
    assert.ok(!('FACTORY_MODEL_KEY' in env));
    assert.ok(!('FF_TEST_DATABASE_URL' in env));
    const allowed = new Set(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES',
      'CI', 'NO_COLOR', 'GIT_TERMINAL_PROMPT', 'COREPACK_ENABLE_DOWNLOAD_PROMPT', 'COREPACK_HOME']);
    for (const key of Object.keys(env)) assert.ok(allowed.has(key), `unexpected env ${key}`);
  });
});
