# Handoff: cancel a whole run, report failed workers accurately, and keep Python caches out of candidates

**Status: implemented and verified locally on `issue-2`, based on `4760380`.** Start with cancellation: two blocked runs and two orphaned step records needed manual SQLite repairs. The other two defects surfaced together in one real worker attempt, but need separate tests: a cache fix must not hide how a genuine rejection is reported.

The checkout inspected was `issue-2`, HEAD `4760380`, with local changes including runtime staging and settlement. Reproduce against the current tree before editing. Use disposable stores and workspaces, not the repaired operator database. Before changing behavior, record the agreed contract in [specification.md](../specification.md) and any operator-facing policy in [product.md](../product.md). Source and test pointers below are relative to `extensions/pi-agent-wave/`.

## 1. Make cancellation a run-level action

**Two ways to reproduce:**

- Exhaust the review/fix loop with a `FAIL` on the final review. The run is `blocked`, but the review operation is correctly `completed` with verdict `FAIL`. In `issue12-complete-local-api` and `issue12-standalone-and-harness`, `cancel` required resolving the blocked run first; `resolve` with `abort` required an explicitly blocked *operation*. Neither could close the run.
- Start three parallel implementation steps, then cancel one through the public tool. In `run_a6a35211-1958-4a79-88dd-c192326bf434` the parent became `cancelled`, but `readonly-discard` and `owned-write-export` and their worker records still said `running`. Cancelling them afterwards was refused because the parent was no longer active.

**Start here:** compare the `op=cancel` handler in `index.ts` with the UI's `cancelRunWorkers` and the `record`, `cancelRunningOperations` and recovery paths in `store.ts`. Prefer one run-level cancellation path for the tool and UI. Stop only workers owned by that run; report any stop that cannot be confirmed separately from the database transition.

- [x] **Blocked run:** cancel through the public tool without selecting a fictitious blocked operation. Both stored run statuses agree on `cancelled`; completed reviews retain their `FAIL` verdicts and no missing test or audit is marked passed.
- [x] **Parallel run:** cancel with live siblings and a pending step. Verify no pending/running operation or corresponding worker record remains for this run, only its tabs are cleaned up, and another run is unaffected. Record the reason and affected steps. Repeat cancellation: no duplicate transition or event.
- [x] **Entry-point parity:** exercise both the tool and the UI against the same fixture states. Start with `test/acpx-cancellation.test.ts`, `test/acpx-focus-cancellation.test.ts` and `test/store.test.ts`.

## 2. Distinguish a failed settlement from a live worker

**Observed after `collect`:** in `issue12-redact-review` the worker process exited 0, but settlement (auditing its changes and retaining a candidate) failed. The runtime attempt recorded `failed` with no candidate, the operation still reported `running`, and no worker remained alive. This was not a successful confirmation. It is also distinct from a finished process that simply hasn't been collected yet; see the [existing settlement race handoff](handoff-settlement-and-integration-races.md).

**Evidence:** run `run_232b0947-3273-4995-931e-0e2d7e198b1c`, operation `op_206e2f9f-9f7e-4933-b0af-17373d794baa`. The local graph evidence directory retained `failure-op_206e2f9f-9f7e-4933-b0af-17373d794baa.json`. The run was later cancelled; its current status is not the incident state.

- [x] Force a settlement rejection on a disposable writable attempt whose process exits successfully. After `collect`, query public status from a fresh reader: show the failed attempt, no candidate, the rejection reason and an available next action (retry only when policy permits, otherwise cancel). Do not present a live worker, an accepted result or a completed review.
- [x] Collect again and verify the same result without a second failure transition or an implicit retry. Keep the successful-candidate path intact. Trace `scripts/delegate_core.py`, the collection path in `index.ts`, `store.ts` and `retry.ts`; start with `test/acpx-collect-convergence.test.ts` and `test/runtime-settle.test.ts`.

## 3. Let a writable Python worker run pytest without granting extra ownership

**Observed in the same attempt:** the worker owned only `tests/test_session_renewal.py`. The retained settlement error listed 56 `.pyc` paths, including application and virtual-environment bytecode. No candidate was retained. The diagnostic was truncated: it shows bytecode violations, not proof that every changed path was a cache.

**Start here:** `lib/runtime-staging.ts` (`stageRuntimeAgentFs`) checks writable ownership violations before exporting a candidate. Keep that check. Configure the worker/test environment to suppress cache writes or route them to attempt-private, non-exported storage. Verify this inside the launched worker, including pytest's own cache; a successful host-shell test is not evidence. Do not exempt all ignored files, `.venv`, or arbitrary files named `.pyc`, or rely on a shared host temp directory.

- [x] **Positive control:** give a writable worker one test file in a disposable Python project. Have it run pytest on a test that imports another module. Verify pytest passes, settlement succeeds, and neither the candidate nor the host workspace acquires cache files from the attempt.
- [x] **Negative control:** run the same fixture with an additional edit to an unowned source file. Settlement must reject it, identify the path, retain no candidate and leave the host file unchanged. Preserve the existing uncommitted-integration ownership guard. Start with `test/runtime-staging.test.ts` and `test/dispatch-owned-path-precondition.test.ts`.

Run targeted regressions first, then the package suite from the repository root: `node --experimental-strip-types --test extensions/pi-agent-wave/test/*.test.ts`. Record the failing-before and passing-after evidence per case. A green store unit test alone does not establish public cancellation behavior or worker cache isolation.

## Local verification

- Before the cancellation change, `cancel by run ID preserves the completed FAIL of a blocked review` failed with `operationId is required`. Afterward, `unlaunched-settlement.test.ts` verifies the by-ID call and idempotence; `runtime-watch.test.ts` exercises the tool and confirmed UI against both blocked and parallel fixtures. Tab/process commands use a local double; graph persistence is real SQLite.
- Before the settlement change, `collect records a failed attempt instead of throwing forever` returned operation status `running` instead of `failed`. Afterward, `acpx-collect-convergence.test.ts` also collects a real exit-zero writable worker whose ownership audit rejects `module.py`: a new tool reader sees the cause and `op=cancel`, and recollection leaves exactly one settlement event. `runtime-tool-lifecycle.test.ts` checks the transient `op=retry` case.
- Before cache suppression, pytest passed inside the AgentFS worker but settlement listed `.pytest_cache`, temporary pytest cache directories and module/test bytecode. Afterward the same worker retained only `test_answer.py`. With an extra edit to `module.py`, settlement still refused it, retained no candidate and left the host module unchanged (`runtime-lifecycle-python.test.ts`, `test/support/pytest-worker.py`). These checks use real pytest and AgentFS with a local ACPX double, not a paid model.
- Repository-root Node suite: 751 tests, 739 passed, 0 failed, 12 skipped. Package typecheck and `git diff --check` passed. The test environment used `TMPDIR=/tmp` and `PI_TEST_PYTEST_PYTHON` pointing to a disposable interpreter with pytest 9.2.0. No operator database repair or production installation was performed.
