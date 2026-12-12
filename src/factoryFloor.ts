// Payloads for the organizer's "Factory Floor" reporting API (POST /v1/events).
// Spec: type is required; omitted fields keep their last value; status is one of
// working | blocked | waiting_on_human | done; usage carries running totals per model.
import type { Job } from './types.js';

export const STAGES = ['probe', 'analyze', 'spec', 'plan', 'implement', 'review', 'verify', 'ship'] as const;
export type Stage = typeof STAGES[number];

const PHASE_STAGE: Record<string, Stage> = {
  'queued': 'probe', 'model-probe': 'probe', 'probe-complete': 'probe',
  'repository-analysis': 'analyze', 'dependencies': 'analyze', 'services': 'analyze', 'baseline': 'analyze', 'delivery-record': 'ship',
  'specification': 'spec', 'planning': 'plan', 'change-planning': 'plan',
  'development': 'implement', 'test-authoring': 'implement', 'independent-review': 'review', 'quality-gates': 'verify',
  'integrating': 'ship', 'complete': 'ship',
};

const PHASE_TEXT: Record<string, string> = {
  'queued': 'Queued', 'model-probe': 'Probing model endpoint capabilities',
  'repository-analysis': 'Analysing repository structure, scripts and conventions',
  'dependencies': 'Installing dependencies', 'services': 'Starting database services and running migrations',
  'baseline': 'Recording build, test and lint results of the base commit',
  'delivery-record': 'Writing FACTORY.md and factory-logs', 'specification': 'Writing specification and acceptance criteria',
  'planning': 'Breaking the specification into tasks', 'change-planning': 'Applying a change request to the plan',
  'development': 'Implementing tasks', 'test-authoring': 'Independent test author adding new tests', 'independent-review': 'Independent reviewer checking the diff',
  'quality-gates': 'Running build, tests, lint and acceptance checks', 'integrating': 'Integrating verified changes',
  'complete': 'Finished', 'awaiting-input': 'Waiting for a human answer', 'recovery': 'Recovering after restart',
  'failed': 'Stopped on an error',
};

/** Stage for a phase; phases outside the pipeline (paused, failed) keep the previous stage. */
export function stageFor(phase: string, previous: Stage = 'probe'): Stage {
  return PHASE_STAGE[phase] ?? previous;
}

export function statusFor(job: Job): 'working' | 'blocked' | 'waiting_on_human' | 'done' {
  switch (job.status) {
    case 'done': return 'done';
    case 'paused': return 'waiting_on_human';
    case 'failed': return 'blocked';
    default: return 'working';
  }
}

/** Counts from runner-specific summaries (cargo, dotnet, Maven Surefire, pytest, go test); undefined when none match. */
export function toolchainCounts(text: string): { passed: number; failed: number } | undefined {
  const sum = (ms: RegExpMatchArray[], p: (m: RegExpMatchArray) => number, f: (m: RegExpMatchArray) => number) => ({ passed: ms.reduce((n, m) => n + p(m), 0), failed: ms.reduce((n, m) => n + f(m), 0) });
  // pnpm -r prefixes each line with the package ("apps/web test:      Tests  9 passed (9)"); sum every package.
  const vitest = [...text.matchAll(/^(?:[^\n]*?\s)?Tests\s+([^\n]*?)\(\d+\)/gm)];
  if (vitest.length) return sum(vitest, m => Number(/(\d+) passed/.exec(m[1]!)?.[1] ?? 0), m => Number(/(\d+) failed/.exec(m[1]!)?.[1] ?? 0));
  const cargo = [...text.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.length) return sum(cargo, m => Number(m[1]), m => Number(m[2]));
  const dotnet = [...text.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+)/g)];
  if (dotnet.length) return sum(dotnet, m => Number(m[2]), m => Number(m[1]));
  const dotnetOld = [...text.matchAll(/Passed:\s*(\d+)[,.]\s*Failed:\s*(\d+)/g)];
  if (dotnetOld.length) return sum(dotnetOld, m => Number(m[1]), m => Number(m[2]));
  // Surefire prints per-class lines and then the overall summary: the last line is the total.
  const surefire = [...text.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+)(?:,\s*Skipped:\s*(\d+))?/g)].at(-1);
  if (surefire) { const [run, fail, err, skip] = [1, 2, 3, 4].map(i => Number(surefire[i] ?? 0)) as [number, number, number, number]; return { passed: run - fail - err - skip, failed: fail + err }; }
  const pytest = /(?:^|\n)=*\s*((?:\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?)(?:, )?)+) in [\d.]+s/.exec(text);
  if (pytest) { const n = (w: string) => Number(new RegExp(`(\\d+) ${w}`).exec(pytest[1]!)?.[1] ?? 0); return { passed: n('passed'), failed: n('failed') + n('errors?') }; }
  const goOk = text.match(/^ok\s+\S+\s+(?:[\d.]+m?s|\(cached\))/gm)?.length ?? 0, goFail = text.match(/^\s*--- FAIL:/gm)?.length ?? 0;
  if (goOk || goFail) return { passed: goOk, failed: goFail };
  return undefined;
}

/** Best-effort test counts from the latest test gate output, falling back to gate pass/fail counts. */
export function testCounts(job: Job): { passed: number; failed: number } {
  const testGates = job.gates.filter(g => g.name.startsWith('test'));
  let passed = 0, failed = 0, parsed = false;
  for (const gate of testGates) {
    const specific = toolchainCounts(gate.evidence);
    if (specific) { passed += specific.passed; failed += specific.failed; parsed = true; continue; }
    const p = /(?:^|\s|#\s*)pass(?:ed)?\s+(\d+)|(\d+)\s+pass(?:ed|ing)?\b/i.exec(gate.evidence);
    const f = /(?:^|\s|#\s*)fail(?:ed)?\s+(\d+)|(\d+)\s+fail(?:ed|ing)?\b/i.exec(gate.evidence);
    if (p) { passed += Number(p[1] ?? p[2]); parsed = true; }
    if (f) { failed += Number(f[1] ?? f[2]); parsed = true; }
  }
  if (parsed) return { passed, failed };
  return { passed: testGates.filter(g => g.passed).length, failed: testGates.filter(g => !g.passed).length };
}

export function usageByModel(job: Job): { model: string; input_tokens: number; output_tokens: number }[] {
  const totals = new Map<string, { model: string; input_tokens: number; output_tokens: number }>();
  for (const u of job.usage) {
    const entry = totals.get(u.model) ?? { model: u.model, input_tokens: 0, output_tokens: 0 };
    entry.input_tokens += u.input ?? 0; entry.output_tokens += u.output ?? 0;
    totals.set(u.model, entry);
  }
  return [...totals.values()];
}

function clip(text: string, max = 200): string { return text.length <= max ? text : `${text.slice(0, max - 1)}…`; }

export function linksFor(job: Job, configured?: Record<string, string>): Record<string, string> | undefined {
  const links: Record<string, string> = { ...(configured ?? {}) };
  if (!links.repo && /^https?:\/\//.test(job.input.repository)) links.repo = job.input.repository.replace(/\.git$/, '');
  const entries = Object.entries(links).slice(0, 5);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function nowText(job: Job): string {
  const running = job.tasks.filter(t => t.state === 'running');
  if (job.status === 'paused' && job.clarifications.some(q => !q.answer)) {
    return clip(`Waiting on human: ${job.clarifications.find(q => !q.answer)!.question}`);
  }
  if (job.status === 'failed') return clip(`Blocked: ${job.error ?? 'unknown error'}`);
  if (running.length) return clip(`${PHASE_TEXT[job.phase] ?? job.phase}: ${running.map(t => t.title).join('; ')}`);
  return clip(PHASE_TEXT[job.phase] ?? job.phase);
}

export function pipelineEvent(stage: Stage): Record<string, unknown> {
  return { type: 'pipeline', stages: [...STAGES], stage };
}

export function heartbeatEvent(job: Job, stage: Stage, configuredLinks?: Record<string, string>): Record<string, unknown> {
  const active = job.tasks.filter(t => t.state !== 'superseded');
  const body: Record<string, unknown> = {
    type: job.status === 'done' ? 'done' : 'heartbeat',
    stage, status: statusFor(job), now: nowText(job),
    progress: { done: active.filter(t => t.state === 'completed').length, total: active.length },
    tests: testCounts(job),
    agents_active: job.status === 'running' ? Math.max(1, job.tasks.filter(t => t.state === 'running').length) : 0,
    human_interventions: job.humanInterventions,
    usage: { llm_calls: job.modelCalls, by_model: usageByModel(job) },
  };
  const links = linksFor(job, configuredLinks);
  if (links) body.links = links;
  if (job.status === 'done') {
    const t = testCounts(job);
    body.message = clip(`Integrated ${job.integratedCommit?.slice(0, 12) ?? ''}; ${active.length} tasks, tests ${t.passed} passed / ${t.failed} failed`);
  }
  return body;
}
