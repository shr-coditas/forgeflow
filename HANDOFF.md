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
4. Review organizer PDFs for exact reporting requirements and implement them.
5. Configure the real open-weight endpoint; run `probe`, then a small real-model job.
6. Add supplied Sunset UI knowledge and the target repository/problem statement.
7. Verify target main delivery, heartbeat payloads, test evidence, and token totals.

Keep `CHECKLIST.md` updated. Do not edit tests to make failures disappear. Do not
include credentials, private input PDFs, or `.factory` artifacts in public commits.
