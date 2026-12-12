# Teammate handoff

This checkpoint was requested before the full buildathon implementation was
finished, so another teammate can continue without access to the original chat.

## Implemented source

`src/controller.ts` controls the lifecycle. `repository.ts` manages Git and cached
analysis. `model.ts` implements explicit OpenAI-chat/Ollama-chat adapters and
usage accounting. `agents.ts` holds bounded tool execution, spec, planning,
changes, and independent review. `scheduler.ts`, `gates.ts`, `reporting.ts`,
`store.ts`, and `process.ts` contain deterministic policy. `server.ts`,
`dashboard.ts`, and `cli.ts` provide control and observability.

The model and organizer endpoint have not been supplied. There is no installed
local model. Docker CLI exists on the original development machine but its daemon
was not running. Use host mode only on a trusted fixture until Docker is available.

## Validation at this checkpoint

- TypeScript build passed.
- ESLint passed before the latest small fixes; rerun `npm run check`.
- Independent test agent authored 60 tests across eight files.
- Earlier tests caught and prompted fixes for JSON log redaction, Windows path
  aliases, process timeout enforcement, missing-usage completeness, mandatory
  integration gates, literal replacement, and overbroad script protection.
- The most recent fixes still require a complete test run.
- End-to-end demo and real provider checks are still pending.

## Next steps

1. Run all tests; preserve assertions and fix production defects.
2. Add a reproducible end-to-end fixture demo exercising a midway change,
   real Git integration, and mock organizer reports.
3. Clip model/tool execution to the remaining task and job deadlines.
4. ~~Review organizer PDFs for exact reporting requirements~~ done: see below.
5. Configure the real open-weight endpoint; run `probe`, then a small real-model job.
6. Add supplied Sunset UI knowledge and the target repository/problem statement.
7. Verify target main delivery, heartbeat payloads, test evidence, and token totals.

Keep `CHECKLIST.md` updated. Do not edit tests to make failures disappear. Do not
include credentials, private input PDFs, or `.factory` artifacts in public commits.

## Organizer requirements from the day's PDFs (read 12 Dec)

Reporting (Factory Floor) is IMPLEMENTED and tested: set `reporting.format` to
`factory-floor` and `reporting.endpoint` to `http://SERVER:8787/v1/events`, and put the
team token in the env var `FACTORY_REPORT_KEY`. The factory sends a `pipeline` event
(stages probe/analyze/spec/plan/implement/review/verify/ship) and then a heartbeat
every 60s plus one on every stage change. Status uses the four words
`working|blocked|waiting_on_human|done`. Usage goes in `usage.by_model` as running
totals, and the done event is `type: done`. `npm run mock:heartbeat` validates
`/v1/events` the way the organizer does (stage must be in stages, status words,
200-char `now`).

Still MISSING, in priority order:

1. **No forbidden company name anywhere in the public factory repo**: repo name,
   description, README, INSTRUCTION.md, code, comments, config, prompts, commit
   messages and git emails. Git history counts. The first commit on GitHub was made
   with a company email address, and the GitHub owner name also contains the word.
   Recreate the repo under a neutral personal account before submitting. Do not
   hard-code the Sunset UI package scope; resolve
   `node_modules/@*/sunset-ui/agents/llms.txt` with a glob at runtime.
2. **Target stack differs from the earlier notes**: pnpm 10 workspace (api + web),
   Fastify 5, **Drizzle ORM (not Prisma)**, Zod, JWT, React 19, Vite 7,
   React Router 7, TanStack Query 5, Sunset UI, PostgreSQL 17 via Docker Compose,
   Vitest 4 + Testing Library, and GitHub Actions. Analysis and gates must handle
   pnpm workspaces and a DB-backed test run.
3. **Sunset UI**: every new screen must use it, and its components cannot be
   restyled. Feed `agents/llms.txt` (and `llms-full.txt` when relevant) from the
   package into the developer prompt before writing UI. The package installs from a
   private registry configured in `~/.npmrc`. Never commit that file.
4. **GitHub**: clone a PRIVATE repo (token/SSH), and **poll GitHub issues during the
   run as change requests** (new stories are 15 points). Commit and push to `main`
   with the factory's own git name and a neutral email.
5. **In the target repo at the end**: `factory-logs/` (agent logs and prompts, with
   secrets redacted), `FACTORY.md` (how it works, how it tested itself, decisions
   and why, where it got stuck and what the human did), an updated README, and the
   tests the factory added.
6. **Browser testing**: hidden tests click through the app. The factory should run
   Playwright (chromium) against the running app and take screenshots.
7. **Fresh-clone guarantee**: install, reset DB, test and build must work from a
   clean clone. Every pre-existing test must still pass (otherwise -10).
8. **Ask/decide on purpose**: when the spec is unclear, ask (status
   `waiting_on_human`) or decide and write the decision into FACTORY.md
   (Judgement is 10 points).
9. **Factory repo deliverables**: an open-source LICENSE (added, MIT), an
   `INSTRUCTION.md` (how to run, start a job, follow each stage), and the public repo.
10. Model: any OpenAI-compatible URL and key, switched in one line. The organizer
    may host Qwen Coder.

Scoring: 50 feature works (hidden tests) · 15 factory (git history, FACTORY.md,
logs) · 15 new stories · 10 quality · 10 judgement. Disqualified if a person
commits after the reveal.
