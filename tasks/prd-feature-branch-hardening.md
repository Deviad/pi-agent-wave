# PRD: Harden feature-branch workspaces

## Introduction

**Status: proposed fixes, not implementation evidence.** The adversarial review rejected the uncommitted branch implementation based on `b61d5ac`. The original work order, [feature-branch workspaces](handoff-feature-branch-workspaces.md), describes the intent; its checked boxes are not proof. For example, the parallel test stops after committing both slices, while the successful publication test uses only one slice. Together they missed a failure that stops a normal two-slice run from publishing.

Use `tasks/prd-*.md` for new work, by operator decision. This PRD supersedes conflicting completion claims, not the project’s technical and product records. Before implementing a story, update the relevant contract in `specification.md` and, for product changes, `product.md`. Update the work-order naming guidance in `AGENTS.md` with the documentation story. Do not rename historical files or break their links.

## Goals

- Cover all 16 review findings (H1–H5, M1–M9, L1–L2); split M7 into enforced revision checks and explicitly deferred orphan discovery/disposal.
- Publish exactly the audited changes to the original checked-out branch, or stop without losing local work. Never put an ignored personal secret in the baseline, even temporarily.
- Recover from interrupted Git and SQLite operations without inventing an acceptance, repeating a commit or discarding evidence.
- Keep `projection` the default. Passing these offline tests does not authorize live checks or a rollout.

## Implementation handoff

Paths below are relative to `extensions/pi-agent-wave/` unless prefixed with `root:`. Start from the **working tree containing the branch implementation**, not bare `b61d5ac`. Check for `freezeBranchTree`, `publishBranchTree` and `test/run-branch-publish.test.ts` before starting. If absent, stop and request the correct source. Do not commit or stash to make it available. Preserve existing edits; take restore copies of dirty files before editing.

**Vocabulary:** S = source commit at init; R = full source branch ref, e.g. `refs/heads/main`; B = baseline commit capturing the working tree, parent S; T = exact run tip examined by the final gates. A candidate is a proposed delta. `integrate` places it and creates its private commit; `decide accepted` authorizes it. A commit alone is not approval. A park means a visible, retryable refusal, not a failed provider attempt. Graph completion and checkout publication are separate outcomes.

**Work in order, one story at a time.** Start with the named regression in a real temporary Git repository and temporary SQLite store. Capture the failing assertion before changing product code, then the passing result. Use `test/run-branch-publish.test.ts` for the full store flow, `test/run-branch-parallel.test.ts` for parallel operations, `test/run-branch-store.test.ts` for migration and prune, `test/run-branch.test.ts` for helper tests. Do not substitute a helper-only check for a store or command criterion. Reuse the fixture helpers rather than copying production logic into expected values.

For each story run the affected files through `scripts/test-isolated.sh` from the package directory, e.g. `scripts/test-isolated.sh test/run-branch-publish.test.ts`. Record source revision and dirty state, fixture, command, exit, counts, skips and before/after evidence under `root:agent-output/feature-branch-hardening/`. No credentials or real file contents. Tick only verified criteria. If blocked, leave them open and record the blocker and attempt count. After three attempts on a story, stop and split it. Do not ship intermediate stories independently.

## User Stories

### US-001: Keep tracked files in the baseline (H2)

**Description:** As an operator, I want Git-tracked files preserved even when an ignore rule matches them, so publishing cannot silently delete them.

**Start:** `lib/build-worktree.ts`, `freezeBranchTree`. The private index starts empty. Seed it from pinned S (`git read-tree` against the private index) before staging working changes. Do not write the real index. Coordinate with US-002 before enabling this path.

**Acceptance Criteria:**
- [x] Force-track `gen/keep.txt` under an ignored directory. Test unchanged and edited bytes in B, VM source and published checkout. A genuinely deleted tracked file remains deleted in B. An ignored untracked sibling stays out.
- [x] Refuse sparse checkouts and ambiguous missing tracked entries marked skip-worktree before creating a baseline; name the unsupported condition. Test a cone excluding `docs/a.md`. No run ref, registered worktree or source change remains.
- [x] Compare source HEAD, index bytes and working files before/after init, including staged and unstaged changes. Focused tests, typecheck and `git diff --check` pass.

### US-002: Apply personal excludes without enabling personal programs (H3)

**Description:** As an operator, I want my personal ignore rules respected without letting snapshot creation run my Git filters or hooks.

**Start:** `lib/build-worktree.ts`, sanitized Git environment and every init operation before `openBuildTree`. Resolve only the operator’s effective personal excludes path as data before sanitizing. Account for explicit `core.excludesFile`, home expansion and the default XDG/home ignore location when unset. Pass the resolved path as a single Git config argument under the restricted environment. Keep repository ignore rules and `.git/info/exclude`. Never import the full global config into staging or checkout.

**Acceptance Criteria:**
- [x] In a temporary HOME **outside** the repo, use a synthetic `.env.local` ignored only by personal rules. Verify ordinary Git ignores it under that same HOME. Test explicit and default paths separately; prove the file absent from B, worker input and published history. A nonignored neighbor is present. No secret bytes in diagnostics.
- [x] Distinguish unset optional rules from a failed lookup or unreadable configured file. Fail closed on errors. Never stage first and remove a secret in a later commit.
- [x] Before any command that could invoke a filter, check effective filter attributes for tracked and proposed new paths, including dirty attribute changes and attributes present in the pinned tree. Refuse active filters (including LFS) with path and reason. A harmless sentinel filter/hook must not run; no raw replacement blob, ref or worktree survives. Do not execute real filter programs in tests.
- [x] Re-run US-001 with a tracked file matching the personal ignore rule. Focused tests, typecheck and `git diff --check` pass.

### US-003: Pin publication to the source branch (H5)

**Description:** As an operator, I want a run started on `main` to stop if I switch to `release`, so Wave cannot change the wrong branch.

**Start:** `BuildTree`, `freezeBranchTree`, `GraphStore.initRun`, `buildPublication`, `publishBuild`, `publishBranchTree`. Freeze R and S in the hashed branch definition; distinguish R from the private run branch. Do not assume the branch is literally named main. Reject detached source init. Never infer a missing historical R from the current checkout.

**Acceptance Criteria:**
- [x] Start on main, switch to release at the same commit and separately at an older commit. Automatic publication and explicit audit `integrate` both park, naming expected and actual refs. Detached HEAD also parks. Verify both refs, checkout and index untouched. Switch back to unchanged main and retry successfully.
- [x] Starting on a non-main named branch targets that branch only. Refuse a moved source tip even if a fast-forward would be possible, except for proven already-published state (US-012). Historical branch definitions without sufficient identity remain readable but cannot publish by guessing. Projection behavior is unchanged.
- [x] Revalidate R, S and T under publication serialization immediately before mutation. Inject a branch switch after initial validation; a stale check must not authorize a merge into the new HEAD. Use an expected-old-value ref guard and checkout identity protection, not an unguarded merge after a preflight.
- [x] Focused tests, typecheck and `git diff --check` pass.

### US-004: Validate the complete acceptance history (H1)

**Description:** As a supervisor, I want all accepted slices to publish together and no hidden commit to ride along.

**Start:** `lib/build-worktree.ts:173` and `store.ts` caller. Replace the double-NUL split of formatted Git log output. Enumerate every commit with `git rev-list --reverse B..T` using actual pinned object IDs. Check each parent against the previous commit starting at B; reject merges, divergent history and read failures. Read each commit’s own trailer block. Never count matching text in a body as authorization.

**Acceptance Criteria:**
- [x] Drive two disjoint implementations from the same base through integration in both orders, decisions, review PASS, test GREEN, audit PASS and real publication. Assert both files on R, R equals T, and retry creates no extra commit. Also test a later fix to the same file after a failed gate.
- [x] Require a one-to-one match between the commits and effective accepted, applied, change-bearing candidates for this run. Match run, candidate and attempt trailers plus recorded commit identity (US-008); reject missing, duplicate, foreign, rejected, rolled-back or malformed entries. Never use a set comparison that loses duplicates.
- [x] Insert a trailer-less commit **below** a valid acceptance, then test extra tip, duplicate candidate, absent expected commit and merge. Every case parks before source mutation. Test zero and one change-bearing candidate explicitly; no-change is not authority for an unexplained commit.
- [x] Focused tests, typecheck and `git diff --check` pass.

### US-005: Reconcile adopted edits without losing later edits (H4)

**Description:** As an operator, I want a worker to build on my uncommitted file without being told my original edit is a conflict.

**Start:** `publishBranchTree` dirty-path loop and index preparation. Compare local state to B, not only T. The working file at init may differ from the staged copy. Capture enough per-path index state at init to distinguish a later staged edit from the adopted state. Preserve separately staged content or park if it cannot be reconciled safely. Do not treat ancestry alone as evidence about local bytes.

**Acceptance Criteria:**
- [x] S has `code=base`, operator writes `draft`, B contains `draft`, worker writes `draft+fix`. Without further edits, publication succeeds, HEAD/index/file agree with T and there are no leftover staged reversions. Repeat with staged-only edits, adopted untracked files and deletions.
- [x] After init change the same file to `new draft`, change only the index, or create a conflicting untracked path. Park without overwriting any version. Test staged and unstaged versions that differ. Preserve unrelated later edits and unrelated untracked files. Compare existence, bytes and modes, not just pathnames.
- [x] Preflight all paths before changing any. Inject a late conflict and a Git failure after preparation; restore only Wave’s own changes or retain a precise recoverable journal if restoration is unsafe. Retry after resolution publishes once. Never hard-reset, clean, stash or force the operator checkout.
- [x] Focused tests, typecheck and `git diff --check` pass.

### US-006: Restore settlement immutability on existing databases (M1)

**Description:** As an auditor, I want the stored observation frozen with the settlement, including on installations that already migrated to v20.

**Start:** `store.ts`, `migrateToV20`, `runtime_attempts_settlement_immutable`, `CURRENT_SCHEMA_VERSION`. Add a forward migration after v20, not just a change to the already-run migration. Recheck version inside the transaction. Update the schema record in `root:specification.md`.

**Acceptance Criteria:**
- [x] Seed a genuine pre-column v19 shape and the defective v20 trigger on settled rows. Changing just the schema number on a current database is not a v19 fixture. Run earlier migration tests, reopen twice, compare every preexisting column byte-for-byte and check foreign keys.
- [x] Once `OLD.outcome_json IS NOT NULL`, independently attempt updates of `outcome_json`, `candidate_json`, `candidate_id`, `observation_json`, `finished_at` and `examined_revision`. Each must abort as immutable. Initial settlement, collection metadata and the existing operation-brief flow still work.
- [x] Focused tests, typecheck and `git diff --check` pass.

### US-007: Commit exactly the approved manifest (M6, M9)

**Description:** As a reviewer, I want the private commit to represent every authorized change without picking up unrelated files or invoking my signing key.

**Start:** `commitBranchAcceptance` and the `store.ts` integration caller. Pass verified manifest paths and expected postimages, not a blanket add. Use literal paths, including removals. Force inclusion only for explicit authorized ignored outputs, never for snapshot discovery. Disable signing for journal commits locally (`-c commit.gpgsign=false`); do not change Git configuration on disk.

**Acceptance Criteria:**
- [x] Integrate `ok` and ignored `dist/out.js` together and ignored output alone. Both reach T and publication with exact bytes. Check binary data, deletion and an unrelated private file that must not enter the commit. A conflicting ignored operator file at publication is protected, not overwritten.
- [x] Distinguish an empty answer-only delta from a manifest whose postimages already match the tip. For a verified nonempty no-op manifest preserve one provenance commit even if its tree is unchanged; unexpected missing or different output blocks. No blanket empty-commit fallback.
- [x] Repository-local signing enabled with a harmless sentinel signer: init and acceptance succeed unattended, sentinel untouched, setting unchanged. Focused tests, typecheck and `git diff --check` pass.

### US-008: Make private commit proof mandatory for acceptance (M4)

**Description:** As a supervisor, I want a failed Git commit to block acceptance until integration recovers, so a green graph cannot conceal missing work.

**Start:** `store.ts` around `commitBranchAcceptance` and `decideRuntimeCandidate`’s applied check. Keep a durable candidate-to-commit binding with run, attempt and integration identity. Use existing journal storage if it can represent this without changing historical bytes; otherwise specify and test an additive migration. Do not rewrite settled attempts or immutable decisions.

**Acceptance Criteria:**
- [x] Cause commit failure after journal placement with a temporary private index lock. `decide accepted` refuses despite `applied`; no decision, successor or provider retry. Remove the test lock, retry `integrate`, then accept. Exactly one matching commit exists.
- [x] Simulate interruption after commit but before recording its ID. Recover only one reachable commit matching the full identity and verified manifest delta against its parent. Duplicate or mismatched proof parks. An earlier disjoint commit need not still be the tip. Recheck proof at publication (US-004).
- [x] Serialize private index/ref mutations for concurrent integrations without serializing VM dispatch. Race two disjoint candidates and retry the same candidate twice; no mixed commit or doubled delta. Projection and answer-only paths remain unchanged. Focused tests, typecheck and `git diff --check` pass.

### US-009: Reject out-of-order rollback before mutation (M5)

**Description:** As an operator, I want an impossible rollback refused before any journal or checkout change.

**Start:** `store.ts` rollback path, `lib/runtime-integration.ts`, `undoBranchAcceptance`. Validate identity and tip before journal rollback under the same serialization as acceptance. Persist recovery intent across the Git/SQLite boundary.

**Acceptance Criteria:**
- [x] Apply A then B. Request rollback A twice. Both refuse; journal, private HEAD, index and bytes remain identical. Roll back B then A in permitted states; verify each state and idempotent retries.
- [x] Interrupt between ref movement and journal completion. On reopen finish only the identified transition or park with recovery details. Never reset unrelated work or mark a still-present change rolled back. Focused tests, typecheck and `git diff --check` pass.

### US-010: Require current gate decisions and show stale ones (M7, enforcement)

**Description:** As a supervisor, I want to know which approval is outdated and prevent publication until the final revision has passed every required gate.

**Start:** `store.ts` `staleVerdicts`, `buildPublication`, `publishBuild`; `commands.ts` status rendering; `graph-core.ts` build transitions. Use the effective decisions on the active graph path, including corrections. Do not reject a valid fix because of a superseded historical verdict. Bind each gate to the revision actually supplied to its worker, not a later HEAD lookup.

**Acceptance Criteria:**
- [x] Independently exercise missing or stale review, test and audit with otherwise valid history. Status names node, examined revision or missing value, current T and next safe action. Both automatic and retry publication refuse even if audit alone is fresh. Test the command output, not just the helper.
- [x] Drive a real failed test, accepted implementation fix and fresh review/test/audit through the store. Old verdicts remain visible as history but no longer veto the new passing chain. A raw empty Git commit is not a substitute for this test.
- [x] Never synthesize verdicts, reopen a terminal graph silently or bypass retry caps. If no permitted rerun edge exists, say that a fresh run is required. Focused tests, typecheck and `git diff --check` pass.

### US-011: Handle Git paths without widening VM permissions (M8)

**Description:** As an operator, I want an unrelated screenshot or a staged rename to stop confusing publication, and unsupported VM names diagnosed before allocation.

**Start:** `publishBranchTree`, `scripts/stopped_tree.py` (`valid`, `check_paths`), `scripts/vm_snapshot.py`. Parse `git status --porcelain -z` as NUL-delimited records, including the second path for a rename/copy. Do not split on whitespace or decode Git display quoting. Check collisions with T, including parent/child collisions, before ignoring unrelated local files.

**Acceptance Criteria:**
- [x] After init add `my notes.txt` and a Unicode screenshot unrelated to T. Both survive publication. A staged rename of supported paths adopted at init publishes as the intended delete/add. Test a rename after init that conflicts with worker output; park without mutation.
- [x] At init a path outside the existing guest grammar, including spaces or Unicode, yields a specific escaped-path diagnostic and no leaked branch/worktree. Do not omit it or relax guest validation. Test case collisions. This is an explicit unsupported-input boundary, not general Unicode VM support.
- [x] Focused tests, typecheck and `git diff --check` pass.

### US-012: Remember publication after the source advances (M2)

**Description:** As an operator, I want an already published run to stay published after my next commit, so normal retention works.

**Start:** `GraphStore.buildPublication`, `publishBuild`, `prune`. Separate historical success from authorization to move a ref. Use a durable verified publication outcome bound to R and T, or ancestry of the proven audited T on the recorded R with the same acceptance checks. Never treat an arbitrary checked-out branch as proof.

**Acceptance Criteria:**
- [x] Publish, advance R by an ordinary commit, reopen the store. Status stays applied, retry does not rewind or merge, and advancing the fixture clock past retention allows prune. Verify worktree/ref gone and story ledger retained.
- [x] Control: advance R without publication. Status is not applied; retry parks and prune preserves unpublished accepted work. A failed Git lookup is not success. Focused tests, typecheck and `git diff --check` pass.

### US-013: Isolate vanished worktrees during prune (M3)

**Description:** As an operator, I want one missing worktree not to block retention for every other run.

**Start:** `store.ts` `prune` and `buildPublication`, `removeBuildTree`. Resolve known run refs from the recorded source repository when the private directory is absent. Verify ownership and expected tip before removal. This is cleanup of a known run, not orphan discovery.

**Acceptance Criteria:**
- [x] Seed eligible published, cancelled, unpublished and unrelated runs. Remove a private directory in the fixture. Prune via the store, not the disposal helper alone. Eligible identified registrations and refs are removed; unrelated eligible runs still prune; unpublished work survives.
- [x] Missing or replaced ref, wrong trailer, moved tip or inaccessible repository: retain uncertain records and report run-specific diagnostics. Never delete another branch or suppress the remaining sweep. Repeat prune safely. Focused tests, typecheck and `git diff --check` pass.

### US-014: Diagnose branch namespace conflicts (L1)

**Description:** As an operator, I want init to explain a conflicting `feature` ref without touching it.

**Acceptance Criteria:**
- [x] Create a local branch named `feature`, then request a `feature/...` run. Name both refs and the remedy; no overwrite, automatic rename, stranded registration or run. Handle a creation-time collision even after a clean preflight.
- [x] Verify ordinary init still succeeds without the collision. Focused tests, typecheck and `git diff --check` pass.

### US-015: Restore latest-state transcript assertions (L2)

**Description:** As a maintainer, I want asynchronous listener tests to detect disappearing requests without failing on the empty initial state.

**Start:** `test/support/vm/test_dispatch.py`, `test_cli_transcript_request_and_proposal_parity`. Keep the bounded wait. Poll a nonempty state list’s latest snapshot, not `any` historical state. Assert the request is still present at the later proposal checkpoint while the fixture remains within retention bounds.

**Acceptance Criteria:**
- [x] Delayed delivery after an empty initial state passes; a controlled sequence with a request followed by a proposal snapshot missing that request fails the assertion. A never-delivered request times out. Preserve parity, redaction and leakage checks.
- [x] Run via `scripts/test-isolated.sh test/vm-snapshot.test.ts`. Record the negative control separately from the green run. Typecheck and `git diff --check` pass.

### US-016: Correct the record and prove the complete flow (M7, deferred portion and release gate)

**Description:** As a maintainer, I want the work order to distinguish what was tested from what is deferred, so the next agent does not treat a helper as a working feature.

**Acceptance Criteria:**
- [x] In `root:tasks/handoff-feature-branch-workspaces.md` untick the orphan discovery/disposal criterion near line 157 and mark it deferred by operator choice. Cross-link this PRD. Correct unsupported checked claims near lines 75–162 and evidence in §11; only restore checks with fresh evidence. Do not add an orphan command.
- [x] Synchronize `root:AGENTS.md`, both READMEs, `root:specification.md` and `root:product.md` with the decisions, historical compatibility, unsupported inputs, evidence and new PRD naming. Update retry guidance so stale gates do not suggest a futile publish retry.
- [x] End-to-end store regression: dirty tracked file plus untracked input, two disjoint acceptances, failed test, fix, fresh gates, switch away and park, switch back and publish, retry, ordinary source commit, prune. Verify exact source tree, permanent trailers, unchanged unrelated edits, cleanup and retained record. Use real Git and SQLite; label simulated worker boundaries.
- [x] All Quality Gates pass, including typecheck and `git diff --check`. Record counts and skips; report VM, package and live checks separately. No default flip.

## Functional Requirements

1. **FR-1:** Freeze S, R, B and workspace model at init. No later inference from the active checkout. Fail unsupported snapshots before exposure (US-001–003, US-011, US-014).
2. **FR-2:** Allow concurrent disjoint dispatch; serialize private mutations. For each nonempty manifest require a verified committed delta before acceptance. Rollback is tip-first and recoverable (US-007–009).
3. **FR-3:** Publish only a complete linear B-to-T history matched to effective approvals and fresh review PASS, test GREEN and audit PASS on T (US-004, US-010).
4. **FR-4:** Fast-forward only R while it is checked out at S. Protect accepted baseline edits and later local work. A refusal identifies the cause and safe next step (US-003, US-005).
5. **FR-5:** Keep settlements immutable and publication status stable across restarts. Prune only positively identified eligible resources (US-006, US-012–013).
6. **FR-6:** Tests and documentation must expose, not hide, unsupported cases and deferred work (US-015–016).

## Non-Goals

No new orphan discovery/disposal command, live briefing, graph topology change, forced publication, host worker execution, full personal Git configuration, filter execution, sparse checkout support, wider guest path grammar, or automatic migration of old runs to branch mode. No commit, push, merge, production migration or paid run is authorized by this plan.

## Design and technical considerations

- Keep Git mechanics in `lib/build-worktree.ts` or small package-private helpers. `store.ts` owns durable identity, decisions and transactions; `commands.ts` displays facts, never decides. Avoid extending a database transaction over provider or VM work.
- For each refusal assert both the returned reason and preserved state. Capture ref IDs, index bytes, file existence/content/mode, private tip, integration row and graph position as applicable. Test automatic and explicit publication against the same guard. Do not confuse command failure with a negative ancestry result.
- Never trust a branch name or a trailer alone. Verify using pinned objects, validated ownership and retained manifests. Avoid shell interpolation, shared temporary indexes, blanket staging of ignored files and printing file contents. Use temporary homes, repositories and `DELEGATE_GRAPH_DB` only.
- If an interrupted operation cannot prove which side of a mutation it reached, preserve both sides and park. Rollout fallback is to choose projection for **new** runs. Do not downgrade a migrated database or change the frozen model of an existing run.

## Success Metrics

Every finding maps to an executable regression or the documented M7 deferral. No unauthorized ref movement, silent omission, extra commit, secret inclusion or lost local edit in the fixture matrix. A valid multi-slice run publishes exactly once. A new source commit does not make it pending again. No weakened historical migration or transcript assertions. No unexplained failures or skips.

## Open Questions

No remaining decision blocks this handoff. Orphan discovery/disposal needs a separate future authorization and design. Full guest support for spaces and Unicode would require a separate safety review. The live measurement and any default change require operator approval outside this PRD.

## Quality Gates

Run from repository root with the isolated suite prerequisites in `AGENTS.md`. The isolated suite is the full test gate; the focused run provides a smaller failure report. Do not point tests at the operator database. Record prerequisite failures as blocked, not passes.

```sh
(cd extensions/pi-agent-wave && scripts/test-isolated.sh test/run-branch*.test.ts test/vm-snapshot.test.ts)
extensions/pi-agent-wave/scripts/test-isolated.sh
(cd extensions/pi-agent-wave && npm run typecheck)
git diff --check
```

Separately follow the package checks in `AGENTS.md` (Bun file list, installation rehearsal, pack and publish dry-runs). Record the offline VM gate separately when the pinned images and runtime are available. Never substitute historical counts or live provider traffic for an offline regression.
