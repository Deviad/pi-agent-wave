# Handoff: an accepted candidate that adds a file blocks the next write dispatch

Status: verified on isolated US-006 part A regression fixtures and one authorized
live write-fix run (2026-12-31, base `dc227e1`). The projection fix and
`specification.md` "Second write pass" paragraph were already in tree; this
increment adds the regression tests and evidence below. The original parked
operator run `run_c1cb8e1c-1dd2-470c-9344-500612664989` (Legal Assistant US-006
part A, fix iteration 1, `op_d788c57d-f5be-484b-a53f-7678fe08c5d5`) was
intentionally left untouched.

## Symptom

A coding candidate was integrated (`state: applied`) and accepted. The review
returned FAIL with four confirmed defects, which correctly opened fix iteration
1. That fix iteration can never launch:

```
[dispatch_precondition] VM preparation refused:
VM local conflict at frontend/src/documents/api:
preserve local work or choose disjoint ownership
```

No attempt is consumed. `op=resolve retry` re-arms it and dispatch refuses again.
The run is stuck between an accepted candidate and the fix it authorised.

## Root cause (verified in source)

`scripts/vm_snapshot.py:192-194` tolerates accepted files, but only those handed
to it:

```python
projected = {item['path'] for item in applied or [] if item['revision'] == revision}
validate_build(repo, set(build_owned) | projected, source, executables, index, ...)
```

`validate_build` then compares the owned directory listing against the pinned
revision and raises `VM local conflict` on any extra entry (`:63`).

`index.ts:1475` only supplies that projection for **read-only** operations:

```ts
if (repositoryBuild && operation.read_only === 1) {
    const files = journal.acceptedVmFiles(runId, dispatchCwd);
    if (files.length) writeFileSync(join(privateRunDir, "vm-applied.json"), ...);
}
```

A fix iteration is a **write** operation, so `vm-applied.json` is never written,
`applied` is empty, and the accepted candidate's own added file is treated as
foreign local work.

Concrete instance: the accepted candidate added
`frontend/src/documents/api/documents.ts`. The worktree holds
`documents.ts` + `matters.ts`; pinned revision `03b8110` holds only `matters.ts`.
`expected != actual` → conflict. Any accepted candidate that **adds** a file
inside an owned directory reproduces this; edits to existing files do not.

## Why the obvious workarounds are wrong

- **Committing in the build worktree** is refused by design:
  `lib/build-worktree.ts:26` pins the worktree HEAD to the frozen revision and
  raises `build worktree identity changed`. The supervisor tried this once; it
  was reverted with `git reset --mixed 03b8110`, restoring HEAD and keeping the
  12 accepted files. Do not retry it.
- **Committing in the source checkout** does not help either:
  `store.ts:1302-1309 buildWorkspace` uses the tree frozen at init and ignores
  the revision passed from the caller, so the run stays pinned to its original
  revision for its whole life.
- **Deleting the added file** to satisfy the listing destroys accepted work.

## Proposed fix

Supply the accepted-file projection on write dispatches too, not just read-only
ones: drop the `operation.read_only === 1` condition at `index.ts:1475` (keeping
the `repositoryBuild` guard). `acceptedVmFiles` already returns
`{revision, path, text}` and the projection already filters on
`item['revision'] == revision`, so the pinned-revision safety property is
unchanged: only files this run accepted, at this revision, are tolerated.

Keep the rest of `validate_build` intact — unexpected local work must still be
refused. The change widens the allowlist by exactly the accepted set, no more.

## Acceptance checks

- [x] A write fix iteration dispatches successfully after an accepted candidate
      that **added** a file inside an owned directory. Assert `dispatched: true`
      and that `vm-applied.json` exists in the private run dir with that path.
- [x] An unrelated untracked file inside an owned directory still refuses with
      `VM local conflict` — the allowlist is the accepted set, not "anything".
- [x] An accepted file recorded at a different revision is still refused.
- [x] Read-only dispatch behaviour is byte-identical to today.
- [x] The worktree identity guard still refuses a committed worktree; the fix
      must not be implemented by moving the pin.
- [x] Regression on the real case shape: US-006 part A fix iteration 1 launches
      and receives the review findings (proven on an isolated fixture with the
      exact `frontend/src/documents/api` / `documents.ts` / `matters.ts` layout
      and finding text, plus one live model write-fix run; the original parked
      production run was not resumed).

## Historical evidence (at filing)

- `scripts/vm_snapshot.py:63` — the conflict raise.
- `scripts/vm_snapshot.py:192-194` — projection filtered by revision.
- `index.ts` (then lines 1475–1481) — projection written only when `read_only === 1`.
- `lib/build-worktree.ts:26` — worktree HEAD pinned to the frozen revision.
- `store.ts:1302-1309` — `buildWorkspace` ignores the caller's revision.
- Worktree: `~/.local/share/delegate-graph/build-worktrees/run_c1cb8e1c-1dd2-470c-9344-500612664989`,
  HEAD `03b8110`, 12 accepted files uncommitted, `frontend/src/documents/api`
  holding `documents.ts` (accepted) and `matters.ts` (pinned).

## Verification evidence (2026-12-31, base `dc227e1`)

- Product code in tree: `extensions/pi-agent-wave/index.ts` (around line 1862)
  writes `vm-applied.json` for every `projectionRoot` repository build after
  `validateVmAppliedBase(files)` (branch-model runs commit acceptances to the
  run branch instead and pass `projectionRoot = null`). `specification.md`
  "Second write pass" already records this contract, so no product source edit
  was needed.
- New regression tests (uncommitted until the operator asks to commit):
  - `extensions/pi-agent-wave/test/accepted-files-write-fix.test.ts` (2 tests,
    2/2 pass; temporary Git repo and temporary `HOME`/`PI_CODING_AGENT_DIR`/
    `DELEGATE_GRAPH_DB`, offline fixture model `nosuchproviderxyz/write-fix-fixture`,
    real `op=dispatch` → `delegate.ts` → `delegate_core.py` → `vm_dispatch.py`
    preparation chain with only the final VM worker spawn replaced by
    `extensions/pi-agent-wave/test/support/no-spawn-headless-python.py`).
  - Test 1 proves: fix iteration `dispatched: true`, `fixLaunch.readOnly === false`,
    `vm-applied.json` present with `documents.ts` and `matters.ts` at the pinned
    baseline and byte-identical to the read-only review's `vm-applied.json`,
    review finding text (`formatDocument` / `formatMatter`) in dispatched task
    material, snapshot CLI exit 0 with the projection, and non-zero with
    `applied: []` (old behaviour reproduces the refusal).
  - Test 2 proves: an unrelated `foreign.ts` in the owned directory fails
    real dispatch precondition (`dispatched: false, blocked: "precondition"`,
    fail-closed `awaiting_user` park); removing it restores snapshot exit 0;
    an accepted entry at revision `0000…` fails snapshot; committing on the
    build worktree so HEAD moves off baseline fails snapshot, and resetting
    back restores it.
- Offline gates on `dc227e1` plus the two test files:
  - `extensions/pi-agent-wave/scripts/test-isolated.sh`: exit 0, 1825 Node tests,
    1818 passed, 0 failed, 7 skipped, 115 suites, scratch removed `(pass)`
    (`agent-output/accepted-files-integration/full-suite.log`). Four skips
    confirmed by name in the log (live credential probe gated by
    `PI_RUN_LIVE_PREFLIGHT`, two Python seal guest recovery cases, real Herdr
    tab resources); three further subtest skips appear only in Node's aggregate
    count in that log.
  - `cd extensions/pi-agent-wave && npm run typecheck`: clean.
  - `git diff --check`: clean.
- Authorized live write-fix proof (one paid live run; planner, initial slices and
  review FAIL settled offline, only the fix worker ran live):
  - Driver: `agent-output/accepted-files-integration/live/driver-one-call.ts`;
    summary `agent-output/accepted-files-integration/live/one-call-out/summary.json`,
    log `agent-output/accepted-files-integration/live/one-call.log`.
  - Run `run_e31ed2ff-31f5-47be-8d3b-6f843c138127` on
    `alibaba/deepseek-v4.1-flash-1214` (91.6 s): review FAIL on `lib/calc.py`
    (`a + b` instead of `a * b`) opened write fix; `fix.owned` was
    `["lib/calc.py"]` while `vm-applied.json` projected both `lib/newutil.py`
    (added by the accepted sibling) and `lib/calc.py`; snapshot CLI exit 0;
    task material carried the finding; worker finished `exited` with a coding
    candidate (retained proposal diagnostic `calls: 2, validatedReplies: 2,
    rejectedReplies: 0`); staged changes touched only `lib/calc.py` (`return a * b`);
    `op=integrate` reached `applied`, `op=decide` accepted, `postSettlementFailures: []`,
    run cancelled cleanly, no orphan `cloud-hypervisor`/`acpx-vm` processes.
- Not run in this pass: `scripts/test-vm.sh` offline VM boot gate, Bun package
  checks, `npm pack`/`npm publish` dry-runs, installation rehearsal. During this
  session the operator separately committed the call-deadline Slice 1 work and
  handoff status updates (`100aca1` … `dc227e1`); those commits were preserved.

Related, same family of "a transition that looks available but cannot succeed":
[handoff-rejection-feedback-not-delivered.md](handoff-rejection-feedback-not-delivered.md).
