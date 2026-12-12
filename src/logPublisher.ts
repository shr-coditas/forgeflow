// Runtime log publisher: while a job runs (and when it pauses or fails) its redacted logs are committed by Factory Bot to an
// orphan branch (config.logs.branch, default factory-logs) of the target repository and pushed when the job may push.
// The branch shares no history with code branches; commits are built with commit-tree in a detached worktree at
// <worktreeRoot>/<jobId>/logs and moved with a compare-and-swap update-ref, so several jobs on one repository never clash.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { Job } from './types.js';
import { Id } from './types.js';
import { Store } from './store.js';
import { git } from './repository.js';
import { gitAuthArgs, resolveGithubToken } from './github.js';
import { cell, clip, duration, logFiles, n, sanitizeLog, totals } from './delivery.js';
import { errorText, isSensitive, redact } from './util.js';

const THROTTLE_MS = 60000;
const BOT = ['-c', 'user.name=Factory Bot', '-c', 'user.email=factory@localhost'];
// The publisher's own events are left out of the published copy, otherwise every publish would cause the next one.
const OWN_EVENT = /"type":"logs\./;
const STATUS_LINE = /^\*\*Status:\*\*.*$/m;

const exists = async (cwd: string, ref: string) => { try { return await git(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); } catch { return undefined; } };
const ancestor = async (cwd: string, a: string, b: string) => { try { await git(cwd, 'merge-base', '--is-ancestor', a, b); return true; } catch { return false; } };

/** Markdown status of a job for <jobId>/STATUS.md; deterministic (no publish time) so an idle job produces no new commit. */
export function renderStatusMd(job: Job): string {
  const sum = totals(job.usage), latest = new Map(job.gates.map(g => [g.name, g]));
  const out = [`# Job ${job.id}`, '',
    `**Status:** ${job.status} · **Phase:** ${job.phase} · **Revision:** ${job.revision} · **Updated:** ${job.updatedAt}`, '',
    `- Target branch: \`${job.input.baseBranch}\` · factory branch: \`${job.branch ?? '—'}\`${job.integratedCommit ? ` · integrated \`${job.integratedCommit.slice(0, 12)}\`` : ''}`,
    `- Started: ${job.startedAt ?? '—'}${job.endedAt ? ` · ended: ${job.endedAt} (${duration(Date.parse(job.endedAt) - Date.parse(job.startedAt ?? job.createdAt))})` : ''}`,
    `- Model calls: ${n(job.modelCalls)} · tokens: ${n(sum.input)} input + ${n(sum.output)} output = ${n(sum.total)} total${job.usage.some(u => u.total === null) ? ' (some calls reported no usage)' : ''}`,
    `- Human interventions: ${job.humanInterventions}`, '',
    '## Requirement', '', ...clip(job.input.requirement, 1500).split(/\r?\n/).map(l => `> ${l}`), ''];
  if (job.error) out.push('## Last error', '', '```', clip(job.error, 2000).replaceAll('```', "'''"), '```', '');
  const open = job.clarifications.filter(q => !q.answer);
  if (open.length) out.push('## Unanswered questions', '', ...open.map(q => `- ${cell(q.question, 600)}`), '');
  out.push('## Tasks', '', '| Task | Title | State | Attempts | Commit |', '|---|---|---|---|---|');
  for (const t of job.tasks) out.push(`| ${cell(t.id)} | ${cell(t.title)} | ${t.state} | ${t.attempts} | ${t.commit ? `\`${t.commit.slice(0, 8)}\`` : '—'} |`);
  if (!job.tasks.length) out.push('| — | No tasks planned yet | — | — | — |');
  out.push('', '## Latest gate results', '', '| Gate | Result | Duration | Evidence |', '|---|---|---|---|');
  for (const g of latest.values()) out.push(`| ${cell(g.name)} | ${g.passed ? 'PASS' : 'FAIL'} | ${duration(g.durationMs)} | ${cell(g.evidence.split(/\r?\n/).find(l => l.trim()) ?? '', 200)} |`);
  if (!latest.size) out.push('| — | not run yet | — | — |');
  out.push('', '## Change requests & GitHub issues', '');
  if (!job.changes.length && !job.issues?.length) out.push('None.');
  for (const c of job.changes) out.push(`- Change \`${c.id}\` (${c.state}, ${c.createdAt}): ${cell(c.requirement, 400)}`);
  for (const i of job.issues ?? []) out.push(`- [#${i.number}](${i.url}) ${cell(i.title, 200)} — ${i.state}${i.changeId ? ` → change \`${i.changeId}\`` : ''}`);
  out.push('', '## Logs', '', '`events.jsonl` (event trail), `prompts.jsonl` (agent prompts and responses) and JSON artifacts, all redacted.', '');
  return out.join('\n');
}
/** Root README.md: every job folder on the branch with its status line. */
export function renderIndexMd(jobs: { id: string; status: string }[]): string {
  return ['# ForgeFlow factory logs', '',
    'Runtime logs written only by the ForgeFlow factory (git identity **Factory Bot** <factory@localhost>) while jobs run, pause or fail. This branch shares no history with the code branches. Secrets are redacted.', '',
    '| Job | Status |', '|---|---|', ...jobs.map(j => `| [${j.id}](${j.id}/STATUS.md) | ${cell(j.status.replace(/\*\*/g, ''), 300)} |`), ''].join('\n');
}

export class LogPublisher {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly lastSuccess = new Map<string, number>();
  private readonly skipped = new Set<string>();
  constructor(readonly config: Config, readonly store: Store) {}

  /** Copies, commits and (when allowed) pushes the job's runtime logs. Never throws; serialized per job; non-forced calls throttled. */
  publish(job: Job, reason: string, force = false): Promise<void> {
    const next = (this.chains.get(job.id) ?? Promise.resolve()).then(() => this.run(job, reason, force)).catch(() => undefined);
    this.chains.set(job.id, next);
    void next.then(() => { if (this.chains.get(job.id) === next) this.chains.delete(job.id); });
    return next;
  }
  /** Publishes every config.logs.intervalMs until the returned stop function is called. */
  start(job: Job): () => void {
    const timer = setInterval(() => { void this.publish(job, 'interval'); }, this.config.logs.intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  private async skip(job: Job, why: string): Promise<void> {
    if (this.skipped.has(`${job.id}:${why}`)) return;
    this.skipped.add(`${job.id}:${why}`);
    try { await this.store.event(job.id, 'logs.skipped', { reason: why }); } catch { /* logging is best effort */ }
  }
  private async run(job: Job, reason: string, force: boolean): Promise<void> {
    if (!this.config.logs.publish) return this.skip(job, 'logs.publish is false');
    const repo = job.repositoryPath;
    if (!repo || !existsSync(repo)) return this.skip(job, 'target repository is not prepared');
    if (!force && Date.now() - (this.lastSuccess.get(job.id) ?? 0) < THROTTLE_MS) return;
    let secrets = this.store.secrets;
    try {
      Id.parse(job.id);
      const branch = this.config.logs.branch, local = `refs/heads/${branch}`, remote = `refs/remotes/origin/${branch}`;
      await git(repo, 'check-ref-format', '--branch', branch);
      const origin = await git(repo, 'remote', 'get-url', 'origin').then(() => true, () => false);
      const push = job.input.push && origin;
      const token = origin ? await resolveGithubToken(this.config) : undefined, auth = ['-c', 'credential.interactive=never', ...gitAuthArgs(token)];
      if (token) secrets = [...secrets, token, Buffer.from(`x-access-token:${token}`).toString('base64')];
      if (origin) await git(repo, ...auth, 'fetch', '--quiet', '--no-tags', 'origin', `+${local}:${remote}`).catch(() => undefined);
      // Base commit: local branch, created tracking origin when only origin has it; fast-forward to origin when behind.
      let tip = await exists(repo, local);
      const upstream = origin ? await exists(repo, remote) : undefined;
      if (!tip && upstream) { await git(repo, 'branch', '--quiet', '--track', branch, `origin/${branch}`); tip = upstream; }
      let base = tip;
      if (tip && upstream && tip !== upstream && !await ancestor(repo, upstream, tip) && (push || await ancestor(repo, tip, upstream))) base = upstream;
      const dir = await this.worktree(repo, job.id);
      if (base) await git(dir, 'checkout', '--quiet', '--force', '--detach', base);
      else await git(dir, 'read-tree', '--empty'); // orphan: nothing from the code branches
      await git(dir, 'clean', '-fdxq');
      await this.write(job, dir, secrets);
      await git(dir, 'add', '-A', '-f', '--', '.');
      const tree = await git(dir, 'write-tree');
      let commit: string | undefined;
      if (!base || tree !== await git(dir, 'rev-parse', `${base}^{tree}`)) {
        commit = await git(dir, ...BOT, 'commit-tree', tree, ...(base ? ['-p', base] : []), '-m', redact(`factory-logs: ${job.id} ${reason}`, secrets));
        await git(repo, 'update-ref', '-m', `factory-logs: ${job.id}`, local, commit, tip ?? '');
        await git(dir, 'checkout', '--quiet', '--detach', commit);
      }
      const head = commit ?? base!;
      let pushed = false, pushError: string | undefined;
      if (push && head !== upstream) {
        try { await git(dir, ...auth, 'push', '--quiet', 'origin', `${local}:${local}`); pushed = true; }
        catch (error) { pushError = redact(errorText(error), secrets); }
      }
      this.lastSuccess.set(job.id, Date.now());
      if (commit || pushed || pushError) await this.store.event(job.id, 'logs.published', { reason, branch, commit: commit ?? null, pushed, ...(pushError ? { pushError: clip(pushError, 500) } : {}) });
    } catch (error) {
      try { await this.store.event(job.id, 'logs.publish_error', { reason, error: clip(redact(errorText(error), secrets), 1000) }); } catch { /* never throw */ }
    }
  }
  /** Detached worktree of the target clone at <worktreeRoot>/<jobId>/logs, recreated when missing or broken. */
  private async worktree(repo: string, jobId: string): Promise<string> {
    const dir = join(this.config.worktreeRoot, jobId, 'logs');
    if (existsSync(join(dir, '.git')) && await git(dir, 'rev-parse', '--git-common-dir').then(() => true, () => false)) return dir;
    await rm(dir, { recursive: true, force: true });
    await git(repo, 'worktree', 'prune');
    await mkdir(join(this.config.worktreeRoot, jobId), { recursive: true });
    await git(repo, 'worktree', 'add', '--quiet', '--detach', dir);
    return dir;
  }
  /** <jobId>/ (redacted logs + STATUS.md) and the root README.md index; other jobs' folders come from the base commit. */
  private async write(job: Job, dir: string, secrets: string[]): Promise<void> {
    const target = join(dir, job.id), source = this.store.jobDir(job.id);
    await rm(target, { recursive: true, force: true }); await mkdir(target, { recursive: true });
    for (const name of await logFiles(source)) {
      if (isSensitive(name)) continue;
      let text = await readFile(join(source, name), 'utf8');
      if (name === 'events.jsonl') text = text.split('\n').filter(l => !OWN_EVENT.test(l)).join('\n');
      await writeFile(join(target, name), sanitizeLog(text, secrets), { mode: 0o644 });
    }
    await writeFile(join(target, 'STATUS.md'), redact(renderStatusMd(job), secrets), { mode: 0o644 });
    const jobs: { id: string; status: string }[] = [];
    for (const entry of (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && Id.safeParse(e.name).success).sort((a, b) => a.name.localeCompare(b.name))) {
      const status = join(dir, entry.name, 'STATUS.md');
      if (existsSync(status)) jobs.push({ id: entry.name, status: STATUS_LINE.exec(await readFile(status, 'utf8'))?.[0] ?? 'unknown' });
    }
    await writeFile(join(dir, 'README.md'), redact(renderIndexMd(jobs), secrets), { mode: 0o644 });
  }
}
