# Handoff: independent review tied to the exact revision

**Status: implemented locally; verification and limitations below.** Wave baseline `e40119a`. Before changing behavior, record the approved design in [product.md](../product.md) and [specification.md](../specification.md). Keep the existing public commands and runtime-v1 settlement rules in [AGENTS.md](../AGENTS.md).

## What happened in Legal Assistant

A narrow question — does the first-push coverage gate reject a locally excluded `git add -N` test? — required two research runs. Each went through `thinker_split`, `search` and `thinker_synthesize`. Both the planner and search worker exercised the same cases. The supervisor manually reconstructed dispatch arguments from verbose results, sometimes needing additional searches after the client truncated them. Automatic collection delivered the answers; the missing piece was advancing safely after delivery.

Both patches targeted base `f3ec0101ee7722a536b407d71c8692732c5f1aa6`, changing `scripts/check-changed-coverage.sh` and `tests/architecture/test_hook_gates.py`. These are historical identifiers, not instructions to rerun live jobs.

| Research run | Patch SHA-1 | Evidence and scope |
| --- | --- | --- |
| `run_12b5c36f-5861-4c2a-b533-77964506a66e` | `ab3c2a9993054aab2c1a9ed4e0eca20e5b55bfd4` | FAIL. With the same outgoing commit, a test hidden by `.git/info/exclude` supplied enough coverage for a false pass. |
| `run_068d28cd-2974-47c7-a4ae-c1eba93bcb1d` | `dfd6fbeb3fe0128ac4784d119f80751d08fa2ba9` | Scoped PASS. Both intent-to-add cases rejected; removing only `--ita-visible-in-index` restored the false pass. Ignored files never added to the index remained outside the guarantee. |

**Manual workaround:** reproduce the failure locally, add the regression and fix, freeze a new patch as a named input, start a separate read-only review, and compare `git rev-parse HEAD` and `git diff HEAD | shasum` with the reviewed identifiers before accepting the conclusion. The first review finished after the fix existed. Its FAIL was valid history, not a verdict on the fix. The reverse ordering, a late PASS on obsolete bytes, is the more dangerous case. The hashes above identify these examples; a tracked diff alone is not a general snapshot of untracked or binary inputs.

## Proposed work, in delivery order

### 1. Bind evidence to a revision before automating decisions

- Freeze the base, exact reviewed file contents and paths (including additions, deletions, binary changes and relevant untracked inputs), scope, requirements and test inputs. Reuse content-addressed runtime storage. Record the revision identity alongside run, operation, attempt, candidate and verdict. Never replace a prior snapshot in place.
- Give the reviewer the frozen material, not a mutable checkout. Distinguish evidence-only review from execution against a disposable copy. Require the report to identify what was exercised, findings, commands, results, limitations and anything unverified.
- Compare authoritative revision identities at decision time and again before relying on the verdict for integration or completion. Refuse missing or ambiguous identity. Guard the comparison and transition against concurrent changes. A different revision makes the old result historical, not deleted or reclassified as a provider failure.
- If a new revision is authorized, link its review to the previous findings, carry forward unresolved checks, and deduplicate requests for the same revision and scope. Do not silently review unrelated local edits or reset budgets. If authority is unclear, stop and name the changed inputs.

### 2. Offer a narrow independent review

For an already scoped, frozen change, propose an explicit read-only review path with one independent reviewer and no mandatory research split or synthesis. Preserve research for open questions and multiple sources. Use the existing review verdict contract, frozen reviewer routing and evidence gates. A positive exit code is not a PASS. Accepting a valid FAIL records the finding; it does not approve the patch. A scoped PASS cannot replace a required build review, test or audit. Do not skip nodes in existing runs to simulate the new path.

### 3. Make the next action compact and reliable

Return a bounded action summary before verbose diagnostics. For each ready operation include run and operation IDs, node, revision, frozen `modelPolicy`, `policyDigest`, `selectedModel`, `modelAttempt` and any required retry or service attachments. Derive these from authoritative state, not worker prose. Expose full evidence separately. If a batch exceeds the client limit, page complete operations rather than truncating an actionable field. Keep existing clients working.

### 4. Advance deterministic steps without another user prompt

Build on automatic collection, not a polling loop. After an authorized decision, drive `next` and eligible `dispatch` through the supported graph operations. Persist enough identity to reconcile restart, duplicate delivery and late completion without launching twice. Respect fan-out, joins, frozen routes, retry timing and cancellation. Show the current revision, worker and next blocker in-session.

Stop for semantic acceptance via `decide`, missing evidence, contradictory findings, approval boundaries or exhausted budgets. Do not infer a verdict from prose, grant host access, auto-commit, bypass integration checks or turn a semantic FAIL into model failover. A preparation blocker spends no provider attempt. A retained answer survives cleanup failure.

## Acceptance scenarios for the proposed design

Use disposable repositories, synthetic credentials and isolated graph storage. Preserve evidence of transitions and worker counts, not just final status.

- [x] A narrow review launches one independent reviewer. A research request still follows its existing graph. Missing verdict or missing revision evidence cannot produce PASS.
- [x] Freeze A, start review, then change to B on the same HEAD. Deliver A's PASS last. B remains unapproved. Repeat with A's FAIL: retain the finding without assigning B a false failure. A new review of B references A and reruns the regression.
- [x] Change only an in-scope untracked file, binary, deletion or declared test input. Each invalidates reuse. A change between decision and completion also blocks stale approval.
- [x] Reproduce the Legal Assistant negative control: removing only the flag restores the locally excluded false pass. Report the ignored, never-indexed control separately. No claim of full-suite coverage from focused tests.
- [x] With long evidence and multiple ready operations, dispatch using the compact response alone. No text search or guessed model fields. An altered digest or stale attempt is rejected.
- [ ] Deliver completion twice and restart immediately after collection and after decision. Each eligible successor launches at most once; a pending semantic decision stays pending. No successor crosses an incomplete join, cancellation, retry deadline or permission boundary.
- [x] Run isolated regression checks for existing build, research and operations workflows. Record commands, failures, skips and unverified cases. Update the workflow and user documentation required by AGENTS.md when implementing.

## Local verification (uncommitted on e40119a)

Evidence under `agent-output/revision-aware-review/`. With that directory's `venv/bin` on PATH and `PI_TEST_PYTEST_PYTHON` pointing to its Python, `PI_TEST_SCRATCH=/Users/Shared extensions/pi-agent-wave/scripts/test-isolated.sh` (`shared-gate.log`): 827 tests, 815 passed, 0 failed, 12 skipped. Earlier runs: missing pytest, a retry test dispatching before its deadline (now checked using simulated time), an AgentFS credential-symlink failure under `/tmp` (`gate.log`), and seven failures with long home scratch paths (`home-gate.log`, worker path limit). Changing scratch does not fix the `/tmp` hazard. Package directory: `npm run typecheck`, `npm pack --dry-run --json --ignore-scripts`, `npm publish --dry-run --json --ignore-scripts` passed. `scripts/test-isolated.sh test/package-docs.test.ts` passed after README edits. `git diff --check` clean.

`test/dispatch-workspace-preparation.test.ts` uses a launcher double: one review launch, zero for altered route fields, two searches for a split in manual and automatic modes, still two after duplicate decision delivery. `test/recoverable-build-decisions.test.ts` uses real Git and SQLite with synthetic retained answers: changes before decision and during terminal transition refuse acceptance; the latter rolls back. Reopening the graph after a decision preserves owner-only authorization and refuses duplicate claims. `test/runtime-watch.test.ts` checks both sides of the retry deadline.

`test/review-coverage-control.test.ts` is a focused Git reproduction, not the Legal Assistant suite. Both ordinary and locally excluded intent-to-add tests were rejected; dropping only `--ita-visible-in-index` let both run and report coverage on unchanged HEAD. An ignored never-indexed test supplied coverage in both versions.

### Authorized paid checks (2026-12-12)

`agent-output/revision-aware-review/live.mjs` ran the local extension with a headless session harness, a private database and disposable Git fixture. `paid.jsonl`, `paid-*.wake`, `paid.root` and `C-events-*.ndjson` retain the transitions, reports, graph location and selected ACP events. SQLite recorded five `alibaba/qwen3.8-flash` worker attempts, five dispatch claims, five collection acknowledgements and no collection failures. These are workers, not billed request counts.

- On unchanged HEAD, `run_d0794a0b` saw the frozen subtraction, not the addition now in the checkout. Its late FAIL could not be accepted. Replacement `run_e245e214` referenced that finding and reported a passing rerun. Its late PASS was refused against multiplication, then accepted after restoring the reviewed addition. Changing only `regression.cjs` made that terminal PASS historical. Replacement `run_972da528` ran the changed regression: ACP tool call `call_5c8904bccbbd47888eb9e5e2` captured `node regression.cjs`, `regression got=18 expected=18`, `EXIT_STATUS=0`. Accepted PASS only for that revision.
- Research `run_aca015db`: restarted Node after split collection; no successor before acceptance. The harness committed the decision through `GraphStore.decideRuntimeCandidate` and exited before dispatch. The next process replayed `session_start` twice: one search launched, two total agents including the planner. A further restart preserved the pending search decision. No synthesis authorized. This exercises process restart with real workers, not a full Pi client restart or duplicate completion delivery. The combined restart checklist item remains open.

Limitations: a replacement carries the previous report only if retained at freeze time. Repeating unresolved checks is a reviewer instruction, not an automatic execution gate. An ambiguous launch stops for reconciliation. Actual client truncation and concurrent external filesystem locking were not tested. No Bun executable on PATH. No production migration or publication.

## Boundary with previous work

[The cache and settlement handoff](handoff-ruff-cache-settlement.md) covers tool-generated writes and the separate proposals for run-owned checkpoints and review-driven replanning. This work should consume a verified revision when available, not grant permission to overwrite dirty work or relax ownership. The Legal Assistant coverage policy is a reproduction fixture, not a policy Wave should enforce for every project.
