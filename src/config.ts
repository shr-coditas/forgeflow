import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';

const HttpUrl = z.string().url().refine(v => ['http:', 'https:'].includes(new URL(v).protocol), 'HTTP(S) URL required');
export const ConfigSchema = z.object({
  dataDir: z.string().default('.factory'),
  worktreeRoot: z.string().default(join(homedir(), '.codex', 'worktrees', 'forgeflow')),
  host: z.string().default('127.0.0.1'), port: z.number().int().min(0).max(65535).default(4310),
  controlKeyEnv: z.string().default('FACTORY_CONTROL_KEY'),
  model: z.object({
    protocol: z.enum(['openai-chat', 'ollama-chat']), endpoint: HttpUrl,
    model: z.string().min(1), reviewerModel: z.string().optional(),
    approvedOpenWeightModels: z.array(z.string().min(1)).min(1),
    keyEnv: z.string().default('FACTORY_MODEL_KEY'), auth: z.enum(['bearer', 'header', 'none']).default('bearer'),
    authHeader: z.string().default('X-API-Key'),
    structuredOutput: z.enum(['json-schema', 'json-object', 'prompt']).default('prompt'),
    nativeTools: z.boolean().default(false), requireUsage: z.boolean().default(true),
    maxOutputTokens: z.number().int().min(64).max(32768).default(4096),
    /** Provider-specific request fields merged into every chat request, e.g. {"reasoning":{"enabled":false}} for OpenRouter. */
    extraBody: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().int().min(100).max(300000).default(90000),
  }).strict(),
  limits: z.object({
    jobMs: z.number().int().min(1000).default(10800000), taskMs: z.number().int().min(1000).default(600000),
    commandMs: z.number().int().min(100).default(120000), maxToolSteps: z.number().int().min(1).max(100).default(24),
    maxModelCalls: z.number().int().min(1).default(150), maxTokens: z.number().int().min(1).default(300000),
    retries: z.number().int().min(0).max(2).default(2), maxFileBytes: z.number().int().min(100).default(100000),
    maxContextChars: z.number().int().min(1000).default(40000), maxOutputBytes: z.number().int().min(1000).default(100000),
    // Dependency installs (uv sync, npm ci, ...) and per-project verification runs of multi-project repositories.
    installMs: z.number().int().min(100).default(900000), projectCommandMs: z.number().int().min(100).default(900000),
  }).default(() => ({ jobMs:10800000, taskMs:600000, commandMs:120000, maxToolSteps:24, maxModelCalls:150, maxTokens:300000, retries:2, maxFileBytes:100000, maxContextChars:40000, maxOutputBytes:100000, installMs:900000, projectCommandMs:900000 })),
  execution: z.object({
    mode: z.enum(['host', 'docker']).default('docker'), image: z.string().default('node:22-bookworm-slim'),
    installDependencies: z.boolean().default(true), allowInstallScripts: z.boolean().default(false),
    networkDuringChecks: z.boolean().default(false), memory: z.string().regex(/^\d+[mg]$/).default('1g'),
    cpus: z.number().positive().max(16).default(2),
    allowedScripts: z.array(z.string()).default(['build','test','lint','typecheck','test:unit','test:integration']),
    // auto: start docker compose services (e.g. PostgreSQL) and run db migrations before install/gates.
    services: z.enum(['auto','off']).default('auto'),
    // Extra environment variable NAMES passed through to repository commands (values never logged).
    passEnv: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
    // Private npm scopes: scope -> registry URL, passed to npm/pnpm as --<scope>:registry=<url>. Auth stays in the user's ~/.npmrc (never read here).
    registryScopes: z.record(z.string().regex(/^@[a-z0-9][a-z0-9._-]*$/i), HttpUrl).default({}),
    // Run build/test/lint once on the base commit so gates fail only on regressions, never on pre-existing failures.
    baseline: z.boolean().default(true),
  }).default(() => ({ mode:'docker' as const, image:'node:22-bookworm-slim', installDependencies:true, allowInstallScripts:false, networkDuringChecks:false, memory:'1g', cpus:2, allowedScripts:['build','test','lint','typecheck','test:unit','test:integration'], services:'auto' as const, passEnv:[], registryScopes:{}, baseline:true })),
  github: z.object({
    pollIssues: z.boolean().default(true), intervalMs: z.number().int().min(5000).max(600000).default(60000),
    tokenEnv: z.string().default('GITHUB_TOKEN'), commentOnIssues: z.boolean().default(true),
  }).default(() => ({ pollIssues:true, intervalMs:60000, tokenEnv:'GITHUB_TOKEN', commentOnIssues:true })),
  reporting: z.object({
    endpoint: HttpUrl.optional(), questionEndpoint: HttpUrl.optional(),
    keyEnv: z.string().default('FACTORY_REPORT_KEY'), intervalMs: z.number().int().min(100).max(60000).default(60000),
    timeoutMs: z.number().int().min(100).max(30000).default(10000),
    statuses: z.object({ queued:z.string(), running:z.string(), paused:z.string(), failed:z.string(), done:z.string() }).default({queued:'queued',running:'running',paused:'paused',failed:'failed',done:'done'}),
    bodyTemplate: z.record(z.string(), z.unknown()).optional(),
    teamId: z.string().default('forgeflow'),
    format: z.enum(['generic', 'factory-floor']).default('generic'),
    links: z.record(z.string(), HttpUrl).optional(),
  }).default(() => ({ keyEnv:'FACTORY_REPORT_KEY', intervalMs:60000, timeoutMs:10000, statuses:{queued:'queued',running:'running',paused:'paused',failed:'failed',done:'done'}, teamId:'forgeflow', format:'generic' as const })),
  // Runtime logs pushed while the job runs to an orphan branch of the target repository (no shared history with code).
  logs: z.object({
    publish: z.boolean().default(true), branch: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/).default('factory-logs'),
    intervalMs: z.number().int().min(15000).max(3600000).default(120000),
  }).default(() => ({ publish:true, branch:'factory-logs', intervalMs:120000 })),
  knowledgeFiles: z.array(z.string()).default([]),
  // npm packages whose agents/llms.txt (UI library rules) is fetched with `npm pack` before specification.
  uiKnowledgePackages: z.array(z.string().regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i)).default([]),
  // Independent test author adds NEW test files after development, before quality gates.
  testAuthor: z.boolean().default(true),
}).strict();
export type Config = z.infer<typeof ConfigSchema>;
export async function loadConfig(path = 'factory.config.json'): Promise<Config> {
  const c = ConfigSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  c.dataDir = resolve(c.dataDir); c.worktreeRoot = resolve(c.worktreeRoot);
  applyModelOverrides(c, process.env);
  for (const model of [c.model.model, c.model.reviewerModel].filter(Boolean)) {
    if (!c.model.approvedOpenWeightModels.includes(model!)) throw new Error(`Model ${model} is not in approvedOpenWeightModels`);
  }
  if (c.host !== '127.0.0.1' && c.host !== 'localhost' && !process.env[c.controlKeyEnv]) throw new Error('Remote binding requires a control API key');
  return c;
}

// Frontier models are banned at runtime by the event rules; refuse them even if configured.
const FRONTIER = /claude|anthropic|opus|sonnet|haiku|fable|gpt-|openai\/|gemini|o[134]-/i;
export function assertOpenWeight(model: string): void {
  if (FRONTIER.test(model)) throw new Error(`Model ${model} looks like a frontier model; runtime must use free or open-weight models`);
}
/** One-line model switch: FACTORY_MODEL_URL (base URL or full endpoint) and FACTORY_MODEL override the file. */
export function applyModelOverrides(c: Config, env: Record<string, string | undefined>): void {
  const url = env.FACTORY_MODEL_URL?.trim(), model = env.FACTORY_MODEL?.trim(), reviewer = env.FACTORY_REVIEWER_MODEL?.trim();
  // FACTORY_MODEL_KEY_ENV names the variable holding the key, so several provider keys can live in .env side by side.
  // FACTORY_REPORTING=off keeps everything local: heartbeats are written to the job folder, nothing is sent to the board.
  if (/^(off|false|0|no)$/i.test(env.FACTORY_REPORTING?.trim() ?? '')) { delete c.reporting.endpoint; delete c.reporting.questionEndpoint; }
  const extra = env.FACTORY_MODEL_EXTRA_BODY?.trim();
  if (extra) c.model.extraBody = z.record(z.string(), z.unknown()).parse(JSON.parse(extra));
  const keyEnv = env.FACTORY_MODEL_KEY_ENV?.trim();
  if (keyEnv) c.model.keyEnv = keyEnv;
  if (url) c.model.endpoint = HttpUrl.parse(url);
  if (model) { c.model.model = model; if (!c.model.approvedOpenWeightModels.includes(model)) c.model.approvedOpenWeightModels.push(model); }
  if (reviewer) { c.model.reviewerModel = reviewer; if (!c.model.approvedOpenWeightModels.includes(reviewer)) c.model.approvedOpenWeightModels.push(reviewer); }
  if (c.model.protocol === 'openai-chat' && !/\/chat\/completions\/?$/.test(c.model.endpoint)) c.model.endpoint = c.model.endpoint.replace(/\/+$/, '') + '/chat/completions';
  // OpenRouter reasoning models spend the output budget on hidden reasoning and can return empty content;
  // the factory asks for short structured answers, so reasoning is off unless configured otherwise.
  if (!c.model.extraBody && /openrouter\.ai/i.test(c.model.endpoint)) c.model.extraBody = { reasoning: { enabled: false } };
  for (const m of [c.model.model, c.model.reviewerModel].filter((v): v is string => Boolean(v))) assertOpenWeight(m);
}
