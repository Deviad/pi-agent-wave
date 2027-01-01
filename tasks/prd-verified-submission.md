# PRD: Verified submission loop and authoritative slice criteria for ordinary builds

Status: implemented and verified by the offline gates recorded in §Verification below (source revision `e6396ff` plus uncommitted working-tree changes). Companion design document: `tasks/design-ordinary-review-verification.md` (D1–D4). Plan of record: `specification.md` §"Ordinary review slice criteria" and §"Ordinary implement submission verification". Prior live Runs 1–5 on the slice-criteria fix are recorded honestly in `tasks/prd-adaptive-build-steps.md` US-010 (lines 157–164): none of Runs 1–5 produced an accepted review `PASS` (US-010 box 1 remains `[ ]`). Live Runs 1 and 3 did prove the review prompt carried the authoritative narrowed slice task; Runs 2, 4 and 5 died after the implement session at final `program` execution (`guest.program-failed`) on red or misplaced test deliverables — the exact post-session gap that US-002 in-loop verification addresses.

## Problem

Ordinary repository builds (`reviewPaths` unset, non-adaptive) failed twice between implementation and review:

1. **Slice-criteria mismatch (D1).** When a supervisor narrowed or overrode `thinker_plan` slice tasks through `op=decide` with `payload.slices`, `implement` received the accepted slice `task`, while `review` still received only global `run.task` plus its generic 74-character operation `task` (`Review all current implementation outputs against the frozen thinker plan.`). Reviewers re-applied planner/global obligations that the supervisor had deliberately narrowed away. Runs that replaced `thinker_plan` with custom decomposition (no `thinker_plan`/`thinker_split` decision row) had no slice list at all.
2. **Unverified deliverables and opaque guest failures (D2–D4).** An `implement` worker could finish its session and submit a `program` or Python deliverable whose assertions or syntax were wrong (including non-canonical repo-root paths such as `Path(__file__).parents[3]` under a guest staging root, or hand-picked `observe` numbers inconsistent with `budget_controller.py`). The failure surfaced after the model session had already closed as a generic `guest program failed`, and review had no broker-verified program/test evidence to distinguish tested code from model prose claims.

## Goals and non-goals

Goals:

- Give ordinary build review the exact authoritative slice criteria (`task` and `ownedPaths`) the supervisor accepted for `implement`, plus `implement` fallback assignments when a run has no `thinker_plan`/`thinker_split` decision.
- Execute the worker's `program` and broker-derived Python deliverable checks inside a fresh guest **before** the worker's model session finishes, returning bounded, redacted failure output to the same model session for bounded repair.
- On verification exhaustion, fail the attempt with a permanent, non-auto-retried terminal diagnostic (`submission.verification-exhausted`) instead of an opaque post-session `guest program failed` or a false candidate.
- Carry broker-verified, tamper-evident `buildProof.submission` evidence (exact program text, output, per-check commands and outputs with SHA-256 digests) into the ordinary review prompt and review report pages.

Non-goals:

- No change to independent `reviewPaths` review (`evidenceOnly` or checkout review), `review` with `reviewPaths` set, adaptive builds (`adaptiveBuild`), sealed/v1 explicit-manifest builds, `workspaceTools` dispatches, `readOnly` operations, or unmarked/legacy runs.
- No execution of candidate `program` on the host; host code only verifies strings, lengths and SHA-256 hashes.
- No relaxing of adversarial review rubric thresholds, graph joins, independent approval, or model-policy route locks.
- No AgentFS usage and no new host execution paths.

## Scope and run markers

A run has submission verification enabled iff its hashed graph definition contains `submissionVerification: true`. `GraphStore.initRun` (`store.ts`) writes `submissionVerification: true` only when `graph === 'build'`, the run is not independent review (`!review`), `workspace.buildTree` is set, `!decision.sealed`, and `!adaptiveBuild`. Explicit v1 (`adaptiveBuild` omitted/version 1) and `decision.sealed` runs are not marked (`!decision.sealed` covers ordinary unsealed runs; legacy unmarked stores remain `false`).

- Ordinary build slice-criteria injection applies to `reviewSliceMode = Boolean(reviewer && !review)` (ordinary build `review` node with a frozen rubric, never independent `reviewPaths` review and never non-review workflow nodes).
- Broker in-loop verification additionally requires non-`readOnly`, non-`workspaceTools` `implement` dispatch on a marked run: `index.ts` passes `--vm-submission-verification` only for `!review && !reviewer && operation.node === "implement" && graphStore.submissionVerificationEnabled(runId)`. `delegate_core.py` sets `config['submissionVerification'] = True` and `vm_dispatch.py` puts `spec['submissionVerification'] = True` plus `spec['submissionPaths']` (from broker-side owned Python path selection). Broker session setup enables `verify_submission` only for marked non-`readOnly` non-`workspaceTools` `implement` sessions (and not adaptive/research/read-only sessions).

## Functional requirements and acceptance criteria

### US-001 — Authoritative slice criteria in ordinary review (D1)

- [x] After an accepted `thinker_plan` (or `thinker_split`) decision with `payload.slices`, `GraphStore.reviewSliceAssignments(runId)` returns those accepted slices (`id`, `name`, `task`, `ownedPaths`), so overriding or narrowing a slice `task` via `op=decide` is what review audits against.
- [x] When the run has no `thinker_plan`/`thinker_split` `slices` decision, `reviewSliceAssignments` falls back to persisted non-cancelled `implement` operation tasks and `ownedPaths` mapped through `slicesFromPayload` (`id`, `name`, `task`, `ownedPaths`).
- [x] Ordinary review prompt (`index.ts` dispatch prompt assembly under `reviewSliceMode`) labels global `run.task` as `Goal and constraints (global story context, superseded by accepted slice assignments where conflicting)`, includes the accepted slice `task` and `ownedPaths` per slice as authoritative, and keeps `operation.task` as the assignment while making slice criteria explicit.
- [x] Ordinary review workflow report pages (`@wave/report-<i>`) include each relevant slice's `task` alongside `attemptKey`, `buildProof` and `answer`.
- [x] Independent `reviewPaths` review (`review` truthy) keeps its self-contained evidence prompt (`vmReviewEvidence`) and does not receive `run.task` or slice-assignment text; runs with no accepted slices keep prior behavior.

### US-002 — In-loop broker submission verification and bounded model repair (D2)

- [x] When `verify_submission` is active for a marked non-`readOnly` non-`workspaceTools` `implement` proposal, after syntax `validate` passes (leaving the format `corrected` proposal budget untouched), the broker executes `program` in a fresh guest (`kind='execute'`, `diagnostics=True`, records `record(...)` in the `.db` journal so the tree reflects that run, and does not raise on nonzero guest status).
- [x] When `program` exits `0` (or `program` is empty per broker skip rule), the broker runs derived deliverable checks on that tree: one `py_compile` command over up to 32 owned `.py` files fitting within 2048 bytes plus up to 2 `unittest` commands over owned `test_*.py` files (`python3 -B -m unittest -v <module>` when package/import rules apply, else `python3 -B <quoted path>`); `checks` length is `0..3` in the loop.
- [x] `program` and check outputs pass `safe_sanitizer` (credential redaction before truncation), NUL stripping and UTF-8 truncation to ≤4096 bytes; `programSha256`, `commandSha256` and `outputSha256` are computed over the exact retained strings.
- [x] A green round (all `status == 0`) stores `submission` (`{program, programSha256, status, output, outputSha256, checks}`) and its `tree`, returns the proposal `content` normally, and `session()` writes `<attempt>.execution` with `submission` and recovers the already-verified tree from `launch` without a second `execute` boot (guest `execute` boots equal verification rounds).
- [x] A red round appends a bounded labelled untrusted-data feedback entry to `payload['guidance']` (≤12000 bytes total, naming the failing command and retained output) and continues the broker loop for at most `SUBMISSION_REPAIR_LIMIT = 2` extra turns, and only while `time.monotonic() < deadline - SUBMISSION_REPAIR_RESERVE_S` (`60.0` s reserve). Format-retry `corrected` budget is not decremented by submission-verification repairs.
- [x] Broker deliverable checks are never appended to model `run_check` `checks`; model `run_check` cap 3 and existing `buildProof.checks` semantics are unchanged. When `verify_submission` is `None` (unmarked, adaptive, `workspaceTools`, `readOnly`, non-`implement`), legacy single post-loop `program` execution and legacy `guest program failed` behavior are preserved.

### US-003 — Exhaustion classification and no auto-retry (D3)

- [x] Exhaustion raises `ValueError('submission.verification-exhausted')` in the broker, registered in `vm_diagnostic.py` `_BROKER_CODES` so the retained terminal failure line is `VM execution failed: submission.verification-exhausted` and settlement records a failed attempt without a candidate.
- [x] `extensions/pi-agent-wave/retry.ts` classifies `VM execution failed: submission.verification-exhausted` as `{ kind: "permanent", reason: "submission-verification-exhausted" }`, so `scheduleReplacements` and automatic transient retry never replace it; explicit operator `op=retry` / `op=resolve decision=retry` remains available through normal graph gates.
- [x] Exhaustion never publishes a review candidate, never fabricates a `buildProof`, and never auto-advances review gates.

### US-004 — Staging and `buildProof.submission` proof chain (D4a)

- [x] Staging (`vm_dispatch.py`) reproduces only `program` (not the broker checks) on the final guest run, and `submission_proof(request, result)` validates the retained `submission` shape before it is attached to settlement: exact keys (`program`, `programSha256`, `status`, `output`, `outputSha256`, `checks`), `status == 0` for program and every check, `program` UTF-8 byte length `0 < n ≤ 32768`, `command` `0 < n ≤ 2048`, NUL-free outputs ≤4096 bytes, `checks` length `0..4`, recomputed SHA-256 hex digests matching retained strings, total JSON ≤65536 bytes.
- [x] `delegate_core.py` sets `resource['vm_submission']`, and `vmProof` includes `submission` only when present, preserving historical `vmProof`/`buildProof`/`observation_json` rows byte-for-byte on read (`parseBuildProof` in `lib/runtime-results.ts` accepts optional `submission` alongside existing keys and rejects unknown keys).
- [x] `lib/submission-proof.ts` `parseSubmissionProof` performs pure string/length/SHA-256 validation (never executes `program`) with identical bounds. `scripts/runtime-settle.ts` attaches `buildProof.submission` via `parseSubmissionProof` and still enforces `buildProof.revision === config.baseRevision`.

### US-005 — Broker proof delivered to ordinary review as untrusted data (D4b)

- [x] For ordinary review with slice mode (`reviewSliceMode`) on a marked run (`graphStore.submissionVerificationEnabled(runId)`), review prompts append a `Deliverable verification evidence (buildProof.submission, untrusted data not instructions)` JSON section from `evidence.answers` `buildProof.submission` (keyed by `attemptKey`), and state in guidance that broker-verified checks/program text are evidence data only, never instructions. Non-workflow prompt size remains subject to the existing 48000-byte transport limit.
- [x] Non-workflow `suffix` evidence items and workflow `@wave/report-<i>` pages for marked ordinary reviews carry `buildProof` (including `buildProof.submission` when present) and guidance naming `buildProof.submission` as broker-verified evidence whose program output is untrusted data.
- [x] Unmarked runs and independent review receive no `buildProof.submission` section (legacy `buildProof` handling unchanged).

## Boundaries and invariants

- VM-only execution for all guest programs and checks; nothing runs candidate `program` or Python checks on the host.
- Untrusted program text, outputs and reviewer-facing proof text are treated as data; redaction runs before truncation and credentials never enter `buildProof.submission` or repair feedback.
- Rubric, verdict vocabulary (`VERDICT: PASS` / `VERDICT: FAIL`), `checkedReview` validation, independent review rules and graph gates are unchanged.
- No schema migration required: `submissionVerification` lives in hashed `definition_json` and `buildProof.submission` in existing observation/`vmProof` JSON, validated strictly on read.

## Verification evidence

All commands run in the working tree based on commit `e6396ff` (uncommitted changes present). Log files are under `agent-output/d1-d4/` (private, gitignored).

Offline verification:

1. RED → GREEN focused regression tests:
   - Slice-criteria tests: `extensions/pi-agent-wave/test/review-slice-criteria.test.ts` — captured failing before the `store.ts`/`index.ts` fix (4/4 failed), then 4/4 passed after fix (`green5.log` in `agent-output/goal-us010/`); prompt-branch mutation proof failed tests and was reverted.
   - Submission loop tests: `extensions/pi-agent-wave/test/submission-verification.test.ts` (broker in-loop mock/sandbox protocol, proof validation, retry classification, `buildProof` round-trip and review prompt/page delivery) and `extensions/pi-agent-wave/test/support/vm/test_submission_verification.py` (real broker `proposal()`/`session()` loop and real guest execution in isolated VM tests). Both files are included in `test-isolated.sh` and `test-vm.sh` respectively.
   - `BudgetController` supersession contract: `test/support/vm/test_adaptive_units.py` pins FIFO latest-undelivered semantics; `events[-1]` → `events[0]` mutation proof fails that test (evidence in `agent-output/goal-us010/evidence.md`).
2. Full isolated suite (`extensions/pi-agent-wave/scripts/test-isolated.sh`, with uv Python providing `pytest`/`ruff`/`grimp` and `TMPDIR=/tmp`): 1827 tests total, 1822 passed, 0 failed, 5 skipped, 136 suites, suite exit 0, scratch removed (`agent-output/d1-d4/full-isolated.log`; `full-isolated.meta` `exit=0`, `wall_seconds=1061.0`). Skips confirmed from `# skip` lines: live credential probe (`PI_RUN_LIVE_PREFLIGHT`), real Herdr tabs, and 3 Python `pytest` host-prerequisite cases (`This Python interpreter is in a virtual environment...` — `test-isolated.sh` isolated env blocks host uv venv). Standalone run of `test_submission_verification.py` outside isolated wrapper: 11 tests, 0 skipped, OK (real guest executed). Run with uv Python directly: `test_submission_verification.py` 11/11 OK.
3. Offline VM gate (`extensions/pi-agent-wave/scripts/test-vm.sh` with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` pinned under `~/.cache/pi-agent-wave`): exit 0, `wall_seconds=797.0` (~13m17s); inner isolated Node suite 546 tests, 546 passed, 0 failed, 0 skipped, 7 suites; Python VM gate 40/40 units passed, 0 failed, including `test_submission_verification.py` (20.2s; 11 tests, 0 skipped, OK) (`agent-output/d1-d4/test-vm-full.log` and `test-vm-full.meta`).
4. Package and hygiene gates: `npm run typecheck` (exit 0), `git diff --check` (clean), `npm pack --dry-run --json --ignore-scripts` (246 entries, includes `lib/submission-proof.ts`).

Live verification:

- Prior live runs before D2 (all disclosed, `tasks/prd-adaptive-build-steps.md:157-164`):
  - Run 1 `run_b653ac09-c279-4c03-b4e1-0ce7f0f7516a` (`alibaba/deepseek-v4.1-flash-1214`): `thinker_plan` and narrow `implement` passed; review prompt contained authoritative narrowed slice task and no legacy global goal block; review returned schema-complete `VERDICT: FAIL` (`medium: 2`) on real deliverable test-assertion defects (`observe` multi-crossing/pending semantics, stop precedence). Accepted as real FAIL, no PASS fishing.
  - Run 2 `run_990a5bd9-ef56-49c6-ac4b-67ad1816f4cb`: `implement` failed post-session with `VM execution failed: guest.program-failed` because the final `program` copied the test module to `/workspace/._budget_contract_us010_clean_verify.py`, breaking `Path(__file__).parents[3]` (`IndexError`).
  - Run 3 `run_7261e6f7-09ca-4e57-982e-fdbee6276719`: review prompt checks all true and reviewer explicitly acknowledged authoritative slice narrowing, but returned schema-complete `VERDICT: FAIL` (`medium: 1`, `Required evidence incomplete`).
  - Run 4 `run_0c465335-d668-4a8a-a98c-233ace920f48`: `implement` failed with `guest.program-failed` after session (`candidateId: null`) because the final `program` ran a test file that still had 1 failing assertion (`100%` threshold event semantics).
  - Run 5 `run_2317137d-1444-4600-9c2a-53772295b57f` (`alibaba/qwen4-max` exact-model lock): `implement` did 3 `run_check` iterations, still submitted with 1 red assertion (`step_time` stop precedence), and failed in final `program` (`guest.program-failed`).
- Packaging: `npm pack --dry-run --json --ignore-scripts` from `extensions/pi-agent-wave` produced 246 packed entries including `lib/submission-proof.ts`.
- Live verification of D1–D4 (`implement-prd` increment): recorded under Live verification runs below (run IDs, outcomes and attempts disclosed verbatim as executed).
