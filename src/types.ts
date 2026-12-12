import { z } from 'zod';
import { Commands } from './toolchain.js';

export const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const Status = z.enum(['queued', 'running', 'paused', 'failed', 'done']);
export type Status = z.infer<typeof Status>;
export const Check = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('script'), script: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal('file_contains'), path: z.string().min(1), text: z.string().min(1).max(5000) }).strict(),
  z.object({ kind: z.literal('file_not_contains'), path: z.string().min(1), text: z.string().min(1).max(5000) }).strict(),
]);
export type Check = z.infer<typeof Check>;
export const Criterion = z.object({ id: Id, description: z.string().min(1).max(2000), checks: z.array(Check).min(1).max(10) }).strict();
export const Specification = z.object({
  title: z.string().min(1).max(200), summary: z.string().min(1).max(8000),
  criteria: z.array(Criterion).min(1).max(40),
  constraints: z.array(z.string().max(2000)).max(30),
  questions: z.array(z.string().min(1).max(1000)).max(10),
  // Judgement calls made instead of asking; recorded in FACTORY.md and the job trail.
  decisions: z.array(z.string().min(1).max(1000)).max(30).default([]),
}).strict();
export type Specification = z.infer<typeof Specification>;
export const PlannedTask = z.object({
  id: Id, title: z.string().min(1).max(200), instructions: z.string().min(1).max(5000),
  dependsOn: z.array(Id).max(40), criteriaIds: z.array(Id).min(1).max(40),
  files: z.array(z.string().min(1).max(500)).min(1).max(30),
}).strict();
export type PlannedTask = z.infer<typeof PlannedTask>;
export const Plan = z.object({ tasks: z.array(PlannedTask).min(1).max(40) }).strict();
export const ChangePlan = z.object({
  specification: Specification, tasks: z.array(PlannedTask).max(40), invalidateTaskIds: z.array(Id).max(40),
}).strict();
export type ChangePlan = z.infer<typeof ChangePlan>;
export type Task = PlannedTask & { state: 'pending' | 'running' | 'completed' | 'superseded' | 'failed'; attempts: number; commit?: string; error?: string };
export const JobInput = z.object({
  repository: z.string().min(1).max(2000), requirement: z.string().min(1).max(30000),
  baseBranch: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/).default('main'),
  acceptance: z.array(Criterion).max(40).default([]),
  push: z.boolean().default(false),
  // Verification command overrides (any language, Node included); simple command lines, no shell operators.
  commands: Commands.optional(),
}).strict();
export type JobInput = z.infer<typeof JobInput>;
export interface Usage { input: number | null; output: number | null; total: number | null; }
export interface UsageRecord extends Usage { role: string; model: string; at: string; durationMs: number; }
export interface GateResult { name: string; passed: boolean; durationMs: number; evidence: string; }
export interface RepoAnalysis {
  head: string; cacheKey: string; files: string[]; scripts: Record<string, string>;
  /** npm, pnpm or yarn for Node; the toolchain manager (pip, go, cargo, maven, ...) otherwise. */
  packageManager: 'npm' | 'pnpm' | 'yarn' | (string & {}); stack: string[]; context: Record<string, string>;
  protectedHashes: Record<string, string>; manifest: string; warnings: string[];
  /** pnpm/npm workspace packages (path of the package directory, '' never used for root). */
  workspaces?: { path: string; name?: string; scripts: Record<string, string>; dependencies: string[] }[];
  /** docker compose file at repo root, if any. */
  composeFile?: string;
  /** Non-Node toolchain or job command overrides: argv per verification script name (see toolchain.ts). */
  toolchain?: RepoToolchain;
  /** Multi-project repositories (e.g. backend/ Python + web/ Node): one toolchain per project directory; build/test/lint aggregate across them. */
  projects?: RepoProject[];
  /** Directories (relative, '' = root) holding a tracked .env.example. */
  envDirs?: string[];
}
export interface RepoProject {
  /** Script prefix (`backend` in `backend:test`); `root` for the repository root. */
  name: string; dir: string; language: string; manager: string;
  /** Install steps (argv) run in `dir`; Node steps get --ignore-scripts and registry scope flags at install time. */
  install?: string[][];
  /** Commands per verb (build/test/lint), each run in `dir`; several commands (e.g. ruff + mypy) all have to pass. */
  commands: Record<string, string[][]>;
  testFramework?: string; okExitCodes?: Record<string, number[]>; notes?: string[]; problem?: string;
}
/** Result of one verification command on the base commit, before any development. */
export interface BaselineEntry {
  command: string; code: number; ok: boolean;
  /** false when the command could not run at all (timeout, missing tool or infrastructure, no parseable result). */
  ran: boolean; summary: string;
  /** Failing test ids (pytest node ids, vitest/jest/node test names) when parseable. */
  failures?: string[]; counts?: Record<string, number>;
  /** Normalized diagnostics (file: message, without line numbers) of failing build/lint commands. */
  diagnostics?: string[];
}
export interface Baseline { head: string; capturedAt: string; entries: Record<string, BaselineEntry>; skipped?: string; }
export interface RepoToolchain {
  language: string; manager: string; commands: Record<string, string[]>; install?: string[][];
  testFramework?: string; venv?: string; okExitCodes?: Record<string, number[]>; notes?: string[]; ignore?: string[]; problem?: string;
}
export interface IssueRef { number: number; title: string; url: string; state: 'change' | 'follow-up' | 'initial'; changeId?: string; receivedAt: string; }
export interface Job {
  id: string; input: JobInput; status: Status; phase: string; createdAt: string; updatedAt: string;
  startedAt?: string; endedAt?: string; deadline?: number;
  repositoryPath?: string; worktree?: string; branch?: string; baseHead?: string;
  analysis?: RepoAnalysis; specification?: Specification; tasks: Task[];
  revision: number; changes: { id: string; requirement: string; state: 'pending' | 'applied'; createdAt: string }[];
  clarifications: { question: string; answer?: string }[]; humanInterventions: number;
  usage: UsageRecord[]; modelCalls: number; gates: GateResult[]; commits: string[];
  pauseRequested: boolean; error?: string;
  /** Paused because the model provider or network failed; the factory re-checks it and resumes on its own. */
  providerWait?: boolean; integratedCommit?: string;
  verifiedHead?: string; capabilitiesVerified?: boolean; dependenciesInstalled?: boolean;
  repairAttempts?: number;
  servicesStarted?: boolean;
  authoredTestsDropped?: boolean;
  /** UI library rules (e.g. Sunset UI agents/llms.txt) loaded after dependency install. */
  knowledge?: { source: string; text: string }[];
  /** GitHub issues already open when the job started (not treated as new stories). */
  seenIssues?: number[];
  issues?: IssueRef[];
  deliveredHead?: string;
  /** New test files added by the independent test author (never baseline files). */
  testFiles?: string[];
  /** Revision for which the test author last ran (once per revision, not per repair). */
  testsWrittenRevision?: number;
  reporting: { sent: number; failed: number; lastSuccess?: string; lastError?: string };
  /** Verification results on the base commit; gates fail only on new failures. */
  baseline?: Baseline;
  /** Node projects the developer scaffolded in directories that did not exist at the base commit. */
  scaffolded?: { name: string; dir: string; installedHash?: string; installError?: string }[];
}
export const Review = z.object({
  approved: z.boolean(), summary: z.string().min(1).max(4000),
  findings: z.array(z.object({ severity: z.enum(['critical', 'high', 'medium', 'low']), path: z.string(), message: z.string().min(1).max(3000) }).strict()).max(40),
}).strict();
export type Review = z.infer<typeof Review>;
