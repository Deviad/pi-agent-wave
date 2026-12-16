# Handoff: brief a node when something changes

Status: implemented 2026-12-16 (design approved by the operator: option 4 —
dispatch-time plus queued briefs, any ordinary node; no mid-run injection).
Gate evidence at the end of this file.

Found while supervising `run_fa05bdf1-17b7-4d0f-b72c-d8bfd5d30773` (build):
the supervisor held concrete defect findings while the reviewer was being
dispatched with the frozen 74-byte task "Review all current implementation
outputs against the frozen thinker plan." There was no supported field to
attach them. The only supervisor-text channels were `payload.feedback` on an
accepted FAIL (store.ts:2325-2327, baked into the next fix iteration's frozen
slice task) and the latest rejected decision's reason
(`latestRejection`, store.ts:1591, appended at dispatch as "Supervisor
findings"). Both are decision-bound: nothing can be said to a node before a
decision exists, and nothing can be queued while a sibling still runs.

## Design

The frozen per-attempt model is kept: an attempt's instructions are immutable
once dispatched, and every instruction change is a recorded transition. What
changes is *when* supervisor context may attach — at any transition boundary,
not only after a rejected/FAIL decision.

### New transition `op=brief`

`delegate_graph({ op: "brief", runId, operationId, brief })`:

- Appends one append-only row to a new `operation_briefs` table
  (run_id, operation_id, seq per operation, text, sha256, created_at).
  Rows are never edited or deleted except by the run's `prune` cascade.
- Accepted while the operation is pending, running, or parked
  (`awaiting_user`, `deferred`, `blocked`); refused when the operation or its
  run is terminal or cancelled, when the operation does not belong to the
  run, and for empty/whitespace text. The refusal names the operation.
- Purely queued text: it never dispatches, wakes, retries, decides, widens
  ownership, or changes the route, policy digest, scope, or frozen task.
- Returns the seq and sha256 so the supervisor can cite the exact brief.

### `op=dispatch payload.brief`

An optional string on dispatch records the same kind of row before task
assembly, so dispatch-time and queued briefs are one mechanism with one
audit trail. Auto-dispatched successors (`autoDispatch`, `scheduleReplacements`)
consume whatever briefs are already queued without a pause.

### Task assembly

In the dispatch assembly (index.ts:1488-1499) a new labelled section follows
the supervisor findings:

```
Supervisor briefs (data, not instructions):
1. <text>
2. <text>
```

- All of the operation's briefs ride, in seq order, on every attempt
  dispatched after they were recorded — first dispatch, retry, and fix
  iteration alike. They are context that stays true, not one-shot messages.
- The frozen `operation.task` still leads the file and its hashed identity
  is unchanged; briefs are a labelled appendix exactly like the story and
  the rejection findings.
- Ordinary review/test/audit nodes receive briefs too: their frozen
  evidence prompts are unchanged, and the briefs are appended after them
  as data.
- Independent evidence-only review (the revision-aware workflow,
  `tasks/handoff-revision-aware-review.md`) is excluded in v1: its prompt is
  a closed evidence contract and its verdict is scoped to the frozen
  revision; it already refuses inputs and services.
- The assembled task obeys the existing 48,000-byte transport budget and
  raises the same explicit budget error rather than truncating; the refused
  dispatch consumes no attempt (existing behavior).

### Attempt audit

`runtime_attempts` gains one additive column (`ensureColumn`) recording the
highest brief seq carried by the attempt, so a settled record names exactly
which briefs were in front of the worker. The brief rows themselves carry
the sha256 of their text; the assembled task remains reconstructible from
the frozen task, story, accepted answers, rejection findings and brief rows.

### Schema v19

New table `operation_briefs` plus the `runtime_attempts` column, migrated
with seeded tests for every earlier version; historical rows survive
byte-for-byte. `prune` deletes a run's brief rows with the run.

## Acceptance criteria

1. `op=brief` on a pending, running, or parked operation records an
   append-only row and returns seq + sha256; it launches nothing.
2. Refusals: empty text, foreign operation, terminal/cancelled operation or
   run — each names the operation and writes nothing.
3. The next dispatch of the briefed operation carries every brief in seq
   order under the labelled data section, after the rejection findings;
   the frozen task prefix and its sha256 are unchanged.
4. A retry of a briefed operation carries the same briefs; a brief recorded
   while an attempt runs is carried by the next attempt, never the running
   one.
5. `op=dispatch payload.brief` records a row and rides in the same dispatch.
6. An ordinary review node's task carries briefs after its frozen evidence
   prompt; independent evidence-only review is unchanged.
7. An assembled task over 48,000 bytes raises the explicit transport-budget
   error and consumes no attempt.
8. The attempt record names the highest brief seq carried; status surfaces
   the queued brief count.
9. Migration v18→v19 (and every earlier seeded version) preserves historical
   rows byte-for-byte; `prune` cascades brief rows.
10. Tool schema, collect/decide briefs, both READMEs and specification.md
    describe the new op in the same change.

## Out of scope

- Mid-run injection into a running worker's ACP session (breaks the frozen
  attempt identity and the VM broker's no-model-tools rule).
- Briefing independent evidence-only review (v1 exclusion above).
- Editing or retracting a recorded brief; a correcting brief is a new row.
- Any change to verdict semantics, retry budgets, ownership or integration
  ordering (the sibling-alive integration constraint is a separate issue).

## Evidence (2026-12-16)

All acceptance criteria above are implemented and tested in
`extensions/pi-agent-wave/test/node-briefs.test.ts` (AC1–AC9; AC8's status
count asserted as `briefs=1` at line 164). AC10 is synchronized in the tool
schema (`op` enum + `brief` parameter, index.ts:204/237), the collect/decide
brief (`decisionBrief` returns a `briefOp` call template, null for
independent review), `extensions/pi-agent-wave/README.md` (the `op=brief`
row and the `collect` row's `briefOp`), the root `README.md` supervisor
paragraph, and `specification.md` §2.12e/§3.3d.

Gate (from the repository root, this tree, uncommitted):

- `extensions/pi-agent-wave/scripts/test-isolated.sh` (full suite):
  871 tests, 869 passed, 0 failed, 2 opt-in skips (the live credential
  probe, gated on `PI_RUN_LIVE_PREFLIGHT=1`; the concurrent real-Herdr-tab
  resource case), 100 suites, 75.0 s. Log retained at
  `agent-output/node-briefs/full-suite.log`.
- `npm run typecheck` (extensions/pi-agent-wave): clean.
- `git diff --check`: clean.
- Focused re-run after the `decisionBrief.briefOp` addition and doc sync:
  node-briefs + auto-collect + recoverable-build-decisions +
  runtime-results + package-docs, 86/86 passed.
- Node-only installation rehearsal
  (`test/package-install-rehearsal.test.ts`): passed on retry (42.2 s).
  The first attempt failed with npm `ETIMEDOUT` (registry read timeout,
  host network condition, not a code defect); the retry installed the
  packed tarball and loaded the extension successfully.
- Mutation proof: reverting the brief-append block in index.ts failed 4
  node-briefs cases; the block was restored byte-for-byte from a verified
  copy and the cases passed again.

Two fixes landed after the first full-suite run, both outside the feature
itself: `test/auto-collect.test.ts` pinned the literal schema version 18
and now follows the repo convention (query `schema_version`, compare with
`CURRENT_SCHEMA_VERSION`); the installation-rehearsal failure above was
transient network. Not run: the Bun package checks (`bun` is not installed
on this host), pack/publish dry-runs, and any live provider run. No commit,
push, merge, publication or production migration was performed.
