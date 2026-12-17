# PRD: Bind Wave actions to the candidate the supervisor reviewed

**Status:** Implemented and verified locally (uncommitted) · **Source baseline:** `9bfc4b1` · **Findings:** H1.3/L3 and M3

## 1. Overview

A supervisor reads candidate A but sends an action naming B. Today `delegate_graph` accepts `candidateId` in its schema, yet `integrate` and `decide` look up the operation and act on its retained attempt without comparing the caller's ID. A typo, fabricated reference or stale action can therefore affect work the caller did not intend. This is a source-level finding, not evidence that a particular incident changed files.

Treat an explicit ID as a **precondition, not a selector**: “act on this operation only if its retained candidate is exactly the one I named.” Preserve older callers that omit it. Include that precondition in Wave's own suggestions. Separately, make existing workflow refusals discoverable before a task author requests an unsupported operation.

This work order supplements, not replaces, `specification.md` and `product.md`. Before changing behavior, record the approved contract in those documents. Paths below are relative to `extensions/pi-agent-wave/` unless identified as repository-root paths.

## 2. Goals

- Reject every explicitly mismatched ID before integration, rollback, publication, decision or automatic dispatch. Leave state unchanged.
- Give generated actions the exact retained ID without deriving identity from answer text, file manifests, progress or model output.
- Preserve the behavior of omitted IDs and all existing authorization, verdict and freshness checks.
- Let task authors distinguish an unsupported request from a transient worker failure without consulting source code.

## 3. User stories and implementation order

### US-001: Guard integration, rollback and publication retry

**Description:** As an operator, I want a stale integration request refused before it touches a workspace or publishes a build.

**Acceptance criteria:**

- [x] Record FR-1 through FR-6 in the plan of record first. Add failing tool-level tests before production edits. Capture the old behavior on disposable fixtures, never a real checkout being published.
- [x] Implement the shared guard in §6. Call it in `integrate` after ownership validation and **before** the audit PASS shortcut, manifest inspection and override handling.
- [x] Mismatch blocks apply, explicit rejected rollback, sibling override and accepted-audit publication retry. Test file bytes/existence, journal state and publication state before/after; verify no mutation call occurred even when a downstream gate would also refuse.
- [x] Matching and omitted IDs preserve successful paths and existing refusals. Include a candidate-less attempt and a wrong-run control.
- [x] Focused tests, typecheck and whitespace check pass.

### US-002: Guard candidate decisions

**Description:** As a supervisor, I want acceptance and rejection bound to the candidate I inspected so a wrong reference cannot advance the graph or start successors.

**Acceptance criteria:**

- [x] First reproduce the ignored ID through the registered tool. Reuse US-001's guard in `decide` before parsing a valid decision into an action or resolving the auto-dispatch session. Preserve earlier invalid-operation and wrong-run checks.
- [x] Test mismatch on accepted and rejected decisions, including an otherwise valid `autoDispatch:true` request and a terminal audit acceptance. No decision, feedback, slice creation, successor launch, publication or tab closure occurs.
- [x] A mismatched rejection of an applied candidate does not roll back its files. The original correct request remains usable after refusal.
- [x] Existing matching/omitted callers, required verdicts, decision reasons and `correct` semantics remain covered. Focused tests, typecheck and whitespace check pass.

### US-003: Bind generated actions to retained identity

**Description:** As a supervisor following Wave's instructions, I want to reuse a complete action instead of transcribing or inventing an ID.

**Acceptance criteria:**

- [x] Test manual and automatic collection against the same retained attempt. `decide.candidateId` matches it exactly, including for read-only answers. No ID is emitted when absent.
- [x] The review repair example, integration guidance for staged changes, automatic decision fallback and blocked-publication retry carry the appropriate ID per §6. No integration suggestion for a known zero-change candidate.
- [x] Exercise a generated request through the tool: fill only its placeholders, demonstrate success, then change only the ID on an equivalent fresh fixture and demonstrate refusal. A fake ID in the answer never replaces the retained one.
- [x] Keep verdict choices, `payload.slices`, review feedback, missing-answer instructions, message delivery and truncation behavior intact. Update tool help and both READMEs with matching, omitted and mismatched examples and safe recovery.
- [x] Focused tests, typecheck and whitespace check pass.

### US-004: Explain unsupported workflows and permanent refusals (M3)

**Description:** As a task author, I want to know what Wave refuses and what I can change before I submit a task or retry it.

**Acceptance criteria:**

- [x] Add concise, pre-dispatch guidance to `delegate_graph`'s description and a decision table to the package README. Link or summarize it in the root README; synchronize root `AGENTS.md` workflow guidance. Cover every row in §7.
- [x] Add contract tests for the registered description and documentation, checking essential distinctions and remedies rather than snapshotting prose. Verify each row against existing enforcement and retry tests; add focused characterization cases where coverage is missing.
- [x] No changes to refusal logic, error classification, allowed workflows, routing, retry budgets or dispatch grants. The guidance does not promise that retry, model fallback or a host command can bypass a refusal.
- [x] Focused tests, typecheck and whitespace check pass. Run §10 on the combined tree and record outcomes, skips and blockers.

### Local verification record

Evidence under `agent-output/candidate-id-hardening/` on the working tree based on `9bfc4b1`:

- US-001/002: `red-binding.log`, `mutation-integrate.log` and `mutation-decide.log` (removing the individual guards produced 4 and 5 failures respectively).
- US-003: `red-templates.log`, `red-producers.log`, `red-status.log`, `red-stale.log`. The review found an inappropriate publication retry for stale gates; a real branch test reproduced it before the fix. Final review passed (`delegate-ledger/05-review.md`).
- US-004: `red-guidance.log`, `enforcement.log`. Combined `focused.log`: 76 passed. `suite.log`: 1007 tests, 1005 passed, 0 failed, 2 opt-in skips (live credentials and real Herdr tabs). `bun.log`: 53 passed using explicit `./` paths to avoid archived fixtures. `install.log`: 1 passed. Typecheck, whitespace, pack and publication dry runs passed. No live provider or VM gate. ACP reports were retained manually because the local ledger scripts were absent; semantic review passed, mechanical ledger audit unavailable.

## 4. Functional requirements

1. **FR-1 — Optional field.** Keep the top-level `candidateId` schema optional, nonempty string when present. Do not introduce a nested `payload.candidateId` contract. Omission means `undefined`, not a falsy value. Invalid schema inputs remain invalid.
2. **FR-2 — Exact match.** Compare against `attempt.candidateId` with strict equality. No trimming, case folding, prefix matching, parsing or search for another attempt. Supplied ID plus no retained ID always fails, even for the literal string `none`.
3. **FR-3 — Ordering.** Resolve by operation, check run membership, then bind identity before any mutation. Preserve existing earlier validation errors. Never disclose another run's candidate through a mismatch diagnostic.
4. **FR-4 — Refusal.** Throw an ordinary tool error with stable marker `[candidate_id_mismatch]`, operation ID, action and remedy. Distinguish no retained candidate. Do not echo arbitrary supplied strings or offer a corrected action that can be blindly replayed. No retry, failover, collection, decision or attempt-state change on this error.
5. **FR-5 — Compatibility.** A match or omission merely allows the current code to continue. It never grants permission. Keep the existing required-ID rule for `correct`; do not change unrelated operations.
6. **FR-6 — Publication.** For `integrate` retrying publication, compare with the accepted **audit** attempt, not a coding candidate in the publication set. Guard terminal `decide` before it records the audit, not just before publication. Keep branch freshness, conflict handling and publication recovery unchanged.
7. **FR-7 — Producer parity.** Every concrete generated `decide` or `integrate` action with a retained ID carries that ID. Do not emit `null`, `none`, a placeholder or an empty ID as a request field. Descriptive status text may still say `none`.
8. **FR-8 — Discoverability.** Describe existing boundaries at task authoring time. Distinguish fixing a request from retrying a failed attempt. M3 changes explanatory text and tests only.

## 5. Non-goals

- No mandatory-ID migration, new storage, new store parameters, historical candidate lookup, new authorization mechanism or promise of transaction-level compare-and-swap. Omitted-ID calls remain unprotected by this particular check.
- No H4 dispatch-channel work, agent-layer reference verification, evidence ledger changes, ACP truncation/compression fixes, new retry policy or host execution. No new UI or paid provider proof.
- No redesign of `correct`, integration journaling, worktree models, VM staging or the supervisor delivery protocol.

## 6. Technical design

### Existing code map (baseline line numbers; locate by symbol after edits)

| Location | Responsibility and constraint |
| --- | --- |
| `index.ts:243,1707–1748` | Shared tool schema and action handlers. Both resolve `graphStore.runtimeAttemptByOperation(operationId)` and check `attempt.runId`. `integrate` can call `publishBuild` before reading a manifest. `decide` can call `advance` and `publishBuild` after settlement. |
| `lib/runtime-results.ts:98` | `RuntimeAttempt.candidateId` is `string \| null`. Use this authoritative field on the already resolved attempt. |
| `store.ts:1847,2244,2361,2475` | `GraphStore` resolves the attempt, checks stale integration state and decides by attempt key. `correctRuntimeDecision` already checks its mandatory candidate ID. Leave these interfaces and checks intact. |
| `lib/runtime-integration.ts:192` | VM manifest binding validates internal consistency, not caller intent. Do not replace it or put this feature there. |
| `index.ts:886,1013,1112–1175,1741` | Manual and automatic collection share `decisionBrief`; the publication exception path builds a separate retry object. |
| `lib/auto-collect.ts:173–181` | `captureMessage` serializes the decision template or a fallback and displays the note. A candidate in the heading alone does not bind the action. |

### Pattern: one guard clause at the tool boundary

Use a module-private, side-effect-free function in `index.ts` alongside the tool's validation helpers. No new class, service container or repository abstraction. `GraphStore` remains the mutation owner. The following is proposed TypeScript, not a new public API:

```ts
function assertCandidateBinding(
  action: 'integrate' | 'decide',
  operationId: string,
  supplied: string | undefined,
  attempt: Pick<RuntimeAttempt, 'candidateId'>,
): void {
  if (supplied === undefined) return;
  if (attempt.candidateId !== null && supplied === attempt.candidateId) return;
  const problem = attempt.candidateId === null
    ? 'no retained candidate'
    : 'candidateId does not match the retained candidate';
  throw new Error(`[candidate_id_mismatch] op=${action} operation=${operationId}: ${problem}. Inspect status and the retained result before acting.`);
}
```

In each handler immediately after the existing wrong-run check, call `assertCandidateBinding(params.op, operationId, params.candidateId, attempt)`. Use that same `attempt.attemptKey` downstream as today. Do not do another lookup, normalize with `required`, catch the error as a publication conflict, or continue with the retained candidate on mismatch. The publication retry path still calls `publishBuild(runId)` only after the guard. Existing store checks remain necessary for races after validation.

### Pattern: construct actions from trusted fields

- In `decisionBrief`, keep the public `Record<string, unknown>` shape. Add `if (attempt.candidateId !== null) decide.candidateId = attempt.candidateId;` before returning. Preserve optional verdict and payload fields. Include the same conditional `candidateId=…` token in `repair.call` and the staged-change `op=integrate` instruction; include run and operation IDs there so the action is unambiguous. Do not add a new response envelope.
- In `captureMessage`, populate the fallback object with the same conditional field before `JSON.stringify`. Preserve the real `brief.decide` and its placeholders. Test the serialized object, not just a substring in the header or answer.
- In the existing blocked-publication `retry` object use `...(attempt.candidateId === null ? {} : { candidateId: attempt.candidateId })`. Keep `decision` absent so the retry follows the audit shortcut. Do not invent retries for stale/missing gates.
- If sharing field construction across modules, use a small typed pure helper in an existing dependency both modules can import without a cycle. Never import `index.ts` from `lib/auto-collect.ts`. No new package entry point or runtime dependency.

**Illustrative requests** (synthetic identifiers; assume `candidate-A` is retained):

```json
{"op":"integrate","runId":"run-R","operationId":"op-O","candidateId":"candidate-A"}
```

```json
{"op":"decide","runId":"run-R","operationId":"op-O","candidateId":"candidate-B","decision":"accepted","reason":"Reviewed the staged change"}
```

The first proceeds to normal integration checks. The second fails before decision, leaving the integration intact. Recovery: inspect the run and operation, reread the retained result, then issue a new intentional action. Do not teach callers to remove the ID to bypass the mismatch.

## 7. M3 authoring guidance

Use `index.ts` tool description and independent-review dispatch checks, `store.ts` review initialization and brief restrictions, `retry.ts:52–66`, and the package README retry table as anchors. Match actual enforcement, not speculation about the originating incident.

| Request or outcome | Explain to the author | Remedy |
| --- | --- | --- |
| Execution-required independent review | VM independent review is read-only, repository build initialization with `reviewPaths` and `evidenceOnly:true`; no terminal, named inputs, services or briefs. | Use an ordinary supported build/test workflow when execution is necessary. Never label evidence-only review as executed tests. |
| Host command, arbitrary host path or undeclared resource | Worker programs run in the VM, not on the host. An ordinary worker can use frozen named inputs or explicitly authorized supported services. | Prepare inputs at init; use `run_check` with `/inputs/<name>`, not `read_files`. Never ask a worker to bypass the VM. |
| Dispatch precondition or ownership refusal | Not a transient provider failure. A pre-launch block is not a failed worker attempt. | Fix the named prerequisite before dispatch; start a fresh run if frozen scope must change. Do not widen ownership through feedback. |
| Denied authorization | Permanent approval block, not a signal to switch models. | Stop and obtain operator guidance; do not loop. |
| Semantic verdict versus transient failure | A valid negative verdict is evidence, not provider failure. Eligible transient failures use the frozen retry route. | Decide the actual verdict; e.g. accept review `FAIL` with findings for the fix loop. Use `retry` only for eligible failed/interrupted attempts. |
| Candidate mismatch | Caller precondition failed; no worker failed. | Inspect status and retained evidence before issuing a new action. |

## 8. Verification and success metrics

Start with `test/runtime-tool-lifecycle.test.ts` for registered-tool invocation, `test/recoverable-build-decisions.test.ts` for decision recovery, `test/supervisor-contract.test.ts` and `test/auto-collect.test.ts` for generated instructions, `test/run-branch-end-to-end.test.ts` for publication fixtures and `test/package-docs.test.ts` for docs. Extend the nearest suitable suite or add a focused `test/candidate-binding.test.ts`. Do not test only the helper: the defect is missing wiring.

Use a temporary Pi home, temporary `DELEGATE_GRAPH_DB`, real SQLite and disposable Git repositories. Seed an otherwise actionable settled attempt using existing fixtures. Use a valid ID belonging to another operation as well as a fabricated one. For each refusal compare relevant durable state (attempt decision/acceptance, operation and run state, successor identities, integration/publication records), file bytes and Git tip where applicable. Use call counters at side-effect boundaries where unchanged final state alone could hide a call. Do not compare timestamps or entire SQLite file bytes. Never launch a real provider.

| Test input | Expected result |
| --- | --- |
| Exact ID; omitted ID | Same outcome under existing gates, including an otherwise invalid verdict or missing manifest. |
| Other candidate, stale reference, case change, prefix, surrounding whitespace | Exact mismatch marker; no effects. Test string variants once through each handler, not a Cartesian product with every workflow. |
| Explicit ID and no retained ID | Mismatch with no-retained-candidate explanation. Omission preserves old error path. |
| Unknown operation or operation in another run | Existing lookup/ownership error first; no candidate details. |
| Empty string, null or non-string | Rejected by the public schema; never treated as omission. |
| Valid audit retry with wrong ID | No publication call, even when publication would be idempotent. Positive control uses audit ID. |
| Conflicting ID in answer text | Generated templates still use only the retained attempt field. |

**Success:** every mismatch case fails closed; no observed mutation on refusal; every ID-bearing producer passes parity tests; existing omission and `correct` tests pass. As a sensitivity check, temporarily remove each guard independently on a disposable test copy: its tool-level regression must fail. Record evidence per story, including revision and actual test outcomes, under repository-root `agent-output/candidate-id-hardening/`. Do not mark unexecuted criteria complete.

## 9. Open questions

None blocking. Scope is tool-level validation, generated-ID propagation and separate discoverability guidance. Making IDs mandatory or enforcing them transactionally in store APIs would require a separate compatibility decision.

## 10. Quality Gates

Run from the repository root using the isolated suite wrapper prescribed by the current project gate. It runs the Node suite including writable Python regressions. Use the project's documented prerequisites. Report unavailable tools as blockers, not passes. Package commands are dry runs only.

```sh
extensions/pi-agent-wave/scripts/test-isolated.sh
git diff --check
(cd extensions/pi-agent-wave && npm run typecheck)
bun test ./extensions/pi-agent-wave/test/package-manifest.test.ts ./extensions/pi-agent-wave/test/package-portability.test.ts ./extensions/pi-agent-wave/test/package-artifact.test.ts ./extensions/pi-agent-wave/test/package-docs.test.ts ./extensions/pi-agent-wave/test/package-migration.test.ts ./extensions/pi-agent-wave/test/questionnaire.test.ts ./extensions/pi-agent-wave/test/cmux-session.test.ts ./extensions/pi-agent-wave/test/model-failover.test.ts
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
(cd extensions/pi-agent-wave && npm pack --dry-run --json --ignore-scripts)
(cd extensions/pi-agent-wave && npm publish --dry-run --json --ignore-scripts)
```

No live provider, production migration, installation into the real Pi home, commit, push or publication is authorized by this document.
