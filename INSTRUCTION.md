# INSTRUCTION.md: run the factory on the problem statement

This is the operator's checklist for reveal day. Once the job starts, humans do not commit to the target repo. The factory makes every commit, as **Factory Bot**.

## 1. One-time setup (before the reveal)

```bash
git clone <this repo> && cd forgeflow
npm ci && npm run build
cp factory.config.example.json factory.config.json
cp .env.example .env            # then fill in the values below (.env is git-ignored)
```

| `.env` variable | What it is |
|---|---|
| `FACTORY_MODEL_KEY` | Organizer LLM token (starts with `llm_`) for `qwen3-coder-next` |
| `FACTORY_REPORT_KEY` | Factory Floor token (a different token; don't swap them) |
| `GITHUB_TOKEN` | Token with access to the target repo (clone, push to `main`, read and comment on issues). Optional if `gh auth login` was done. |
| `FACTORY_CONTROL_KEY` | Optional key for the local control API |

You also need these:
- Node 22 or newer, with corepack (pnpm 10 is fetched automatically).
- Docker running (PostgreSQL comes from the target repo's `compose.yaml`).
- `~/.npmrc` set up for the private UI-library registry. Never commit it.

Check everything works:

```bash
npm start -- probe          # LLM token + JSON + token accounting
npm start -- floor-check    # Factory Floor token: expect two 202 lines (never sends "done")
npm run demo:real           # optional rehearsal on a throwaway repo (reports go to a local stand-in)
```

## 2. Give the factory the job

Create `job.local.json`. It is git-ignored.

```json
{
  "repository": "https://github.com/<owner>/<target-repo>",
  "requirement": "<paste the problem statement>",
  "baseBranch": "main",
  "push": true
}
```

```bash
npm start -- run job.local.json --watch
```

The factory then works through these stages: probe, then analyze (clone, pnpm workspace, `docker compose up`, `db:migrate`, Sunset UI `llms.txt`), then spec, plan, implement, verify (build, test, lint, acceptance, security, protected tests), review (an independent reviewer), and finally ship. The ship stage writes `FACTORY.md` and `factory-logs/`, does a fast-forward merge to `main`, pushes, and sends `done`.

## 3. Track it

- **Factory Floor board:** heartbeat every 60 s plus one on every stage change.
- **Console:** every event is a JSON line. The full trail is `.factory/jobs/<job-id>/events.jsonl`, and model prompts and responses are in `prompts.jsonl`.
- **Status:** `npm start -- status <job-id>`
- **Dashboard and control API:** run `npm start -- serve`, then open http://127.0.0.1:4310.

## 4. New stories during the run

- **New GitHub issues** are polled every 60 s.
  - While the job is running, each new issue becomes a change request. The spec and task graph are updated, and finished work is kept. The factory comments on the issue, and the delivery commit says `Closes #N`.
  - If the issue arrives after integration has started, `--watch` runs it as its own follow-up job on the updated `main`.
- **Manual change request**, which needs `serve`: `npm start -- change <job-id> "<text>"`.

## 5. When it asks a question

The board shows `waiting_on_human`, and the questions are in the job state. Answer with:

```bash
npm start -- resume <job-id> answers.json    # {"0": "answer to first question"}
```

The factory decides small things itself and records them as "Decided X because Y" in `FACTORY.md`. It asks only when a wrong guess would be expensive.

## 6. Safety rules the factory enforces

- **Existing tests are protected.** Tests, manifests, lockfiles and CI config are hash-checked. The developer agent cannot change them, and a change to any of them blocks integration.
- **No secrets in logs or commits.** Keys are redacted from all logs, from `factory-logs/`, and from FACTORY.md.
- **Open-weight models only at runtime.** Frontier model names are refused.
