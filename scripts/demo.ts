// End-to-end rehearsal of the whole factory without a real model.
// A scripted OpenAI-compatible server plays every agent role over real HTTP, so this
// exercises the exact code path a real model uses: probe -> analysis -> spec -> plan ->
// develop -> mid-run change request -> gates -> independent review -> integration ->
// Factory Floor reporting. Swap the model endpoint in config to run it for real.
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { ConfigSchema, loadConfig } from '../src/config.js';
import { Controller } from '../src/controller.js';

// DEMO_REAL_MODEL=1 uses the model in factory.config.json (+ .env) instead of the scripted one.
// Reporting always goes to the local stand-in so rehearsals never reach the big screen.
const REAL = process.env.DEMO_REAL_MODEL === '1' || process.argv.includes('--real');
if (REAL && existsSync('.env')) process.loadEnvFile('.env');
const root = await mkdtemp(join(tmpdir(), 'forgeflow-demo-'));
const repo = join(root, 'target');
const sh = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();

// 1. Fixture target repository with an existing passing test.
await mkdir(join(repo, 'src'), { recursive: true });
await mkdir(join(repo, 'test'), { recursive: true });
await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'calc', private: true, type: 'module', scripts: { build: 'node --check src/math.mjs', test: 'node --test' } }, null, 2) + '\n');
await writeFile(join(repo, 'src/math.mjs'), 'export const sum = (a, b) => a + b;\n');
await writeFile(join(repo, 'test/math.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/math.mjs';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n");
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
sh('add', '-A'); sh('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'baseline');

// 2. Organizer endpoint stand-in that applies Factory Floor validation.
const events: Record<string, unknown>[] = []; let stages: string[] = []; const rejected: string[] = [];
const read = async (req: IncomingMessage) => { let raw = ''; for await (const c of req) raw += String(c); return JSON.parse(raw) as Record<string, unknown>; };
const floor = createServer(async (req, res) => {
  const e = await read(req); events.push(e);
  if (Array.isArray(e.stages)) stages = e.stages as string[];
  if (e.stage !== undefined && !stages.includes(String(e.stage))) rejected.push(`stage ${String(e.stage)} not in stages`);
  if (e.status !== undefined && !['working', 'blocked', 'waiting_on_human', 'done'].includes(String(e.status))) rejected.push(`status ${String(e.status)}`);
  res.writeHead(202); res.end('{}');
});
await new Promise<void>(r => floor.listen(0, '127.0.0.1', r));

// 3. Scripted model. Each reply is what a competent model would return for that role.
let jobId = ''; let changeSent = false;
const roleCalls: Record<string, number> = {};
const MATH = (withSubtract: boolean) => 'export const sum = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n' + (withSubtract ? 'export const subtract = (a, b) => a - b;\n' : '');
function reply(system: string, user: string): unknown {
  if (system.includes('testing an API connection')) return { ok: true };
  if (system.includes('specification agent')) return {
    title: 'Add multiply', summary: 'Export multiply(a, b) from src/math.mjs.', constraints: ['Keep existing exports'], questions: [],
    criteria: [{ id: 'AC-1', description: 'multiply is exported and existing tests pass', checks: [{ kind: 'script', script: 'test' }, { kind: 'file_contains', path: 'src/math.mjs', text: 'export const multiply' }] }],
  };
  if (system.includes('task planner')) return { tasks: [{ id: 'T1', title: 'Implement multiply', instructions: 'Add multiply export to src/math.mjs', dependsOn: [], criteriaIds: ['AC-1'], files: ['src/math.mjs'] }] };
  if (system.includes('Revise the specification')) return {
    specification: {
      title: 'Add multiply and subtract', summary: 'Export multiply and subtract.', constraints: ['Keep existing exports'], questions: [],
      criteria: [
        { id: 'AC-1', description: 'multiply is exported and existing tests pass', checks: [{ kind: 'script', script: 'test' }, { kind: 'file_contains', path: 'src/math.mjs', text: 'export const multiply' }] },
        { id: 'AC-2', description: 'subtract is exported', checks: [{ kind: 'file_contains', path: 'src/math.mjs', text: 'export const subtract' }] },
      ],
    },
    tasks: [{ id: 'T2', title: 'Implement subtract', instructions: 'Add subtract export, keep multiply', dependsOn: ['T1'], criteriaIds: ['AC-2'], files: ['src/math.mjs'] }],
    invalidateTaskIds: [],
  };
  if (system.includes('You are the developer')) {
    const u = JSON.parse(user) as { task: { id: string }; recentTools: { action: { tool: string } }[] };
    if (!changeSent) { changeSent = true; void controller.change(jobId, 'Also export subtract(a, b) from src/math.mjs.'); console.log('\n>>> CHANGE REQUEST injected mid-run\n'); }
    const done = u.recentTools.map(t => t.action.tool);
    if (!done.includes('read')) return { tool: 'read', path: 'src/math.mjs' };
    if (!done.includes('write')) return { tool: 'write', path: 'src/math.mjs', content: MATH(u.task.id !== 'T1') };
    if (!done.includes('check')) return { tool: 'check', script: 'test' };
    return { tool: 'finish', summary: `Implemented ${u.task.id}` };
  }
  if (system.includes('You are the test author')) {
    // Adds a NEW test file for the criteria; existing test/math.test.mjs stays untouched.
    const u = JSON.parse(user) as { specification: { criteria: { id: string }[] }; recentTools: { action: { tool: string } }[] };
    const done = u.recentTools.map(t => t.action.tool), subtract = u.specification.criteria.some(c => c.id === 'AC-2');
    if (!done.includes('read')) return { tool: 'read', path: 'test/math.test.mjs' };
    if (!done.includes('write')) return { tool: 'write', path: 'test/math-criteria.test.mjs', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport * as math from '../src/math.mjs';\ntest('AC-1 multiply', () => { assert.equal(math.multiply(3, 4), 12); assert.equal(math.multiply(-2, 5), -10); });\n" + (subtract ? "test('AC-2 subtract', () => { assert.equal(math.subtract(7, 10), -3); });\n" : '') };
    if (!done.includes('check')) return { tool: 'check', script: 'test' };
    return { tool: 'finish', summary: 'Added test/math-criteria.test.mjs covering the acceptance criteria; all pass.' };
  }
  if (system.includes('independent reviewer')) return { approved: true, summary: 'Diff adds pure exports; tests pass; no security concerns.', findings: [] };
  throw new Error(`Unscripted role: ${system.slice(0, 120)}`);
}
const model = createServer(async (req, res) => {
  const body = await read(req) as { messages: { content: string }[] };
  const system = body.messages[0]!.content, user = body.messages[1]!.content;
  const role = /You are (?:the |an )?([\w -]+?)[.,]/.exec(system)?.[1] ?? 'other'; roleCalls[role] = (roleCalls[role] ?? 0) + 1;
  const content = JSON.stringify(reply(system, user));
  const prompt = Math.ceil(JSON.stringify(body.messages).length / 4), completion = Math.ceil(content.length / 4);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } }));
});
await new Promise<void>(r => model.listen(0, '127.0.0.1', r));

// 4. Run the factory exactly as the CLI would.
const config = ConfigSchema.parse({
  dataDir: join(root, 'data'), worktreeRoot: join(root, 'worktrees'),
  model: REAL ? (await loadConfig('factory.config.json')).model
    : { protocol: 'openai-chat', endpoint: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/chat/completions`, model: 'scripted-demo', approvedOpenWeightModels: ['scripted-demo'], auth: 'none' },
  execution: { mode: 'host', installDependencies: false },
  reporting: { format: 'factory-floor', endpoint: `http://127.0.0.1:${(floor.address() as AddressInfo).port}/v1/events`, timeoutMs: 5000 },
});
const controller = new Controller(config);
const started = Date.now();
const job = await controller.create({ repository: repo, requirement: 'Export multiply(a, b) from src/math.mjs.' });
jobId = job.id;
// With a real model, inject the change request as soon as development starts.
const injector = REAL ? setInterval(() => { void controller.get(jobId).then(j => {
  if (!changeSent && j.phase === 'development') { changeSent = true; void controller.change(jobId, 'Also export subtract(a, b) from src/math.mjs.'); console.log('\n>>> CHANGE REQUEST injected mid-run\n'); }
}); }, 1000) : undefined;
console.log(`model: ${config.model.model} @ ${config.model.endpoint}`);
await controller.run(job.id);
clearInterval(injector);
await new Promise(r => setTimeout(r, 300)); // let fire-and-forget stage reports land
controller.close(); model.close(); floor.close();

// 5. Verify from independent evidence, not from the factory's own claims.
const final = await controller.get(job.id);
const source = await readFile(join(repo, 'src/math.mjs'), 'utf8');
const log = sh('log', '--format=%an %s');
const checks: [string, boolean][] = [
  ['job finished as done', final.status === 'done'],
  ['main contains multiply (original requirement)', /export\s+(?:const|function|let)\s+multiply\b/.test(source)],
  ['main contains subtract (mid-run change request)', /export\s+(?:const|function|let)\s+subtract\b/.test(source)],
  ['change request applied without restarting completed work', REAL
    ? final.changes.length > 0 && final.changes.every(c => c.state === 'applied') && final.revision > 1 && final.tasks.some(t => t.state === 'completed')
    : final.tasks.some(t => t.id === 'T1' && t.state === 'completed') && final.tasks.some(t => t.id === 'T2' && t.state === 'completed')],
  ['commits on main are by the factory identity', log.split('\n').slice(0, -1).every(l => l.startsWith('Factory Bot'))],
  ['FACTORY.md and factory-logs/ delivered on main', existsSync(join(repo, 'FACTORY.md')) && existsSync(join(repo, 'factory-logs', final.id, 'prompts.jsonl')) && readFileSync(join(repo, 'FACTORY.md'), 'utf8').includes(final.id)],
  ['existing test still passes on main', (() => { try { execFileSync('node', ['--test', 'test/math.test.mjs'], { cwd: repo, stdio: 'pipe' }); return true; } catch { return false; } })()],
  ['every gate passed incl. independent review', final.gates.length > 0 && final.gates.every(g => g.passed) && final.gates.some(g => g.name === 'independent-review')],
  ['pipeline stages reported first', events[0]?.type === 'pipeline'],
  ['done event reported', events.some(e => e.type === 'done')],
  ['organizer validation accepted every event', rejected.length === 0],
  // Calls that failed at HTTP level (e.g. 502) return no usage; every answered call must report it.
  ['token usage tracked for every answered call', final.usage.length > 0 && final.usage.every(u => u.total !== null)],
];
console.log('\n================ FORGEFLOW END-TO-END DEMO ================');
console.log(`job ${final.id} in ${((Date.now() - started) / 1000).toFixed(1)}s, model calls ${final.modelCalls}, tokens ${final.usage.reduce((n, u) => n + (u.total ?? 0), 0)}`);
console.log(`test author files on main: ${(final.testFiles ?? []).filter(f => existsSync(join(repo, f))).join(', ') || 'none'}`);
console.log('calls by role:', JSON.stringify(roleCalls));
console.log('git log on main:\n  ' + log.split('\n').join('\n  '));
console.log(`reported events: ${events.map(e => `${String(e.type)}:${String(e.stage ?? '')}/${String(e.status ?? '')}`).join(' ')}`);
if (rejected.length) console.log('rejected:', rejected);
for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`artifacts and logs: ${config.dataDir}`);
if (checks.some(([, ok]) => !ok)) { console.log(`error: ${final.error ?? 'none'}`); process.exitCode = 1; }
