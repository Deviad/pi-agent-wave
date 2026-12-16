# Handoff: rollback must not require an active run (parked-run deadlock)

Status: fixed 2026-12-16; gate green, uncommitted.
Reported by the operator: "The Wave run is deadlocked by a real guard bug
(rollback requires an active run; only retry can activate it; retry
requires the rollback)."

## Diagnosis

A parked run (`awaiting_user`, `deferred`, `blocked`) whose failed
operation's settled candidate still has an outstanding integration
(`prepared`, `applying`, `applied`, `needs_reconciliation`) cannot be
recovered:

1. `retryRuntimeAttempt` (approved recovery branch, `store.ts`) refuses:
   `runtime retry refused: the candidate's integration is <state>; roll it
   back first`. The ordinary retry branch carries the same check.
2. Rollback is `op=integrate decision=rejected` →
   `applyRuntimeIntegration(…, "rollback")`. For a Git-checked build
   placement `undoRuntimeIntegration` returns null (it only undoes
   placements without Git checks), so the ordinary route runs
   `prepareIntegration(…, historicalRollback=true)`. Its `journal.prepare`
   guard callback throws
   `runtime integration unavailable: <run.status>` whenever
   `run.status !== "active"` — for **both directions**, rollback included.
   The same callback's stale-candidate check also refuses a rollback once
   the graph position moved on.
3. The only transition that reactivates a parked run is the approved
   retry itself (`setState(…, "active")`), which requires step 2. Cycle.
   `op=resolve decision=abort` escapes only by destroying the run.

How the state arises: `decideRuntimeCandidate` rejection parks the run
with the candidate retained and never touches an integration, so a
candidate integrated before rejection deadlocks the run. A failed attempt
with a prepared partial integration whose retry budget exhausts parks the
same way. Home/operations runs escape through `undoRuntimeIntegration`
(no Git checks); build runs do not.

Second wall (production evidence, 2026-12-16): the operator's deadlocked
run is `run_fa05bdf1` (build, `awaiting_user`, `implement` op_3f4ec6ad
`candidate-rejected`), whose private build worktree holds **seven applied
Git-checked integrations**. For an applied placement the guard fix alone
is not enough: `undoRuntimeIntegration` returned null for Git-checked
placements, and the ordinary route ends in `journal.rollback`, which
refuses `integration is applied`. The journal's `undo` itself refused
Git-checked placements ("revert this integration with Git"), but no op
performs that revert and the rejected candidate must not be committed.
Fix: `undo` and `undoRuntimeIntegration` drop the Git-checks exclusion.
Undo writes files only — it never runs Git — and is safe in a private
build worktree; acceptance (`store.ts` decide) and publication
(`acceptedManifests`) both require applied rows, so an undone candidate
can neither be accepted nor published. Applied placements stack, so undo
is last-in-first-out; an earlier placement whose files a later one changed
stops in `needs_reconciliation` until the later ones are undone.

## Fix

Rollback restores the workspace and writes no candidate into it: it is the
recovery route, exactly like `undo`, whose contract already says it is
available "whatever the graph or the run has done since". In
`store.ts:prepareIntegration`'s guard callback:

- the active-run / not-cancelled-operation guard applies to **apply only**;
- the graph-position stale-candidate check applies to **apply only**;
- the candidate-identity check (`current.candidateId !== attempt.candidateId`)
  and the superseded-apply refusal stay for both directions.

Apply keeps every existing guard. The journal's own base-revision,
binding and per-file conflict checks still protect the workspace during a
rollback. `RuntimeIntegration.undo` and `store.ts:undoRuntimeIntegration`
additionally drop their Git-checks exclusion so an applied build placement
is undone through the same guarded per-file step. No schema change; no new
op; no retry-budget change.

## Acceptance criteria

1. A parked run (`awaiting_user`) whose rejected candidate has an
   **applied** Git-checked integration: approved retry still refuses with
   "roll it back first"; `applyRuntimeIntegration(…, "rollback")` now
   succeeds (through `undo`), restores the preimage, and the approved retry
   then reactivates the run. (Failing test first: before the guard fix the
   rollback throws `runtime integration unavailable: awaiting_user`;
   before the undo extension it throws `integration is applied`.)
2. The same cycle with a **prepared** (never applied) integration on a
   parked run resolves the same way.
3. Apply on a parked run is still refused with
   `runtime integration unavailable: <status>`; a cancelled operation's
   apply is still refused; the superseded-apply refusal is unchanged.
4. Rollback of a superseded attempt stays available and idempotent
   (existing retry-fence assertions unchanged).
5. Full suite, typecheck and `git diff --check` green; evidence recorded
   here.
6. The pinned home-workspace Git-checks case now proves `undo` of an
   applied Git-checked placement restores the preimage instead of throwing
   `/Git checks/`; `rollback` of an applied placement still refuses
   `integration is applied`, and the active-integration and per-file
   conflict guards are unchanged.

## Out of scope

- Rollback across a *later* integration that advanced the build tree
  (`build staging binding changed`): a separate, pre-existing constraint.
- Any change to retry classification, budgets, or the outstanding-integration
  check itself: retry correctly demands a clean workspace before replacement.
- Automatic LIFO unwinding of stacked applied placements: the operator undoes
  them one at a time, newest first; a conflicted earlier one parks in
  `needs_reconciliation`.

## Evidence (2026-12-16)

- Failing-first: the `parked-rollback` scenario of
  `test/runtime-candidate-integration.test.ts` threw
  `runtime integration unavailable: awaiting_user` before the guard fix and
  `integration is applied` before the undo extension; both now pass, as does
  `parked-prepared-rollback`.
- Focused run (`scripts/test-isolated.sh test/runtime-candidate-integration.test.ts
  test/home-workspace.test.ts test/retry.test.ts`): 49 tests, 49 passed, 0 failed.
- Full gate (`scripts/test-isolated.sh`): 873 tests, 871 passed, 0 failed,
  2 opt-in skips; log `agent-output/parked-run-rollback/full-suite.log`.
- `npm run typecheck` and `git diff --check` clean.
- The updated home-workspace pin proves `undo` of an applied Git-checked
  placement restores the preimage (`a.txt` back to `a`); `rollback` of an
  applied placement still refuses `integration is applied`.
- Not run: Bun package checks (bun not installed), pack/publish dry-runs,
  installation rehearsal, any live provider run. The operator's parked
  `run_fa05bdf1` was diagnosed read-only from the graph database; its seven
  applied integrations were not touched — recovery there is
  `op=integrate decision=rejected` newest first, then the approved retry.
