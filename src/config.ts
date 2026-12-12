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
    timeoutMs: z.number().int().min(100).max(300000).default(90000),
  }).strict(),
  limits: z.object({
    jobMs: z.number().int().min(1000).default(10800000), taskMs: z.number().int().min(1000).default(600000),
    commandMs: z.number().int().min(100).default(120000), maxToolSteps: z.number().int().min(1).max(100).default(24),
    maxModelCalls: z.number().int().min(1).default(150), maxTokens: z.number().int().min(1).default(300000),
    retries: z.number().int().min(0).max(2).default(2), maxFileBytes: z.number().int().min(100).default(100000),
    maxContextChars: z.number().int().min(1000).default(40000), maxOutputBytes: z.number().int().min(1000).default(100000),
  }).default(() => ({ jobMs:10800000, taskMs:600000, commandMs:120000, maxToolSteps:24, maxModelCalls:150, maxTokens:300000, retries:2, maxFileBytes:100000, maxContextChars:40000, maxOutputBytes:100000 })),
  execution: z.object({
    mode: z.enum(['host', 'docker']).default('docker'), image: z.string().default('node:22-bookworm-slim'),
    installDependencies: z.boolean().default(true), allowInstallScripts: z.boolean().default(false),
    networkDuringChecks: z.boolean().default(false), memory: z.string().regex(/^\d+[mg]$/).default('1g'),
    cpus: z.number().positive().max(16).default(2),
    allowedScripts: z.array(z.string()).default(['build','test','lint','typecheck','test:unit','test:integration']),
  }).default(() => ({ mode:'docker' as const, image:'node:22-bookworm-slim', installDependencies:true, allowInstallScripts:false, networkDuringChecks:false, memory:'1g', cpus:2, allowedScripts:['build','test','lint','typecheck','test:unit','test:integration'] })),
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
  knowledgeFiles: z.array(z.string()).default([]),
}).strict();
export type Config = z.infer<typeof ConfigSchema>;
export async function loadConfig(path = 'factory.config.json'): Promise<Config> {
  const c = ConfigSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  c.dataDir = resolve(c.dataDir); c.worktreeRoot = resolve(c.worktreeRoot);
  for (const model of [c.model.model, c.model.reviewerModel].filter(Boolean)) {
    if (!c.model.approvedOpenWeightModels.includes(model!)) throw new Error(`Model ${model} is not in approvedOpenWeightModels`);
  }
  if (c.host !== '127.0.0.1' && c.host !== 'localhost' && !process.env[c.controlKeyEnv]) throw new Error('Remote binding requires a control API key');
  return c;
}
