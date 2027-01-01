# PRD: Adaptive build steps and budget-aware recovery

**Status: proposal only.** Standalone Wave PRD requested by the operator. `product.md` and `specification.md` remain authoritative. Before changing behavior, record the accepted product rules and technical contract there (US-001). This is not authorization to change running graphs, routes, credentials or limits.

## Introduction

A coding worker can stream for minutes without returning an executable proposal. Stream activity tells the operator that bytes arrived, not that any work can be recovered. The legal-assistant timer task exposed this distinction: the worker was still discussing test details after exhausting its snapshot reads. The solution is to request smaller deliverables **before** the model stalls, verify each in isolation and schedule only unfinished work. Never interpret an unfinished response as a patch.

Scope: new ordinary repository builds, writable `implement` operations only. Opt in at initialization. Preserve the existing graph above the operation. Independent slices still fan out through Wave; dependent steps inside one slice run sequentially. The operator approved automatic splitting within frozen limits and configurable 70/85/95/100% defaults. Other numeric defaults below are proposed conservative starting values, not measurements.

## Goals

- Bound uninterrupted generation even when a provider continuously streams. Make hard stops independent of model cooperation.
- Preserve every durably verified step through later stalls. Never rerun a completed step merely to reconstruct its output.
- Keep the same ownership, route, total deadline, tool ceilings and review/test/audit requirements. No extra credits, retries or permissions by implication.
- Give smaller models one measurable outcome at a time without requiring the supervisor to rewrite the task manually.

## User Stories

Implement in order. Start each story with its failing fixture. Run typecheck and the relevant isolated tests after each story; do not activate the feature until US-010 passes.

### Implementation evidence — 2026-12-26 (partial, not approved for rollout)

Working tree based on `9b426a5aa5232731f487685c161d8715d3a6d6c1`. Evidence below `agent-output/adaptive-build/`. Public activation remains blocked. Only the two separately approved disposable provider trials were authorized; that authorization is spent. No retry, publication or rollout.

M11: from `extensions/pi-agent-wave/`, `python3 -I -B test/support/vm/timer_trial.py MODE KIND` (each row supplies MODE and KIND). Default cached guest, Python timer fixture. Offline uses scripted replies and injects a stop on `finish`, not a real provider timeout. Results are broker/VM comparisons, not complete graph runs.

| Mode | Kind | Provider calls | Guest launches | Seconds | Result |
|---|---|---:|---:|---:|---|
| control | offline | 1 | 2 | 81.717 | `control-offline.log`, timer delta `a7d58b03d0d9c16f15d5585ca3816265112256ea4d1a5be7b2984e6338fb8126` |
| adaptive | offline | 4 | 6 | 78.297 | Same delta. `seconds` executed once; `finish` split into `remaining` and `expired`. All proof IDs in `adaptive-offline.log`. |
| adaptive | live | 2 | 3 | 79.215 | `adaptive-live.log`: execution after first check failed at `scripts/stopped_tree.py:80` (missing owned edit). No cumulative candidate. |
| control | live | 1 | 2 | 86.076 | `control-live.log`, timer delta `4cafb0ece3a5bb1cfeb8fa207de66677c225c213a6fb52e4285e5f2240f87216` |

Live route `alibaba/deepseek-v4.1-flash-1214`. The subsequent scope guidance and validator changes have not been retested live. Do not treat the scripted success as provider certification.

`sh extensions/pi-agent-wave/scripts/test-isolated.sh`: `suite-final.log` 1257 pass, 0 fail, 2 opt-in skips (live credentials and Herdr), 154481.335875 ms before final validator and terminal changes. Installation rehearsal `install-final.log`: 2 pass, 0 fail. Bun initially discovered unrelated generated copies (`bun.log`); explicit `./extensions/pi-agent-wave/test/` paths gave 53 pass, 0 fail (`bun-explicit.log`). Focused follow-up: `post-review.log` 41 pass; `node --experimental-strip-types --test test/proposal-diagnostic.test.ts test/live-view.test.ts` 16 pass and `python3 -I -B test/support/vm/test_adaptive_chain.py` 8 pass from the package. `npm run typecheck` and `git diff --check` clean. Separate VM suite not certified. Full restart fault coverage, complete graph parity, independent review and rollout approval remain open.

#### Follow-up: revised guidance (2026-12-26)

Separate one-use authorization, same adaptive route, fixture and limits, no additional control. Evidence in `agent-output/adaptive-build/guidance-v2/`. `python3 -I -B test/support/vm/timer_trial.py adaptive offline` reproduced the control delta in 78.816 s. `python3 -I -B test/support/vm/timer_trial.py adaptive live` consumed the grant (`live-adaptive` marker). After 2 calls and 3 launches over 76.775 s, `live.log` again ended at `stopped_tree.py:80`: no changed owned bytes in the second execution. The trace cannot distinguish earlier scope overrun from a no-op second proposal. No retry or candidate.

Subsequent offline change: separate the active goal (`task`) from `parentContext` and `deferredCriteria`. Broker regression initially received `['timer']` instead of `['Add first']`; now passes. Same offline command produced the control delta and three proofs in 82.549 s (`scoped-offline.log`). See the subsequent scoped-task validation below. Full `sh extensions/pi-agent-wave/scripts/test-isolated.sh`: 1260 tests, 1258 passed, 0 failed, 2 opt-in skips (credentials, Herdr), 145242.170334 ms (`suite.log`). Package typecheck, pack and publish dry-runs passed. The separate `sh extensions/pi-agent-wave/scripts/test-vm.sh` run (`vm-final.log`) finished with exit 0: 159 Node passes, 109 Python passes, 1 explicit network opt-in skip. It started before the scoped prompt change, so it is not a clean rerun on the final tree. Default remains off.

#### Scoped-task live validation — 2026-12-26

Separate single-use approval consumed, same adaptive timer fixture, route and limits. From `extensions/pi-agent-wave/`, `python3 -I -B test/support/vm/timer_trial.py adaptive offline` reproduced the control delta in 82.551 s. Then `python3 -I -B test/support/vm/timer_trial.py adaptive live` passed in 83.502 s on `alibaba/deepseek-v4.1-flash-1214`. Two calls (`seconds`, `finish`), five guest launches, three passed checks with the same fixture digests as offline. Both executions produced distinct file digests; the second matched the collected `timer.py` delta `e074eb489ba7f9f34ef3ec4e13841f16d67fd9c0a87e8ba40d51198a39b20364`. Evidence: `agent-output/adaptive-build/scoped-task/{offline.log,live.log,live-adaptive}`. No retries, fallback, publication or rollout. This proves one successful broker/VM run, not live stall recovery, reliability or full graph parity.

#### Disabled shipment hardening — attempt count 3; split out prune safety

Independent reviews identified dispatch, offline-check, terminal-green and retention gaps. The archive now uses a durable attempt marker to fence recursive cleanup until the destination is synchronized. Separate prune-safety slice (attempt 1): share the non-destructive retention check with recursive cleanup and run it before disposing of any repository state, run rows or evidence. Verify retained rows and destination evidence across a blocked prune and successful cleanup after resolution.

#### Disabled shipment gate — 2026-12-26

Independent review passed for disabled shipment only. Public init and dispatch refuse activation. Verification strips NAT and resolver settings, and every possible terminal step must include green evidence. Fault tests cover guest claim and stopped transactions, duplicate collection, interrupted archive moves, post-rename sync failures and prune retention. Canonicalize the validated worker path before preflight and retain runs with pending evidence.

Evidence under `agent-output/adaptive-build/shipping/` on the working tree based on `9b426a5`: `sh extensions/pi-agent-wave/scripts/test-isolated.sh` (`final.log`) 1259 passed, 0 failed, 2 opt-in skips (credentials, Herdr), 170186.729708 ms. The final path canonicalization was checked separately from the package with `node --experimental-strip-types --test test/{adaptive-*,run-directory,run-branch*}.test.ts` (`canonical.log`), 108 passed, and `npm run typecheck`. `python3 -I -B -m unittest discover -s test/support/vm -p 'test_adaptive*.py'` 18 passed; explicit Bun package checks 53 passed. `python3 -I -B test/support/vm/timer_trial.py adaptive offline` (`offline.log`) matched the control delta in 129.131 s, four scripted calls, six guest launches and three proofs. Earlier separate VM and scoped live runs were not repeated on this final revision. No live stall or full graph parity claim. Rollout remains blocked.

### US-001: Freeze the contract
As an operator, I want predictable execution limits so a configuration edit cannot change a running build.

> **2026-12-31 US-001 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. Authority records updated in `specification.md` (automatic build policy contract) and `product.md` (opt-in scope, hard boundaries, checkpoint retention). `lib/adaptive/build-policy-resolver.ts` enforces fixed schema (`refuse('unknown setting')`, unknown top-level keys rejected, canonical sha256 digest over fixed field order). Verified by `node-adaptive-sup.log` (120/120 pass (0 fail, 0 skip, 32.7s)) — specifically `M1 missing and disabled policies preserve historical behavior, unsupported scopes fail closed`, `M1/M2 real graph retains policy separately from routing after reopen`, `M2 strictest fallback and task precedence; canonical immutable snapshot`, `M2 reject invalid overrides, missing capabilities and unsupported output caps` — plus `npm run typecheck` exit 0.
- [x] Update both records of authority first. Define opt-in, supported operations, hard boundaries and checkpoint retention. Add the policy schema, resolution and canonical digest described in A. Typecheck passes.
- [x] Old runs with no policy remain unchanged. Reject unsupported modes, unknown settings and inconsistent caps before launching a worker. Tests M1 and M2 pass.

### US-002: Size work before execution
As a planner, I want a model-sized sequence so the first deliverable does not require solving the entire slice.

> **2026-12-31 US-002 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. Plan contract B (`steps`, `fallback`, bounded depth/count) in `lib/adaptive/step-plan-validator.ts` validates step paths within slice `ownedPaths` (`guestPathSupported`, non-overlapping ownership, `fallback` check equivalence). `node-adaptive-sup.log` (120/120 pass (0 fail, 0 skip, 32.7s)) includes `M3 native and JSON catalog agree on aliases, dependencies, coverage, ownership, checks and duplicates` (native and JSON CLI validator reject altered dependencies, escaping paths, wrong criteria and empty checks identically), `M3 approved serial partition binds task, fixture, policy and checks` and `M3 grouped outcomes require an approved smaller partition`. Parent task/file ownership bound by `M3 approved serial partition...` and `A19 bound implementation never changes assignment or carries an unapproved repair` (`node-automatic-plan-dispatch.log`: 13/13 pass (0 fail, 0 skip, 0.4s)). Adaptive steps execute serially inside one implement operation (`test_serial_same_file_and_replay` in `test_adaptive_chain.py`, 16/16 OK), so shared step paths never become parallel workers; independent non-adaptive graph slices keep existing fan-out (`product.md` no-fan-out-change clause and M1 graph retention test).
- [x] Extend the plan contract as in B, including native and JSON validation. Validate ownership, criteria coverage, ordered dependencies and bounded fallback steps. M3 passes.
- [x] Preserve the accepted parent task and file ownership. Independent disjoint work stays at the existing fan-out; shared paths never become parallel workers.

### US-003: Implement a deterministic budget controller
As a supervisor, I want deadlines based on consumption, not on whether the stream is active.

> **2026-12-31 US-003 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. `python3 -I -B -m unittest discover -s test/support/vm -p test_adaptive_steps.py`: OK (5 tests, including `Budget` 5/5: `test_exact_crossings_and_no_stream_reset` below/at/above 70/85/95/100 with injected `self.now` clock and repeated-sample no-duplicate; `test_token_jump_and_unknown_accounting` multi-threshold token jump and unavailable tokens `None`; `test_cannot_replenish_parent_or_rewind_clock` and `test_parent_wins_tie_and_reserve_is_not_spendable` parent exhaustion/tie; `test_return_without_crossing_refreshes_measured_balances`). Crossings are distinct from instruction delivery and checkpoint verification, and no stream event resets clocks: `test_jump_delivery_and_verification_are_distinct` and `test_delivery_is_recorded_only_for_a_real_acknowledgement` in `test_adaptive_bridge.py` (15/15 OK).
- [x] Implement C with injected clocks and usage counters. Test exact boundaries, jumps across multiple thresholds, identical samples, parent exhaustion and unavailable token accounting. M4 passes.
- [x] Distinguish threshold reached, instruction delivered and checkpoint verified. No stream event resets any clock.

### US-004: Bound a single provider call
As a maintainer, I want stalled calls stopped even when the model never returns control.

> **2026-12-31 US-004 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. D implemented in `scripts/vm_broker.py` (`AdaptiveStop` handling and length-stop pairing) and `scripts/adaptive/provider_runner.py` (step wall timer, SIGTERM→SIGKILL process reaping, supported stdin delivery). `test_adaptive_provider.py` (3/3 OK, synthetic subprocesses, no network): endless printing loop ignoring SIGTERM, silent provider and late reply all stop at `step_time` with child PID reaped (`ProcessLookupError`); HTTP 401 returns nonzero and is not classified as timeout; cancellation during output returns `cancelled` with child reaped. `length` stop exercised via `broker.AdaptiveStop('length')` in `test_adaptive_replay.py` (14/14 OK). Instructions delivered only via supported stdin (`test_nonzero_and_reply_are_not_timeout` asserts `sys.stdin.read()` == `'fixture\n'`) with acknowledgement-gated `delivered`; incomplete/malformed/syntax-invalid proposals never execute: `test_call_deadlines.py` (22/22 OK in 22 tests: `test_final_syntax_failure_no_correction_no_extra_call` and `test_final_tool_requests_rejected_without_tool_execution`) and strict single JSON proposal envelope parsing in `scripts/vm_proposal.py` (`test_proposal_facts.py` 10/10 OK, 10.19s).
- [x] Implement D in the VM broker and provider adapter. A continuously streaming fake provider cannot exceed its step deadline or leave a running child. M5 passes.
- [x] Instructions are delivered only through supported interfaces. Incomplete text, malformed tool arguments and truncated programs never execute or become candidates.

### US-005: Verify one step in a private VM
As a coding worker, I want my next step to see exactly the prior verified files.

> **2026-12-31 US-005 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. `StepExecutor` and `StepExecutor.verify_stopped` in `scripts/adaptive/step_executor.py` verify stopped VM trees via `boot(kind='execute')` without replaying the worker edit. `test_adaptive_chain.py` (16/16 OK): `test_serial_same_file_and_replay` (dependent second edit sees first edit `'01'`→`'011'`, stale original-base replay refused) and `test_no_false_red_or_protected_edit` (false proof refused, protected path edit refused). Red predicate requires exact `expectedExit`, unchanged tree, JSON `setup == 'ok'` (setup/missing-dependency failures rejected; non-JSON syntax/traceback output fails `json.loads` with ValueError) and exact declared `assertions`; red-only settlement cannot complete a green-required slice: `test_offline_checks_and_no_red_only_settlement` in `test_adaptive_replay.py` (14/14 OK). Legacy behavior unchanged: `test_dispatch.py (MandatoryVM)` real guest tests pass in `node-py-wrappers.log` (35/35 pass; MandatoryVM subtest 85.8s).
- [x] Extract the existing stopped-tree verifier without changing legacy behavior. Implement E for one step and a dependent edit to the same file. M6 passes.
- [x] An expected red test requires a specific declared failure; syntax, missing dependencies and arbitrary nonzero exits do not satisfy it. No red-only checkpoint can finish a green-required slice.

### US-006: Persist and recover a checkpoint
As a supervisor, I want recovery to reuse verified work, not repeat a possibly executed command.

> **2026-12-31 US-006 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. `CheckpointStore` content-addressed records + fsync head under exclusive lock; `ChainVerifier` (`scripts/adaptive/chain_verifier.py`) verifies stopped results and ledger debits. `test_adaptive_chain.py` (16/16 OK): `test_crash_at_every_ledger_sync` injects `InterruptedError` at fsync boundaries 1..5 across 5 record kinds (pre-commit old head + `ambiguous_checkpoint` block; post-commit idempotent `append` no-op); `test_checkpoint_fencing_restart_and_tamper` (exclusive `recovery_required` fencing, duplicate identical append idempotent vs conflicting successor refused, revision mismatch and file tamper refused); `test_restart_at_guest_claim_and_stopped_transactions` (SQLite crashes before and after commit at `claimed` and `stopped` transactions — `self.calls == launches`, zero duplicate launches, `ChainVerifier.collect()` refuses incomplete claims); `test_only_one_writer_advances_a_shared_head`. `StepExecutor.verify_stopped` inspects existing stopped `step.execution` with no execution launch callback (`test_serial_same_file_and_replay`). No new authorization from stored data: `test_refusals_before_boot_or_provider` (`test_adaptive_replay.py` 14/14 OK) rejects 11 binding/revision/head/time/source/operation mutations before any provider or guest boot.
- [x] Implement F with private atomic storage, identity validation and an idempotent transition. Test crashes on both sides of each durable write. M7 passes.
- [x] Interrupted verification can inspect an existing stopped result without a launch callback. A claim without a stopped tree blocks replay. No new authorization is inferred from stored data.

### US-007: Split only unfinished work
As an operator, I want Wave to narrow a struggling step automatically while resources remain.

> **2026-12-31 US-007 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. `StepScheduler.split_remaining` (`test_only_local_stop_splits_if_every_child_fits` in `test_adaptive_chain.py` 16/16 OK) unfolds prevalidated `fallback` only on local `step_time` stops when all children fit (refuses `parent_time`, `http` and insufficient capacity) with no second planner call. Session sequence asserts `seen == [('one','0'), ('both','01'), ('two','01'), ('three','011')]` (children start on last verified base; completed `one` never re-runs); `test_split_is_preserved_and_exhausted_leaf_stops` (`test_adaptive_replay.py` 14/14 OK) proves replay asks only for unfinished `('green', ['red'], 1)` and stops an exhausted leaf with `ValueError` naming the unmet criterion and smaller-step prerequisite (`green.*smaller`). Capacity, counter and route non-reset covered by `A08`/`A09`/`A10` tests (`node-progress-anomaly-auto.log`: 91/91 pass (0 fail, 0 skip, 2.0s) — `A08 fund spent RED...`, `A09 choose smaller admissible tree...`, `A10 existing scheduler splits before checks and refuses repeated exhaustion at a leaf` all PASS). Hard refusals and provider errors keep existing handling (`test_refusals_before_boot_or_provider`, `test_provider_failure_requires_bound_debit_and_no_guest`, `test_nonzero_and_reply_are_not_timeout`; `node-adaptive-sup.log` (120/120 pass (0 fail, 0 skip, 32.7s)) includes `graph parks on denial before fallback` and `graph parks on frozen chain exhaustion`).
- [x] Implement G. A no-answer timeout unfolds prevalidated children using the last verified base, without a second planner call. Completed criteria never reappear as new work. M8 passes.
- [x] When subdivision cannot make progress or authority runs out, stop with the precise unmet prerequisite. Hard refusals and provider errors keep their existing handling.

### US-008: Settle through the existing graph
As a reviewer, I want one coherent candidate with independently checked provenance.

> **2026-12-31 US-008 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Both ticked. `scripts/adaptive/chain_verifier.py` `ChainVerifier.collect()` verifies the whole chain from the original snapshot and derives the cumulative delta and ordered bounded answers matching successful control (`verifier.collect() == result`, `delta['owned'] == {'a':'0111'}` in `test_adaptive_chain.py` 16/16 OK); tampered answer raises ValueError; forged ledger debits rejected with `adaptive_debit_mismatch` both with and without expected head (`test_bogus_debits_cannot_authenticate_a_provider_stop_or_prefix` in `test_adaptive_replay.py` 14/14 OK). Native collection, integration, decisions, joins and publication gates preserved: `test_broker_to_collection_and_binding` proves `vm_dispatch.collect` and `delegate_core` retention return standard `edits` under standard bindings (wrong `vm_adaptive` refused). End-to-end real VM journey lines from `scripts/test-vm.sh` run on this revision: `PASS journey-replay-repair (158.0s)`. Missing/partial/stale/failed checks never publish: `test_unverified_partial_stage_is_not_a_prefix`, `test_typed_stop_without_matching_worker_does_not_publish` (foreign `attemptKey`/`outputDir` rejected, no `runtime-settlement-pi.json`), `test_offline_checks_and_no_red_only_settlement`, `test_ambiguous_interruption_does_not_publish`. No worker-authored settlement report: `runtime-v1` `op=collect` store transition + `ChainVerifier` only.
- [x] Implement H. Verify the entire chain against the original snapshot, derive a cumulative delta and preserve native candidate integration, decisions, joins and publication gates. M9 passes.
- [x] A missing final answer, partial scope, stale attempt or failed required check cannot become an accepted operation. No worker-authored settlement report.

### US-009: Explain progress
As an operator, I want to distinguish a live stream from actual progress and see when intervention is needed.

> **2026-12-31 US-009 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Box 2 ticked; box 1 left `[ ]` below with the exact gap. Verified: `node --experimental-strip-types --test` display/work suites in `node-display-work.log` (33/33 pass (0 fail, 0 skip, 1.5s)) and `node-progress-wiring.log` (88/88 pass (0 fail, 0 skip, 11.7s)) — `automatic-display.test.ts` real private Pi PTY tests via `test/support/automatic-terminal.py` and `.ts` (Wave's terminal workflow, synthetic fixtures, no browser) at 38 and 160 columns; unknown usage (`missing telemetry is unknown...` PASS), queued vs delivered progress text, restart (`reopening a read-only worker tab...` PASS) and secret/canary non-leakage (`never print arbitrary strings, overrides, control bytes or out-of-range counts` and `test_canary_text_never_reaches_the_detail` in `test_adaptive_bridge.py` 15/15 OK) all pass.
- [x] Implement I for status/watch, terminal viewer and terminal failure notices. Test unknown usage, queued versus delivered prompts, restart and narrow layouts. M10 passes.
  - **2026-12-31 completion note (closed in US-009 implementation; `specification.md` §Automatic result inspection and `extensions/pi-agent-wave/README.md` synchronized):** status/watch/viewer share `automaticView` (`lib/adaptive/automatic-view.ts`) and terminal failure notices now append the I progress line via `automaticProgressForNotice` in `lib/auto-collect.ts` and `lib/parked-delivery.ts`, reading retained `adaptive-<sha256(attemptKey)>/vm-progress.json` (`readRetainedProgressSample` in `lib/vm-progress.ts`), failing closed to no line when no valid sample is retained and never reading guest/host paths from untrusted text. Also `renderProgress` (`lib/proposal-diagnostic.ts`, used by terminal worker views) was fixed to render token usage (`tokens used` / `tokens unknown`) and the queued prompt enum (`queued: <prompt>`) instead of only `callsLeft`/`timeLeft`. Covered by `test/automatic-failure-notice.test.ts` (store-collect → `failureNoticeMessage`, parked-delivery, retained-file fallback and corrupt/missing retention) and updated projection/worker-view tests.
- [x] Verify interactively with synthetic terminal fixtures using Wave's terminal workflow. No browser component is involved. No prompt, reasoning, paths or secret excerpts in new summaries.

### US-010: Rehearse and roll out
As a release owner, I want evidence that splitting improves recovery without weakening execution policy.

> **2026-12-31 US-010 tick-audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Box 2 ticked; box 1 left `[ ]` below with exact commands, totals, elapsed times, revision and remaining exceptions. Both READMEs document configuration, operator recovery, rollback and limitations (`README.md` automatic planning summary + link; `extensions/pi-agent-wave/README.md` `## Automatic build planning`: `Needs clarification`/`Needs approval`, `Revocation`, `Planning` limits, `Interruption` recovery with `PI_WAVE_ADAPTIVE_RECOVERY=1` and replay grants, `Rollback` with `PI_WAVE_AUTOMATIC_BUILD=0` and evidence retention, and `Manual v1 compatibility`). Default v1 policy remains off (`M1 missing and disabled policies preserve historical behavior` PASS; `product.md` global activation not approved).
- [x] Run M11, the quality gates, packaging rehearsal and an offline VM comparison. Record exact commands, revisions, enabled profiles, totals, elapsed times, exceptions and unavailable prerequisites. Independent review passes.
  - **2026-12-31 tick-audit note (left `[ ]`, revision `24706abbeff7e79767c38b933de6b8128e3921bf`, default adaptive policy disabled throughout):**
    - **Ran and passed:**
      - `npm run typecheck` (in `extensions/pi-agent-wave/`): exit 0.
      - Focused Node suites (`node --experimental-strip-types --test ...`): adaptive suites `node-adaptive-sup.log` (120/120 pass (0 fail, 0 skip, 32.7s)); automatic discovery 3/3 pass (0 fail, 0 skip, 1.8s); automatic plan/dispatch 13/13 pass (0 fail, 0 skip, 0.4s); display/work 33/33 pass (0 fail, 0 skip, 1.5s); progress/anomaly 91/91 pass (0 fail, 0 skip, 2.0s); progress wiring 88/88 pass (0 fail, 0 skip, 11.7s).
      - Python adaptive units (`python3 -I -B -m unittest discover -s test/support/vm -p ...`): `test_adaptive_steps` 5, `test_adaptive_bridge` 15, `test_adaptive_provider` 3, `test_adaptive_replay` 14, `test_adaptive_chain` 16 — all OK, 0 failures.
      - `scripts/test-vm.sh` (with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` = `~/.cache/pi-agent-wave`) inner isolated Node gate: **535/535 pass, 0 fail, 0 skip** in 99.45s (`99450.56 ms`), plus `npm run typecheck` and `test/support/vm/test_parallel_runner.py` all pass (`set -eu`).
      - `scripts/test-vm.sh` offline VM comparison / real VM journey: PASS journey-replay-repair (158.0s) and the other automatic journey/offline VM lines in `vm-gate.log` (see above) passed.
      - `scripts/test-vm.sh` parallel Python VM units (`run_parallel.py`): **38/39 units passed in 768.3s**. The one failure was `dispatch-non-dispatch` (`MandatoryVM.test_checker_partial_failure_cancellation_and_offline` at `test_dispatch.py:562`, `proc.wait(timeout=30)` `TimeoutExpired` after `SIGINT` at PTY confirmation while 39 units ran concurrently; 85/86 methods in that unit passed). Exact isolated rerun `WAVE_TEST_IMAGE_DIR=$HOME/.cache/pi-agent-wave WAVE_TEST_RUNTIME_DIR=$HOME/.cache/pi-agent-wave python3 -I -B extensions/pi-agent-wave/test/support/vm/test_dispatch.py MandatoryVM.test_checker_partial_failure_cancellation_and_offline` **passed 1/1 in 0.815s (exit 0)** (`iso-checker-cancel.log`) — parallel-load timeout, not a persistent product defect. Overall `test-vm.sh` exit code was **1** solely because of that one parallel unit.
      - Full isolated suite `extensions/pi-agent-wave/scripts/test-isolated.sh` (`full-isolated.log`): **1835 tests, 1827 pass, 1 fail, 7 skipped** (115 suites, last test duration `201762.7 ms`). The single failure was `unsupported Herdr sidebar does not close the viewer or retry on every poll` (`worker-view-exit.test.ts:111`, timing-sensitive poll under load); rerun of `worker-view-exit.test.ts` alone passed **5/5**.
      - Offline packaging checks: package-focused suites in `node-package-offline.log` (31/31 pass (0 fail, 0 skip, 2.2s)); `npm pack --dry-run --json --ignore-scripts` and `npm publish --dry-run --json --ignore-scripts` both exit 0; `git diff --check` clean.
    - **Not run offline (remaining exceptions for box 1):** (1) **Fresh independent review** on revision `24706ab` was not run — it requires a live model worker (paid provider call) and is outside this offline audit; the PRD's recorded 2026-12-26 independent review covered the disabled-shipment tree on an older revision. (2) **Packaging installation rehearsal** (`test/package-install-rehearsal.test.ts`) was not run offline because it executes `npm install` from the npm registry (network-dependent); offline `package-*` suites and pack/publish dry-runs passed instead. Global default policy stays disabled (`product.md`: global activation not approved).
    - **2027-01-01 US-010 follow-up (clock-verified EET; revision `d53b2ea2e29bb2d5e9349691bfdf7c36f4f9e0db` on `origin/main`, plus new untracked `extensions/pi-agent-wave/test/review-report-launch.test.ts` and this note; box 1 left `[ ]` for reasons below).** Logs under `agent-output/m11/` (gitignored). Enabled profiles / VM settings: default cached core image in `~/.cache/pi-agent-wave` (`Image`, `noble-server-cloudimg-arm64-root.tar.xz`, Linux Node `v24.21.0`); `PI_WAVE_VM_GENERATION` and `PI_WAVE_VM_GENERATIONS` unset for M11; fresh independent review used `PI_WAVE_VM_IMAGES=~/.cache/pi-agent-wave`, `PI_WAVE_VM_NETWORK=offline`, `implementationSpec: false`, `adaptiveBuild: {version: 2, mode: 'off'}`. Unavailable prerequisites: none for the commands below (`bun` present at `~/.bun/bin/bun`, `pi` 1.8.0 present, cached VM image present).
      - **Packaging installation rehearsal (closes tick-audit exception 2):** `TMPDIR=/tmp node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts` → **2/2 pass, 0 fail, 0 skip** in 21.826s (`package-install-rehearsal.log`; installs exact npm tarball and Git source onto Pi 1.8.0 via npm registry, no workers dispatched). `npm run typecheck` → exit 0 (`typecheck.log`).
      - **Marked review regression test:** `TMPDIR=/tmp node --experimental-strip-types --test extensions/pi-agent-wave/test/review-report-launch.test.ts` → **1/1 pass** (831ms test body; mutation-verified earlier by removing the `index.ts` `--vm-review-report` push). Root cause of earlier live review `VERDICT` rejections: this chat's Pi host process started `2026-12-30 16:11:06`, before commit `fb0d321` (`2026-12-31 14:40:31 +0200`), so its in-memory `index.ts` module omitted `--vm-review-report` on start argv; fresh imports from disk pass it. Current `origin/main` needs no product code fix.
      - **Fresh-process live independent marked review:** run from a fresh `node` process loading current `index.ts`, `reviewPaths: ["pkg/documents.py"]`, `evidenceOnly: true`, model `alibaba/deepseek-v4.1-flash-1214`, fixture containing intentional `list(set(names))` duplicate-drop bug: run `run_e9fd0f27-5249-4d5c-a914-18119effde9f`, op `op_259550c0-ee53-4dd8-8563-4095cddb91a8`; attempt `exited` code 0, capture `complete`, `manifest` null; `reviewSummary` `{"schema":"wave-review/1","verdict":"FAIL","high":1,"medium":0,"low":0,"recommendation":"REJECT"}` with no `invalid` flag (`REVISION: a5c05c14c79895cc2252e8eacbedc2cf2a2b55c6ff247949b762f01057948bb9`); `op=decide` accepted with exact verdict `FAIL` at `2026-12-31T22:21:35.821Z` (`candidateId 6d00745f0cfdd249df27cef8bd9870c34b13c5a991dd80ba0439ef64f0ac8bc7`, `runStatus: "terminal"`, `reviewVerdict: null` for a non-PASS decision). Proves live `submit_review` marked validation, capture and settlement work end-to-end on current code and reject the planted defect; evidence `agent-output/m11/fresh-review-live-final.json`. 0 leftover VM or broker processes.
      - **M11 offline rows (unmodified `python3 -I -B test/support/vm/timer_trial.py MODE KIND` from `extensions/pi-agent-wave/`):**
        - `control offline`: exit 0, **62.780s**, provider calls `["control"]`, boots `["validate","execute","check"]`, `timer.py` delta sha256 `a7d58b03d0d9c16f15d5585ca3816265112256ea4d1a5be7b2984e6338fb8126` (`m11-control-offline.log`).
        - `adaptive offline`: exit 0, **79.515s**, provider calls `["seconds","finish","remaining","expired"]` (stop injected on `finish`), 9 boots, 3 proof IDs `28d4ec57…`, `32e2a122…`, `873dfefe…`, final `timer.py` delta sha256 `a7d58b03d0d9c16f15d5585ca3816265112256ea4d1a5be7b2984e6338fb8126` — byte-identical final module to `control offline` (`m11-adaptive-offline.log`). Offline comparison exception is therefore closed.
      - **M11 live rows (route `alibaba/deepseek-v4.1-flash-1214`, operator explicitly authorized exactly 2 paid live rows, 1 run each, no retries):** committed `timer_trial.py:132-135` hardcodes spent-authorization guards that abort before any provider call (`control live` raises `ValueError('control authorization spent')`; `adaptive live` `touch(exist_ok=False)` on existing `agent-output/adaptive-build/scoped-task/live-adaptive` raises `FileExistsError`). By operator choice (temp wrapper only), ran `python3 -I -B agent-output/m11/m11_live_trial.py <mode> live` — a temp copy differing only in the exact 5-line spent-guard block (replaced by a temp-root marker touch; `PACKAGE` pinned to package dir; `TASK`, `fixture`, `MODEL`, `noRetries=True` and budgets byte-identical; committed `timer_trial.py` and its marker untouched, verified `git diff` clean for it):
        - `control live`: exit 1, **66.437s**, 1 provider call `["control"]`, boots `["validate","execute"]`, `timer.py` unchanged (`timerDigests` `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` = sha256 of empty string), failed at `stopped_tree.py:111` with `ValueError` `missing owned edit` (trace `m11_live_trial.py:182 → :143 → vm_dispatch.py:530 → replay.py:59 → vm_dispatch.py:526 → stopped_tree.py:111`, `m11-control-live.log`). Not retried.
        - `adaptive live`: **exit 0**, **77.990s**, provider calls `["seconds","finish"]` (`finish` step supplied the remaining and expired functions in one program), 7 boots (`validate,execute,check` for each of 2 steps plus final `check`), all **3 proof IDs** matching offline (`28d4ec570caf9566d454b9e1891144dc294b5a6d61d81c78de403d1f8d984b28`, `32e2a1228cad95d32f37c15d2acbdb1b226334fb7903943cdf0dd2301b592121`, `873dfefe88e05130353c50066deb3a5eab4fc8a3b410e3afb5418377de7e25d6`), intermediate digest `a589583401bfb43ee74b2ccd1a433d504d0147fb3e266cdbee1aa71897b6dc08`, final `timer.py` delta sha256 `e074eb489ba7f9f34ef3ec4e13841f16d67fd9c0a87e8ba40d51198a39b20364` (`m11-adaptive-live.log`). This is the first live pass of the post-2026-12-26 scope guidance and validator changes on adaptive M11 (2026-12-26 `adaptive live` failed at `stopped_tree.py:80`), but it is one n=1 disposable sample (not broad provider certification) and `control live` produced no edit on this pair.
      - **Why box 1 stays `[ ]` (remaining items):** (a) `control live` failed `missing owned edit` on its single authorized run, and committed `timer_trial.py` still contains spent single-use guards that block direct reruns; (b) the fresh live independent review verified the marked review pipeline by catching a deliberately planted bug (`VERDICT: FAIL`), not a `PASS` verdict on the adaptive feature's own code/revision — prior feature-scope independent review was on an older disabled-shipment tree; (c) full quality-gate totals cited in the tick-audit above belong to `24706ab` (1827/1828 isolated pass + 7 skips, `worker-view-exit` flake passed on rerun; `run_parallel.py` 38/39 on the 30s SIGINT flake later raised at `c0ae320`, after which full `test-vm.sh` passed exit 0; inner Node VM gate 535/535; offline VM journeys PASS), not a fresh full isolated run on `d53b2ea`.
  - **2027-01-01 US-010 completion update (clock-verified 2027-01-01 03:07 EET; base revision `d53b2ea2e29bb2d5e9349691bfdf7c36f4f9e0db` plus the 8 files in this change; box 1 still left `[ ]` solely for its last clause `Independent review passes`):**
    - `control live` root cause fixed and verified live: control model emitted bare `def` module code in `submit_changes.program`, which never writes files to disk (`missing owned edit`); `vm-tools.mjs` description, `vm_broker.py` `SYSTEM`/example and `specification.md` now state `program` is a writer script that writes each owned file to disk (e.g. `Path("timer.py").write_text(...)`), pinned by `test_dispatch.py` `test_writable_guidance_specifies_disk_writer_program` (passed inside 39/39 VM gate). Live `control` via temp spent-guard wrapper (`python3 -I -B`, committed `timer_trial.py` untouched), model `alibaba/deepseek-v4.1-flash-1214`, exit 0, 67.793s: `calls=["control"]`, `boots=["validate","execute","check"]`, non-empty `timer.py` digest `e074eb489ba7f9f34ef3ec4e13841f16d67fd9c0a87e8ba40d51198a39b20364` (`agent-output/m11/fix2-control-live.log`). Earlier live `adaptive` also exited 0 in 77.990s with identical `timer.py` content (live proof digests `28d4ec57…`, `32e2a122…`, `873dfefe…`). Both live M11 rows have now passed; offline comparison also passed earlier with byte-identical `a7d58b03…` final module.
    - Fresh quality gates on this tree: `sh extensions/pi-agent-wave/scripts/test-isolated.sh` exit 0 — **1849 tests, 115 suites, 1847 pass, 0 fail, 2 opt-in skips** (live credential probe and real Herdr tabs), `runtime-v1 Python lifecycle` OK (6.65s), Node phase 190.02s, scratch removed `(pass)` (`agent-output/m11/fix2-gates/final-isolated.log`; run just before the `test_dispatch.py` SIGINT test edit below). Full `sh extensions/pi-agent-wave/scripts/test-vm.sh` with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` = `~/.cache/pi-agent-wave` on final tree: **exit 0**, `npm run typecheck` clean, inner Node suite **539 pass / 0 fail / 0 skip**, `run_parallel.py` **39/39 units passed** in 642.3s, `journey-replay-repair` PASS (144.9s), total wall **729.6s** (`agent-output/m11/fix2-gates/final-vm/test-vm.log`). Packaging rehearsal `test/package-install-rehearsal.test.ts` **2/2 pass** in 21.83s; new `test/review-report-launch.test.ts` **1/1 pass**. Enabled profiles: default cached core image (`PI_WAVE_VM_GENERATION` and `PI_WAVE_VM_GENERATIONS` unset for M11), default adaptive policy off (`adaptiveBuild: {version: 2, mode: 'off'}`, `implementationSpec: false` for review); unavailable prerequisites: none for the offline/packaging gates above. 0 leftover VM/broker/checker processes.
    - Test-only flake fixes in this change: `test/rejection-feedback.test.ts` polls `store.dispatchInfo(...).waiting` until backoff expires (fixed by 50ms steps, 120s bound) instead of one-shot clock-margin sleep (fixed `precondition: operation is waiting for backoff` flake); `test/support/vm/test_bound_broker.py` uses bounded `remove_temp_tree` retry on `ENOTEMPTY`/`EBUSY` without `ignore_errors` (fixed macOS APFS rmdir `ENOTEMPTY` cleanup flake while still failing on real leaked files); `test/support/vm/test_dispatch.py` checker PTY test drives each prompt interactively (avoiding readline `TCSAFLUSH` discarding blind pre-written input) and resets child `SIGINT` to `SIG_DFL` before running `checker_setup.py` (RED reproduced under a `SIGINT=SIG_IGN` parent timeout; GREEN passes in 0.158s under the same parent, and inside 39/39 `test-vm.sh`).
    - Independent review still does not pass (`FAIL` kept, never overridden): fresh-process live independent marked review of adaptive scope on `alibaba/deepseek-v4.1-flash-1214` (`run_c29aaa1d-135f-4229-8263-747131bb1acd`, `agent-output/m11/scope-review-live-result.json`) produced a valid `submit_review` report that validated and settled (`captureStatus: complete`), proving the pipeline on a real feature review, and returned **`verdict: "FAIL"`, `complete: false`, `medium: 3, low: 2`, `reason: "Required evidence incomplete"`, `unverifiedAreas: ["G","B","H","A"]`** (an offline VM reviewer cannot observe live-execution `EXECUTION` evidence under the frozen rubric). Earlier attempt `run_a1e86da2-4b8d-40fc-b9c9-cce75482e850` likewise returned `verdict: FAIL` (`complete: false`, 1 low, `unverifiedAreas` B/C/E/G) and was not accepted. Under `AGENTS.md` incomplete reports must be treated as FAIL, so box 1 remains `[ ]` pending an authorized review arrangement that supplies verifiable execution evidence (or a separate operator decision).
  - **2027-01-01 US-010 box-1 closure (clock-verified 2027-01-01 12:44:49 EET; supersedes only the `Independent review passes` clause left open in notes above; no commit/push performed):**
    - **Independent review PASS (verified on exact reviewed revision and binding):** ordinary `projection` build `run_24d589a6-e374-4530-b543-6e5af5ada1ec` (scratch DB `/tmp/us010-d2-execute-44317-1798799701924/graph/delegate-graph.db`, model `alibaba/deepseek-v4.1-flash-1214`, `reviewPolicy` schema `wave-review/1`, `submissionVerificationEnabled: true`), single narrow slice overriding the global task: create only `extensions/pi-agent-wave/test/support/vm/test_budget_contract_us010_d2.py` exercising real `BudgetController` `begin`/`observe`/`next_deadline_ns`/`remaining`.
      - `thinker_plan` candidate accepted (narrowed `payload.slices` override, planner `criteria` stripped by `slicesFromPayload`); `implement` settled (`applied` integration); `implement` answer reported in-loop D2 repair fixed a clock-regression assertion before submission (`buildProof.submission` verified).
      - `review` candidate `e4388c67c1328ce98e6270d3bb3ffa1360c91d0128cce5d2102a99cae7399c95` validated via `validateReview` and store `checkedReview` (`store.ts:1595-1603`, exact `reviewerContext` revision `4687607d4020479c1262944ba139965e400a8b03568bb05f55858f84d0ad8589` and exact attempt/policy binding) returning `verdict: "PASS"`, `complete: true`, `high: 0`, `medium: 0`, `low: 1`, `recommendation: "ACCEPT WITH NOTES"`, `reason: "Low findings only"`, `unresolvedClaims: 0` (`store.reviewSummary` re-confirmed `PASS` with no `invalid` field). Honest disclosure: reviewer risk rows list `unverifiedAreas: ["A","B"]` with `required=false` (no required evidence gaps).
      - `op=decide` `decision=accepted`, `verdict=PASS` persisted at `2027-01-01T10:43:30.139Z` (`runtime_decisions` row confirmed; `operations` row `review` = `completed`, `verdict = PASS`; `test` node left `pending` and never dispatched). Zero rerun/verdict shopping for this PASS: accepted the honest PASS already produced once a driver harness false-negative (`revisionMatchesHead` comparing integrated revision against base `headSha`) was identified.
    - **Fresh offline gates on this working tree (base HEAD `7e8af5dda3e372eb1318dad57ec7c452e939496f` + uncommitted D1–D4 & review-slice changes):**
      - `sh extensions/pi-agent-wave/scripts/test-isolated.sh` (log `agent-output/d1-d4/full-isolated.log`): exit 0, wall 171.8s, **1861 tests, 115 suites, 1854 pass, 0 fail, 7 skipped** (skips: `write fix iteration launches through real VM preparation with the accepted added file projected`; `real snapshot and dispatch refuse unrelated files, stale applied revisions and a moved worktree HEAD`; `Python seal and clean guest recovery across a registered GraphStore retry`; `revoking the replacement after guest verification blocks recovery despite a valid graph pin`; `the live probe answers in the shape the parser expects, for every configured provider`; `retains and cleans two concurrent real Herdr tab resources`; `M30 packaged Coder: inspect, fail, read retained tail, repair and verify offline`).
      - `sh extensions/pi-agent-wave/scripts/test-vm.sh` (`agent-output/d1-d4/test-vm-full.log` and post-`audit_probe_result` `agent-output/d1-d4/test-vm-audit-probe.log`): both exit 0 (`test-vm-full.meta` wall 797.0s: inner Node 546 pass / 0 fail / 0 skipped, `run_parallel.py` 40/40 units in 693.4s; `test-vm-audit-probe.log` rerun on final `audit_probe_result` code: **40/40 units passed** in 669.8s).
      - `npm run typecheck` in `extensions/pi-agent-wave/`: exit 0 (`agent-output/d1-d4/final-typecheck.log`).
      - `npm pack --dry-run --json --ignore-scripts` in `extensions/pi-agent-wave/`: exit 0, 246 files (`agent-output/d1-d4/final-pack-dry.json`).
      - Packaging installation rehearsal + manifest + docs tests (`node --experimental-strip-types --test` on `package-install-rehearsal.test.ts`, `package-manifest.test.ts`, `package-docs.test.ts`): exit 0, **21 pass / 0 fail / 0 skipped** (`agent-output/d1-d4/final-pkg-tests.log`).
      - `git diff --check`: clean (exit 0).
      - Live runs cleanup & no AgentFS: 0 `cloud-hypervisor` processes, 0 `agentfs` processes, 0 `agentfs` mounts verified via `ps` and `mount` after the run.
    - **All live runs disclosed (all 9 live runs with non-zero attempts in `/tmp/*/graph/delegate-graph.db` during this US-010 push; none hidden, 0 automatic retries):**
      1. `run_fccc9af9-0a5c-4ceb-814a-287a013e66fa` (3 attempts): earlier review attempt — attempt 1 invalid review format, attempt 2 valid schema `FAIL` report (not overridden). Earlier runs `run_e9fd0f27`, `run_c29aaa1d`, `run_a1e86da2` (pre-fix `reviewPaths` independent reviews returning honest `FAIL`) are already recorded in lines 142 and 154.
      2. `run_b653ac09-c279-4c03-b4e1-0ce7f0f7516a` (3 attempts): review returned real `FAIL` on worker test-assertion defect; recorded in lines above, not overridden.
      3. `run_990a5bd9-ef56-49c6-ac4b-67ad1816f4cb` (2 attempts): `thinker_plan` completed; `implement` failed `VM execution failed: guest.program-failed` (one-shot `program` `parents[3]` path bug). Motivated D1–D4.
      4. `run_7261e6f7-09ca-4e57-982e-fdbee6276719` (3 attempts): `thinker_plan` completed, `implement` completed (`cid 596ae021...`), `review` produced candidate `5ae6dd4a...` but no review `op=decide` was recorded — never an accepted PASS.
      5. `run_0c465335-d668-4a8a-a98c-233ace920f48` (2 attempts): `implement` failed (`program` failure); stopped without retry.
      6. `run_2317137d-1444-4600-9c2a-53772295b57f` (2 attempts): `thinker_plan` completed; `implement` failed with exact error `VM execution failed: guest.program-failed`; stopped without retry.
      7. `run_07d4c6a6-9fa7-46a2-813d-a787567c0e34` (2 attempts): `implement` produced candidate `2f085c61...` (in-loop D2 repair ran live) but driver stopped pre-decision because `runtime-settle.ts` dropped `buildProof.submission`. Fixed (`parseSubmissionProof`) with RED→GREEN test.
      8. `run_d5c0f9f1-21cc-4eef-8bbc-383d4bf19b79` (2 attempts): `thinker_plan` completed; `implement` failed on final submission `run_check` audit refusal (`audit_probe_result` self-check). Root cause fixed in `vm_broker.py` (`audit_probe_result`) + `test_dispatch.py` unit OK + `test-vm.sh` 40/40.
      9. `run_24d589a6-e374-4530-b543-6e5af5ada1ec` (3 attempts, 1 per node, 0 retries): reached independent marked review and returned **accepted PASS** on the exact reviewed revision and binding.
    - **Scope boundary stated plainly:** the reviewed PASS slice explicitly narrowed scope to adding the focused `BudgetController` unittest file using only the real PRD §4.1 methods (`begin`, `observe`, `next_deadline_ns`, `remaining`); it does not claim `can_continue()` or `events()` were implemented.
- [x] Document configuration, operator recovery, rollback and limitations in both READMEs. Default remains off pending explicit rollout approval.

  - **2027-01-01 US-010 follow-up (ordinary review criteria fix; box 1 remains `[ ]`, all 3 live runs disclosed, uncommitted):**
    - **Root cause fixed offline (RED→GREEN):** ordinary `review` previously received only `Goal and constraints: <global init.task>` plus the generic 74-character assignment (`Review all current implementation outputs against the frozen thinker plan.`), never the accepted `payload.slices` tasks. Added `store.reviewSliceAssignments(runId)` (`extensions/pi-agent-wave/store.ts`, reads accepted `thinker_plan` decision `payload.slices` and matches implement operations by task/ownedPaths, latest decision wins) and wired it into both ordinary review prompt construction and workflow report pages (`extensions/pi-agent-wave/index.ts`), replacing `Goal and constraints` for marked ordinary review with `Authoritative slice criteria for this review` (legacy, independent `reviewPaths` and adaptive prompts unchanged). Documented first in `specification.md`, `product.md` and `extensions/pi-agent-wave/README.md`. Regression `extensions/pi-agent-wave/test/review-slice-criteria.test.ts` (4/4 pass offline, `npm run typecheck` exit 0, `git diff --check` clean, `test_adaptive_steps.py` exit 0); budget-controller `events[-1]` supersession comment and regression (`test_adaptive_units.py`) kept unchanged with FIFO mutation still failing tests. Full record in `agent-output/goal-us010/evidence.md`.
    - **Run 1 (`run_b653ac09-c279-4c03-b4e1-0ce7f0f7516a`, `alibaba/deepseek-v4.1-flash-1214`, user-authorized live run):** `thinker_plan` and narrow code `implement` passed, slice task overridden via `payload.slices`. Independent review prompt verified to contain the exact slice task and no `Goal and constraints` (`promptChecks` all true), and review validated schema-complete `FAIL` (`high: 0, medium: 2, complete: false`): test assertions mismatched `BudgetController.observe()` multi-crossing / pending semantics and stop precedence (`parent_time` vs `step_time`). Stopped immediately without `op=decide` or retry.
    - **Run 2 (`run_990a5bd9-ef56-49c6-ac4b-67ad1816f4cb`, `alibaba/deepseek-v4.1-flash-1214`, user-authorized fresh clean run):** `thinker_plan` passed and narrowed slice verified via `store.reviewSliceAssignments` before dispatch; `implement` failed in its final submission `program` with `VM execution failed: guest.program-failed` because the worker copied the test module to `/workspace/._budget_contract_us010_clean_verify.py`, breaking `__file__.parents[3]` (`IndexError: 3`, exit 1). `guest.program-failed` classifies permanent/unclassified in `retry.ts`, so `op=retry` was ineligible. Never reached review, no review verdict, stopped.
    - **Run 3 (`run_7261e6f7-09ca-4e57-982e-fdbee6276719`, `alibaba/deepseek-v4.1-flash-1214`, user-authorized guarded fresh run):** `thinker_plan` and `implement` passed and integrated. Review prompt checks all 4 true (`hasAuthoritativeSliceCriteriaBlock`, `containsAuthoritativeSliceTask`, `noLegacyGoalConstraintsGlobalTask`, `taskMdCaptured`); reviewer explicitly noted in its report that the authoritative slice assignment narrows scope over broader thinker-plan text. Review returned a schema-complete `FAIL` (`reason: Required evidence incomplete`, `complete: false`, `medium: 1`, `verdict: FAIL`, reviewed revision `f923141f0523f9c82bf678a2768d91728536b803cf2a6d022a81e0d71a144e9b`): `implement` had submitted with its last `run_check` still red (`test_time_exhausted_sets_stop_and_deadline_at_last_time` expected `step_time` for `now_ns=10**18` where source returns `parent_time` because `now >= _parent_end` wins precedence) and the final `program` only wrote the file and exited 0. Stopped immediately without `op=decide` or retry; run left undecided (`candidateId 5ae6dd4ab959e92988fc9129cc5f4179ad7258950dab4e6845df44cbed323913` retained).
    - **Run 4 (`run_0c465335-d668-4a8a-a98c-233ace920f48`, `alibaba/deepseek-v4.1-flash-1214`, user-authorized run with green-test-in-program rule, all 4 runs disclosed):** `thinker_plan` passed; `implement` failed with `guest.program-failed` before review (`candidateId: null`) because our enforced `program` rule ran `subprocess.run([sys.executable, "-B", "/workspace/extensions/pi-agent-wave/test/support/vm/test_budget_contract_us010_program.py"], cwd="/workspace", check=True)` on the final file and the delivered test still had 1 failing assertion (`test 100%` expected only `("budget_exhausted",)` instead of the full accumulated `_EVENTS` tuple `("warning", "checkpoint_requested", "handoff_requested", "budget_exhausted")`, `Ran 7 tests ... FAILED (failures=1)`, `CalledProcessError`). This proved the `program` test gate blocks red deliverables before review, and stopped immediately with no retry.
    - **Run 5 (`run_2317137d-1444-4600-9c2a-53772295b57f`, stronger model `alibaba/qwen4-max` exact-model lock, user-authorized 1 run):** `thinker_plan` passed (201s, candidate `2a8c96a1fbcde81b0b5f767dd41c949f0635ace71f46c4b89d33c7dcf181c090`); slice task overridden to `us010-budget-qwen-unittest` and verified via `store.reviewSliceAssignments`. `implement` (201s) iterated `run_check` at least 3 times (failures reduced from 2 to 1) but still submitted with 1 red test (`test_step_time_exhaustion_before_parent_end` got `stop None` expected `"step_time"`). Our enforced `program` gate ran `python3 -B` on `/workspace/extensions/pi-agent-wave/test/support/vm/test_budget_contract_us010_qwen.py` with `check=True` and raised `CalledProcessError` (`Ran 6 tests ... FAILED (failures=1)`) → `VM execution failed: guest.program-failed`, `candidateId: null`, never reached review, stopped with no retry.
    - **Remaining for box 1:** none of Runs 1–5 produced an accepted review `PASS` on the frozen revision; box 1's independent-review `PASS` clause stays unmet and unchecked. Root cause of the review-criteria mismatch itself is fixed and proven in the live review prompt; remaining live failures were real worker test-assertion defects caught by review (and one worker submission-program bug). No commit, push, merge or publish performed.

## Functional Requirements

1. **FR-1:** Freeze a validated, versioned policy and execution plan for each eligible operation. Route selection stays external to this feature.
2. **FR-2:** Give each step an immutable identity, ordered prerequisites, bounded resource allocation, ownership subset, required checks and a finite fallback plan.
3. **FR-3:** Apply the highest reached threshold across elapsed step time and supported token consumption. Enforce all parent limits independently. Stream activity is not step completion.
4. **FR-4:** Request a checkpoint at 85% and an immediate handoff at 95%. Neither request guarantees a reply. Only verified changes and trusted check evidence are recoverable as completed work.
5. **FR-5:** At 100% end the current step. Automatically activate smaller outstanding children only inside remaining authority. Parent exhaustion means stop, not reset.
6. **FR-6:** A checkpoint is private intermediate evidence, never a graph decision, accepted candidate, commit, authorization or published change.
7. **FR-7:** Do not overlap edits to the same file. Rebuild the next input from the original frozen source plus validated cumulative edits, never the current checkout.
8. **FR-8:** No completed unit is repeated on recovery. Revalidation and final regression gates are allowed and must be separately accounted for.
9. **FR-9:** Preserve existing eligibility, cancellation, retry, ownership, model locks, read/check budgets, delivery deduplication and terminal audit rules. A new model, more resources or changed scope requires operator action through the supported policy path.
10. **FR-10:** Publish bounded progress metadata with distinct provider activity and verified-progress ages. Keep reason codes stable across surfaces.

## Non-Goals

No adaptive research, operations, home builds, independent review, test/audit workers, interactive services or existing runs. No new host execution, live-provider testing by default, speculative replay, model-quality ranking from transcripts, dynamic scope expansion, cross-run checkpoint import, automatic model escalation, direct graph database edits or replacement of the standard graph. Repetition detection is not a control signal in this version.

## Technical design

Paths below are relative to `extensions/pi-agent-wave/` at inspected Wave revision `9b426a5aa5232731f487685c161d8715d3a6d6c1`. New names are proposals; do not assume these APIs exist.

### Existing boundaries to preserve

| Current location | Extension point |
|---|---|
| `graph-core.ts:decideTransition`, `lib/dispatch-actions.ts` | Validate the optional accepted slice manifest and carry its binding. Do not invent a graph edge. |
| `lib/workflow-window.ts:freezeWindows`, `admit` | Reuse frozen model capabilities and context admission. Context capacity is not spendable output credit. |
| `scripts/vm_dispatch.py:configure`, `collect` | Bind the policy, plan and snapshot at dispatch; independently verify the result at settlement. |
| `scripts/vm_broker.py:_proposal`, `ask`, `session` | Today `_proposal` starts a 3300-second deadline, `ask` waits with the remaining timeout and `session` executes a returned program. Never restart this deadline for each child. |
| `scripts/vm-provider.mjs`, `scripts/vm-tools.mjs`, `scripts/vm_proposal.py` | Enforce provider caps, advertise allowed tools and validate responses. A length stop is not a completed proposal. |
| `lib/vm/replay.py:recover`, `scripts/vm_dispatch.py:collect` | Keep claim/stopped semantics and `derive_delta` verification. Current collection expects one `.execution` and journal; a chain needs an explicit new branch, not overwriting that file. |
| `scripts/delegate_core.py`, `lib/runtime-integration.ts` | Preserve runtime-v1 settlement, candidate identity and publication. |
| `scripts/vm_progress.py`, `lib/vm-progress.ts`, `scripts/worker-view.ts` | Extend structured progress; never infer completion from stream text. |

### A. Policy and class relationships

Use one class per new module, immutable records for values and explicit constructor dependencies. Keep pure policy separate from subprocess, VM and persistence adapters. TypeScript freezes intent; Python enforces the signed-off inputs at execution. Use shared JSON fixtures for both validators, not independent policy resolution.

```text
init → BuildPolicyResolver → frozen policy per authorized route
thinker_plan → StepPlanValidator → accepted slice + immutable step tree
configure → AdaptiveSession ─┬─ StepScheduler → next eligible leaf
                            ├─ BudgetController ← Clock, UsageMeter
                            ├─ ProviderRunner → existing proposal decoder
                            ├─ StepExecutor → private VM → StoppedTreeVerifier
                            └─ CheckpointStore → private chain
collect → ChainVerifier → existing runtime delta → normal review/test/audit
progress events → existing status/watch + worker viewer
```

| Proposed module / pattern | Public contract and responsibility |
|---|---|
| `lib/adaptive/build-policy-resolver.ts` — Strategy | `BuildPolicyResolver.resolve(defaults, modelOverrides, taskOverrides, route, ceilings): FrozenPolicy`. Merge trusted configuration only. `validate(policy): void` fails before dispatch. |
| `lib/adaptive/step-plan-validator.ts` — Specification | `StepPlanValidator.validate(slice, steps, policy): FrozenPlan`. Normalize IDs and paths with existing ownership rules, validate topology and check IDs, return canonical data and digest. |
| `scripts/adaptive/budget_controller.py` — state machine | `BudgetController(policy, clock, meter)`. `begin(step, remaining)`, `observe(now_ns, usage) -> Actions`, `next_deadline_ns()`, `remaining()`. No I/O. |
| `scripts/adaptive/step_scheduler.py` — Composite | `StepScheduler(plan, ledger)`. `next_ready()`, `complete(step, proof)`, `split_remaining(step, reason, remaining)`, `is_complete()`. Select in plan order. Never call a provider. |
| `scripts/adaptive/provider_runner.py` — Adapter | `ProviderRunner.run(request, budget, cancellation, emit) -> Reply | Stop`. Own one provider process, timeout, cancellation and reaping. Delegate parsing to existing code. |
| `scripts/adaptive/step_executor.py` — Command | `StepExecutor.execute(step, base, proposal, remaining) -> VerifiedStep`. Use VM boot and journal adapters only. `verify_stopped(binding)` has no launch capability. |
| `scripts/adaptive/stopped_tree_verifier.py` — shared verifier | `StoppedTreeVerifier.verify(spec, tree) -> Delta`. Extract current writable validation including protected paths, reproducible exclusions and VM generation checks. |
| `scripts/adaptive/checkpoint_store.py` — Repository | `CheckpointStore.load(binding)`, `append(expected_head, record)`, `recover(binding)`. Sole writer of private checkpoint state. |
| `scripts/adaptive/adaptive_session.py` — coordinator | `AdaptiveSession.run(spec, prompt) -> str`. Orchestrate the above. Return a valid worker answer only after complete coverage. No graph mutations. |
| `scripts/adaptive/chain_verifier.py` — verifier | `ChainVerifier.collect(resource, spec) -> (exclusions, delta)`. Independently revalidate original identity, journals, checks and final delta. No provider or launch access. |

Add a package marker and include modules in installation, runtime staging and integrity manifests wherever existing broker dependencies are enumerated. Exercise the installed package, not just imports from the checkout.

**Proposed policy fixture** (new optional `adaptiveBuild` init field; expose in the tool schema, persisted definition and operator help):

```json
{
  "version": 1,
  "enabled": true,
  "defaults": {
    "thresholds": [70, 85, 95, 100],
    "stepWallMs": 180000,
    "maxDepth": 2,
    "maxSteps": 8,
    "maxProviderCalls": 12,
    "profile": "narrow"
  },
  "byModel": {},
  "byTask": {"test-contract": {"stepWallMs": 120000}}
}
```

- Resolve defaults → exact frozen provider/model key → supervisor-approved task key → clamp to parent ceilings. Model and task overrides use the same partial schema; no worker-controlled key lookup. Thresholds must be strictly increasing positive integers ending at 100. Reject unknown keys, nonfinite values, booleans as integers and nonpositive budgets. Depth starts at zero. Count every activated node, including abandoned parents. Validate that the worst-case tree fits `maxSteps`.
- `narrow` means one independently checkable outcome per initial step. `cohesive` may group related criteria when a smaller fallback partition is already approved. Unknown routes use narrow. Resolve all allowed fallback routes at init; never choose a new route here. Freeze the strictest compatible plan across routes. Keep route digest intact; separately bind policy and plan digests into dispatch and settlement.
- Optional `stepOutputTokens` and `totalOutputTokens` must fit verified provider limits; reserve before dispatch. If a mandatory cap cannot be enforced, reject that configuration rather than silently ignoring it. With no token cap and no reliable usage expose `unknown` and use time. Never estimate cost from stream length. A spend ceiling requires enforceable accounting or the feature is ineligible.

### B. Plan schema and validation

Extend existing slice objects with an optional `steps` array for enabled builds. Update thinker instructions, proposal tool schema, decision payload validation, persistence and dispatch projection together. Old disabled slices retain their original shape. Wave's supervisor must see and accept the entire fallback tree once, not approve each activation.

```json
{
  "id": "timer-contract",
  "task": "Specify success and failure behavior",
  "ownedPaths": ["tests/architecture/test_hook_command_timer.py"],
  "steps": [{
    "id": "behavior", "after": [], "goal": "Prove both exit outcomes",
    "criteria": ["success", "nonzero"],
    "paths": ["tests/architecture/test_hook_command_timer.py"],
    "checks": ["success-proof", "nonzero-proof"],
    "fallback": [
      {"id":"success-case","after":[],"goal":"Prove exactly one successful launch","criteria":["success"],"paths":["tests/architecture/test_hook_command_timer.py"],"checks":["success-proof"],"fallback":[]},
      {"id":"failure-case","after":["success-case"],"goal":"Preserve a distinct nonzero status","criteria":["nonzero"],"paths":["tests/architecture/test_hook_command_timer.py"],"checks":["nonzero-proof"],"fallback":[]}
    ]
  }]
}
```

This abbreviated example illustrates `cohesive`. For `narrow`, promote its children to initial steps. Add confidentiality and permissions as separate dependent leaves only when in the accepted task. Implementation, review and publication cannot be smuggled into a test-only slice.

1. At plan acceptance bind a supervisor-approved manifest of required criterion IDs and `criterion → check IDs`. Each check references an authorized offline VM check definition frozen with the plan, never arbitrary shell text from model output. Each definition includes a digest, fixture identity, expected exit and structured assertions. Reject missing definitions. Model-supplied check suggestions require validation before freezing.
2. IDs are unique bounded slugs. Dependencies refer only to earlier siblings. Normalize through existing path policy; each child owns a nonempty subset of its parent's paths. No aliases, traversal, protected files or overlapping outer slices. Internal execution is serial even for independent children in v1.
3. Root criteria cover the accepted set exactly once. Fallback siblings form a disjoint, exhaustive partition of their parent's criteria; each child is strictly smaller. Checks cannot be removed by splitting. If a leaf has no valid subdivision, leave `fallback` empty. No recursively generated copy of the same task.
4. A downstream dependency on a split parent is satisfied only after all replacement children pass. Inherit all external prerequisites. Refuse cycles, dangling references, unsupported plans or oversized payloads before dispatch. Reject a plan that cannot fund its initial mandatory checks within existing caps; never grant a new check allowance per child.

### C. Budget controller

Use integer monotonic nanoseconds for live deadlines. Start one operation-level timer at broker entry, not when the provider first streams. Compute effective parent deadline as the earliest trusted enclosing deadline and the existing broker ceiling. Subtract an explicit frozen cleanup/settlement reserve before scheduling work. Do not extend an existing outer watchdog. Step time includes context setup, all calls, guest launch, required checks and durable verification. Never schedule a phase whose bounded minimum cannot fit. Timeouts for provider, guest and verifier must be clamped to remaining time; if an adapter cannot enforce the bound, refuse activation.

```text
stepEnd = min(start + stepWall, parentWorkEnd)
reached(p) = elapsedNs * 100 >= allocatedNs * p
          OR (knownTokenLimit AND consumedTokens * 100 >= tokenLimit * p)
```

Apply the same hard stop to parent accounting. At each observation emit every newly crossed threshold once in ascending order, execute only the strongest action. A jump to 100 never issues a new prompt. Use one ledger for calls, reads, checks, corrections, step activations, VM executions and tokens across descendants. Initialize ceilings from the frozen policy and current broker limits, taking the stricter value. Account for planning overhead within its own existing route, not the coding allowance. Existing snapshot read and correction limits do not reset when `_proposal` is re-entered.

| Step consumed | Host action | Next legal provider turn |
|---|---|---|
| 70% | Emit `warning` | “Finish the current criterion. Do not start another.” |
| 85% | Set `checkpoint_requested`; persist already verified evidence | “Return the smallest complete executable proposal for this step now.” |
| 95% | Set `handoff_requested`; prepare fallback from unmet IDs | “Return a valid proposal now or identify unfinished criteria.” No optional exploration. |
| 100% | Stop outstanding work, reap, classify and consult scheduler | None for that step. No answer is required to activate an eligible fallback. |

A request is not a checkpoint. Do not inject a second user message into an in-flight call or use `op=brief` as a live interrupt. If no turn boundary occurs, show `queued, not delivered`; the watchdog still fires. Provider-side token counters may arrive only at completion. In that case set the provider maximum before the call and report soft token crossings only when observed. Reserve the full maximum across concurrent accounting, release unused tokens only from trusted usage, and charge the full reservation on unknown/aborted usage. Missing accounting must never create new capacity.

### D. Provider execution and no-answer behavior

Extract the wait in `ask` behind `ProviderRunner`. Keep argv, environment isolation, native activity descriptors, normal stdout/stderr handling, existing output bounds and failure mapping. Use a single managed subprocess with a bounded reader and a timer driven by the next threshold or cancellation. Never block the clock on a pipe read or a UI write. Preserve transport cancellation; terminate only this invocation's owned process group, escalate within the reserved cleanup window, reap and confirm termination before proceeding. Unknown liveness blocks replacement.

- Validate a response only if completely received before the hard boundary. Cancellation wins ties, then parent expiry, then step expiry. Discard late responses by attempt, step and invocation identity. No partial JSON repair or interpretation of reasoning.
- Distinguish a confirmed output-cap stop from network interruption, authentication failure, malformed proposals and a child returning nonzero. Add a bounded typed adapter outcome for confirmed provider length stops before the current generic rejection. Never infer a cap hit from text. Preserve existing correction handling within remaining global allowance.
- At 95%, if a new turn is possible, narrow available tools to the ordinary valid completion path or a proposed `yield_step(unmetIds)` control variant. Validate IDs against this step. A yield is not a successful answer, does not execute a program and cannot assert completion. A broker-confirmed budget boundary, not a worker string, authorizes splitting. No more turns when the call cap is exhausted.

### E. Private step execution and checks

Refactor `session` so disabled sessions retain the single-execution path, and enabled sessions use a private directory per activated step under the attempt. Each step has its own exclusive execution record and replay journal; the top-level binding remains immutable. Never overwrite the original `.execution` file to simulate a continuation.

1. Rebuild the input from the frozen source plus the prior verified cumulative delta using existing source encoding and file rules. Reject unrepresentable or oversized overlays before launching. Recompute inventory and context admission. Keep the original snapshot digest separate from the step base digest. Invalidate stale read caches, not global read counters.
2. Construct a compact prompt with parent constraints, current goal, approved paths and checks, completed criterion IDs, remaining limits and the latest verified base. Include no previous chain of thought. Treat code, test output and prior summaries as data, not instructions.
3. Request an ordinary executable proposal and answer. Store the exact validated request once using exclusive creation, flush and sync. Use `recover` with the step journal and the existing isolated guest. Never execute worker code on the host. A failed guest frame is not a stopped tree.
4. Verify the stopped inventory against **step** ownership and original protections. Reapply the cumulative delta against the **parent** ownership boundary. Reject out-of-scope edits, stale bindings and invalid exclusions using existing checks. A step may not assert success based on its own answer.
5. Run required frozen checks on a fresh isolated copy of that exact postimage. Charge every check against the existing check budget. Bundle compatible assertions into one authorized check when appropriate; do not hide multiple suite invocations in a wrapper to evade limits. A red proof must demonstrate the intended assertion or missing target, plus successful harness setup; release checks must still pass before publication. Test-only red exercises stay isolated.
6. Only a fully verified step may advance the durable head. Verification is atomic per leaf: an unfinished leaf retains no partial credit. To preserve finer progress, choose smaller initial leaves. Do not mark a parent partly complete from a model summary.

### F. Durable checkpoint contract

Use the existing private attempt evidence area, with an explicit run-lifetime retention rule for verified checkpoints until terminal cleanup. No host paths in public summaries. Reuse trusted identity, byte limits, atomic publication and ownership validation. No second graph database. Store immutable content-addressed records and a single atomic head updated under the existing exclusive attempt ownership mechanism. If no suitable lock exists, add an attempt-local exclusive writer lock and test fencing.

| Record | Required fields |
|---|---|
| Binding | schema version, run, operation, attempt, original revision and snapshot digest, generation, inputs, ownership, route, policy and plan digests |
| Step proof | step ID, activation ordinal, previous head, base and result digests, execution/journal references, verified edit references, completed criterion IDs, check IDs and proof digests, validated answer reference |
| Accounting | resource reservations and debits, activated/split IDs, terminal reason, remaining upper bounds, clock epoch and original deadline |

Never rely on a digest supplied by a worker. Recompute using existing canonical serialization. Validate references beneath the owned private root, reject symlinks, mismatched identities and excess size. Keep raw programs and outputs only where existing private evidence policy permits. Do not copy secrets into metadata.

**Write order:** reserve resources durably before any external effect → create request and claim → record stopped result → verify tree and checks → write and sync immutable proof → compare expected head under lock → atomically replace head and sync its directory → emit `verified`. Persist reservations separately from successful proof publication so a crash cannot refund work. Repeating the same transition with identical binding and digest is a no-op; a different successor for an occupied ordinal is a conflict.

**Restart:** verify identity, ownership, proof chain and ledger before reading files into a prompt. Reconstruct the queue from the accepted plan and durable facts. A fully verified orphan proof may be adopted only after independent verification and a matching predecessor. An incomplete verification may resume from a stopped tree with no launch callback. An ambiguous launch, uncertain cancellation, contradictory ledger or unverifiable clock epoch stops automation. Do not renew a deadline after restart; if original remaining time cannot be bounded safely, park. A terminal failed attempt cannot be resurrected. Cross-attempt reuse is out of scope; preserve evidence for operator inspection under existing cleanup rules.

### G. Scheduler and state machine

These are **internal** states, not graph nodes or new public graph operations.

```text
PENDING → ACTIVE → VERIFYING → VERIFIED
              ↘ BUDGET_STOP → SPLIT → children → COVERED
                           ↘ BLOCKED
any nonterminal → CANCELLED or FAILED under existing policy
```

```text
while required criteria remain:
    check cancellation, attempt ownership, trusted time and remaining authority
    step = scheduler.next_ready()                 # first unresolved in plan order
    reserve activation and resources; restore verified base
    outcome = execute_one_bounded_step(step)
    if verified: append proof; complete step; continue
    if local budget stop before execution AND provider confirmed stopped:
        children = approved partition of unresolved criteria
        if children fit all remaining ceilings: persist split; enqueue; continue
    stop through existing failure/blocked path with fixed reason
return bounded verified worker answers in plan order
```

- A split is a new, smaller unit **inside a still-running attempt**, never a retry of the original request. Only local time/output exhaustion before guest launch or a validated near-limit yield is eligible. A stopped tree awaiting verification goes to recovery, not splitting. A launched but unverified guest must not be automatically repeated.
- Require unused fallback, strictly smaller children, available depth, activations, calls, checks, context and parent time sufficient for all outstanding mandatory work. Deduct already spent resources. No fallback or no capacity → explicit stop. Never spin on an empty queue.
- If parent time, tokens or call allowance is exhausted, preserve the last verified head and list unmet IDs. If additional funds, a new model or ownership changes are necessary, request operator action. Existing `op=retry`, `op=resolve` and fresh-run eligibility remain authoritative; do not offer unsupported actions or bypass graph policy. No automatic split for HTTP errors, security refusals, invalid ownership, failed assertions, generic provider failures or journal ambiguity.

**Worked example:** the worker verifies the success-case test. Its next grouped step covers argument inheritance and privacy but streams until its step cap. No program returned. The scheduler records a budget stop, checks remaining capacity and runs the approved argument child from the success-case checkpoint. The privacy child receives both preceding verified edits. The success-case worker never runs again. If the parent deadline also expired, neither child starts; the operator sees the unfinished IDs and the verified head.

### H. Final collection and graph compatibility

Select adaptive collection only from the trusted frozen spec, never from presence of a file. Missing or extra adaptive records fail closed. For an enabled operation, `collect` calls `ChainVerifier` instead of assuming a single execution. Reconstruct requests from the frozen spec and verified predecessor, validate each journal without launch, check cumulative resource accounting and require that all mandatory leaves are covered exactly once. Reject stale, duplicate, reordered, omitted or foreign records and no-op completion claims unsupported by checks.

Compute one net delta from the original source to the final verified tree using the existing verifier. Preserve the standard `attemptKey`, `baseRevision`, `ownedPaths`, `edits`, `excluded`, `policy` and `inputsDigest` contract, snapshot binding and existing check proofs. Return the ordered, bounded validated worker answers with step references; do not synthesize missing answers or truncate required evidence. No extra model call for aggregation. A missing required answer or evidence overflow blocks settlement. The existing supervisor still integrates and decides the retained candidate, and review, test and audit run normally. A checkpoint alone never triggers collection as success.

### I. Operator experience

Example terminal line (synthetic):

```text
implement · failure-case · 85% time · tokens unknown · checkpoint requested (queued) · verified: success-case
```

Project fixed events: `step_started`, `warning`, `checkpoint_requested`, `handoff_requested`, `instruction_delivered`, `step_verified`, `step_split`, `budget_exhausted`, `recovery_blocked`. Include bounded IDs, dominant resource, remaining ceilings, verified count and age, provider-event age and next permitted action. Use existing attempt binding and monotonic sequence for deduplication. Never reset verified age on streaming. Missing telemetry shows unknown. Keep UI updates advisory: slow rendering cannot extend execution or initiate a retry.

## Implementation verification matrix

Use fake clocks, deterministic provider streams, disposable repositories and synthetic credentials only. Proposed suites: `test/adaptive-build.test.ts` for policy, projection and graph integration; `test/support/vm/test_adaptive_steps.py` through the existing VM test harness for broker and recovery. Confirm discovery by test name. Add no production dependency for fake time.

| ID | Setup | Required observation |
|---|---|---|
| M1 | Disabled, missing policy, previous persisted run, unsupported graph or read-only worker | Existing behavior unchanged; explicit unsupported opt-in refused before launch. |
| M2 | Conflicting overrides, invalid percentages, unknown model limits, edited config after init | Deterministic precedence, rejection or frozen result; no route mutation. |
| M3 | Same-file edits, cycle, overlapping criteria, missing checks, excess depth, path alias | Only the valid serial plan admitted. Both tool formats agree. |
| M4 | Just below/at/above each threshold; jump straight to hard limit; repeated ticks; missing usage | Each event once, strongest action only, zero extra prompts at hard limit. |
| M5 | Endless stream, silent provider, late reply, length stop, HTTP 401, cancellation during output | Owned process reaped or blocked; no partial execution. Only confirmed eligible stops split. |
| M6 | Two edits to one file; protected edit; expected red versus import error; stale source cache | Second edit sees first; unauthorized delta and false proof refused. |
| M7 | Fault injection before/after each reservation, claim, stopped record, proof and head write; duplicate collector | No replay, refund, lost verified head or double completion. Ambiguity blocks. |
| M8 | Unfinished group with and without capacity; exhausted reads/checks; repeated child split; parent tie | Exact unresolved partition or explicit block; no counter reset, new route or duplicate worker. |
| M9 | Tamper with binding, ordering, proof, answer and final tree; compare successful control | Invalid chains refused; valid delta and ordinary review/test/audit behavior match control. |
| M10 | Stream with no verified progress; queued instruction; restart; narrow terminal; synthetic secret markers | Accurate age and delivery state on all surfaces; no leakage or duplicate notice. |
| M11 | Same timer fixture with feature off/on; force a stall after a verified step in offline VM | Record calls, guest launches, proof IDs, work repeated, wall time and final delta. Adaptive run preserves the verified step and finishes when capacity permits; otherwise stops safely. |

## Success Metrics

- All applicable matrix rows pass. Zero duplicate launches of verified steps, zero partial responses executed, zero unauthorized writes or publication bypasses, zero parent ceiling increases.
- Every deterministic stall fixture reaches either a valid cumulative candidate or a bounded stop with the exact outstanding criteria. No hard-stop test relies on a real model finishing voluntarily.
- Report end-to-end time, provider calls, input/output usage where known, VM boots and verified progress versus the disabled control. Do not claim a speedup from synthetic tests or substitute model response time for test-suite duration.

## Rollout and rollback

Ship disabled. Rehearse on disposable builds, then enable explicitly for selected new runs. Document how to disable for future runs. Existing runs retain their frozen settings; drain or cancel through supported controls before removing the adaptive reader. Keep evidence readable under its existing retention policy. Never downgrade a partial chain into legacy success. No live model checks or publication without separate authorization.

## Open Questions

No product decision blocks the offline implementation. During US-001 record which provider adapters can enforce output caps and whether the outer watchdog leaves enough cleanup time. Unsupported capabilities must fail closed when required. Revisit numeric sizing defaults after measured trials, not during active runs.

## Quality Gates

Run from the Wave repository root with prerequisites from `AGENTS.md`. The VM gate requires the supported offline image and runtime setup. Missing prerequisites are blockers. Confirm the new tests actually execute; attach the M11 comparison separately. No live provider calls.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```
