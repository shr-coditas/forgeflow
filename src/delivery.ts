// Delivery record committed to the target repository: FACTORY.md plus factory-logs/<jobId>/ (events, prompts, artifacts).
// Everything written here is redacted again with the store's secrets; the commit is refused unless it touches only these paths.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Check, Job } from './types.js';
import { Review } from './types.js';
import { Store } from './store.js';
import { git } from './repository.js';
import { usageByModel } from './factoryFloor.js';
import { now, redact, safePath } from './util.js';

export const MAX_LOG_BYTES = 5 * 1024 * 1024;
const SKIP = new Set(['state.json', 'outbox.json', 'heartbeat.json']);
const STANDARD = ['events.jsonl', 'prompts.jsonl', 'summary.json'];

export const clip = (text: string, max = 300) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
export const cell = (text: unknown, max = 160) => clip(String(text ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim(), max) || '—';
const quote = (text: string) => text.split(/\r?\n/).map(l => `> ${l}`).join('\n');
export const n = (v: number) => v.toLocaleString('en-US');
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m ${s % 60}s` : m ? `${m}m ${s % 60}s` : ms < 1000 ? `${ms}ms` : `${s}s`;
}
function check(c: Check): string {
  return c.kind === 'script' ? `script \`${c.script}\`` : `${c.kind} \`${c.path}\`: "${cell(c.text, 80)}"`;
}
export function totals(rows: Job['usage']) {
  return rows.reduce((t, u) => ({ input: t.input + (u.input ?? 0), output: t.output + (u.output ?? 0), total: t.total + (u.total ?? 0), calls: t.calls + 1 }), { input: 0, output: 0, total: 0, calls: 0 });
}
function grouped(job: Job, key: 'role' | 'model') {
  const groups = new Map<string, Job['usage']>();
  for (const u of job.usage) groups.set(u[key], [...(groups.get(u[key]) ?? []), u]);
  return [...groups.entries()].map(([name, rows]) => ({ name, ...totals(rows) }));
}
/** Only the delivery record changed: FACTORY.md or anything under factory-logs/. */
export function deliveryOnlyChange(paths: string[]): boolean {
  return paths.every(p => { const x = p.replaceAll('\\', '/').replace(/^"|"$/g, ''); return x === 'FACTORY.md' || (x.startsWith('factory-logs/') && !x.split('/').includes('..')); });
}
/** Keeps the newest lines within the byte limit, with a marker naming how many oldest lines were dropped. */
export function truncateLog(text: string, limit = MAX_LOG_BYTES): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const lines = text.split('\n'); let size = Buffer.byteLength(text), dropped = 0;
  while (lines.length > 1 && size > limit - 200) { size -= Buffer.byteLength(lines.shift()!) + 1; dropped++; }
  const kept = lines.join('\n');
  return `${JSON.stringify({ truncated: true, droppedOldestLines: dropped, note: `log truncated to ${limit} bytes` })}\n${Buffer.byteLength(kept) > limit ? kept.slice(-Math.floor(limit / 4)) : kept}`;
}

/** Redacts with the given secrets, then keeps the newest lines within the size limit. */
export const sanitizeLog = (text: string, secrets: string[]) => truncateLog(redact(text, secrets));
/** Runtime log files of a store job directory worth publishing: events, prompts and JSON artifacts (never state/outbox/heartbeat), sorted. */
export async function logFiles(source: string): Promise<string[]> {
  return existsSync(source) ? (await readdir(source)).filter(f => f === 'events.jsonl' || f === 'prompts.jsonl' || (f.endsWith('.json') && !SKIP.has(f) && /^[a-z0-9_.-]+$/i.test(f))).sort() : [];
}

export function renderFactoryMd(job: Job, previous?: string, files?: string[]): string {
  const models = [...new Set(job.usage.map(u => u.model))];
  const started = job.startedAt ?? job.createdAt, ended = job.endedAt ?? job.updatedAt ?? now();
  const header = ['# FACTORY.md — autonomous delivery record', '',
    `All commits on this delivery were made autonomously by the ForgeFlow factory under the git identity **Factory Bot** <factory@localhost>, using the open-weight model${models.length > 1 ? 's' : ''} ${models.length ? models.map(m => `\`${m}\``).join(', ') : '(no model calls recorded)'}. Each job below records what was asked, what was decided without asking, the plan, the verification evidence and token usage; full agent prompts and event logs live under \`factory-logs/<jobId>/\`.`, ''].join('\n');
  const out: string[] = [`## Job ${job.id}`, '',
    `**Status:** ${job.status} · **Phase:** ${job.phase} · **Revision:** ${job.revision} · **Branch:** \`${job.branch ?? '—'}\` · **Integrated:** ${job.integratedCommit ? `\`${job.integratedCommit.slice(0, 12)}\`` : '—'}`, '',
    '### Requirement', '', quote(clip(job.input.requirement, 3000)), ''];
  out.push('### Change requests & GitHub issues', '');
  if (!job.changes.length && !job.issues?.length) out.push('None.');
  for (const c of job.changes) out.push(`- Change \`${c.id}\` (${c.state}, ${c.createdAt}): ${cell(c.requirement, 400)}`);
  for (const i of job.issues ?? []) out.push(`- [#${i.number}](${i.url}) ${cell(i.title, 200)} — ${i.state}${i.changeId ? ` → change \`${i.changeId}\`` : ''} (received ${i.receivedAt})`);
  out.push('');
  const spec = job.specification;
  out.push('### Specification criteria', '');
  if (!spec) out.push('No specification was produced.');
  else {
    out.push(`**${cell(spec.title, 200)}** — ${cell(spec.summary, 600)}`, '');
    for (const c of spec.criteria) out.push(`- **${c.id}** — ${cell(c.description, 400)}  \n  Checks: ${c.checks.map(check).join('; ')}`);
    if (spec.constraints.length) out.push('', 'Constraints:', ...spec.constraints.map(c => `- ${cell(c, 400)}`));
  }
  out.push('', '### Decisions made without asking (judgement)', '');
  out.push(...(spec?.decisions?.length ? spec.decisions.map(d => `- ${cell(d, 600)}`) : ['No explicit judgement calls were recorded.']));
  out.push('', '### Questions asked and human answers', '');
  out.push(...(job.clarifications.length ? job.clarifications.map(q => `- **Q:** ${cell(q.question, 600)}  \n  **A:** ${q.answer ? cell(q.answer, 600) : '_unanswered_'}`) : ['No questions were asked; the factory proceeded on the recorded decisions above.']));
  out.push('', `Human interventions: **${job.humanInterventions}**`, '');
  out.push('### Task plan', '', '| Task | Title | State | Attempts | Commit | Files |', '|---|---|---|---|---|---|');
  for (const t of job.tasks) out.push(`| ${cell(t.id)} | ${cell(t.title)} | ${t.state} | ${t.attempts} | ${t.commit ? `\`${t.commit.slice(0, 8)}\`` : '—'} | ${cell(t.files.join(', '), 240)} |`);
  if (!job.tasks.length) out.push('| — | No tasks planned | — | — | — | — |');
  out.push('', '### Quality gates', '', '| Gate | Result | Duration | Evidence |', '|---|---|---|---|');
  for (const g of job.gates) out.push(`| ${cell(g.name)} | ${g.passed ? 'PASS' : 'FAIL'} | ${duration(g.durationMs)} | ${cell(g.evidence.split(/\r?\n/).find(l => l.trim()) ?? '', 200)} |`);
  if (!job.gates.length) out.push('| — | not run | — | — |');
  const reviewGate = [...job.gates].reverse().find(g => g.name === 'independent-review');
  if (reviewGate) {
    let parsed: Review | undefined; try { const r = Review.safeParse(JSON.parse(reviewGate.evidence)); if (r.success) parsed = r.data; } catch { /* evidence is not JSON */ }
    if (parsed) {
      out.push('', '### Independent review', '', `${parsed.approved ? 'Approved' : 'Rejected'}: ${cell(parsed.summary, 1000)}`, '');
      out.push(...(parsed.findings.length ? parsed.findings.map(f => `- **${f.severity}** \`${cell(f.path, 120)}\`: ${cell(f.message, 400)}`) : ['No findings.']));
    }
  }
  const all = totals(job.usage);
  out.push('', '### Token usage', '', `${n(job.modelCalls)} model calls; ${n(all.input)} input + ${n(all.output)} output = ${n(all.total)} total tokens${job.usage.some(u => u.total === null) ? ' (some calls reported no usage)' : ''}.`, '');
  for (const key of ['role', 'model'] as const) {
    out.push(`| ${key === 'role' ? 'Role' : 'Model'} | Calls | Input | Output | Total |`, '|---|---|---|---|---|');
    for (const g of grouped(job, key)) out.push(`| ${cell(g.name)} | ${g.calls} | ${n(g.input)} | ${n(g.output)} | ${n(g.total)} |`);
    out.push('');
  }
  out.push('### Timing', '', `- Started: ${started}`, `- ${job.endedAt ? 'Ended' : 'Recorded'}: ${ended}`, `- Duration: ${duration(Date.parse(ended) - Date.parse(started))}`, '');
  out.push('### Logs', '', ...[...new Set([...STANDARD, ...(files ?? [])])].sort().map(f => `- [\`factory-logs/${job.id}/${f}\`](factory-logs/${job.id}/${f})`), '');
  // Keep older jobs (newest first); drop the old header and any earlier section for this same job.
  const older = (previous ?? '').split(/^(?=## Job )/m).filter(s => s.startsWith('## Job ') && !s.startsWith(`## Job ${job.id}\n`) && !s.startsWith(`## Job ${job.id}\r\n`));
  return `${header}\n${out.join('\n')}${older.length ? `\n${older.map(s => s.trimEnd()).join('\n\n')}\n` : ''}`;
}

/** Writes FACTORY.md and factory-logs/<jobId>/ into the worktree and commits them; returns the new HEAD or undefined if nothing changed. */
export async function writeDelivery(job: Job, store: Store): Promise<string | undefined> {
  const root = job.worktree; if (!root) throw new Error('Delivery requires a prepared worktree');
  const source = store.jobDir(job.id), rel = `factory-logs/${job.id}`;
  await mkdir(await safePath(root, rel), { recursive: true });
  const names = await logFiles(source);
  let bytes = 0; const files: string[] = [];
  const put = async (name: string, text: string) => {
    const content = sanitizeLog(text, store.secrets);
    await writeFile(await safePath(root, `${rel}/${name}`), content, { mode: 0o644 });
    bytes += Buffer.byteLength(content); files.push(name);
  };
  for (const name of names) await put(name, await readFile(join(source, name), 'utf8'));
  const sum = totals(job.usage);
  await put('summary.json', JSON.stringify({
    jobId: job.id, status: job.status, phase: job.phase, revision: job.revision, startedAt: job.startedAt, endedAt: job.endedAt, updatedAt: job.updatedAt,
    usage: { modelCalls: job.modelCalls, input: sum.input, output: sum.output, total: sum.total, byRole: grouped(job, 'role'), byModel: usageByModel(job) },
    gates: job.gates.map(g => ({ name: g.name, passed: g.passed, durationMs: g.durationMs })),
    tasks: job.tasks.map(t => ({ id: t.id, title: t.title, state: t.state, attempts: t.attempts, commit: t.commit, files: t.files })),
    commits: job.commits, integratedCommit: job.integratedCommit, humanInterventions: job.humanInterventions, issues: (job.issues ?? []).map(i => i.number),
  }, null, 2));
  const mdPath = await safePath(root, 'FACTORY.md');
  const previous = existsSync(mdPath) ? await readFile(mdPath, 'utf8') : undefined;
  const md = redact(renderFactoryMd(job, previous, files), store.secrets);
  await writeFile(mdPath, md, { mode: 0o644 }); bytes += Buffer.byteLength(md);
  // Deterministic guard: the delivery commit may touch nothing but the delivery record.
  const paths = [...(await git(root, 'diff', '--name-only', '--no-renames', '-z', 'HEAD')).split('\0'), ...(await git(root, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0')].filter(Boolean);
  if (!deliveryOnlyChange(paths)) throw new Error(`Delivery refused: worktree has changes outside FACTORY.md/factory-logs: ${paths.filter(p => !deliveryOnlyChange([p])).slice(0, 10).join(', ')}`);
  await git(root, 'add', '-f', '--', 'FACTORY.md', 'factory-logs');
  const staged = (await git(root, 'diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
  if (!deliveryOnlyChange(staged)) throw new Error('Delivery refused: staged paths outside the delivery record');
  let commit: string | undefined;
  if (staged.length) {
    const closes = [...new Set((job.issues ?? []).map(i => i.number))].map(num => `Closes #${num}`);
    await git(root, '-c', 'user.name=Factory Bot', '-c', 'user.email=factory@localhost', 'commit', '-m', `factory: delivery record for ${job.id}`, ...(closes.length ? ['-m', closes.join('\n')] : []));
    commit = await git(root, 'rev-parse', 'HEAD');
  }
  await store.event(job.id, 'delivery.written', { files: [...files.map(f => `${rel}/${f}`), 'FACTORY.md'], bytes, commit: commit ?? null });
  return commit;
}
