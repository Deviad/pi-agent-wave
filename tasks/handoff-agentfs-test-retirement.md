# Handoff: AgentFS test retirement (Phase 1)

Status: implemented and verified 2026-12-15 (full Node suite green). Scope: retire the dead AgentFS-launch/export tests and the
fully-dead AgentFS registration probe, per the VM-only migration already recorded in `specification.md`
("Regression migration" and "VM-only migration" paragraphs). This is Phase 1 of the AgentFS test audit
(`agent-output/agentfs-test-audit-2026-12-15/report.md`: RETIRE 9, KEEP 143, AMBIGUOUS 21).

## Why this slice is bounded

The audit's "dead" exports are dead in **production** (no non-test caller) but are still exercised by the
21 AMBIGUOUS tests' fixtures, which launch a real `agentfs run` and export through
`test/support/agentfs-export.ts`. Therefore Phase 1 retires only the tests whose *purpose* is the retired
machinery, plus the one module that becomes fully dead. The shared lib exports and the test-only export
harness stay until Phase 2 migrates those fixtures to a snapshot/VM-delta writer.

## Phase 1 — this slice

Retire 9 dead test declarations:
- `test/agentfs-sandbox.test.ts`: remove `builds the exact no-default-allows direct argv` (dead launch
  argv builder), `records and discards every read-only overlay change without host export` (read-only
  overlay discard), `exports large owned files byte-for-byte` and `exports only audited owned files after
  successful execution` (dead `exportOwnedAgentFsChanges`). The retained ownership/credential/audit/
  failure-retention tests in this file stay (Phase 2 migrates their launch fixture).
- `test/agentfs-export-path.test.ts`: delete the file (all 4 tests exercise the dead export API).
- `test/agentfs-requirement.test.ts`: remove `uses a direct executable argv boundary` (dead
  `requireAgentFs` probe) and its now-unused import; keep `reaches registration when AgentFS is missing
  or mismatched` (the VM-only registration-independence invariant).

Delete the fully-dead module:
- `require-agentfs.ts` (`requireAgentFs`, `REQUIRED_AGENTFS_VERSION`, `AGENTFS_INSTALL_URL`): no production
  importer and no remaining test caller after the probe retires.

## Phase 2 — plan of record (in progress 2026-12-15)

Migrate the 17 AMBIGUOUS tests off the retired `agentfs run` launch fixtures to a **synthetic AgentFS
schema-0.4 delta writer**, preserving every retained assertion (ownership, credential isolation,
staging, settlement, failure retention). Then remove the dead launch/export symbols. Design from
`agent-output/agentfs-phase2-investigation-2026-12-15/report.md` (300-line per-test mapping), verified
independently by the supervisor.

### Design facts (verified)

- Production settlement/staging (`lib/runtime-staging.ts:146,161`, `lib/runtime-settle.ts:136`,
  `lib/agentfs-sandbox.ts:282 auditAgentFsChanges`, `:109 agentFsChanges`, `:120 agentFsChangeInventory`)
  read an **AgentFS-schema delta** (`delta.db`). This is the VM "authenticated stopped tree" shape and
  is LIVE — not retired. The retired machinery is the **launch** (`agentfs run` via
  `buildAgentFsInvocation`) and the owned-path **export** (`exportOwnedAgentFsChanges`,
  `agentFsExportTarget`, `AgentFsExportPathError`, `expectedAgentFsDb`, `support/agentfs-export.ts`).
- `compareInventory` (`lib/agentfs-sandbox.ts:169`) shells to `agentfs fs cat` **only** for the
  unchanged-file comparison path (`baseDir` set + `fs_dentry.base_ino` not null + host file exists).
  New files (`base_ino` null) need no cat. So `agentfs fs cat` remains a **read tool** (the `agentfs`
  v0.6.4 binary stays available); only the **launch** dependency is retired. Fully removing the agentfs
  read (replacing `fs cat` with a direct `fs_data` read) is a separate production change, out of scope.
- A synthetic delta is feasible without `agentfs run`. Working model:
  `test/owned-path-normalization.test.ts:57-82` (node:sqlite writer). Required schema: `fs_config`
  (`schema_version='0.4'`, `chunk_size=4096`), `fs_dentry` (id, name, parent_ino, ino, type, mode,
  base_ino, generation, overlay), `fs_inode` (ino, size, blocks, atime/mtime/ctime/btime, kind, nlink,
  uid, gid, rdev, generation, opaque, origin), `fs_data` (ino, chunk_index, data), `fs_origin`
  (ino→base_ino), `fs_whiteout`, `fs_symlink`. **New directories need an explicit parent-dir dentry**
  or `inventoryRows` raises `missing parent directory: <name>` (`lib/agentfs-sandbox.ts:152`).
  `auditAgentFsChanges(delta, workspace, owned, {closedSnapshot:true})` then classifies owned/new vs
  unowned exactly as a real run did.

### Sub-slices (split for review surface; each gated)

- **2a — spec decision + codex-trust/cleanup.** Record in `specification.md`: the config-self-write
  *tolerance* is retained as the LIVE `verify_provider_links` provider-link audit
  (`scripts/delegate_core.py:1993,2076`); `codex-trust-selfwrite.test.ts:52` (Codex trust entries) and
  `:85` (Claude settings self-write) KEEP and migrate their fixture to a synthetic config self-write;
  `:57` (AgentFS-mount-specific) and `acpx-cleanup.test.ts:134` (AgentFS mount release) RETIRE — their
  subject is the retired mount, not a live invariant.
- **2b — shared delta fixture + agentfs-sandbox.** Add `test/support/agentfs-delta-fixture.ts` (the
  synthetic writer). Migrate the 10 retained `agentfs-sandbox.test.ts` tests (:39, :67, :86, :112,
  :170, :177, :206, :220, :246, :269) off `runScript`/`buildAgentFsInvocation`+spawnSync, preserving
  assertions; the :177 export half retires with the dead export API.
- **2c — staging/settlement/dispatch/home/operations.** Migrate `dispatch-precondition.test.ts:264`,
  `runtime-staging.test.ts:38,81,105`, `runtime-operations.test.ts:99,189`,
  `home-workspace-mode.test.ts:243` to the fixture; keep `agentfs fs cat` where content export is
  asserted.
- **2d — dead-symbol removal.** After 2b/2c, remove from `lib/agentfs-sandbox.ts`:
  `buildAgentFsInvocation` (+`AgentFsSandboxSpec`, `AgentFsInvocation`), `expectedAgentFsDb`,
  `exportOwnedAgentFsChanges`, `agentFsExportTarget`, `AgentFsExportPathError`, `exportBase`; delete
  `test/support/agentfs-export.ts`; update `package-artifact.test.ts` packed-entry list.

### Acceptance checks (Phase 2)

- [x] 2a: spec records the config-self-write KEEP/RETIRE decision; codex-trust :52/:85 retained and
      fixture-migrated; :57 and acpx-cleanup:134 retired with the mount subject.
- [x] 2b: shared synthetic delta builder `test/support/agentfs-delta.ts` added with a committed self-proof
      (`test/agentfs-delta-fixture.test.ts`, probe §5.2 as a test); 9 `agentfs-sandbox.test.ts` tests migrated
      off `agentfs run` (dead-export halves re-expressed on `audit.errors`/`agentFsAuditErrorMessage`/`violations`),
      `:86` credential-symlink confinement RETIRED (user-authorized; VM no-host-mount invariant); WAL test `:254`
      byte-identical. 10 sandbox tests, no launch; assertions preserved in intent.
- [x] 2c: the 8 staging/settlement/dispatch/home/operations launch fixtures migrated to the builder
      (runtime-staging counted-CLI/owned/read-only/new-dirs/empty-dir/dead-TMPDIR + static grep gate;
      runtime-operations DONE/BLOCKED settlement + host-checkpoint bypass; dispatch-owned-path-precondition
      parity; home-workspace staging ownership + settle→integrate→cancel→undo, incl. the audit-missed 18th
      fixture). 0 retired, 0 assertions weakened; 32/32 gate.
- [x] 2d: dead launch/export symbols removed from `lib/agentfs-sandbox.ts` (`buildAgentFsInvocation`,
      `AgentFsSandboxSpec`, `AgentFsInvocation`, `requiredAbsolute`, `expectedAgentFsDb`,
      `exportOwnedAgentFsChanges`, `agentFsExportTarget`, `AgentFsExportPathError`, `exportBase`,
      `assertAgentFsCleaned`); `test/support/agentfs-export.ts` deleted; unused fs imports pruned. No retained
      test references them (grep NONE). No packed-entry change needed (`agentfs-export.ts` was test-only,
      never in the package `files` list; `lib/agentfs-sandbox.ts` stays packed).
- [x] Focused offline gate green per sub-slice + full Node suite + `npm run typecheck` +
      `git diff --check`; exact counts reported from the run made. No live-machinery guard weakened.

### Phase 2a verification (2026-12-15, this tree, HEAD `51d1b65`)

Changes: `specification.md` records the config-self-write KEEP/RETIRE decision (tolerance retained as
the live `verify_provider_links` provider-link audit; mount-subject tests retire). `codex-trust-selfwrite.test.ts`
migrated from a real `agentfs run` launch (`prepare_acpx_attempt` + `buildAgentFsInvocation` + `spawnSync`
+ `agentfs fs cat`) to a synthetic config self-write: a temp attempt directory with pristine
`config.toml`/`settings.json`/`.claude.json` copies, the worker's self-write applied directly, then
`verify_provider_links` audited against the pristine copies. The Codex-trust (`:52`) and Claude-settings
(`:85`) self-write tests are retained with their assertions intact; the AgentFS-mount-specific test (`:57`)
and `acpx-cleanup.test.ts:134` (mount release) are retired with the mount subject. The cleanup driver's
`mount_leak_case` and the four `agentfs-*` inventory resources were removed from
`test/support/acpx-cleanup-driver.py`; the retained inventory cases (process, tab, run-directory,
services, command) are unchanged.

- Focused gate (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/codex-trust-selfwrite.test.ts
  test/acpx-cleanup.test.ts`): **43 tests, 42 pass, 1 fail, 0 skip**. The one failure is the pre-existing
  isolated-home host condition `cleanup is idempotent for an owned empty run`
  (`test/acpx-cleanup.test.ts:225`): `herdr integration install pi` needs a real Pi extensions directory
  (`pi extension directory not found at …/.pi/agent/extensions. install pi first`), absent in the isolated
  home. Confirmed identical at HEAD `51d1b65` before this slice; not a code defect. The retired
  mount-release and `agentfs-*` inventory cases are confirmed absent (0 matches).
- `npm run typecheck` clean; `git diff --check` clean.
- No live-machinery guard weakened: `verify_provider_links` and the cleanup absence audit are unchanged;
  only the retired AgentFS-mount launch/release subjects were removed.
- Remaining: none for Phase 2 (2a–2d done). The `agentfs` CLI remains a retained staging/fixture read
  dependency (`fs cat`) until a later final-removal stage; the VM stopped-delta (`stageVmDelta`) is a
  separate contract and was not touched.

### Phase 2b verification (2026-12-15, this tree, HEAD `51d1b65`)

Changes: added `test/support/agentfs-delta.ts` (synthetic AgentFS schema-0.4 delta writer; full 13-column
`fs_inode`, `fs_dentry(id,name,parent_ino,ino)`, `fs_data`, `fs_origin`, `fs_whiteout`, `fs_config`
4096/0.4; self-contained, no `-wal`; parent dir dentries auto-emitted; `base:"existing"` ⇒ host comparison)
and its committed self-proof `test/agentfs-delta-fixture.test.ts` (the report §5.2 probe: closed-snapshot
audit, real-CLI audit + `fs cat`, staging unowned-refusal/owned-stage, empty dirs + whiteouts).
`test/agentfs-sandbox.test.ts` migrated by a worker delegate (run `del_mxofr05s_cnxy`, reviewed against the
report's proof-loss register): `runScript`/`buildAgentFsInvocation`+`spawnSync` replaced by a `delta()`
helper calling the builder; imports of `buildAgentFsInvocation`/`expectedAgentFsDb`/`exportOwnedAgentFsChanges`/
`runExport` dropped; 9 tests migrated with every retained audit assertion preserved and dead-export
throws/receipts re-expressed directly on `audit.errors`/`agentFsAuditErrorMessage`/`violations`; the `:86`
credential-symlink confinement test RETIRED (user-authorized; no synthetic equivalent fabricated); the
python-only WAL test (`:254`) byte-identical. Post-edit: 10 tests (was 11). The only `spawnSync` calls left
are `git init/add`, `command -v agentfs`, the `agentfs --version` ENOENT precondition, and the python3 WAL
driver — no `agentfs run` launch. Residual grep matches for the dead symbols are retirement comments only.

- Focused gate (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/agentfs-sandbox.test.ts
  test/agentfs-delta-fixture.test.ts`), re-run by the supervisor: **12 tests, 12 pass, 0 fail, 0 skip**
  (10 sandbox + 2 builder self-proof), real `agentfs` on PATH. `npm run typecheck` clean; `git diff --check` clean.
- Proof-loss register (worker report `agent-output/agentfs-phase2b-sandbox-2026-12-15/report.md`, reviewed):
  credential-symlink confinement retired; CoW host-unchanged line kept only as "audit never writes the host"
  (confinement proof retires with the launch path); git-index launch behavior retired (the `GIT_OPTIONAL_LOCKS:"0"`
  env contract is now asserted directly on `workerEnvironment`, unignored index change = violation,
  `DEFAULT_IGNORED_PATHS` discards it); dead-export application facts dropped, audit-side facts re-expressed.
  No retained audit assertion weakened.
- Builder API note: `auditAgentFsChanges` takes ABSOLUTE owned/ignored paths; `stageRuntimeAgentFs` takes
  relative ownedPaths and resolves ignoredPaths via `resolve(workspace, path)`.

### Phase 2c + 2d verification (2026-12-15, this tree, HEAD `51d1b65`)

2c (worker delegate `del_mxofxgfm_jfvd`, reviewed): the 8 launch fixtures in `runtime-staging.test.ts`,
`runtime-operations.test.ts`, `dispatch-owned-path-precondition.test.ts`, `home-workspace.test.ts` migrated
to `buildAgentFsDelta`; `mountedWorker`/`buildAgentFsInvocation`+`spawnSync`/python3 sqlite-backup helpers
removed. The counted-CLI shim, the static `tmpdir()` grep gate, the host-checkpoint bypass refusal
(`/exists on the host but was not written through the sandbox overlay/`, now a dirs-only delta with no
checkpoint edit), the `:151` VM launcher test, and all settlement/integration/ledger/whole-base/excludedRoots/
undo assertions kept. 0 tests retired, 0 assertions weakened. Supervisor re-run of the 4 files +
`agentfs-delta-fixture.test.ts`: **32 tests, 32 pass, 0 fail, 0 skip**; no live launch refs remain (grep).

2d (supervisor): removed the dead launch/export cluster from `lib/agentfs-sandbox.ts`
(`buildAgentFsInvocation`, `AgentFsSandboxSpec`, `AgentFsInvocation`, `requiredAbsolute`, `expectedAgentFsDb`,
`exportOwnedAgentFsChanges`, `agentFsExportTarget`, `AgentFsExportPathError`, `exportBase`,
`assertAgentFsCleaned`), deleted `test/support/agentfs-export.ts`, pruned the now-unused fs imports
(`chmodSync`, `existsSync`, `mkdirSync`, `realpathSync`, `rmSync`, `writeFileSync`); updated the
`AgentFsAuditError` comment ("fails staging", not "fails the export"). Retained: `agentFsChanges`,
`agentFsChangeInventory`, `auditAgentFsChanges`, `ownedRelativePaths`, `realpathExistingPrefix`,
`platformMetadata`, `DEFAULT_IGNORED_PATHS`, `agentFsAuditErrorMessage` and their types. Grep for every
removed symbol across `*.ts/*.mjs/*.py` (excl. pycache): NONE. `lib/agentfs-sandbox.ts` stays packed;
`agentfs-export.ts` was test-only so the packed-entry list is unchanged.

- Broad focused gate (10 consumer files incl. `owned-path-normalization`, `runtime-integration`,
  `build-worktree`, `vm-staging`): **68 tests, 68 pass, 0 fail, 0 skip**.
- Full Node suite (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh`, real home read-only under the removal
  tripwire): **850 tests, 99 suites, 848 pass, 0 fail, 2 skipped, 0 cancelled, 0 todo**. The 2 skips are
  opt-in. The earlier isolated-home run's host-condition failures (no `~/.pi/agent`, no Herdr) do not
  surface with the real home present. `npm run typecheck` clean; `git diff --check` clean.
- Not run: Bun package checks (`bun` absent), pack/publish dry-runs, installation rehearsal, live VM matrix
  / provider runs (none needed for this test-only + dead-symbol slice; no live authorization consumed).
- Proof-loss register (worker reports `agent-output/agentfs-phase2c-2026-12-15/report.md`): host-unchanged
  witnesses now prove staging/audit never writes the host, not mount confinement (that proof stays with the
  VM gate); the bypass test generalizes from overlay-bypass to absent-from-audited-delta. No fabricated
  confinement proof; no retained assertion weakened.

## Phase 3 — historical AgentFS mount-cleanup sunset (2026-12-15, this tree, HEAD `51d1b65`)

Operator-authorized (questionnaire 2026-12-15) after the read-only scoping report
`agent-output/agentfs-sunset-scope-2026-12-15/report.md` (delegate `del_mxof6p5n_l1re`). Plan of record
updated FIRST: `specification.md` §5.7 + the VM-only-migration paragraph, and `AGENTS.md` VM-only cutover
invariant, record the sunset and that VM cleanup absence rests on `attemptDirectoryAbsent`.

Removed in one coupled slice:
- `scripts/delegate_core.py`: `agentfs_mount_points` and `release_agentfs_session` (both functions) and
  their two call sites (`abort_acpx_attempt`, `settle_runtime_attempt`); the four `agentFs*` absence fields
  (`agentFsMountAbsent`, `agentFsServerAbsent`, `agentFsDatabaseAbsent`, `agentFsHomeAbsent`) from
  `cleanup_absence_inventory` and its `required` list; the now-unused `agentfs_home`/`agentfs_db`/
  `agentfs_servers` locals, the `mount_output` parameter and the `run(["mount"])` call in
  `verify_cleanup_absence`.
- `index.ts` `boundSettlement`: the four `agentFs*` literals from the duplicated absence list (the mirror
  consumed by collection recovery and `scheduleReplacements` — removed together with the Python fields).
- Callers/tests synchronized: `test/support/acpx-cleanup-driver.py` and `test/support/runtime-result-probe.py`
  drop the `mounts` argument/computation; `test/host-service-launcher.test.ts` inline call drops the trailing
  `mount_output`; `test/auto-collect-e2e.test.ts` cleanup fixtures drop the four fields; the stale
  `"mount-leak"` driver-mode union member is removed from `test/acpx-cleanup.test.ts`; the VM test
  `test_vm_never_inspects_host_mounts_or_downgrades_settlement` is rewritten as
  `test_vm_settlement_refuses_missing_request_without_host_operations` (the mount-release early-return is
  gone; the no-host-operation + missing-VM-request refusal is preserved).

Kept: `attemptDirectoryAbsent` (subsumes the in-attempt broker-home and vm.db journal for VM), the rest of
the absence audit, historical read sites (`acpx-agentfs` is read-only; the sole producer sets `acpx-vm`),
store columns and retained evidence — historical settlement/cleanup records stay readable.

- Residual grep for `release_agentfs_session|agentfs_mount_points|agentFs*Absent|mount-leak|mount_leak`
  across `*.py/*.ts` (excl. pycache): NONE. Python `ast.parse` of the four edited Python files: OK.
- Python VM `test_dispatch.py -k MandatoryVM`: **29 tests, OK**.
- Node affected (`acpx-cleanup`, `auto-collect-e2e`, `host-service-launcher`): **59 tests, 58 pass, 1 fail** —
  the one failure is the pre-existing isolated-home host condition `cleanup is idempotent for an owned empty
  run` (`herdr integration install pi` needs a real Pi extensions directory), identical to Phase 2a.
- Full Node suite (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh`): **850 tests, 848 pass, 0 fail,
  2 opt-in skips**. `npm run typecheck` clean; `git diff --check` clean.
- Pre-existing, NOT caused by this slice: full Python `unittest discover -s test/support/vm` reports 1 import
  error — `test_online.py` imports `node_runtime` from `transfer.py`, but `transfer.py` was modified by prior
  working-tree work (not this sunset) and no longer exports `node_runtime`. `test_online` is an opt-in online
  module (`WAVE_TEST_ONLINE_IMAGES`); the import fails at module load before the skip. Disclosed, not fixed
  here (unrelated pre-existing working-tree inconsistency).
- Not run: Bun checks (`bun` absent), pack/publish dry-runs, installation rehearsal, live providers.

## Acceptance checks

- [x] The 9 dead test declarations are gone; `test/agentfs-export-path.test.ts` and `require-agentfs.ts`
      are deleted; `agentfs-requirement.test.ts` keeps its registration-independence test.
- [x] No retained test references a removed symbol; `lib/agentfs-sandbox.ts` is unchanged in Phase 1.
- [x] Focused offline gate green: the affected Node test files plus `npm run typecheck` and
      `git diff --check`. Report exact counts from the run made.
- [x] Phase 2 deferral recorded; no live-machinery guard deleted.

## Verification (2026-12-15, this tree, HEAD `51d1b65`)

Changes: deleted `require-agentfs.ts` and `test/agentfs-export-path.test.ts`; removed 4 tests from
`test/agentfs-sandbox.test.ts` (15→11) and 1 from `test/agentfs-requirement.test.ts` (2→1) plus its
unused `requireAgentFs` import; dropped `require-agentfs.ts` from the required packed-entry list in
`test/package-artifact.test.ts:35`; added the Phase 1/Phase 2 cross-reference to `specification.md`.
`lib/agentfs-sandbox.ts` and `test/support/agentfs-export.ts` are unchanged (Phase 2).

- Focused gate (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/agentfs-sandbox.test.ts
  test/agentfs-requirement.test.ts test/package-artifact.test.ts test/package-manifest.test.ts
  test/package-portability.test.ts test/package-docs.test.ts`): **34 tests, 34 pass, 0 fail, 0 skip**,
  with real `agentfs v0.6.4`.
- Full Node suite (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh`, real home read-only):
  **854 tests, 852 pass, 0 fail, 2 skipped**. The 2 skips are opt-ins: the live credential probe
  (`PI_RUN_LIVE_PREFLIGHT=1`) and `retains and cleans two concurrent real Herdr tab resources`.
- `npm run typecheck` clean; `git diff --check` clean.
- No retained test references a removed symbol; the only post-deletion reference was the packed-entry
  list in `package-artifact.test.ts`, updated in this slice.

Not run: Bun package checks, pack/publish dry-runs, installation rehearsal, live VM matrix (separately
authorized earlier; unaffected by this test-only slice). No commit/push performed.
