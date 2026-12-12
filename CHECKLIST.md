# Build checklist

Started: 2026-12-12 10:56 IST. Timebox: 180 minutes.

- [x] Inspect workspace and installed tools; read reference architecture only.
- [x] Choose independent TypeScript architecture and neutral repository name.
- [ ] Foundation: configuration, persistence, model capability probe.
- [ ] Cached repository analysis and stack guidance.
- [ ] Structured specifications, dependency graph and deterministic scheduler.
- [ ] Bounded developer tool runner and isolated Git worktrees.
- [ ] Build, test, lint, acceptance, security and independent review gates.
- [ ] Safe integration; only factory creates target commits.
- [ ] Mid-run change requests, clarification and pause/resume.
- [x] Minute heartbeat in organizer Factory Floor format (pipeline/heartbeat/done), tested against a validating mock.
- [ ] HTTP control plane and dashboard; documented organizer reach-back channel.
- [x] Independently authored adversarial tests (68 passing) and end-to-end demo (`npm run demo`, 11/11 checks, scripted model incl. mid-run change).
- [x] One-line model switch via FACTORY_MODEL_URL / FACTORY_MODEL; frontier models refused.
- [ ] Real model run: needs an API key (e.g. OpenRouter free Qwen Coder) in FACTORY_MODEL_KEY.
- [ ] Public factory repository and target main delivery (awaiting repositories/job).

## External inputs pending

- Organizer model URL, authentication, protocol, model ID and capabilities.
- Organizer server address and team token (format now known; see HANDOFF.md).
- Sunset UI package and documentation.
- Target repository/problem and personal public factory repository destination.

## Intended schedule

0–20 foundation; 20–45 repository intelligence; 45–70 specification/planning;
70–115 execution; 115–140 quality; 140–160 changes/reporting;
160–180 end-to-end validation. Components may be implemented early to expose
integration failures while maintaining this order of priorities.
