# Handoff: feature-branch workspaces (branch-owned, whole-tree, commit-on-acceptance)

Status: proposed 2026-12-16; design approved by the operator (whole-tree; `feature/`/`hotfix/` naming; one branch for all work, gates on the tip), not implemented.
Plan of record: `specification.md` §"Feature-branch workspaces (target contract)".
This work order is the requirements record (the repo's PRD-equivalent; standalone
PRDs were retired 2026-09-21). It supersedes the earlier multi-branch draft of
this same file and, for branch-model runs, the dirty-file exclusion decision in
`tasks/handoff-vm-unrelated-local-changes.md`.

## 1. Overview / problem

Repository builds today place every accepted integration as **uncommitted**
output in one private detached worktree pinned at the original HEAD, and seed
each successor from a journal projection of that output (`acceptedVmFiles` /
`appliedProjection`). Two guards then refuse a write successor whose owned
paths overlap another active applied integration, and refuse any dispatch over
uncommitted applied output, demanding an operator commit. On a real run
(`run_fa05bdf1`: seven applied integrations, 26 dirty paths) this walls every
remaining slice — the operator must hand-commit to proceed, which the contract
otherwise forbids as a bypass. A second, related refusal (`VM requires a clean
repository`, the Legal Assistant run) blocks dispatch whenever the operator has
any dirty files, forcing exclusion or attach-by-name workarounds.

The root cause is the model, not a single guard: many writers share one
uncommitted worktree, so correctness is enforced with per-path overlap locks
and a projection that reconstructs "the run's own output" instead of a real
base. The fix is a single committed feature branch whose baseline is the
operator's whole working state, so the next base is always a clean commit.

Operator framing (settled): each run owns one branch; **everything in the
branch is owned by the run's agents, including the dirty files** (whole-tree
handoff). Parallelism is the exception — genuinely parallel tasks (e.g. one
frontend, one backend) share the one branch: each worker runs in its own VM,
the journal applies their accepted deltas in sequence, and the gates re-run on
the tip; the orchestrator schedules agents so they do not collide. The journal is **not
shared** between developers. The goal is unattended completion: set up a
working state, hand the feature to Wave, come back to it done.

## 2. The model in one paragraph

One run branch per run on the existing single private worktree, named
`feature/<slug>` or `hotfix/<slug>`. At init, commit the operator's whole
working tree (HEAD + dirty + untracked-nonignored) as the baseline. Each
accepted integration commits to the branch; the next operation's base is the
branch tip. Parallel tasks (e.g. frontend + backend) share the one branch: each
worker runs in its own VM, the journal applies accepted deltas in sequence, and
the overlap gate refuses overlapping parallel writes. Gates read the run-branch
tip and re-run when a fix iteration advances it. Publish fast-forwards main to
the audited tip or parks. Recovery is idempotent on the one ref. Safety rests on
isolation (main untouched until publish), gated publication, and the deliberate
whole-tree handoff — not on excluding local edits.

## 3. Goals

- Replace "many writers, one uncommitted worktree + projection" with one
  committed feature branch and a whole-tree baseline.
- Remove the dirty-applied dispatch wall, the clean-repository refusal, and the
  projection for branch-model runs, without weakening VM confinement.
- Adopt the operator's in-progress (dirty) work as the baseline so Wave
  continues from where they left off, with no "commit first" friction.
- Keep every approval bound to an exact commit; keep publication gated.
- Freeze the workspace model per run at init so no run has two sources of truth.

## 4. User stories

### US-001: Whole-tree baseline + commit-on-acceptance + idempotent recovery

**Description:** As the journal, I want the operator's whole working state to
become the branch baseline and each accepted integration to become a real
commit, so a successor's base is a clean commit that includes the operator's
in-progress work, and a crash cannot duplicate or lose work.

**Acceptance Criteria:**

- [ ] At `init`, the journal snapshots HEAD + dirty + untracked-nonignored files
      and commits them as the baseline (commit zero) on the run branch
      (`feature/<slug>` or `hotfix/<slug>`), with a `Wave-Run` trailer. Ignored
      files are not swept in.
- [ ] The VM source is the committed baseline (a clean tree) and contains the
      operator's formerly-dirty work; no exclusion, attach-by-name for in-tree
      work, or dirty-overlap refusal is applied for branch-model runs.
- [ ] Each accepted integration commits to the branch with permanent
      `Wave-Run`, `Wave-Candidate`, `Wave-Attempt` trailers; acceptance never
      rewrites the commit; nothing is left uncommitted after acceptance.
- [ ] The next operation's base is the branch tip; the projection
      (`acceptedVmFiles`/`appliedProjection`/`vm-applied.json`) is not used.
- [ ] Recovery is idempotent on one ref: a commit carrying the candidate's
      trailer exists → applied; otherwise the accepted delta is (re)committed.
      A killed mid-commit run reconciles without a duplicate commit.
- [ ] Failing-first tests against a real temporary Git repository prove: dirty
      and untracked files appear in the baseline; ignored files do not; the
      three recovery outcomes; no duplicate commit on restart.
- [ ] `npm run typecheck` and `git diff --check` clean; focused suite green.

### US-002: Parallel writes on one branch + gates on the tip

**Description:** As the orchestrator, I want genuinely parallel tasks (e.g. a
frontend and a backend agent) to share the one run branch safely — the journal
applying their accepted deltas in sequence and gates examining the tip and
re-running when it moves — so parallelism needs no sub-branches and approvals
always describe the current tree.

**Acceptance Criteria:**

- [ ] Parallel operations with disjoint owned paths dispatch concurrently; each
      worker runs in its own VM, and the journal applies their accepted deltas
      to the one worktree in sequence, committing each on acceptance.
- [ ] The owned-path overlap gate refuses genuinely-overlapping parallel writes
      before launch (the orchestrator serializes them); disjoint deltas apply
      cleanly with no merge step.
- [ ] A reader that depends on a writer's result is scheduled after that
      writer's commit and records the revision it examined.
- [ ] Review/test/audit examine the run-branch tip; each verdict stores its
      examined revision and is marked stale, requiring re-run, when a fix
      iteration advances the tip past it (so an accepted change that supersedes
      another's region is caught before acceptance/publication).
- [ ] No sub-branch, per-branch worktree, join/merge step, or single-writer lease
      is introduced.
- [ ] Failing-first tests prove: disjoint parallel deltas commit cleanly in
      sequence; overlapping parallel dispatch is refused; a verdict goes stale
      on tip advance.
- [ ] `npm run typecheck` and `git diff --check` clean; focused suite green.

### US-003: Fast-forward publication

**Description:** As the journal, I want publication to fast-forward main to the
audited tip or park, reconciling the adopted dirty baseline, so only reviewed
work becomes project-visible and the operator's edits are never lost.

**Acceptance Criteria:**

- [ ] Publication fast-forwards main to the gated tip, else parks; never force,
      never auto-resolve.
- [ ] An unaccepted candidate cannot publish.
- [ ] Because the baseline adopted the operator's dirty state, the fast-forward
      target already contains those edits; publication reconciles them so they
      become committed rather than remaining dirty, and no operator edit is lost.
- [ ] A non-fast-forward (main moved under the run) parks for an operator decision.
- [ ] Failing-first tests prove: fast-forward success, non-fast-forward park,
      unaccepted-candidate refusal, and dirty-baseline reconciliation.
- [ ] `npm run typecheck` and `git diff --check` clean; focused suite green.

### US-004: Cleanup/retention + init-time model freeze

**Description:** As the store, I want the workspace model frozen per run at init
and the branch/worktree removed on disposal, so old runs keep their semantics
and no private branch or worktree leaks.

**Acceptance Criteria:**

- [ ] `init` records the run's workspace model (`projection` | `branch`),
      immutable for the run; existing runs finish under `projection`, new runs
      use `branch` once its gates pass.
- [ ] Prune/disposal removes the run's identified private worktree and branch
      (`git worktree remove`/prune) and the cleanup-absence audit verifies them
      absent; retained evidence/journal records survive per existing retention.
- [ ] Orphaned branches from a dead operator's run are identifiable by trailer
      and disposable; another developer is never expected to resume them.
- [ ] Migration tests seed every earlier schema version and preserve historical
      rows byte-for-byte; the new column/table is additive (`ensureColumn`) or a
      guarded rebuild per the store's migration rules.
- [ ] `npm run typecheck` and `git diff --check` clean; focused suite green.

## 5. Functional requirements

- FR-1: The journal must create and advance the run branch (`feature/<slug>` or
  `hotfix/<slug>`) using host Git; guests propose deltas only and never see host
  Git or the worktree.
- FR-2: At init the journal must commit the whole working tree (HEAD + dirty +
  untracked-nonignored, excluding ignored files) as the baseline.
- FR-3: Every acceptance commit must carry permanent `Wave-Run`,
  `Wave-Candidate`, `Wave-Attempt` trailers; acceptance must not rewrite it.
- FR-4: Acceptance must be a graph decision keyed by commit hash; the next base
  must be the branch tip.
- FR-5: Parallel tasks with disjoint owned paths must share the one branch, the
  journal applying their accepted deltas in sequence; the owned-path overlap
  gate must refuse overlapping parallel writes.
- FR-6: Readers must examine a frozen commit and record the examined revision; a
  dependent reader must wait for its writer's commit.
- FR-7: A verdict must invalidate when the tip advances past its examined revision.
- FR-8: Publication must fast-forward main to the gated tip or park; an
  unaccepted candidate must be unpublishable; the dirty baseline must be
  reconciled without losing operator edits.
- FR-9: Recovery must be idempotent on the one ref via the candidate trailer.
- FR-10: `init` must freeze the run's workspace model; it must not change mid-run.
- FR-11: Cleanup must remove the identified private worktree and the run branch
  and verify absence; retained records survive per existing retention.
- FR-12: Wave branches must default to operator-local (not pushed); publication
  to main is the shared act. Pushing wave branches is opt-in.

## 6. Non-goals (out of scope)

- Home and operations builds (keep their empty-workspace model).
- Independent revision-aware review (keeps its frozen revision and semantics).
- Sub-branches, per-branch worktrees, a join/merge step, or a single-writer lease
  (the earlier multi-branch and parallel-sub-branch drafts are superseded).
- Cross-developer coordination through the journal (operator-local; collaboration
  is through main and normal Git flow).
- Auto-resolving merge conflicts or forcing publication.
- A shared/project-wide acceptance record or a mutable `[wip]` commit flag.
- Changing the single-correction proposal budget, model routing, or VM
  confinement/protected-path rules.

## 7. Design considerations

- **Whole-tree ownership (operator decision):** everything in the branch,
  including dirty files, is owned by the run's agents. This supersedes the
  exclusion decision of `handoff-vm-unrelated-local-changes.md` for branch-model
  runs. Consequence: starting Wave adopts the *whole* working state, so unrelated
  dirty experiments are swept into the baseline and published with it. The
  operator controls this by the state they hand over. Safety rests on isolation
  (main untouched until publish), gated publication, and the deliberate handoff.
- **No sub-branches (operator decision):** all work — sequential or parallel —
  uses the one run branch. The accountability reason a human team uses
  sub-branches (proving which developer broke something) does not apply to
  agents, and the mechanical isolation is already provided: each worker runs in
  its own VM (no shared filesystem), the journal is the single serialized writer
  applying accepted deltas to the one worktree, and commit-on-acceptance means
  only gated work is on the branch another agent reads. Parallel frontend/backend
  work therefore shares the branch with disjoint ownership; the overlap gate
  refuses genuinely-overlapping parallel writes (branching would not make those
  succeed anyway), and per-commit trailers attribute each change for the fix
  loop. An accepted overwrite is survivable because gates re-run on the moved
  tip. The earlier multi-branch and parallel-sub-branch drafts are superseded.
- **Scope-enforcement trade (explicit):** branch ownership lets an agent edit any
  file in its branch. Cross-area mistakes are caught by review checking task
  scope; the overlap gate still prevents overlapping parallel writes. Hard
  boundaries that remain: VM confinement and protected-path rules.
- **Checkpoint marking:** permanent provenance trailers, clean subject;
  "unreviewed" is derived from the absence of an acceptance record, never a
  mutable message flag (a strippable `[wip]` would rewrite the hash and break
  revision-bound approvals and idempotent recovery).

## 8. Technical considerations

- Substrate: reuse the existing "one private detached linked worktree per run"
  (`specification.md` §Repository build isolation), placed on a branch instead of
  detached HEAD. Journal-owned; guests never see it.
- Atomicity: a single `git commit` is atomic; the only gap is Git↔SQLite. Because
  one ref moves, recovery collapses to "does a commit with this candidate's
  trailer exist?" — no multi-ref `prevTip`/`intendedTip` transition.
- Baseline mechanics: snapshot the working tree (respecting `.gitignore`) and
  commit it without touching the operator's main checkout or index. The VM then
  reads a clean committed tree that already includes the operator's dirty work,
  resolving the clean-repository refusal.
- Publish reconciliation: the fast-forward target contains the adopted dirty
  baseline; publication must let those files become committed rather than
  refusing on "local changes would be overwritten," and must never lose edits.
- Projection retirement: `acceptedVmFiles`/`appliedProjection`/`vm-applied.json`
  remain for `projection`-model runs and out-of-scope workflows; branch-model runs
  use the commit as the base.
- Multi-developer / journal locality: the journal is the source of truth for one
  operator's runs; the Git artifact (commits + trailers + branch name) is the
  shared durable record; main is where work becomes project-visible. The slug is
  a local convenience, disambiguated with the short run id on collision, not a
  global-uniqueness guarantee; use fuller run identity if wave branches are ever
  pushed.
- Spec sections touched: §Repository build isolation (amended for branch-model
  runs), §Disposable execution and host cleanup (projection paragraphs), §The
  store schema and its migrations (model column + acceptance-commit record),
  §The worker lifecycle (dispatch base + gate revision).

## 9. Success metrics / gate

- The `run_fa05bdf1` shape (seven applied integrations, overlapping ownership)
  dispatches its remaining slices with no operator hand-commit.
- The Legal Assistant shape (dirty failing test + unrelated edits) dispatches
  without a clean-repository refusal, the dirty test present in the baseline.
- Full isolated suite green via `extensions/pi-agent-wave/scripts/test-isolated.sh`;
  `npm run typecheck` and `git diff --check` clean; counts/skips/failures and
  source revision reported from the fresh run.
- Each increment ships failing-first tests against a real temporary Git
  repository; no assertion weakened to pass.

## 10. Open questions

- Exact publish reconciliation mechanics for the adopted dirty baseline (the
  fast-forward must commit, not refuse on, the operator's former local edits).
- Gate-invalidation storage: reuse the existing verdict revision binding from
  revision-aware review, or a new column on the build gate record?
- Whether to ever push wave branches (default no); if yes, the fuller identity
  scheme and remote cleanup responsibility.
- Slug source: operator-provided feature name vs derived from the task/story.