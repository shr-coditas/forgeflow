# Independent verification plan

These tests are authored separately from the factory implementation. Assertions
must preserve the intended behavior when defects are found; production code must
be fixed instead of weakening checks.

| Area | Required evidence |
| --- | --- |
| Scheduler | Stable ordering, dependency completion, missing dependency and cycle rejection |
| Change requests | Completed unrelated work survives; impacted work and transitive dependents invalidate |
| Tool boundaries | Reject traversal, absolute paths, symlink escape, secret files and protected tests |
| Quality | Build/test/lint/acceptance/review failure prevents successful integration |
| Models | Explicit protocol, timeout/error handling, bounded retries, actual usage or unknown |
| Reporting | Five status mappings, periodic POST, bounded failure retries, no secrets in logs |
| Persistence | State survives read/write, malformed state is not silently accepted |
| End-to-end | Real Git fixture, deterministic fake model, actual commands, factory-only commits |

The fake model verifies orchestration only. It does not prove the quality or
compatibility of an organizer-provided runtime model.
