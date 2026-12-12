# Forgeflow

An independent TypeScript software factory with deterministic orchestration,
configurable open-weight models, isolated Git worktrees, enforced verification,
mid-run change requests, and HTTP progress reporting.

**Status:** a full job runs end to end on the organizer's open-weight model (`qwen3-coder-next`): spec, plan, development, a mid-run change request, quality gates, an independent review, a fast-forward to `main`, and a `done` report. The pieces are:
- pnpm workspaces, plus docker compose services (PostgreSQL) and migrations
- GitHub issue polling, where new issues become change requests
- a `FACTORY.md` and `factory-logs/` delivery record

**Reveal-day steps:** [INSTRUCTION.md](INSTRUCTION.md). **Status and gaps:** [CHECKLIST.md](CHECKLIST.md) and [HANDOFF.md](HANDOFF.md).

## Setup

Requires Node.js 22 or later, npm, Git, and an accessible open-weight model
endpoint. Docker is the default execution environment. If Docker is unavailable,
set `execution.mode` to `host` only for repositories you trust: host execution
does not provide an operating-system sandbox.

```sh
npm ci
npm run build
cp factory.config.example.json factory.config.json
```

On PowerShell, use `Copy-Item factory.config.example.json factory.config.json`.
Edit the configuration before running a job:

- `model.endpoint`: the **complete** chat endpoint, not an inferred base URL.
- `model.protocol`: explicitly choose `openai-chat` or `ollama-chat`.
- `model.model` and `model.approvedOpenWeightModels`: exact organizer-approved IDs.
- `model.auth`: `bearer`, `header`, or `none`. `keyEnv` names the environment
  variable containing the credential; custom authentication uses `authHeader`.
- `model.structuredOutput`: `prompt`, `json-object`, or `json-schema`, matching
  actual endpoint capabilities. The factory always validates returned JSON.
- `model.nativeTools`: enable only to test documented native tool support.
  The runner itself uses validated JSON actions, so native tool calls are optional.
- `model.requireUsage`: defaults to true. Missing provider counts fail closed;
  disabling this reports unknown usage explicitly, never estimated token counts.
- `execution.mode`: `docker` by default; `host` for an explicitly trusted checkout.
- `reporting.endpoint`, `questionEndpoint`, `teamId`, `statuses`, and optionally
  `bodyTemplate`: replace the mock integration when organizer details arrive.

Credentials are read from environment variables and never belong in the config
or Git repository. For example, set `FACTORY_MODEL_KEY` in your shell. Set
`FACTORY_CONTROL_KEY` to protect the control API; it is required for remote binds.

```sh
npm start -- probe
npm run mock:heartbeat
# In another terminal:
npm start -- serve
```

Open **http://127.0.0.1:4310**. The mock organizer listens at
`http://127.0.0.1:4311/heartbeat` and accepts questions at `/questions`.
It writes local reports under `.factory/mock-reports/`.

## Give the factory a job

Use the dashboard or POST JSON to `/api/jobs`:

```json
{
  "repository": "https://github.com/your-account/target-project",
  "requirement": "Describe observable behavior and acceptance criteria here.",
  "baseBranch": "main",
  "push": true,
  "acceptance": []
}
```

Local Git paths are also accepted. The target must be clean, have the selected
branch checked out, and provide valid `build` and `test` package scripts.
`lint` runs when present. Existing tests, manifests, lockfiles, and verification
entrypoints are protected from developer edits. Dependency installation ignores
lifecycle scripts by default. Applications requiring generation steps need
appropriate trusted setup before the job or explicit install-script configuration.

An optional `acceptance` array supplies immutable criteria:

```json
{
  "id": "behavior",
  "description": "The existing behavior tests pass",
  "checks": [{ "kind": "script", "script": "test" }]
}
```

Checks support approved package scripts, `file_contains`, and
`file_not_contains`. Source assertions supplement behavioral tests; they are not
proof of arbitrary natural-language requirements. The independent review must
also pass. Missing verification scripts or essential information pauses the job.

For a single foreground job: `npm start -- run job.local.json`. Use **serve**
for live change requests, pause/resume, dashboard updates, and queued jobs.

## Track and change a job

- `GET /api/jobs` and `GET /api/jobs/:id`: persisted state and actual usage.
- `GET /api/jobs/:id/events`: recent redacted events.
- `POST /api/jobs/:id/changes` with `{"requirement":"New requirement"}`.
- `POST /api/jobs/:id/pause` with `{}`.
- `POST /api/jobs/:id/resume` with `{"answers":{"0":"Answer to question 0"}}`.
- `POST /api/jobs/:id/report` with `{}` to retry pending reports.

When a control key is configured, send `Authorization: Bearer <control key>`.
The dashboard has a password input for this key. Cross-origin control requests
are rejected.

The factory processes changes between tasks and before integration. It preserves
unaffected completed tasks and commits; affected tasks and their dependents are
superseded and replaced. Existing source changes are retained for incremental
repair. New requests are rejected once integration starts; submit a follow-up job.

Clarifications appear in the dashboard, state, logs, and the configured HTTP
question endpoint. This is the documented organizer reach-back channel.
No Slack or Telegram service is required. After a process restart, interrupted
jobs recover as paused for inspection and explicit resume.

## Execution and verification

The controller runs repository analysis, specification, planning, deterministic
task scheduling, developer tool loops, quality gates, and an independent reviewer.
Reviewer context excludes developer conversations. `reviewerModel` can select a
separate approved model; otherwise the same model receives an independent request.

Developer tools can read/search safe files, write/replace/delete assigned source
paths, run approved scripts, finish a task, or ask a clarification. There is no
arbitrary shell tool. Time, output, file-size, call-count, token, and retry limits
bound execution. Retries are capped at two per operation.

Before integration, the factory requires build, tests, lint where available,
acceptance checks, protected-file integrity, a clean worktree, static security
checks, and independent review. It verifies the exact reviewed commit, refuses
concurrent target changes, fast-forwards the target branch, and optionally pushes.
Only the factory commits target changes. Failed verification cannot mark a job done.

Static security rules and model review are limited checks, not a complete security
audit. Worktrees isolate changes but are not security boundaries. Docker reduces
host exposure; host mode runs repository scripts with the factory user's privileges.

## Reporting and artifacts

The heartbeat runs independently of model/tool calls, at most 60 seconds apart.
Internal statuses are `queued`, `running`, `paused`, `failed`, and `done`; map these
to the organizer's actual values in configuration. Exact payload shapes can use
`bodyTemplate` with placeholders such as `${jobId}`, `${status}`, `${tokens.total}`,
and `${tasks.completed}`. Exact placeholders retain their number/object types.

Reports include task progress, commits, gate evidence, reported token counts,
unknown usage, execution time, human interventions, and pending questions.
An on-disk outbox and stable idempotency keys preserve failed reports across
restarts. A report gets its initial attempt plus at most two retries; exhausted
records remain on disk. A local done state does not imply successful remote
delivery; inspect `reporting.lastSuccess`, `lastError`, and `outbox.json`.

Per-job files live in `.factory/jobs/<id>/`: `state.json`, `events.jsonl`, model
capabilities, repository analysis, versioned specifications/plans, review/gate
evidence, heartbeat, and outbox. These are ignored by Git by default and may
contain source/requirement details. Redaction removes configured secrets and
common credential patterns; review artifacts before sharing them publicly.

## Development

```sh
npm run check
```

Tests use Node's test runner and locally scripted HTTP fixtures. Those fixtures
exercise orchestration without using an LLM and are **not real-model validation**.
Production runtime only calls the explicitly configured approved models; no
frontier-model SDK or orchestration framework is a dependency. Zod is the sole
production package dependency.

Repository guidance for the target stack is in [docs/target-stack.md](docs/target-stack.md).
Sunset UI documentation can be supplied through `knowledgeFiles`; no undocumented
component API is assumed.

## Switch the model in one line

Any OpenAI-compatible endpoint works. Environment variables override `factory.config.json`:

```bash
export FACTORY_MODEL_URL=https://openrouter.ai/api/v1   # base URL or full /chat/completions URL
export FACTORY_MODEL=qwen/qwen3-coder:free              # model id; FACTORY_REVIEWER_MODEL is optional
export FACTORY_MODEL_KEY=...                            # API key, never committed
npm start -- probe                                      # verifies auth, JSON output and usage reporting
```

Claude, GPT and Gemini model ids are refused at runtime.

## End-to-end rehearsal without a model

`npm run demo` builds a fixture repository and serves a scripted OpenAI-compatible model over
HTTP. It then runs the whole pipeline (probe, analysis, spec, plan, develop, a mid-run change
request, gates, independent review, merge to `main`) and reports to a validating Factory Floor
stand-in. It prints PASS/FAIL for 11 independent checks.
