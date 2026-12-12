import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommand, cleanEnv, Executor } from '../src/process.js';
import { ConfigSchema } from '../src/config.js';

test('process output and exit code come from the actual executable', async () => {
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(7)'], process.cwd());
  assert.equal(result.code, 7);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
  assert.equal(result.timedOut, false);
});

test('shell metacharacters in arguments are literal values, not shell commands', async () => {
  const literal = 'value; echo injected && $(whoami) | more';
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', literal], process.cwd());
  assert.equal(result.code, 0);
  assert.equal(result.stdout, literal);
});

test('command timeout terminates a hanging process and returns a failing result', async () => {
  const result = await runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000); setTimeout(()=>process.exit(0),10000)'], process.cwd(), { timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
  assert.ok(result.durationMs < 5000);
});

test('command output is bounded and exceeding the limit fails the command', async () => {
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(1000000)); setInterval(()=>{},1000); setTimeout(()=>process.exit(0),10000)'], process.cwd(), { maxOutputBytes: 1024 });
  assert.equal(result.outputLimited, true);
  assert.notEqual(result.code, 0);
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 1024);
  assert.ok(result.durationMs < 5000);
});

test('model and reporting credentials are not inherited by repository commands', () => {
  const key = 'FACTORY_TEST_SECRET';
  const original = process.env[key];
  process.env[key] = 'private-test-token';
  try {
    assert.equal(cleanEnv()[key], undefined);
    assert.equal(cleanEnv().CI, 'true');
    assert.equal(cleanEnv().GIT_TERMINAL_PROMPT, '0');
  } finally {
    if (original === undefined) delete process.env[key]; else process.env[key] = original;
  }
});

test('script executor refuses unapproved or shell-like script names before launching', async () => {
  const config = ConfigSchema.parse({ model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host' } });
  const executor = new Executor(config);
  await assert.rejects(executor.script(process.cwd(), 'npm', 'deploy'), /not allowed/);
  await assert.rejects(executor.script(process.cwd(), 'npm', 'test;whoami'), /not allowed/);
  await assert.rejects(executor.script(process.cwd(), 'npm', '--eval'), /not allowed/);
});
