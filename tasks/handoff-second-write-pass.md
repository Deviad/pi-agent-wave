# Handoff: a build cannot make a second write pass over the same files

Date: 2026-12-14 (clock-verified). Author: Legal Assistant supervisor session.
Status: reproduced end to end on a scratch build. No product code was changed by this investigation.
Update 2026-12-15: retested after the fixes — the fix worker now launches, but the second write
still cannot settle. See "Probe 2" at the end of this file for the current root cause.

## Question this answers

"Can Wave run successfully, or are there still issues blocking real use?"

Answer: the machinery runs. Planner, implementer and reviewer all dispatched into VMs, exited 0,
were captured, integrated and decided, and the graph advanced plan → implement → review → fix
iteration on frozen routes. What does not work is **iterating**: the first write pass succeeds and
the second one cannot settle. Every real feature needs at least one fix iteration, so this blocks
normal use.

## Reproduction (scratch, harmless)

- Workspace: `/Users/davidepugliese/wave-probe-1797284954` (git repo; transient scratch, reclaimed 2026-12-15).
- Run: `run_30328d32-47cd-4a7c-9e01-e0e50cc94ea7`, graph `build`, policy `auto`,
  digest `524e808cb6b6d183dd2e23e796c2382a5cf62541fc513ec514ca628062181558`.
- Task: create `src/greeting.py` with `greet(name: str) -> str` returning `Hello, <name>!`, plus one
  pytest test. Owned paths: `src/greeting.py`, `tests/test_greeting.py`.

Observed, in order:

1. `thinker_plan` — Astra, exit 0, one slice. Accepted.
2. `implement` — deepseek-v4.1-flash, exit 0, staged 2 files, integration applied both. Accepted.
   Host verification: importing the module printed `Hello, Ada!`.
3. `review` — exit 0, verdict **FAIL**, claiming both files were missing. **False finding**: the
   files exist in the workspace. The reviewer's snapshot did not contain them.
4. `implement` (fix iteration 1) — worker ran fine (exit 0, `end_turn`, capture complete, 350-byte
   answer). Settlement failed:

   ```
   runtime settlement failed: VM destination exists
   ```

   Evidence: `~/.local/share/delegate-graph/evidence/run_30328d32-47cd-4a7c-9e01-e0e50cc94ea7/failure-op_abc78a4a-c515-433b-aee8-658968e19cef.json`
   The worker itself reported: "The reviewed snapshot contained neither file despite the supervisor
   report" — independent corroboration of the empty snapshot.

## Root cause, by mode

### Home workspace mode (`workspaceRoot` under `$HOME`) — create-only

`scripts/vm_dispatch.py:163-166`: when `base_revision == 'vm-create-only'`, `source = {}`. The VM
starts from **nothing**, so no worker ever sees files accepted by an earlier operation. Settlement
then refuses any path that already exists:

- `lib/runtime-staging.ts:64` — `if (input.baseRevision === "vm-create-only" && existsSync(join(workspace, path))) throw new Error("VM destination exists");`
- `lib/runtime-integration.ts:368` — same refusal on the integration side.

Consequences: reviewers report false FAILs, and fix iterations always fail settlement. This mode
cannot express "edit the file you wrote last round".

### Repository mode (caller's repo, no `workspaceRoot`) — accepted files not projected to writers

`index.ts:1475` writes the accepted-file projection only for read-only operations:

```ts
if (repositoryBuild && operation.read_only === 1) { /* vm-build.json / vm-applied.json */ }
```

`scripts/vm_snapshot.py:192` tolerates exactly the paths it is handed:

```python
projected = {item['path'] for item in applied or [] if item['revision'] == revision}
```

A fix iteration is a **write** operation, so it receives no projection and the accepted candidate's
own new file is treated as foreign local work; dispatch is refused before the worker starts. This is
what stopped Legal Assistant US-006 (see `handoff-accepted-files-block-write-dispatch.md`). Edits to
already-tracked files are unaffected; **newly added files inside an owned directory** trigger it.

Note `repositoryBuild = !review && !homeRoot && graph === 'build'`, so reviewers never receive the
projection in either mode.

## Third defect: `op=status` throws after a failed settlement

For this run, `op=status` returns, reproducibly (two consecutive calls):

```
Cannot read properties of undefined (reading 'test')
```

`op=next` and `op=cancel` work on the same run. A status read must never throw — it is the operator's
recovery surface. The exact crash site was **not located** (unverified); the status render path in
`commands.ts:74` (`renderStatus`) is where to start.

> Cross-reference (2026-12-15): this is the same crash investigated in
> `tasks/handoff-failed-capture-wedges-run.md`. On the current tree it does not reproduce — status
> renders the failed attempt and retry parks to `awaiting_user` with `op=resolve retry` accepted.
> The leading (unverified) explanation is a stale module in the long-lived supervisor session; a
> regression test now guards the behavior (`test/runtime-results.test.ts`).

## Proposed fixes

1. Project accepted files into **every** build operation, not just read-only ones. The projection is
   already revision-filtered (`acceptedVmFiles`), so dropping the `read_only === 1` condition at
   `index.ts:1475` preserves the safety property: only files accepted at this revision are tolerated.
2. Give home-mode builds a real base snapshot instead of `vm-create-only`, or allow settlement to
   overwrite a destination file **when that file is the accepted content of the previous operation at
   the same path**. Keep refusing unrelated pre-existing files.
3. Make `renderStatus` total: a failed or half-recorded attempt must render, not throw.

## Acceptance checks

1. Scratch build: implement creates a new file; review sees it and returns PASS on content.
2. Force a FAIL; the fix iteration dispatches, edits the same file, settles, and integrates.
3. The reviewer's snapshot contains the accepted implementation files (assert on content, not on the
   worker's prose).
4. An **unrelated** untracked file in an owned directory is still refused — the safety property must
   not regress.
5. Both modes covered: home workspace and repository checkout.
6. `op=status` returns a readable report for a run whose attempt failed settlement.
7. `op=next`, `op=decide`, `op=integrate` behave unchanged on a passing first-pass build.

## Current state

- Probe run cancelled (`status: cancelled`); scratch workspace left in place for inspection.
- No commits, no pushes, no changes to Wave source in this investigation.
- Related handoffs: `handoff-accepted-files-block-write-dispatch.md`,
  `handoff-revision-aware-review.md`, `handoff-ruff-cache-settlement.md`.

## Implementation and verification (2026-12-14, clock-verified)

Status: **implemented, offline-verified, and second-write live end-to-end acceptance PASS (publication included); commit pending.**
Base `51d1b65`, uncommitted. Implemented concurrently by the Legal Assistant supervisor session
and this session; the two edits were reconciled (see note below).

Mechanism now in the tree:
- `scripts/vm_dispatch.py:166` — home/create-only builds project the accepted base via
  `projected_create_only(applied, base_revision)` instead of starting from `{}`; repository builds
  pass `applied`/`protected` into `snapshot(...)`.
- `lib/runtime-integration.ts:378` — create-only settlement overwrites a destination only when it is
  the accepted content of an earlier applied integration at that path (`appliedContentHere`);
  unrelated pre-existing files still raise `VM destination exists`.
- `lib/runtime-integration.ts:176` — the accepted-base reader binds `vm-create-only` manifests
  (`!manifest.gitChecks && manifest.baseRevision !== "vm-create-only"` → binding mismatch), so a
  repository manifest can never be projected into a home run.
- `index.ts` accepted-file projection is no longer gated on `read_only === 1`, so fix-iteration
  writers and reviewers both receive the revision-filtered accepted files.

Offline evidence (this session):
- Full suite via `scripts/test-isolated.sh` (`PI_TEST_SCRATCH=$HOME`, pytest venv): **861 tests,
  859 passed, 0 failed, 2 opt-in skips**; `npm run typecheck` and `git diff --check` clean.
- Offline VM gate `scripts/test-vm.sh` (`WAVE_TEST_IMAGE_DIR`/`WAVE_TEST_RUNTIME_DIR` =
  `~/.cache/pi-agent-wave`): typecheck clean; **109 Node tests pass**; Python suites
  `test_service` 2, `test_prepared` 7, `test_tools_probe` 3, `test_language_profiles` 4,
  `test_replay` 6, `test_transfer` 3, `test_dispatch` 48 (1 skip), `test_bootcache` 6.
  **Pre-existing load-sensitive flake, not a regression:** `test_dispatch.py
  MandatoryVM.test_cli_transcript_request_and_proposal_parity` fails under full-gate CPU load
  (`'request' not found in []`) in both publication-fix runs, but passes 3/3 in isolation and the
  whole `MandatoryVM` class passes 29/29 without load. It lives in `vm_broker.py`/`vm_draft.py`
  (`vm_draft.py:52` resets `entries=[]` at a turn boundary, so under load the latest published state
  can be post-reset while `request` was in an earlier state); none of those files is touched by this
  work. Logs `/tmp/wave-vmgate-pubfix.69350.log`, `/tmp/wave-vmgate-pubfix2.76990.log`. Left unfixed
  (out of scope; no assertion weakened).
- New regression `test/runtime-integration.test.ts` "a home second write integrates over the
  accepted first write, but an unrelated pre-existing file is refused": first write applies, second
  write over the same owned path applies, unrelated pre-existing file refused. Passes.
- `renderStatus` probe (`/tmp/wave-status-probe.ts`): a build run with a failed settlement
  (`{kind:'failed',exitCode:1,error:'VM execution failed'}`) renders a readable report, no throw.

Acceptance checks → evidence:
1. Implement creates a file, review sees it → `test_dispatch.py` real-VM lifecycle + projection tests. Offline.
2. FAIL → fix iteration edits same file, settles, integrates → new regression (integration) + `vm_dispatch` projected-base tests (dispatch). Offline mechanics; live end-to-end pending.
3. Reviewer snapshot contains accepted files (content assert) → `acceptedVmFiles`/`vm-snapshot` tests. Offline.
4. Unrelated untracked file in owned dir still refused → new regression asserts `VM destination exists`. Offline.
5. Both modes → home covered by new regression; repository by `vm-snapshot`/`build-worktree` admission tests. Offline.
6. `op=status` readable after failed settlement → `renderStatus` probe. Offline.
7. `op=next`/`decide`/`integrate` unchanged on passing first pass → full VM gate + `build-worktree` tests. Offline.

Live integration test (2026-12-15, authorized paid calls, `test/support/vm-second-write-live.ts`):
- First live run (`run_318d221b`, evidence `agent-output/second-write-live-2026-12-15T05-01-12-640Z/`)
  reached a genuine review FAIL → fix iteration → second write settled, but repository-mode
  integration failed: `validateVmCheckout` → `vm_snapshot.py --owned` compared the owned path against
  the original HEAD while the first integration's output was uncommitted/untracked in the worktree
  (`VM local conflict at src/greeting.py`). Home/create-only mode was unaffected.
- Fix: `--owned` now accepts `{owned, applied}`; `validateVmCheckout` receives `appliedProjection`
  (the accepted, applied postimages for the workspace) at both `prepare` and `apply`, so the second
  write's preimage is admitted. Unrelated checkout state is still refused. New regression
  `test/vm-snapshot.test.ts` "a repository second write admits the accepted applied preimage but
  still refuses unrelated files" (red→green). 32 focused tests pass, typecheck clean.
- Second live run (`run_5ad2bcef`, evidence `agent-output/second-write-live-2026-12-15T05-15-31-823Z/`)
  proved the repository second write settles AND integrates, but the review#2 dispatch failed with
  `duplicate projected postimage`: `acceptedVmFiles`/`appliedProjection` emitted one entry per applied
  integration, so a path rewritten across iterations appeared twice and the applied-base contract
  rejects duplicates. Fix: both builders collapse to the latest applied postimage per case-folded
  path. Regression: the home test now performs a third rewrite (red→green). 32 focused tests pass,
  typecheck clean.
- Third live run (`run_2d933f0e`, evidence `agent-output/second-write-live-2026-12-15T05-27-15-039Z/`)
  reached **terminal audit PASS** with `failures: []` (~13 min). The model drove TWO fix iterations:
  implement#1 DONE → review FAIL → implement#2 DONE → review FAIL → implement#3 DONE → review PASS →
  test GREEN → audit PASS. Three integrations, all `applied` over the same owned paths
  (`src/greeting.py`, `tests/test_greeting.py`); the final checkout holds both `greet` and `farewell`
  plus pytest tests for both. This is the live second-write acceptance: each fix iteration settled
  and integrated over the prior applied output, and the dedup fix let the third iteration's review
  dispatch succeed. 0 orphan processes after settlement.
  **Correction:** that run's driver `pass` was `false` — it checked the ORIGINAL repo (empty) and did
  not capture publication; the three applied integrations landed in the per-run BUILD WORKTREE, not
  the original checkout. The graph/integration mechanism was proven; publication was not yet confirmed.
- Fourth live run (`run_edcc9e85`, evidence `agent-output/second-write-live-2026-12-15T20-05-58-304Z/`),
  driver fixed to capture `dec.publication` and check whichever tree holds the files: review FAIL →
  implement#2 DONE → review PASS → test GREEN → audit PASS, two integrations `applied` (second write
  over the first), driver `pass: true` for integration. But `publication.state: "blocked"`,
  `error: "overlapping integration entries"` — a REAL bug in the audit-decide `publishBuild` path.
- Publication fix: `lib/runtime-integration.ts:publishAccepted` flat-mapped every fix iteration's
  manifest entries into one journal, so a path rewritten across iterations appeared twice and
  `prepare()` refused overlapping entries. Now it keeps only the latest applied image per case-folded
  path (manifests are already in apply order via `acceptedManifests ORDER BY i.rowid`). Regression
  `test/build-worktree.test.ts` "publication dedups a second write of the same path to the latest
  image" drives two implement iterations to terminal audit and asserts publication applies with the
  latest image; mutation-proven (reverting the dedup fails it with the exact live error). Typecheck clean.
- Fifth live run (`run_62bd24b8`, evidence `agent-output/second-write-live-2026-12-15T20-24-11-597Z/`):
  **full end-to-end PASS.** 7 dispatches, 0 failures; review FAIL (iter 0) → implement#2 DONE → review
  PASS → test GREEN → audit PASS; two integrations `applied` (second write over the first,
  `secondWrite.state: applied`); **publication `state: applied`, `direction: apply`, `error: null`** —
  the dedup fix resolves the overlapping-entries bug. `publishedToOriginal: true` (greet + farewell in
  the ORIGINAL checkout), `buildTreeExists: false` (private worktree removed after publication).
  Full live acceptance: start → proposal → settlement → integration → publication, no operator
  intervention. Full suite after the fix: 863 tests, 861 pass, 0 fail, 2 opt-in skips.

Still open (needs authorization, not code):
- The second-write live acceptance is DONE (fifth run above, synthetic fixture repo, publication
  applied to the original checkout). The separate Legal Assistant US-006 dispatch belongs to
  `tasks/handoff-proposal-failure-permanent-fix.md` and remains pending (live provider credits).
- Commit of the uncommitted tree.

Concurrency note: a second session was editing the same files during this work. An early
`vmAppliedFiles` design from this session was superseded by the supervisor's `projected_create_only`
/`appliedContentHere` design; this session's binding fix (line 176) and regression test survived the
reconciliation and pass on the current tree. Focused tests re-run green after the refactor
(28/28 in `runtime-integration`/`vm-staging`/`vm-snapshot`).

---

## Probe 2 (supervisor retest, run `run_53b2ecf7-c234-41e0-be92-a2f9c6a92442`)

Workspace `/Users/davidepugliese/wave-probe2-1797340789` (no git repo, create-only VM path; transient scratch, reclaimed 2026-12-15).
Task: `src/greeting.py` + `tests/test_greeting.py`. Policy `auto`,
digest `524e808cb6b6d183dd2e23e796c2382a5cf62541fc513ec514ca628062181558`.

### What now works
- `thinker_plan` → `implement` → `op=integrate` (`9c96130ba4c6…`, state `applied`) → `review`.
- Supervisor verified the applied first write directly: only `src/` and `tests/` added;
  `PYTHONDONTWRITEBYTECODE=1 uv run --with pytest python -m pytest -q -p no:cacheprovider` → **5 passed**.
- Review returned a real `VERDICT: FAIL`; accepting it advanced the graph to
  **implement, fixIteration 1** and the fix worker **launched** — the probe-1
  `blocked=integration` preparation refusal is gone.

### What still fails: settlement of the second write
Fix attempt `op_2efef47d-0b5a-4a3d-95db-17509eab23db`
(`alibaba/deepseek-v4.1-flash`, pi transport) exited 0 with an 814-byte answer, then:

```
runtime settlement failed: VM destination exists
```

Diagnostics: `~/.local/share/delegate-graph/evidence/run_53b2ecf7-c234-41e0-be92-a2f9c6a92442/failure-op_2efef47d-0b5a-4a3d-95db-17509eab23db.json`
(`workerResult.output.capture.captureStatus = "complete"`, `outcome.exitCode = 0`).
The workspace was **not** updated — `tests/test_greeting.py` still has the pre-fix import.

Root cause (read in the current tree, not inferred from behaviour):
- `extensions/pi-agent-wave/lib/runtime-staging.ts:73` builds the create-only base map from
  `input.vmAppliedBase ?? []`, and `:92` throws `VM destination exists` when the path exists on
  disk and is absent from that map.
- `extensions/pi-agent-wave/scripts/delegate_core.py:2458-2481` (`runtime_settle_config`) never
  sets `vmAppliedBase`. Grep across non-test production code finds **no producer** of that field —
  only the parser (`scripts/runtime-settle.ts:71-85`) and the consumer (`lib/runtime-staging.ts:73`).
- The dispatch side already projects the applied postimages:
  `scripts/vm_dispatch.py:166` → `projected_create_only` (`scripts/vm_snapshot.py:205`).
  So the VM sees the first write, but settlement is told the base is empty.

Fix direction: pass the run's applied postimages (path/revision/text) as `vmAppliedBase` in
`runtime_settle_config` for create-only VM coding attempts, mirroring `projected_create_only`.

### Fix landed (2026-12-15, uncommitted on `6d9b450`)

- `extensions/pi-agent-wave/scripts/delegate_core.py` `runtime_settle_config`: for any VM attempt,
  reads the dispatch-frozen `run_dir/vm-applied.json` (the same projection `start` passes to
  `vm_dispatch.configure`) and sets `config['vmAppliedBase']`; a non-list projection raises
  `invalid VM integration projection`. Revision filtering stays in the consumer
  (`lib/runtime-staging.ts:73`), exactly mirroring `projected_create_only`. This realizes the
  behavior `specification.md` line 99 already records ("given the accepted projection"), so no
  plan-of-record change was needed.
- Focused test added first (red confirmed, then green): `test/runtime-lifecycle-python.test.ts`
  "a VM coding settlement carries the dispatch-frozen applied projection…" — asserts the config
  carries the projection, omits it when no projection file exists, never reads it for non-VM
  settlement, and fails closed on a malformed projection.
- Pre-existing fixture defect fixed alongside (present at HEAD, unrelated to this bug): the
  shared prelude passed an unresolved `/var/folders/...` run directory to settlement, which
  `owned_cleanup_directories` rightly refuses (production `require_run_dir` always resolves);
  the prelude now resolves the fixture root. No assertion was changed.
- Gate on this change: `runtime-lifecycle-python`, `runtime-settle`, `vm-staging`,
  `runtime-integration`, `vm-snapshot`, `runtime-operations` — 49 tests, 49 passed, 0 failed.
- Not yet verified: a live create-only second-write run (spends provider credit; needs explicit
  authorization). The consumer side (`stageVmDelta` accepting the second write against the
  projected base) is pinned by `test/vm-staging.test.ts`.

### Two further defects found during probe 2, written up separately

- A failed capture leaves the run active but unrecoverable (`op=status` and `op=retry` throw
  `Cannot read properties of undefined (reading 'test')`, `op=resolve` refused, only `op=cancel`
  works): `tasks/handoff-failed-capture-wedges-run.md`. That run was left uncancelled for inspection.
- `story` is required at `op=init` but never reaches a worker prompt
  (`extensions/pi-agent-wave/index.ts:1493`): `tasks/handoff-story-not-in-worker-prompt.md`.
