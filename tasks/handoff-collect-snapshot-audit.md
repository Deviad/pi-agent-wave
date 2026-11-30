# Handoff: collect stalls on read-heavy AgentFS snapshots

Status: attempt 1. During collection the worker had exited successfully, but settlement was launching a separate CLI process to compare each base-backed file with the host. The observed 694 MiB snapshot had 25,734 base-backed regular files, mostly under dependency directories. Those directories are not automatically safe to ignore.

Plan: compare ordinary fully materialized files in a closed schema 0.4 snapshot through one SQLite connection during staging. Only skip the existing CLI comparison when mode, length and every byte match. Use the existing comparison for unsupported layouts. Do not change ownership, acceptance, retry, or the live-session audit.

- [x] `runtime-staging.test.ts`: `staging compares unchanged snapshot files without per-file CLI reads` went from 12 unnecessary CLI calls to none, retained the owned change, and rejected an equal-size unowned difference in the last chunk.
- [x] The staging and AgentFS audit suites passed (26 tests), as did package typecheck and `git diff --check`. The original collect returned without a competing call: the worker exited, capture is complete, and the candidate awaits an acceptance decision. That already-running process did not use the patch.
