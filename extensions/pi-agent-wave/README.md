# pi-agent-wave

## Diagnostics and offline replay

Wave can record bounded, redacted per-attempt diagnostic journals (events, correction/validator boundaries and optional private traces) outside the graph database. Enable per run with `diagnostics: { summary?: boolean, privateTraces?: boolean, summaryRetentionDays?: number, traceRetentionDays?: number, maxTotalBytes?: number, maxAttemptSummaryBytes?: number }` on `delegate_graph` `init`. Inspect with `delegate_graph` `op: "diagnostics"` (`view: "summary" | "events" | "event" | "diff" | "report" | "replay" | "replay-result" | "stats"`), or the operator CLI `node --experimental-strip-types scripts/wave-diagnostics.ts <logs|inspect|event|diff|replay|delete|sweep|stats|grant|revoke>`. Cross-workspace agent reads require a scoped, expiring operator grant (`grant`/`revoke`); run IDs alone grant no access. Offline replay is non-executing (`--offline` runs AST compile-only validation plus real `parse`/serialize/`decode` of recorded model proposals inside an isolated clean-environment child process with network disabled and no model calls); fresh-VM execution replay is a separate two-phase approval step and always runs offline in a brand-new disposable guest VM.


## Worker read budget

New runs default to a **128 KiB (131072-byte)** source-read budget per attempt instead of an 8-slice total read cap (`tasks/prd-vm-read-budget-policy.md`). Pass `readPolicy: { repositoryBytes: 65536 }` at `init`/`preview` to choose a byte budget between 16384 and 4194304, or `readPolicy: false` to keep legacy `/8`. The budget is frozen into `graphs.definition_json` at initialization (never read from environment variables mid-run). Exact replays and already-supplied slices cost nothing extra; byte and context-window budget exhaustion return non-fatal feedback with remaining balances so the worker can finish with existing slices; repeated no-new-information read requests warn first and then report a non-fatal repeat limit. Per-call `read_files` batches still accept at most 8 slices of up to 8192 characters each. Independent `evidenceOnly` reviews and attempts with attached host services keep the legacy `/8` cap.

## Source checks

For a manual ordinary repository `implement` dispatch, add `renames: [{from: "old.py", to: "new.ts"}]` to the `delegate_graph` dispatch arguments. Use repository-relative paths, with both endpoints owned by this slice. Use a non-adaptive build and plan both paths together. Explicitly authorize each attempt; a replacement does not inherit this permission. The old file must exist and be editable; the destination must be new. The final program must complete all assigned moves, with or without edits. Wave checks the destination bytes as TypeScript in this example. Missing pairs, aliases, overwrites and unrelated deletions fail closed. Normal integration, review, test, audit and publication gates still apply.

The broker compiles submitted Python in a separate CPython 3.12 guest before execution. Use physical newlines; encode tool arguments once. An eligible syntax rejection can consume the one shared proposal correction. A validator outage is not a syntax error. Check the pinned image and deadline before a fresh attempt. Never retry a claimed or ambiguous launch on the strength of a traceback.

Writable repository build workflows check recognized final files before staging: `.py`/`.pyi` (Python), `.js`/`.mjs` (module), `.cjs` (CommonJS), `.ts`/`.mts` and `.cts` (Node transform then module or CommonJS parse), `.sh` (BusyBox ash). These are explicit dialect defaults, not project configuration, typechecking or Bash support. Unrecognized files are unchecked. A diagnostic such as `source report #1, line 1` points to the first entry in the private failure bundle’s `sourceReports` array. Use that entry for the affected path and hash; public diagnostics omit filenames. Repair invalid output through a build, not a preflight retry. An unavailable required checker blocks settlement.

For example, `preflight.syntax` means the rejected submission did not run; it says nothing about earlier checks. A later `guest.program-failed` with ambiguous recovery means execution failed and Wave cannot recover a candidate. Inspect the retained evidence and reconcile side effects before considering fresh work. Never clear a launch journal.

After a corrected success, the worker view and completion summary show the earlier syntax rejection when matching retained evidence is available. This history does not change the decision or authorize a replay.

### Operator-only offline setup

From the repository root, use `python3 -IB /absolute/path/to/scripts/checker_setup.py` followed by one of the argument lists below. This is a separate interactive utility, not automatic discovery during dispatch. Select `python`, `node` or `busybox`. Supply an independently trusted standalone host executable outside the repository and its independently verified SHA256; the tool checks bytes, not version output. `--existing` registers without copying. Project scope is keyed by the current directory; global copies go under `~/.local/bin` (use an absolute path if not on PATH). Wave setup uses the pinned local image archives and prints a generation pin for a **fresh** run. Removing a registration leaves shared VM generations intact. Setup rejects symlinks in managed paths, checks the generation manifest and sealed files before saving, and reports each destination separately. If a combined setup partially succeeds, list the receipts before requesting only the missing destination. There is no network fetch, privilege elevation or shell configuration change.

`discover` checks approved bytes separately from the registered Wave generation; PATH matches alone are unverified. For `manual` or `report`, supply both `--proof` (private settlement or decoded VM proof) and `--revision` (expected base revision) to compare the repository root’s current Git HEAD, requested file hashes and dialects. A matching file on a different commit is not sufficient. A mismatch stops the command: use a separate checkout with the reviewed postimages. Without these flags only working-tree hashes are shown. Neither comparison authenticates the operator’s report.

```text
discover node
setup node --package /trusted/node --sha256 DIGEST --existing
list node --scope project
manual node 'src/example file.ts' ./-example.js
manual node src/example.ts --proof /private/settlement.json --revision BASE_REVISION
report node src/example.ts --result valid
remove node --scope project --destination host
```

Manual commands are printed, never executed. Compare the printed digest with the reviewed postimage; if different, use a separate checkout with the exact reviewed changes. Reports are operator assertions only. Declining setup grants nothing and cannot unblock a mandatory VM check.

## Web rehearsal

Run `/wave-web rehearse` in the interactive Pi terminal to check gateway denial and delivery with a fixed in-memory fixture. It accepts no address, changes no preferences and performs no DNS lookup or HTTP request. A pass does not establish live connectivity or grant permission.

## Adversarial review

Build preview returns `reviewPolicy`. New runs freeze its version, digest, schema and exact rubric for every review attempt. No host prompt, extra grant or brief is needed. Independent review remains limited to selected evidence. Unmarked runs remain legacy. For ordinary build reviews after accepted `thinker_plan`/`thinker_split` slices, Wave gives the reviewer each accepted `payload.slices` `task` and `ownedPaths` as the authoritative slice criteria (so an overridden or narrowed slice `task` supersedes conflicting global or planner criteria), while independent `reviewPaths` review is unchanged. New ordinary non-adaptive repository build runs also freeze `submissionVerification: 1`: each non-`readOnly` `implement` worker without `workspaceTools` has its submitted `program` and broker-derived Python deliverable checks (`py_compile` and owned `test_*.py` `unittest` runs) executed in its guest before a candidate is settled, with up to 2 in-session repair turns fed failing output back to the same model (never counted against format retries). Verified `buildProof.submission` (exact program text, output and check results with recomputed SHA-256 hashes, all bounded and redacted before truncation) reaches ordinary review prompts and report pages. Exhaustion fails the attempt permanently with `submission.verification-exhausted` and is never auto-retried. A policy integrity error requires restoring the original evidence or starting a fresh run, not substituting today's rubric.

For `wave-review/1`, submit one JSON array line in `submit_review.findings`, then a newline and the supplied `REVISION: …` line. The array contains the supplied binding, scope, goal, criteria, claims, A–H coverage, High, Medium, Low, risks, completeness and recommendation in that order. Use the row formats in the frozen instructions. Wave appends the single verdict line. Limit: 32768 UTF-8 bytes including both trailers, subject to tighter transport limits. Disclose missing evidence rather than clipping the report.

Example: a design-only review can verify a static constraint from a cited spec and disclose unexecuted tests as optional risks. A required restart claim without execution evidence instead needs a required gap, incomplete report and REVISE/FAIL. High takes precedence (REJECT/FAIL); Medium also blocks. Complete Low-only reports use ACCEPT WITH NOTES/PASS; clean reports use ACCEPT/PASS with evidence.

Each block below is a complete valid `submit_review` answer body (the JSON line plus `REVISION: …`, with Wave appending `VERDICT: …`), shown here with its final verdict line. Copy the `binding` array and `REVISION` value from your own attempt, never from an example; non-mandatory `UNVERIFIED`/`GAP` claims and `required: false` risks do not block `complete: true`.

Example report (design-only):

```text
[["wave-review/1",1,"2ec4e36a2627d1f1c8fa5c3997244bf7d780c8ff216128e9eab3a6776271e37c","run_design_ex","op_review_design","att_review_design","rev-design-1"],"design-only","Preserve queued jobs across a supervisor restart using an append-only queue journal","AC1: queued jobs survive restart; AC2: duplicate slot claims are rejected by SQLite uniqueness",[["Design persists jobs before dispatch",true,"STATIC","VERIFIED","SOURCE","design.md:18-26"],["Restart preserves queued jobs under load",false,"BEHAVIOR","UNVERIFIED","GAP","Design-only review executes no runtime process; restart test deferred to test gate"]],[["A","CHECKED","design.md:4-8 maps AC1 and AC2 without dropped scope"],["B","CHECKED","design.md:20 commits the slot row before enqueue"],["C","CHECKED","design.md:29 truncates an uncommitted journal tail on restart"],["D","CHECKED","design.md:33 pins mode-0700 state directory"],["E","NA","no throughput or growth target in the stated acceptance criteria"],["F","CHECKED","design.md:37 adds one store.ts table without a second scheduler"],["G","CHECKED","design.md:41 names the restart integration test for implementation"],["H","CHECKED","design.md:45 leaves delegate_graph public operations unchanged"]],[],[],[],[["G",false,"restart integration test not executed","Design-only review is static; test gate must execute the restart case"]],true,"ACCEPT"]
REVISION: rev-design-1
VERDICT: PASS
```

Example report (implementation):

```text
[["wave-review/1",1,"2ec4e36a2627d1f1c8fa5c3997244bf7d780c8ff216128e9eab3a6776271e37c","run_impl_ex","op_review_impl","att_review_impl","rev-impl-1"],"implementation","Reject empty ownedPaths at delegate_graph dispatch","Empty ownedPaths fails with dispatch_precondition before worker launch",[["Empty ownedPaths refuses before run init",true,"BEHAVIOR","VERIFIED","EXECUTION","test/dispatch-precondition.test.ts empty-path case pass in offline gate log"],["Dispatch and audit share one path rule",true,"STATIC","VERIFIED","SOURCE","lib/agentfs-sandbox.ts:31 ownedRelativePaths imported by both"]],[["A","CHECKED","index.ts owned-path precondition matches task wording"],["B","CHECKED","lib/agentfs-sandbox.ts:35 handles dot and parent segments"],["C","CHECKED","refusal path creates no run directory and launches nothing"],["D","CHECKED","escaping and absolute paths refused before VM launch"],["E","CHECKED","linear path check bounded by owned list length"],["F","CHECKED","module ownership and public contracts unchanged"],["G","CHECKED","test/dispatch-precondition.test.ts asserts refusal and no run row"],["H","CHECKED","AGENTS.md owned-path rule and both error strings unchanged"]],[],[],[],[],true,"ACCEPT"]
REVISION: rev-impl-1
VERDICT: PASS
```

Example report (mixed):

```text
[["wave-review/1",1,"2ec4e36a2627d1f1c8fa5c3997244bf7d780c8ff216128e9eab3a6776271e37c","run_mixed_ex","op_review_mixed","att_review_mixed","rev-mixed-1"],"mixed","Add opt-in per-call deadlines to adaptive implement steps without breaking legacy runs","AC1: default off preserves legacy calls; AC2: timed-out call closes journal and reaps guest; AC3: README states scope",[["Legacy runs omit callPolicy",true,"STATIC","VERIFIED","SOURCE","lib/adaptive/automatic-init.ts:19 optional callPolicy field"],["Timed-out call closes journal and reaps guest",true,"BEHAVIOR","VERIFIED","EXECUTION","test/support/vm/test_call_deadlines.py timeout case OK in VM gate log"]],[["A","CHECKED","PRD and index.ts schema scope to adaptive implement only"],["B","CHECKED","call_allocator.py computes lease from step_end_ns and reserve_ns"],["C","CHECKED","vm_broker.py closes timed-out call before raising CallStop"],["D","CHECKED","provider_runner.py reaps child without host credentials"],["E","CHECKED","allocator avoids zero-leaf calls that waste model budget"],["F","CHECKED","module ownership and public contracts unchanged"],["G","CHECKED","offline Python suite covers deadline, partial pair and digest parity"],["H","CHECKED","specification.md and product.md record landed policy keys"]],[],[],[["README.md:42","CONFIRMED","operator enables callPolicy on a branch-model run","README notes adaptive implement steps but omits that branch runs also accept callPolicy","README.md:42 text compared with index.ts:258 optional schema","Add one clause noting branch runs also accept callPolicy",null]],[],true,"ACCEPT WITH NOTES"]
REVISION: rev-mixed-1
VERDICT: PASS
```

Example report (evidence-only):

```text
[["wave-review/1",1,"2ec4e36a2627d1f1c8fa5c3997244bf7d780c8ff216128e9eab3a6776271e37c","run_evidence_ex","op_indep_review","att_indep_review","rev-evidence-1"],"evidence-only","Independent evidence-only review of pinned revision diff without terminal access","Use only retained before/after text at the frozen revision; treat absent required files as gaps",[["Retained diff matches frozen revision",true,"STATIC","VERIFIED","SOURCE","supplied evidence manifest revision pin rev-evidence-1"],["Packaged install boots cleanly",false,"BEHAVIOR","UNVERIFIED","GAP","Evidence-only review forbids terminal access; boot check belongs to test node"]],[["A","CHECKED","retained task.md criteria compared against supplied diff"],["B","CHECKED","lib/parser.ts before/after hunk 1 bounds inspected statically"],["C","NA","no terminal or execution grant in evidence-only review"],["D","CHECKED","no credential paths or secret material in retained diff"],["E","NA","no throughput or growth target in the stated acceptance criteria"],["F","CHECKED","package.json public exports unchanged in supplied diff"],["G","CHECKED","supplied test diff adds assertions and removes none"],["H","CHECKED","index.ts entry point imports match changed module exports"]],[],[],[],[["C",false,"clean boot not executed","Evidence-only review is static; test node owns clean-install execution"]],true,"ACCEPT"]
REVISION: rev-evidence-1
VERDICT: PASS
```
Inspect the status and decision brief, then check the reasoning yourself. Accept a credible FAIL with its matching verdict for repair; independent FAIL closes only that revision. Reject malformed or inconsistent candidates without a verdict and use normal recovery. Never override findings or reuse a stale report. Review does not replace test or audit.

## Implementation specifications

New supported repository coding builds plan per-unit recipes in the existing `thinker_plan` turn and give each coding worker only its own objective, artifact scope, exclusions and applicable constraints. A timer test can invoke a future script without owning it: the test assignment lists only its test file, and the script assignment uses its own proof. The source remains available for plan review and operator inspection.

`delegate_graph` `op=init` and `op=preview` accept `implementationSpec`:
- omitted: enabled automatically for supported new repository builds;
- `false`: opts out before freeze (run stays unmarked and uses existing protocols);
- `true`: requires a supported marked mode, failing initialization with `SPEC_UNSUPPORTED_MODE` otherwise.

Freeze the marker and scope in the hashed graph definition (or hashed `automatic_runs` decision) at initialization. Unmarked historical runs keep their exact existing planner tools, decision payloads and worker envelopes. Roll back by passing `implementationSpec: false` on new `init` calls and draining or cancelling already-marked runs; keep readers and correction claims until normal prune. Never remove a marker, switch modes mid-run or reuse a decision on a different revision.

| Repository path | Marker and behavior | Limits |
| --- | --- | --- |
| Automatic v2 projection on catalog templates (`timer`, `hook`, `default-locale`) | `implementationSpecVersion: 1` and trusted `obligations` in the hashed automatic seal. `submit_plan` carries `{sourceDigest, units:[{id, goal, paths, after, checks, recipe}]}`. Worker envelopes project per-step/fallback `specifications` derived from recipe artifacts and proofs; repairs narrow to affected units on the current base with lasting proofs. On marked `review` `FAIL`/`NOT_OK` (or `test` `NOT_OK`), `op=decide` binds `payload.feedback` to the retained report; report prose never aborts selection (explicit whole-token unit/criterion mentions narrow with lasting proofs unioned in, otherwise all slice units, closed over frozen proof dependencies), and the full report is delivered via `@wave/report-repair`. `op=decide` takes `{digest}` as previewed. | Novel operator-approved checks without catalog templates remain unmarked by default (`SPEC_UNSUPPORTED_MODE` if `true` is forced). Offline only. |
| Ordinary projection and branch builds | `ordinarySpecVersion: 1` in the graph definition. `submit_plan` carries `{slices, design: {spans, recipes}}` partitioning the exact frozen task bytes (`specificationSource`); `op=decide` takes `{slices, digest}` as previewed. Implement receives only its recipe, owned context and findings; feedback appends retained findings. | Build graph has `thinker_plan` (no `thinker_split` coding node). Named inputs, `hostServices` and `workspaceTools` keep their own normal grants; a recipe grants none of them. |
| Explicit adaptive v1 (`adaptiveBuild: {version: 1, ...}`) | `v1SpecVersion: 1` in the graph definition. Planner submits `{slices (with steps), recipes}` without manifests. Supervisor supplies `manifests` in `op=decide` `payload` (matched against frozen named inputs); initial envelopes carry step and fallback recipes. | Feedback uses the existing nonadaptive repair path; no replay grant or repair recipe. |
| Independent review, home, research, operations, non-repository builds | Never marked. | Existing protocol unchanged. |

For marked automatic runs, review and test `FAIL`/`NOT_OK` decisions carry `payload.feedback` bound from the retained `reportAttachment.fallback` (never caller-supplied replacement prose). The store selects affected units conservatively (`lib/implementation-spec/repair.ts`), builds the repair plan on the current accepted base, and delivers the raw report only through the broker-held `@wave/report-repair` attachment referenced by digest in `repairAssignment`; the repair step goal targets those affected units and lasting proofs, and repair proof failures must be addressed in owned edits rather than no-op programs.

`request_clarification` returns an unresolved record that cannot become an accepted plan and shows a blocker in the plan decision brief. At most one planning correction per logical planning decision is shared between format, semantic and (for runs with frozen `specRecoveryPolicy`) measured recipe-size capacity errors (see [Specification capacity recovery and rollback](#specification-capacity-recovery-and-rollback)). The claim is an exclusive durable file under `<graph home>/evidence/<runId>/` keyed by run, logical planning operation, frozen scope and protocol version (never attempt ID), so restart or replacement cannot reset it. Only bounded issue codes and static hints are sent on correction. Uncorrectable conflicts, capacity failures, an exhausted allowance or a second invalid answer stop with `VM execution failed: spec.*`, classified as permanent `specification-block` (no provider retry loop or model-chain advance).

### Specification capacity recovery and rollback

New marked builds (`ordinarySpecVersion: 1`, `v1SpecVersion: 1`, automatic `implementationSpecVersion: 1` including catalog adaptive v2) freeze `specRecoveryPolicy: {version: 1, limits, modelLimits, digest}` in `graphs.definition_json` (bound by the graph definition sha256). `op=preview` and `op=init` compute the same policy under identical marker predicates (marked non-independent repository build with frozen spec enabled and `PI_WAVE_SPEC_RECOVERY` not `0`); historical runs without the marker (including `PI_WAVE_SPEC_RECOVERY=0` at init) keep legacy behavior and never receive limits additions in tool descriptions or planner prompts. Recipe limits and description text come from one source (`lib/implementation-spec/limits-text.mjs` with `limits-text.d.mts`, re-exported by `lib/implementation-spec/limits.ts` so plain `node scripts/vm-tools.mjs` never imports `.ts` at startup): **1,024 UTF-8 bytes** per decoded recipe string (multibyte and escaped characters measured after decoding), **8,192 canonical UTF-8 bytes** per whole recipe, and **32 entries** per bounded recipe list (`obligations`, `artifacts`, `collaborators`, `decisions`, `steps`, `cases`, `exclusions`, `done.proofRefs`), in addition to stricter field rules (ID pattern `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`, step target `0..31`, non-empty required lists, single-line text without code fences or control characters). Limits apply per recipe, never to the whole plan envelope. These limits appear in `submit_plan` tool descriptions whenever `specRecovery` is frozen.

When a marked planner submits a valid-binding recipe that overflows size, Wave never retries `SPEC_CAPACITY` blindly and never adds `SPEC_CAPACITY` to the global correctable set:

1. **Admission before exploration (`admitSpecExploration`)**: before optional reads/checks and each turn, residual monotonic time, call budget, and request byte size must reserve a final proposal plus one correction (defaults: final 20,000 ms / 65,536 B, correction 20,000 ms / 131,072 B, settlement margin 5,000 ms; exploration extra 10,000 ms / 32,768 B). Token headroom is reported as `unknown` (never guessed). If final cannot fit, the broker sends nothing (`SPEC_CAPACITY`). If final fits but correction does not (`reduced-headroom`), Wave permits one final-only submission (`final_only_recovery` latched) and never corrects an overflow from that session.
2. **One durable claim (`claimRecoveryCorrection`)**: eligibility is recomputed host-side (`isMeasuredCapacityIssue`) on strictly validated v1 issues (`kind` in `recipe_bytes`/`string_bytes`/`list_count`; `execution_budget` and `capacity-blocked` are never correctable; `SPEC_CAPACITY` plus any unauthorized authority/shape error blocks immediately). The claim is `O_EXCL` file `spec-correction-<identity>` (mode 0600) in `<graph home>/evidence/<runId>/`, sharing the exact identity `runtimeDigest({runId, operationId, scope, implementationSpecVersion: 1})` with format and semantic corrections. A sidecar `spec-recovery-<identity>.json` binds `policyDigest`, `recoveryDigest` and a private `draft` (`proposalDigest = runtimeDigest(draft)`) holding only canonical JSON strings of unchanged units. Format correction already used, concurrent racer, restart replay or model fallback on the same scope gets `SPEC_CORRECTION_EXHAUSTED` (`disposition: exhausted`); a bare pre-existing claim file without a matching sidecar (crash between claim and sidecar or duplicate delivery) gets `SPEC_CORRECTION_UNCERTAIN` (`disposition: uncertain`) with zero correction sends.
3. **Scoped correction and revalidation (topology-compact only)**: the planner receives one bounded repair turn with no raw rejected response text or overflowing strings embedded in the hint (because the broker's stateless repair request carries the original pre-turn-1 payload rather than turn-1's proposal, compact hints also carry a `reference` JSON object of at most 49,152 serialized UTF-8 bytes built only from validated host-side sidecar draft fields — `slices`, `designSpans` and `unaffectedRecipes` by exact `design.recipes` index for ordinary; `slices` and `unaffectedRecipes` by exact `recipes` index for v1; `sourceDigest` and `unaffectedUnits` whole unit objects keyed by unit id for adaptive — to copy into the matching positions). Two repair shapes exist, both preserving original unit topology (never `parentId` splits):
   - **Host-spliced step-detail edit turn (`editMode: 'capacity-edits'`, ordinary marked builds only):** used when every measured issue is `recipe_bytes` or `string_bytes` on `design.recipes[i].steps[j].detail` and only `steps` overflow. The broker reads `allowedEdits` from the sidecar on disk (never from model output), offers a strict `submit_plan` schema taking `{edits: [{id, text}]}` (exact `editCount` items, bounded `text` length), and sends a compact hint naming each listed `id`. Bridge `op='verify'` (`verifyCapacityEdits` in `scripts/spec-correction-claim.mjs`) checks `claimId`/sidecar `proposalDigest`/`policyDigest`/`recoveryDigest` bindings, requires exact `{id, text}` entries covering every `allowedEdits` `id` once (no missing, duplicate or extra IDs/keys), enforces per-slot UTF-8 and JSON-escaped byte caps (`<= maxBytes`), non-blank text and no control characters or fences, splices only those `detail` fields into the sidecar's pinned `affectedCanonical` recipes, revalidates via `verifyRecoveredProposal` (`unaffectedCanonical` equality, `decodeRecipe` and `compileSlices` on frozen `source`), and rebuilds the canonical full plan JSON string host-side — the model never supplies slices, spans, paths or unaffected recipes on this turn.
   - **Compact full-plan replacement:** used for adaptive v2, marked v1, and ordinary overflows not in edit-splice mode but confined to compactable `steps`/`decisions` fields (such as suggested decision `choice` length or step-list compaction). The model returns a full compact `submit_plan` proposal preserving unaffected units (`unaffectedCanonical` pins each original canonical unit/recipe plus `slices` and, for ordinary, `design.spans`). The repair hint states the exact strict envelope per mode (ordinary `{slices, design:{spans, recipes}}`, adaptive `{sourceDigest, units}`, v1 `{slices, recipes}`) and explicitly forbids nonexistent envelope keys, names the byte-identical fields (`slices` and `design.spans` plus unchanged `design.recipes[i]`; `sourceDigest` plus whole unchanged unaffected `units` (including `goal`) at their original array positions and unchanged affected unit `id`/`paths`/`after`/`checks`; `slices` plus unchanged `recipes[i]`), identifies unchanged entries by model-visible JSON path or unit `id` rather than internal `r:<i>` keys and supplies the bounded `reference` JSON object named above so the model can copy exact unchanged values on the stateless turn, explicitly cancels earlier long-text instructions for the overflowing strings and tells the model to write brand-new short text instead of lightly editing previous long strings, and pairs measured-vs-limit counts with a conservative byte/word safety target (~32% of the string byte limit, word estimate `byteTarget // 8`, and ~70% of the recipe byte limit) so shortened strings stay well below 1024 UTF-8 bytes. Step-detail edit hints likewise cancel earlier long-step-length requests and give per-slot concrete target bytes/words (~32% of `maxBytes`) next to `maxBytes`. Bridge `op='verify'` (`verifyRecoveredProposal`) verifies claim/sidecar/draft/policy/recovery digests and revalidates the whole plan (`compileSpecifications` plus canonical original-unit comparison for adaptive; `compileSlices` + `decodeRecipe` for ordinary; `decodeRecipe` + positional criteria check for v1). Authority-pinned field overflows (e.g. `exclusions`, `obligations` or `cases` size that cannot be shortened without changing authorized facts) block pre-claim as `SPEC_CAPACITY` `not-eligible` (`correctable: false`, 1 send, 0 claim, permanent `specification-block`).
   In both shapes, `GraphStore.previewOrdinary` (or `previewV1`/`compileInitialV1` or `compileRetained`) on the supervisor's `op=decide` revalidates the returned full plan with the real candidate/baseline/mode or sealed ledger before any binding. Any second invalid answer, stop/timeout after claim, unparseable proposal JSON or failed verification stops permanently (`spec.correction-exhausted`, `spec.correction-uncertain` or the specific `spec.*` verification code — all classified `specification-block` by `retry.ts`) after at most two sends — never a format retry or third send afterwards, never a partial plan, and still requiring the supervisor's normal `op=decide` approval. The bridge writes each JSON reply with synchronous `writeSync` to completion (never truncating >64 KiB rebuilt canonical replies on pipes), and any recovered plan answer above 128 KiB (131,072 UTF-8 bytes, the retained-answer read limit) is refused with `SPEC_CORRECTION_EXHAUSTED`.

**Design-verified partition behavior:** `lib/implementation-spec/partition.ts` `verifyPartition` mechanically checks FR-5 conservation (obligations multiset, artifacts/cases/exclusions/decisions, disjoint write-set union equal to parent paths, predecessor/cycle constraints, unchanged proofs/`done` predicate/unaffected units, bounded unique child IDs) and full recompilation against the frozen ledger. Two independent compiler bindings prevent a safe multi-child partition today: `compilePlan`/`step-plan-validator.ts` bind one `checkId` per proof unit (split children sharing the parent `checkId` fail step check authority, and changing `checkId` violates frozen checks), and downstream `compileRetained` compiles against `sealedLedger(decision.sealed)` via `compileSpecifications` which requires exact original unit IDs and unit count. Production hints are therefore topology-compact-only and split-shaped submissions fail closed before implementation with zero partial plans.

**Diagnostic meanings and dispositions:** `SPEC_CAPACITY` with `kind` `recipe_bytes`, `string_bytes`, `list_count` reports a measured output overflow (`utf8_bytes` / `canonical_bytes` / `count`, `actual` vs `limit`, `unitId` and safe `field` path); `execution_budget` (`budget_units`) reports insufficient budget/headroom and is never correctable. Terminal `VM execution failed: spec.capacity`, `spec.correction-exhausted` and `spec.correction-uncertain` map to `spec.capacity`, `spec.correction-exhausted` and `spec.correction-uncertain` settlement codes, all classified by `retry.ts` as permanent `specification-block` (never `op=retry`, transient replacement or model-chain failover). Attempt diagnostics (`kind: spec_recovery`) record stage, bounded reason, limit/actual, remaining budget dimensions, `disposition` (`not-eligible`, `no-budget`, `claimed`, `corrected`, `exhausted`, `uncertain`), outcome and accepted partition child count without raw replies.

**Rollback (new runs only):** set `PI_WAVE_SPEC_RECOVERY=0` in the supervisor environment before new `op=init` calls (or pass `implementationSpec: false` to opt out of implementation specifications entirely). `PI_WAVE_SPEC_RECOVERY` is checked only when previewing/initializing new runs; `GraphStore.specRecoveryPolicy(runId)` and bridge `verify` do not read it, so runs already frozen with `specRecoveryPolicy` keep their validation and enforcement until normal `/graph prune`. Never delete markers, edit graph definition rows, or reinterpret/resume an existing incident run under new semantics.

### Offline ambiguity experiment

Run `node --experimental-strip-types --test test/spec-experiment.test.ts` from the package directory. The control A mixes test and later implementation; B removes the later instruction; C adds the validated recipe; D changes only effort from Max to Low. Never use A for production. This test harness sends nothing. Separately authorized live verification on `alibaba/deepseek-v4.1-flash-1214` (80 pre-registered trials, 20 per arm, offline guest proof worker, 180 s cutoff) gave A 0/20, B 0/20, C 15/20, D 16/20 pass-primary: B→C recipe effect Fisher p = 7.71×10⁻⁷; C→D effort effect inconclusive (p = 1.0). Live A/B/C/D remains an explicit per-run experiment, not a default dependency.

Before any separately authorized measurement, register the repeat count, minimum meaningful difference, uncertainty method and decision threshold. Rotate A/B/C/D starting positions across repeats. Freeze model revision, adapter, source, context, tool and disposable guest proof. Allow one submission request per trial, no retry, with a 180-second submission cutoff. Measure elapsed times monotonically. Compare A to B and B to C separately; require the registered improvement without ownership or correctness regression. Record prompt size and cache differences. A D-only gain does not establish a recipe benefit. Never adjust routing from this result.

`report` in `test/support/spec-experiment.ts` groups synthetic rows by arm. It returns started, verified, schemaValid, missing, providerErrors, timeouts, rate and a 95% Wilson interval. Every start counts, including failed and late submissions. Empty arms have null rates and intervals. Timing and token metrics report observed count, missing count and total; proof time is separate from submission time. Keep planning and end-to-end duration in a separate full-flow benchmark. Retain only sanitized metrics, arm IDs, digests and outcome codes, never raw replies or programs.

## Offline capability recovery

Browser, actions, pinned MCP tools and sharing have no user-facing enable switch in this increment. Their host contracts are exercised with offline fixtures only. An absent confined renderer returns `browser_unavailable`; do not fall back to a desktop browser. Public read permission is not submission permission. Deny a mismatched preview and prepare a fresh one. An expired or revoked plan cannot be replayed. Keep the private action database across restarts: for `unknown`, check the recipient's records independently and reconcile manually before any fresh intent. Never clear a claim by deleting state or retrying a graph step. Stop incompatible active work before downgrade; keep receipts and policy separate from temporary workspaces.

## Local web policy

Approved public reads skip robots.txt entirely. The reader requests only the approved content route. Domain approvals, source grants, TLS checks, navigation intervals, request limits and site access controls still apply.

In the interactive Pi terminal use `/wave-web status`, `enable`, `disable`, `mode ask_once`, `mode allow_all`, `list`, `add HOST`, `remove HOST` or `pending` (each with the `/wave-web` prefix). The initial state is disabled. `ask_once` approves only exact hosts across projects and future runs, until removed. `allow_all` requires confirmation and bypasses individual host prompts; removing a host does not override it. Use `disable` to stop access without losing approvals. Pending prompts expire after five minutes or when their originating process exits. Opening a second terminal does not revoke a live prompt. Review stale responses again.

The private `wave-capabilities.sqlite` lives in the resolved Pi agent directory. Unsafe permissions, symlinks or invalid storage block use. Verify ownership and owner-only permissions; don't delete a damaged store to regain access. This command stores preferences only: no reader profile, external action or guest networking is granted by this command.

## Automatic build planning

New adaptive implementation and repair steps default to **3 hours per step** (`stepWallMs: 10800000`). The enclosing attempt allows eight such steps plus ten minutes of headroom; ACPX gets another five minutes. Frozen shorter routes keep their original limits. Test, cancellation, provider-call and retry limits are unchanged.

New offline projection builds default to automatic planning. `/delegate --adaptive auto <task>` and `adaptiveBuild: {version: 2, mode: "auto"}` use the same resolver as omission. Choose `required` to refuse ordinary execution or `off` to opt out **before** starting. Branch, NAT, home, independent review, research, operations, unsupported routes, services and model-readable inputs do not receive automatic authority. Declare required services at initialization as well as dispatch. An eligible build that lacks a proof, approval or sufficient capacity stops; it does not switch modes.

For example, preview a simple build with `delegate_graph`:

```json
{"op":"preview","graph":"build","story":"locale","task":"Set the default locale in settings.json to en-GB."}
```

Preview creates neither a run nor a pending approval. Repeat with `op: "init"` to prepare. Use inline requirements or a single line naming committed UTF-8 Markdown files and optional story IDs, for example `Implement contract.md US-001`. List each ID explicitly (no ranges or exclusions). To select stories across files, qualify every ID as in `Implement a.md#US-001, b.md#US-002`. Do not mix qualified IDs with a separate list of stories. Checkmarks, fenced examples and PRD commands do not grant permission. Manual and live criteria remain pending. A simple proof uses one step. The pinned templates recognize the exact locale sentence above (also `it-IT`) and `Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.`

The legal-assistant timer slice uses this exact inline requirement (not the whole baseline story):

> Add stdlib test_hook_command_timer(tmp_path) in tests/architecture/test_hook_command_timer.py for success and exit 37, then implement scripts/time-hook-command.py --output PATH --lane base -- COMMAND preserving literal argv, cwd, environment, stdio and status with exclusive 0600 JSON (lane, elapsed_ns, exit_code); refuse existing and in-repository outputs before execution.

Use a pytest-compatible function taking a Path, no external imports, and assert on a wrong exit code. The verifier runs it in a scratch project with an external temporary directory. The report must use monotonic elapsed nanoseconds and contain no other data. This does not run hooks or authorize any live calls. Catalog changes invalidate previous preparation pins.

- **Needs clarification:** correct the selection or requirement. **Needs approval:** after init, open `/graph approval <id>` in the local Pi terminal. For a novel JSON property requirement, enter e.g. `{"path":"settings.json","property":"enabled","equals":true}`. Inspect the complete rendered fixture, controls, assertions, limits and digest. Approve only a check that proves the selected criterion. Skip leaves it pending; deny blocks it. Arbitrary verifier scripts are not supported. Repeat the same init or `/delegate` request with the same policy. A different root, revision, inputs, selection or policy requires fresh preparation.
- **Revocation:** `/graph approval <id> revoke` invalidates that preparation. Novel receipts expire after 86,400,000 ms. Denied, expired, changed or revoked authority cannot be repaired by dispatching an ordinary worker. A genuinely revised requirement or new check needs a fresh authorized preparation. Private approvals live in `automatic-approvals` under the Pi agent directory, separately from graph pruning. Never copy or edit them to resume a run.
- **Planning:** review the retained Thinker assignments and compiled steps, checks, ownership and fallback. Accept with the delivered `payload.digest` only. Dependent changes and overlapping paths stay together. The default profile is `narrow`; `PI_WAVE_ADAPTIVE_PROFILES` accepts JSON maps `byModel` and `byTask` with values `narrow` or `cohesive`. Grouping requires every reachable route to fit, with smaller checked fallback leaves. A capacity refusal calls for smaller independently verifiable scope, not higher budgets. Mandatory token caps are unsupported. RED is transitional; terminal checks must pass.
- **Interruption:** use status, watch or worker views to inspect progress. When a valid attempt-matched adaptive sample exists, terminal failure notices and terminal worker viewers also render the same I progress line from the frozen automatic facts and that sample (retained `evidence/<runId>/adaptive-<binding>/vm-progress.json` or the attempt's own `acpx` sample before cleanup); failure notices omit the extra line when no valid sample exists to stay within terminal layout budgets, while terminal worker viewers show `verified ?`. Model-facing failure reasons and recovery instructions stay unchanged. Neither a stream heartbeat nor queued guidance proves a checkpoint. Only a graph-authorized replacement of the same operation can replay a verified prefix. `PI_WAVE_ADAPTIVE_RECOVERY=1` must grant recovery; v2 `recovery: "reverify"` alone does not. Use `recovery: "off"` to decline. Replay charges existing spend, rebuilds from frozen source and reruns the checks in clean guests. If binding, cleanup, permission or budget is missing, inspect the refusal; do not import files or restart to reset limits. A failure before any verified step has no replayable prefix; request a fresh authorized run. Repairs instead use the authorized current base and fresh proof. If the repair report exceeds the shared read or model limit, request narrower findings rather than truncating the evidence. Review, test, audit and publication remain separate.
- **Rollback:** set `PI_WAVE_AUTOMATIC_BUILD=0` for new requests. Preserve v2 readers and evidence; drain or cancel in-flight runs before removing writers. Never downgrade a frozen plan. Private step evidence stays under `evidence/<runId>/adaptive-<binding>/` until prune. A failed archive blocks destructive cleanup: keep the attempt directory and resolve the retention error. Never overwrite conflicting evidence. Offline guest tests with scripted providers establish no live reliability claim. A live pilot needs separate consent for the exact revision, routes, spend, trial count and provider access.

**Manual v1 compatibility.** `adaptiveBuild: {version: 1, enabled: true}` still requires named check fixtures at offline projection init. Pass `payload.slices` with `steps` and `payload.manifests` keyed by slice ID. Each manifest maps criteria to check ID lists in `required` and check IDs to `{fixture, digest, expectedExit, assertions}` in `checks`. Use frozen names and SHA-256, never worker commands. Only initial implementations use steps; feedback repairs are ordinary and no previous attempt is imported. Explicit v1 false remains ordinary. Historical unmarked runs never acquire automatic authority.

Repository paths in branch and projection builds must be NFC UTF-8 (256 bytes per path, 255 per segment). Letters and decimal digits may be Unicode, as in `Cáceres.json`; punctuation is limited to dot, underscore and hyphen within segments. Reserved names and ambiguous inventories remain unsupported.

pi-agent-wave gives Pi a durable, evidence-gated delegation graph. New dispatch is VM-only. This development build requires headless dispatch on Apple silicon. See [Restricted VM dispatch](#restricted-vm-dispatch) before use. Legacy AgentFS, Herdr, Claude and Codex instructions below are historical, not fallback options.

### Per-call deadlines on adaptive implementation (Slice 1, opt-in)

Governed adaptive `implement` steps can opt in to per-call model deadlines with `adaptiveBuild.callPolicy` at `init`/`preview` (v1 and v2 automatic policies; omitted `callPolicy` leaves the frozen policy, envelope and digests byte-identical). Fields and Slice 1 defaults are `normalMaxMs: 600000`, `finalMaxMs: 180000`, `minUsefulMs: 15000`, `reapMaxMs: 5000`, `finishReserveMs: 60000`, `maxFinalCalls: 1` (all positive safe integers, `maxFinalCalls` fixed at 1, `minUsefulMs` no greater than either call budget, no unknown keys). Wave normalizes the policy, computes its canonical SHA-256 `callPolicyDigest` and binds both into the frozen policy and adaptive envelope; `vm_dispatch` and `ChainVerifier` refuse a mismatched digest before execution. Per-call leases sit inside the step and attempt budgets and never extend the 3-hour step clock. Implicit provider SDK retries are disabled for governed requests so each request holds one charged lease.

Each launched call is charged one `debit('calls')` and appends an exact-key `call_open` followed by exactly one `call_closed` carrying `stop`, `cleanup` (`confirmed` or `unconfirmed` for `call.cleanup_unconfirmed`) and `response` (`returned` or `discarded`). An unexpected transport/provider `ProviderFailure` intentionally leaves that trailing call unclosed and settles through the legacy `UnfinishedProviderCall` path, never as a `callPolicy` stop code. When a normal call times out and its guest process cleanup is confirmed, the broker makes at most one FINAL submission inside the remaining step and finish reserves (`maxFinalCalls: 1`); a valid normal answer suppresses FINAL, and FINAL never opens another exploration, tool, read or check cycle. Unconfirmed cleanup, cancellation, an elapsed step/attempt cutoff or insufficient remaining capacity (`call.insufficient_capacity`, checked before charging the call debit or spawning a child) forbids FINAL. FINAL output still goes through the unchanged source preflight, protected-asset/rename rules and implementation-spec validation; a FINAL syntax or preflight refusal ends `final.invalid_response` and spends no extra syntax correction.

A paired terminal stop settles as `VM execution failed: <code>` with primary code `call.deadline`, `final.deadline`, `call.insufficient_capacity`, `final.invalid_response`, `final.missing_evidence` or `call.cleanup_unconfirmed`. When an earlier normal call timed out, `final.deadline` and `final.invalid_response` also carry secondary `call.deadline` (shown as `; secondary: earlier normal call deadline exceeded; output discarded`). All six codes are permanent failures: they never become provider retries, model chain advancement or a FINAL retry. An unclosed trailing `call_open`, duplicate `call_closed`, wrong policy digest or discarded-call output fails journal pairing (`adaptive_call_pairing` / `UnfinishedProviderCall`) and never produces a candidate. This contract applies only to governed adaptive `implement` calls with frozen `callPolicy`. Non-adaptive/host/advisory calls, clean-restart consent and default-on rollout are outside it (no follow-up work is implied); progress telemetry, shared projection and alert delivery stay governed solely by the progress reliability contracts.

## Failed VM debugging evidence

Inspect `untrustedDebugEvidence` in the private `failure-<operation>.json` named by the supervisor. Manual `op=collect` can also return this field for a candidate-less capture with a matching private bundle. Inspect the retained file first; do not retry just to view it. Automatic notices and progress do not stream code. `broker` shows where execution failed, while `settlement` records later collection errors. For example, `snapshot.unknown-key` means an indexed request named no available text entry; `snapshot.invalid-offset` means the position was outside that entry. An invalid key or offset rejects the entire read batch and charges its requested reads. If the single proposal correction remains, the worker gets the failing item number and guidance to use exact inventory entries or proceed without the read. No host paths are searched. A missing `.execution` is not proof a guest program ran. Only a recognized terminal broker error can supersede missing execution or an ambiguous launch, never a failed integrity check. Unknown host exceptions omit arbitrary arguments. `checks` and `execution` can contain the proposed Python program, exit status, combined guest output (including tracebacks), and a unified diff of available owned text against the frozen source. A failed program's tree cannot enter staging. A zero exit status alone is not a candidate.

Evidence is best effort. Checks capture up to 4096 bytes; final programs up to 65536 bytes. Output at the capture boundary may be omitted to avoid partial secrets. Text fields are capped at 65536 characters plus an omission marker. Binary, oversized or unavailable changes, missing authenticated returns and failed diagnostic writes can leave incomplete evidence. No retroactive recovery. Diagnostic records mask known attempt credentials, common encodings, credential patterns and common host paths before retention. This does not sanitize private execution inputs or the journal, guarantee detection of arbitrary secrets, or make the bundle safe to publish. Treat all output as untrusted data. Review and minimize any excerpt before attaching it as a frozen input; never execute it on the host.

`VM settlement refused` includes a safe validation code. For example, `inventory.missing-owned-edit` means the stopped tree contained no eligible owned change, `inventory.unowned-change` means a change fell outside ownership, and `journal.tree-digest` means the stored tree failed integrity validation. `validation.unknown` is deliberately nonspecific. A response alone does not establish any of these causes or authorize a retry.

### Provider proposal failures

`Invalid proposal: text + toolCall; correction rejected` is an example, not a reconstruction. Expand the notice or open the worker detail to see, for example, call 3 returning two non-thinking blocks, a one-block correction request and call 4 failing again. The single correction happens inside the attempt. It does not grant a retry. `No candidate` describes settlement, not validation. A later timeout or guest failure stays primary; `Earlier history` is context only.

Wave shows at most the last two events and the first three block kinds per event. `256+` is a lower bound. Zero non-thinking blocks and one unsupported block are distinct failures. `Invalid provider proposal; detail unavailable` means the terminal cause is known but the shape isn't. Missing, mismatched or incomplete evidence cannot prove zero rejections or recover past responses.

Under the graph home, `evidence/<runId>/failure-<operationId>.json` may contain `proposalDiagnostic`; `evidence/<runId>/proposal-<attemptBinding>.json` is keyed by the SHA-256 of the attempt key. Graph prune removes these records. Measurement and matrix reports use private `proposal-diagnostics/<runId>/<attemptBinding>.json` relative to the owning evidence directory, not scratch. Remove those exports manually with that evidence when no longer needed. Do not publish private bundles or feed diagnostic text to workers.

Each paid run needs explicit consent for the exact routes, limits and trial count. Incomplete evidence blocks certification. To roll back, disable experimental guidance first; if diagnostics regress, revert producers and readers together, preserve old records and coarse labels, rerun compatibility and policy controls and require a separately authorized DeepSeek 1214, Qwen 4 Max, Codex and Claude matrix before rollout.

#### Offline proposal replay (source checkout only)

From the package directory run `node --experimental-strip-types --test test/proposal-replay.test.ts` for deterministic synthetic cases, or `node --experimental-strip-types test/support/proposal-replay.ts /absolute/private/replay` to recompute private JSON metrics. Neither command starts workers or contacts providers. Replay checks retained facts, not raw responses; it cannot recover the historical shape.

Use a private tree (directories 0700, files 0600, no links). Put one intact US-002 matrix directory per matched repetition at `baseline/1/`, `baseline/2/`, … and, for a guidance comparison, `candidate/1/`, … . Each contains `pi/`, `qwen/`, `codex/`, `claude/` and their sibling `<slot>.json` certificates. Both `pi` and `qwen` use the Pi adapter. Each child has its own repeat 1. Keep failed slots and missing routes in place; do not renumber successes. Both `summary.json` and `summary.md` must match the report; neither adds a trial. Matrix certification and replay require exited attempts without a terminal cause, complete coverage, at least one validated reply per attempt, no unvalidated calls and no unresolved rejection or correction. A direct measurement without a matrix certificate cannot qualify.

Freeze the workload, exact approved routes, timeout in milliseconds, repeat count (1–1000), fixture and production SHA-256 values independently of results. Place `plan.json` beside `baseline/` (illustrative placeholders; replace with actual values, omit `candidate` for baseline only):

```json
{
  "models": { "pi": "alibaba/deepseek-v4.1-flash-1214", "qwen": "alibaba/qwen4-max", "codex": "openai-codex/model", "claude": "claude-code/model" },
  "repeats": 1, "runTimeoutMs": 1200000, "fixtureSha256": "<64 lowercase hex>",
  "baseline": "<Phase A digest>", "candidate": "<changed source digest>",
  "target": ["text", "toolCall"],
  "consentVerified": false, "offlinePassed": false, "independentReviewPassed": false,
  "cleanupVerified": false, "sourceDiffVerified": false
}
```

`target` is a synthetic example of an exact ordered `blocks` shape (zero to three kinds). The flags are external attestations, not grants. Set true only with independent records covering every trial: prior route/repeat/spend consent, offline gates, privacy/completeness/policy review, cleanup, and verified fixture/limits/source identity with only the intended intervention differing. Artifacts cannot prove these checks or costs.

Exit 1 blocks review. Inspect `blockers`, route `trials` and `gaps`: ratios use verified observations only, `N/A` means no denominator, and incomplete coverage never qualifies. Cancellation probes are not research runs. Exit 0 recommends diagnostics only when the baseline passes without reproducing the target, or operator review for a matched reduction with equal per-route validated totals, no route regression and clean matrices. Neither is rollout authorization or a reliability guarantee. Keep output private.

### Live transcript

Worker tabs and inline agent detail show the current call’s newest safe output separately from progress: the `request` (system prompt, messages, tool schemas, sampling), `reasoning`, public `text`, `tool` calls with arguments, the `proposal` envelope and check/service exchanges. The request appears before the response; even a rejected proposal can appear. This is untrusted display-only data, never a result. Credentials and host paths are redacted, terminal escapes and bidi overrides stripped. Reasoning stays out of retained capture. A blocked preview never stalls the provider.

**Reading the clocks.** `stream` measures time since the last provider event, `live text` since the live displayable body changed and `milestone` since the last confirmed workflow step. Unknown or unavailable does not mean zero. Events can arrive without displayable text: unfinished lines and possible secrets wait for a safe boundary, and a CLI call may show only the request and final response. Silence alone does not establish a stall.

**Worker tab keys.** ↑/k and ↓/j pause and scroll one snapshot; g pauses at its oldest retained row. Reaching the bottom stays PAUSED. Clocks and live collection continue; `live buffer advancing` means the newer body differs. G or End resumes LIVE at the latest retained tail on the next redraw, even if the provider is idle. A new call clears the snapshot. Reopening reads the current private snapshot, not previous calls. Stale and post-finish updates are ignored. Inline detail adds no global shortcuts.

**Limits and missing text.** Per entry, request/proposal/tool retain up to 16384 UTF-16 code units, text/reasoning 8192 and checks/services and their returns 4096. The window holds at most 48000 units, 256 fragments and 104000 serialized bytes. `older output omitted` means the oldest safe output rolled off. `some content omitted` means an unsafe or oversized unit was withheld (unfinished input is bounded at 65536 Unicode scalars per kind). Later safe output can still appear. Legacy attempts may show only a `truncated` prefix and `live text unknown`. No key can reconstruct missing text.

The native provider adapter forwards previews without a per-call byte budget and closes reasoning and text modes with terminators at block boundaries. A full preview pipe drops only the affected frames without disabling later frames, and the terminal viewer redraws in place from cursor home with per-line and trailing erase (never a full-screen clear). Stream events can continue without new live text. The rolling window covers only received frames. Ambiguous internal tabs can cause an entire line and its folded continuations to be masked.

**Rollout and rollback.** Ship the writer, reader and viewer together; verify with a fresh synthetic attempt. No migration is needed. To roll back, revert only those feature changes and their documentation together. Leave private attempt files and graph state untouched and verify older snapshots still render.

VM progress is available in status, watch, the agent list and worker tabs. `vmProgress` on a watch row is an optional attempt-local snapshot; `at` is milliseconds since epoch, not a heartbeat. The clock advances locally. Calls count provider requests, not graph attempts. During a streaming request, the last stream event (including a tool delta) has its own age, independent of the last broker milestone. `no stream event yet` means an observer is ready; `stream activity unknown` means no usable observation, including buffered providers. The private `vm-activity.json` holds just attempt digest, call and event time. Activity cannot extend a deadline or establish liveness. Indexed reads include repeats; inline snapshots offer no reads. A correction consumes the existing proposal correction, not a graph retry. Submission is not acceptance. Missing telemetry means no progress reported; live output and terminal results remain separate. Reconnecting while the attempt is active reads its latest private snapshot.

### Progress diagnostics

All five surfaces — `/graph status`, `/graph watch`, the agent list, inline agent detail and the separate worker viewer — render one shared projection (`lib/worker-progress-projection.ts`, `projectWorkerProgress(facts, now)`) of the same captured instant, so ages and labels agree everywhere. The headless owner observes progress through its existing automatic-collection sweep (`lib/auto-collect.ts`); no new timer is added. Herdr workers keep their pane rendering; the headless progress gate (`activeProgress` in `lib/vm-progress.ts`) applies only to headless attempts.

**Work detail.** Beside the base milestone (`vm-progress.json`), an attempt may publish an optional `vm-work.json` (at most 8192 bytes) describing the class of tool work, command outcomes, remaining read/check/time budgets and any existing adaptive intervention. The reader (`lib/vm-work.ts`) is strict: unknown fields, unsupported versions or a sequence that does not match its base generation are refused, and the detail degrades to unavailable without hiding the valid base sample. Detail names work classes, not file contents. Both versions 1 and 2 are readable. Version 2 separates started calls from real returns, offered tools from prior use, and transport success from command exits (zero, nonzero or unknown). The `/8` denominator applies only to legacy indexed reads. V2 inspection shows measured byte, check and time balances at the sample. Unknown is not zero. Adaptive steps show measured limits, ordered crossings, queued versus delivered guidance, requests, stop reason and verified checkpoints. None is a graph decision.

**Anomaly rules.** `lib/progress-anomaly.ts` classifies one observation at a time, in this priority order: terminal outcome, telemetry uncertainty, overdue tool, repeated action, provider quiet, active without work, normal. Shipped defaults (`defaultAnomalyPolicy`):

| Rule | Condition | Default |
| --- | --- | --- |
| `telemetry_unavailable` | no valid sample since verified launch, or repeated invalid reads | 60 s (`telemetryUnavailableMs`) |
| `overdue_tool` | an active tool past its known deadline | deadline from the producer |
| `repeated_action` | consecutive equivalent no-advance operations (`same_read`, `same_failure`, `same_refusal`), from first to last completion, excluding subsequent idle time | 3 (`repeatedActionCount`) spanning 60 s (`repeatedActionSpanMs`) |
| `provider_quiet` | provider phase, available stream observer, no stream event | 120 s (`providerQuietMs`) |
| `active_without_work` | fresh stream, no distinct observed advancement, completed calls since last work | stream fresh within 30 s (`streamFreshMs`), 180 s without advancement (`noAdvancementMs`), 3 calls (`callsSinceWork`) |

A successful refresh of an identical generation is valid even during a long wait. A failed refresh shows uncertainty immediately. The 60 s window controls notice eligibility, not whether old data is current. An activity event must belong to this call and fall between its start and the capture instant; an adaptive update does not restart the call. A clock reversal or jump over 300 s (`clockJumpMs`) resets confirmation. An alarm requires a second consistent observation before it notifies; an existing hard stop or pending adaptive guidance takes precedence over advisory text. None of this changes dispatch, retry, acceptance, graph state or provider input.

**Episodes.** The trusted owner keeps one private state file (`vm-episodes.json`) and exclusive claim receipts (`vm-episode-claim-<key>.json`) inside the attempt directory. Each episode notifies at most once on opening, escalates once for a distinct higher-severity cause, and may send one optional recovery notice when a delivered episode clears through observed work. No notice is sent after cancellation, and an ambiguous claim left by a crash suppresses redelivery. Claims are made only by the owning supervisor session, never by a viewer or the guest. These files expire with ordinary attempt cleanup; no reaper exists.

**Alert delivery is off by default.** `PI_WAVE_PROGRESS_ALERTS=1` is necessary but not sufficient. Delivery also requires an in-session notifier that can recheck eligibility under serialization with result publication and explicitly acknowledge acceptance. Pi's current void UI callback cannot do that, so the built-in collector suppresses live notices even when opted in. Use the isolated recording sink for verification. Leave it unset or `0` during remediation; enabling it requires separate rollout approval. Muting does not affect rendering, classification or budgets. A claim records an attempt, not a receipt. Only explicit notifier acceptance sets `deliveredAt`; this does not prove a human saw the notice. Muted or ambiguous openings are not replayed. A new quiet period in the same call requires positive recovery first.

**Stale state.** Only a current read can diagnose a worker. `vm-progress-boundary.json` lets a fresh tab reject a regressing generation, a changed milestone at the same sequence or a regressing stream timestamp. It is not a replacement sample. A broker `finished` or `failed` milestone ends live diagnosis; await graph capture for the outcome. Missing or inconsistent work detail never hides a valid base.

**Troubleshooting.**

- `no progress reported` means no valid base milestone exists for the attempt — not that the worker is stalled. A silent worker with a valid base still renders its last milestone and ages.
- `not_yet_reported` is the startup window. `unavailable`, `invalid` and `stale` identify missing, rejected or regressing telemetry. Check the current attempt and private file permissions; do not treat these labels as a failure verdict.
- An unsupported or corrupt `vm-work.json` degrades the detail to unavailable; the base milestone keeps rendering. Legacy milestone-only attempts are normal and show no work detail.
- Diagnostics live in the private attempt directory: `vm-progress.json` (base milestone), `vm-work.json` (optional work detail), `vm-activity.json` (stream event time), `vm-progress-boundary.json` (rejection fence, never a current sample), `vm-episodes.json` and claim receipts (owner-side episode state). They are observation-only and never enter staging or the guest workspace.

**Upgrade and rollback.** Deploy the dual-version reader and default-off sink before the v2 writer. Preserve active and unresolved claims. For a downgrade, explicitly set `PI_WAVE_PROGRESS_ALERTS=0` **before** restoring an older binary: its unset default may enable notices. Revert optional detail production first. Retain the safe-integer counter repair while long attempts are active; the historical reader tolerates additive fields but rejects counters above its old limits. Never rewrite historical run records or delete claims to force a notification.

This document is the reference for installing, configuring, and operating the package. The repository root README covers the product overview and the Air journey.

For reasoning-capable `openai-codex` models, VM requests use `low` when thinking is off or omitted. Explicit effort settings keep their existing mappings.

For Codex, `stream failed: no-response` means no response or stream callback was observed; it does not diagnose a network failure. `incomplete` means a callback was observed but no successful result followed. `event` reports an allowlisted error code or `unknown`. These labels omit provider messages and do not change retry policy.

## Native proposal compatibility

After thinking blocks are excluded, one native tool call may have one text block before or after it. Only the call is validated for execution. Wave never falls back to the text if the call fails. Multiple calls or extra blocks still fail. JSON-only transports still require a single text envelope.

## Before dispatch

Unless the operator specifies the graph, choose build for changes, research for findings, or operations for authorized commands with checkpoints. Outside automatic builds the supervisor decides how many implementation or search workers to request through `payload.slices`. For automatic builds review the compiled grouping and use `payload.digest`. Keep dependent changes in one slice; split independent work only when the benefit outweighs coordination cost. Explain the count in the plan decision reason. Schedule offered siblings within capacity and wait for the join. This is planning guidance, not a concurrency setting. It does not change mandatory roles, command counts, frozen model selection or retry limits.

Use `dispatchWorkspaceRoot` alone for repository work, or omit both roots to use the current checkout. Supplying both roots fails before capture. To build against the entire home directory, start outside a checkout and specify `workspaceRoot` only. Alibaba native chat requests with tools set `parallel_tool_calls: false`; multiple returned calls still fail validation and receive only the existing correction budget.

In ordinary repository builds, `buildInput` gives the base Git revision, source snapshot SHA-256 and projected paths. The snapshot covers supplied source, not a worker’s proposed edits or named inputs. Accepted report pages link `attemptKey` to `buildProof` (revision, snapshot hash and ordered check statuses and hashes). A null proof means unavailable. Compare check numbers only within one attempt. Recheck disputed output when possible: hashes do not show what was printed. The audit evaluates the evidence independently; `GREEN` is a test verdict, not an audit verdict.

For new ordinary runs, use a registered Codex or Claude model or declare both `contextWindow` and `maxTokens` on the selected catalog entry. Wave freezes these values at initialization. `workflow_capabilities_missing` means the selected model has no valid pair; correct its catalog and start a fresh run. For `workflow_context_too_large`, shorten the named section or start a run with a larger window. Admission compares UTF-8 bytes against the window less the output reservation; it does not enforce provider output limits.

Optional `wave-workflow-skills.json` in the agent directory is a version 1 JSON object with a `skills` array. Each entry declares `name`, `description`, optional `nodes`, and `documents` containing `key`, `file` and `sha256` under `skills/<name>/`. Approve only text you want sent to the model. Omit the file for no guidance. Review and audit need explicit node selection. A worker can use `load_skill` up to six times per attempt, including misses. Guidance is data, never permission to execute a script.

The assignment includes up to 8 KiB of serialized history. Use `read_files` with the listed report or history key and a character offset to read more. The eight reads are shared with snapshot files, not a separate allowance; each slice returns at most 8192 characters. A listed document alone is not evidence that the worker read it.

| Request or outcome | What it means | What to do |
| --- | --- | --- |
| Independent review requiring execution | VM review is read-only: repository build init with `reviewPaths` and `evidenceOnly:true`, no terminal, named inputs, services or briefs. | Use an ordinary build with a test step for execution. Never report static inspection as executed tests. |
| Host command, arbitrary host path or undeclared resource | Worker programs run in the VM, not on the host. Ordinary workers can use explicitly authorized services. | Freeze named inputs at `init`; inspect them with `run_check` at `/inputs/<name>`, not `read_files`. |
| Dispatch precondition or ownership refusal | Not a transient provider failure. A pre-launch block is not a failed worker attempt. | Fix the named prerequisite before dispatch. Start a fresh run to change frozen scope; feedback cannot widen ownership. |
| Denied authorization | Permanent approval block. | Stop and ask the operator. Do not retry or switch models. |
| Negative verdict vs transient failure | A valid verdict is evidence, not a provider failure. | Accept credible build review `FAIL` with findings for repair. Use `retry` for eligible failed or interrupted attempts on the frozen route, not for verdicts. |
| Candidate mismatch | Caller precondition failed; no worker failed. | Inspect `status` and retained evidence before issuing a new action. |

### Bind the reviewed candidate

For `integrate` (including rollback) and `decide`, reuse the generated action's top-level `candidateId`, never an ID from answer text. An exact match or omission leaves all normal gates in force. For a publication retry use the accepted audit candidate, not a coding candidate.

Suppose the operation retained `C`. These are field examples for an otherwise valid request:

- `"candidateId":"C"` binds the action to the reviewed candidate.
- Omit the field for compatibility without that check. Neither `null` nor an empty string means omission. `correct` still requires the ID.
- `"candidateId":"c"` fails with `[candidate_id_mismatch]` before any change. Inspect `status` and retained evidence, then rebuild the action for the candidate you verified. Do not drop the field to bypass the refusal. If no candidate was retained, any supplied ID fails.

## Independent review and dispatch

For a closed question, call `delegate_graph` from the repository root, for example:

```json
{"op":"init","graph":"build","story":"coverage-review","task":"Inspect the exclusion change and state limitations without running tests.","evidenceOnly":true,"reviewPaths":["scripts/check-changed-coverage.sh","tests/architecture/test_hook_gates.py"],"modelPolicy":{"kind":"auto"}}
```

This creates a separate review, never a shortcut in a running build. Include relevant untracked files. Wave snapshots HEAD and the before/after bytes and executable bits of 1–128 named regular files (32 MiB combined), including deletions. VM dispatch requires `evidenceOnly:true`: the reviewer reads frozen UTF-8 before/after text, not a working tree. The complete task including evidence and any prior report must fit in 48,000 bytes.

Use `op:next` with `compact:true` and the run ID. Send each `actions[].dispatch` unchanged. Pass a non-null `after` back to `next` for another page; request a fresh page if the cursor is stale. Omit `compact` for operation details. A null revision denotes a workflow without a frozen review. A launch marked for reconciliation may already have started: inspect its records before taking further action.

Wait for collection. Verify the cases, commands, findings, results and limitations. The report must include `REVISION: <digest>` and end with `VERDICT: PASS` or `VERDICT: FAIL`. Accept a credible report with `op:decide`, its verdict and a reason. FAIL records findings; neither outcome substitutes for build gates. Check `op:status` before reuse: a historical result is not approval. A digest covers named inputs only and cannot lock out external editors. An identical request returns the latest review in that story and workspace if it still matches. To replace it, authorize the changes and supply `previousRunId` at init. The reviewer must repeat checks, including unresolved regressions; a report retained at replacement time accompanies the request.

Optional `autoDispatch:true` on `decide` authorizes the owning session to dispatch fresh read-only successors when that decision advances the node. It does not decide, retry, authorize services, integrate or commit. Restart reconciles unclaimed work for that session. Stop on blockers and resolve them explicitly. Default dispatch remains manual.

## Contents

| Section | What it covers |
| --- | --- |
| [Requirements](#requirements-and-compatibility) | Tested Pi, ACPX, AgentFS, and pi-acp versions |
| [Install](#install) | Runtimes, the package, optional Herdr |
| [First run](#first-run) | Restart, enable an adapter, start a run, watch it |
| [Configure](#configure) | Initializer, doctor, migration, environment variables |
| [Workspace preparation](#automatic-workspace-preparation) | Approve host dependency installation once; readiness and dispatch blockers |
| [Environment and storage](#environment-and-storage) | Every variable the package reads and where it writes |
| [Commands](#pi-commands) | `/delegate`, `/graph`, `/failover` |
| [Tools](#tools) | `delegate_graph`, `questionnaire`, cmux hooks |
| [Result contract](#result-contract) | `runtime-v1`: retained answers, audited changes, explicit decisions |
| [Graphs](#graphs) | Build, research, operational search |
| [Worker lifecycle](#worker-lifecycle) | Agent selection, credentials, sandbox, settlement, cleanup |
| [Failure recovery](#failure-recovery) | Retry, chain fallback, parking, main-session failover |
| [Verification tooling](#verification-tooling) | Host audit, live matrix, measurement, live result probe |
| [Known limitations](#known-limitations) | What is proven, what is open |
| [Security](#security) and [Uninstall](#uninstall) | |

## Requirements and compatibility

| Component | Version | Role |
| --- | --- | --- |
| Pi | `1.8.0` (requires Node `>=22.19.0`) | Host and supervisor |
| ACPX | `0.13.2` | Worker execution for Pi, Codex, and Claude |
| Disposable Linux VM | Pinned kernel and root archive | Mandatory for new attempts |
| pi-acp | `0.0.31` | Air's ACP bridge to Pi |
| JetBrains Air | `262.834.44` rehearsed 2026-09-20 on Pi `0.85.1`; `262.579.44` rehearsed 2026-09-01 on Pi `0.84.1`; not rehearsed on Pi `1.8.0` | Drives Pi through `pi-acp` in headless mode; Herdr is not required |
| Herdr | any current release | Optional visible worker tabs |

ACPX `0.13.2` is required at registration. VM images are mandatory at dispatch. AgentFS is not required for new runs. No compatibility is claimed outside this matrix. ACPX, AgentFS, `pi-acp`, Herdr, and the ACP adapter packages are external runtimes; pi-agent-wave bundles none of them. JetBrains Air is proven by installed-application rehearsals on 2026-09-01 and 2026-09-20: `262.579.44` on 2026-09-01 and `262.834.44` on 2026-09-20, the later one covering start, delegation with real workers, progress and status, cancellation, recovery through retry exhaustion and an operator abort, a build run to a passing audit, and a second Air task reading the first task's run. The architecture, including the per-attempt execution path and what a run retains, is documented in the repository root README.

## Install

### ACPX and VM images

```bash
npm install -g acpx@0.13.2
acpx --version
```

Install images under `~/.cache/pi-agent-wave` or configure `PI_WAVE_VM_IMAGES` as described in [Restricted VM dispatch](#restricted-vm-dispatch).

Claude VM workers use Pi’s `claude-code` subscription. Sign in with `/login claude-code` in Pi if needed. Doctor checks the private Pi OAuth entry offline. If expired, dispatch registers the bundled provider with Pi’s model runtime and requests renewal on the host. Only the access token goes into a private mode-600 host snapshot, never the guest. Failed renewal blocks dispatch rather than selecting an API key or another Claude account.

### pi-agent-wave

The npm package has not been published yet. Install from a retained source checkout:

```bash
git clone https://github.com/Deviad/pi-agent-wave.git
pi install ./pi-agent-wave-new-design/extensions/pi-agent-wave
```

Keep the clone in place; Pi loads the extension from that path. After npm publication the command will be:

```bash
pi install npm:@dpugliese/pi-agent-wave
```

Do not use the npm form before the package exists in the registry.

`pi install` records the checkout path in `~/.pi/agent/settings.json` under `packages`; Pi loads the extension's TypeScript from that path at startup, so a change in the checkout takes effect after Pi is restarted, and an uncommitted checkout runs exactly as it is on disk.

### Optional: Herdr

Herdr adds visible worker tabs and `/graph focus`. Install it only if you want that:

```bash
brew install herdr
# or: curl -fsSL https://herdr.dev/install.sh | sh
herdr --version
```

Windows PowerShell: `powershell -ExecutionPolicy Bypass -c "irm https://herdr.dev/install.ps1 | iex"`. See the [Herdr installation guide](https://herdr.dev/docs/install/) for other options.

## First run

1. **Restart Pi.** Extensions load at startup.
2. **Check the tier routes.** Every worker is dispatched to the adapter its frozen model selects (`openai-codex/*` Codex, `claude-code/*` Claude, anything else Pi); no enablement step exists. Put a Pi-adapter model behind every Codex or Claude entry in `~/.pi/agent/model-routing.jsonc` so an exhausted plan quota or usage window falls over to another provider instead of parking the run. Provenance for each adapter's runtime-v1 evidence lives in [Adapters](#known-limitations) and the PRD.

3. **Check the doctor** (`node scripts/doctor.mjs` from the checkout) for the routing file, credentials and the optional Claude token.
4. **Start a run.** From a Herdr workspace in your terminal the workers get tabs; from Air or a plain terminal they run headless:

   ```text
   /delegate research where is cache invalidation triggered in this repository
   /graph watch <runId> --follow
   ```

   The run id is in the run notice and in `/graph status`. In Herdr, workers get separate viewer tabs. Use `/graph agents` for the numbered list above the editor (automatic without a viewer); press Enter to see the running worker's task, state, live output and retained answer in the terminal (with several running, Enter focuses the list and the arrows choose; a number then Enter also works), `q` goes back and then closes, Escape asks to cancel the run's workers, `/graph agents` reopens. The explicit follow view uses the same number-plus-Enter details and `q` closes it; `/graph focus` brings a worker's tab forward.
5. **Decide what a role thinks.** The tier a role maps to in `model-routing.jsonc` carries `thinking`; that level is frozen into the run and written into each worker's private settings, so a `high` tier streams thoughts (shown dimmed) and an `off` tier does not. The level applies to runs started after the change.

## Configure

Pi resolves its agent directory from `PI_CODING_AGENT_DIR`, defaulting to `~/.pi/agent`. Route inspection and failover also honor `PI_MODEL_ROUTING` (an explicit `model-routing.jsonc` path) and `PI_MODEL_CATALOG` (an explicit `models.json` path).

A local-path install loads the extension but adds no shell commands, so run the scripts through Node. After npm publication, the package binaries will be `pi-agent-wave-init`, `pi-agent-wave-doctor`, `pi-agent-wave-migrate` and `pi-agent-wave-install-ledger` (for example `pi-agent-wave-init apply`):

```text
pi-agent-wave-init [dry-run|apply|rollback] [options]
pi-agent-wave-doctor [--json] [--agent-dir <path>] [--routing <path>] [--models <path>]
pi-agent-wave-migrate [preflight|dry-run|apply|rollback] [options]
pi-agent-wave-install-ledger [dry-run|apply|rollback] [--agent-dir <path>] [--force] [--backup-id <id>] [--manifest <path>]
```

### Initializer

The initializer writes a valid `model-routing.jsonc` from the models already in your catalog. It defaults to dry-run and writes only on an explicit `apply`:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs apply
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs --agent-dir "$PI_CODING_AGENT_DIR"
```

It reads `models.json` (`--models`, then `PI_MODEL_CATALOG`, then the agent directory) and offers only ids found under `providers.<provider>.models[].id`. It never creates providers, credentials, or `models.json`.

Interactive mode prompts for one model per tier: the six public tiers plus the optional `local-fast` tier. Automation passes every required tier explicitly with `--non-interactive`; each flag takes a comma-separated `provider/model-id` chain whose order becomes the tier's fallback chain:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs apply --non-interactive \
  --tools openai-codex/gpt-5.4-mini \
  --coding openai-codex/gpt-5.6-luna \
  --test openai-codex/gpt-5.4-mini \
  --review claude-code/claude-opus-5 \
  --reasoning claude-code/claude-opus-5 \
  --long-context openai-codex/gpt-5.6-luna \
  --local-fast ds4/deepseek-v4-flash
```

Apply fails closed when an existing `model-routing.jsonc` differs or a pi-fzf `route` or `delegate-model` command would be overwritten. `--force` backs the originals up first to a private, content-addressed directory under `migration-backups/pi-agent-wave-init/<id>/`, and `rollback --manifest` restores them byte-for-byte:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs apply --force
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs rollback --manifest /path/to/migration-backups/pi-agent-wave-init/<id>/manifest.json
```

When pi-fzf is installed (detected from `settings.json`), the initializer merges `route` and `delegate-model` list and preview commands that point at the installed package's `route-picker.ts`, leaving unrelated commands untouched. Without pi-fzf the plan reports `skipped` and creates no `fzf.json`.

### Doctor

The doctor is read-only:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/doctor.mjs
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/doctor.mjs --json
```

It checks agent-directory resolution, catalog readability, routing JSONC, the six required tiers and roles, non-empty chains, catalog membership, local-model loopback validity, pi-fzf targets, package entry points, and real `policy-resolver` and `route-picker` execution. Its `route-credentials` section names the executing agent for every routed model and whether that agent's credential store is structurally usable. It also validates the host-services registry (`host-services`) and checks that each registered executable for this platform exists. It exits nonzero only on a required failure; absent pi-fzf and every host-services problem are warnings. Output redacts credential-bearing fields.

### Migration from a loose install

The migration utility moves a loose extension install aside and enables the package. It defaults to dry-run:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/migrate.mjs
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/migrate.mjs preflight
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/migrate.mjs apply
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/migrate.mjs rollback --manifest /path/to/manifest.json
```

Apply moves conflicting loose extensions to `migration-backups/pi-agent-wave/`, records a manifest, enables the package source in `settings.json`, and repairs the pi-fzf `route` and `delegate-model` commands to execute the installed package's `route-picker.ts`. The original `fzf.json` bytes are kept in the manifest. Review every dry-run before applying, and never migrate a real installation without explicit authorization.

## Environment and storage

Writable workers set `PYTHONDONTWRITEBYTECODE=1` and a private `PYTHONPYCACHEPREFIX`. A Python subprocess that removes suppression can still use that scratch directory. Removing both settings can produce unowned writes. For repository implementations rejected with `__pycache__` violations, the failure diagnostic’s `cacheEvidence` points to a private structured audit under run evidence. Treat it as sensitive: the sibling files can contain source and worker output. Snapshot, result and answer are retained together up to 64 MiB; larger payloads leave an audit with `payloadError`. Check `cacheEvidenceError` if retention failed. These files are diagnostic only and follow run pruning. No automatic replay or approval occurs.

Writable workers start with `RUFF_NO_CACHE=true` and private, disposable `MYPY_CACHE_DIR`, `IMPORT_LINTER_CACHE_DIR`, `COVERAGE_FILE` and `COVERAGE_XML` paths. When installed on the launch PATH, `lint-imports` defaults to `--no-cache` and `coverage xml` defaults to `$COVERAGE_XML` even with `-q` or `--fail-under`. Explicit `-o` wins. Other coverage subcommands and explicit import cache options pass through unchanged. The launcher appends `-p no:cacheprovider` to inherited `PYTEST_ADDOPTS`. Use `coverage xml -o <owned-path>` for a report that must ship. Absolute paths, module invocations and environments that put their own executables first bypass the wrappers. Coverage versions supporting `COVERAGE_FORCE_CONFIG` still use private XML output in these cases. This overrides the project's XML destination, not an explicit `-o`. In those cases pass `--no-cache` to `lint-imports` and `-o "$COVERAGE_XML"` to `coverage xml` for disposable reports. Use `grimp.build_graph(..., cache_dir=None)` for independent negative checks. Report results before settlement: scratch is not part of the candidate. Commands can override these defaults; unowned cache writes still fail settlement. Check the retained diagnostic `reason` for the first failure and the attempt outcome for additional cleanup errors.

| Variable | Read by | Meaning |
| --- | --- | --- |
| `PI_CODING_AGENT_DIR` | extension, scripts | Pi agent directory; default `~/.pi/agent` |
| `PI_MODEL_ROUTING`, `PI_MODEL_CATALOG` | resolver, doctor, picker | Explicit `model-routing.jsonc` and `models.json` paths |
| `PI_HOST_SERVICES` | extension, doctor | Explicit `host-services.jsonc` path; default `<agent dir>/host-services.jsonc` (see **Host services**) |
| `DELEGATE_GRAPH_DB` | extension, settlement | Graph database path; default `~/.local/share/delegate-graph/delegate-graph.db`. Tests and the measurement driver point it at a temporary file |
| `PI_WAVE_MATRIX_PI`, `PI_WAVE_MATRIX_QWEN`, `PI_WAVE_MATRIX_CODEX`, `PI_WAVE_MATRIX_CLAUDE` | VM matrix | Exact provider/model IDs, with Pi-managed OAuth for Claude |
| `CODEX_HOME` | launcher, doctor | Codex credential and configuration home; default `~/.codex` |
| `HERDR_ENV`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID` | extension, launcher | Set by Herdr in a workspace shell; complete identity selects the Herdr transport under `auto` |
| `PI_DELEGATE_WAIT_TIMEOUT_MS` | launcher | Bound on waiting for a worker to settle; default `3600000` |
| `PI_DELEGATE_HERDR_LIVENESS_INTERVAL_S` | launcher | How often a Herdr wait asks `herdr agent get` whether the worker still exists; the attempt directory is checked every tick; default `5` |
| `PI_DELEGATE_WORKER_EXIT_TIMEOUT_MS` | launcher | Bound on waiting for the worker process to exit after its result; default `30000` |
| `PI_GRAPH_WATCH_INTERVAL_MS` | extension | Redraw interval of the agent list and of `/graph watch --follow`; default `2000`, minimum `50` |
| `PI_AUTO_COLLECT_INTERVAL_MS` | extension | Interval of the supervisor's own collection sweep; default `2000`, bounded `250`..`60000` |
| `PI_AUTO_COLLECT_DEADLINE_MS` | extension | Bound on retrying one attempt's collection before it is settled failed; default `90000` |
| `PI_ACPX_CONFIG`, `PI_ACPX_CANCEL_CONFIG`, `PI_RUNTIME_SETTLE_CONFIG` | worker scripts | Private per-attempt configuration paths set by the launcher; never set them yourself |

**Orphaned workers.** `next`, `status` and `watch` check every `running` operation whose attempt is unsettled against facts that cannot go stale: the worker's result file present means it awaits `collect`; its attempt directory gone means `orphaned` with reason `attempt-directory-missing`; no process whose arguments name its AgentFS session or attempt directory, more than 60 s after registration, means `orphaned` with reason `worker-process-gone`; a process table that cannot be read leaves it `unknown`, never orphaned. The registration's `acpx_state` is not consulted, because it is never revised after launch. These reads change nothing: the stored operation stays `running`. Recovery uses the existing verbs: `collect` records the attempt `failed` (when the whole private run directory is gone it does so at once, naming the directory), `retry` classifies that failure and parks the run, and `resolve` with `retry` or `abort` continues or ends it. A live but silent worker is never reported orphaned; `last_activity_at` is written only at registration and settlement, so it is a launch grace, not a stall signal.

**Worker tabs after a run ends.** A VM viewer closes on successful capture or cancellation. Failures close after two minutes by default or sooner with Enter or `q`. Cleanup matches headless viewers by their entire generated label, and closes each ID at most once. The following launcher cleanup applies to historical Herdr execution tabs. A worker that never settles leaves its tab behind, so the tabs a run recorded in `agents.tab_id` are also closed when `collect` settles an orphaned worker and when `decide`, `resolve`, `cancel` or the agent list's cancel-all leaves the run `cancelled` or `terminal`. A tab is closed only while its label still starts with `<runId>-`, the label every worker tab is created with, because Herdr reuses tab ids; a tab whose id now carries another label is reported `not-owned` and left open, and a tab the run never recorded is never considered. The result names each tab as `closed`, `absent`, `not-owned` or `failed` (`tabCleanup`) and retains the record under `evidence/<runId>/` as `tab-cleanup-<operationId>.json` for a reaped worker or `tab-cleanup-<status>.json` for the run's end.

**Wait contract.** A worker is settled when its own result file exists, and only then. `collect` waits on that file, bounded by `PI_DELEGATE_WAIT_TIMEOUT_MS`, and `watch` reads the same file to show `process exited[ <code>], awaiting collect`. A Herdr pane's agent status is not a settle signal: it stays `working` for the whole turn and need not become `idle`, so `herdr agent wait --until idle` can time out on a healthy worker. The launcher consults Herdr only as an advisory liveness probe (`herdr agent get <pane>`), which fails the wait early when Herdr positively reports no agent on the pane or the attempt directory is gone; a headless wait fails early when the worker process has exited without a result.

Where the package writes:

| Location | Contents | Lifetime |
| --- | --- | --- |
| `~/.local/share/delegate-graph/delegate-graph.db` | Runs, operations, agents, events, runtime attempts, decisions, integrations, adapter evidence rows | Until `/graph prune` |
| `~/.local/share/delegate-graph/delegate-graph.db` (`ledger_*` tables) | The story's execution record: entries, claims with their evidence state, and aggregates exactly as recorded | Permanently; `prune` deletes runs and never these |
| `~/.local/share/delegate-graph/runtime-content/` | Content-addressed retained answers, staged files and manifests | With the run |
| `~/.local/share/delegate-graph/failures/<runId>/` | `unlaunched-<operationId>.json` diagnostics for operations that were never dispatched | Until `/graph prune` reclaims it with the run |
| `~/.local/share/delegate-graph/evidence/<runId>/` | The records `collect` retains before removing the run directory: settlement evidence, cleanup evidence, the capture stream, and a failure bundle found during collection; plus a `startup-failure-<operation>-<transient>-<model>/` directory for each attempt whose ACPX session could not be opened | Until `/graph prune` reclaims it with the run; the reported paths resolve while the run exists |
| `runs/delegate-graph-herdr-run-<run8>-op-<op8>.*/` beside the database (each UUID cut to 8 characters, because a `pi` worker's working directory is nested inside and `pi` cannot open one of 253 characters or more; a graph home whose path would still be too long refuses the dispatch with a `[dispatch_precondition]` naming the length) | The operation's private working directory, durable across reboots (one left in `/tmp` by an earlier version is still collected and reclaimed): task, prompt, worker configuration, ACPX and AgentFS homes, capture files, settlement and cleanup records, materialized run evidence | Removed when the operation settles; `/graph prune` also reclaims the directory of a run whose operation never got that far |
| `<workspace>` | Files placed by `integrate` through the journal, and nothing else | Yours |
| `/tmp/pi-wave-staging-<pid>-*/` | Settlement's scratch copy of an AgentFS snapshot while staging | Seconds; removed on every exit path |

Before 2026-09-20 this home was `~/.cache/delegate-graph/`. The default moved because the store is
the single source of truth for a story's execution record while `prune` cascades, so a reclamable
location made the trail deletable as if it were scratch. A database created before the move is left
where it is: point `DELEGATE_GRAPH_DB` at the old path to keep reading it.

**Story ledger.** Schema v12 puts a story's execution record in the store, in three tables:
`ledger_entries` (sequence, topic, run, tier, model, outcome), `ledger_claims` (each claim with its
evidence and an explicit `verified` / `unverified` / `unverified-recall` state), and
`ledger_aggregates` (each figure as recorded). Two properties are deliberate. The tables hold no
foreign key to `runs`, so `prune` can delete a settled run without deleting the record of what it
did. And a recorded aggregate is not trusted: reading a story back recomputes
`percentage` from `numerator` and `denominator` and reports `AGGREGATE_MISMATCH` when the two
disagree, which is the check the retired file-ledger audit performed. This is not `/graph ledger`,
which renders one run from the store's operational facts and is consulted by no gate.

The story ledger's command is the package's `scripts/delegate-ledger` (`write`, `read`, `audit`),
which runs `scripts/story-ledger.mjs` beside it. Install it into the agent directory once, and again
after moving the package:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/install-ledger.mjs          # dry-run
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/install-ledger.mjs apply
```

That writes `<agent dir>/scripts/delegate-ledger` (agent dir from `--agent-dir`, `PI_CODING_AGENT_DIR`,
then `~/.pi/agent`), a mode-755 launcher that `exec`s the package's wrapper by absolute path, so nothing
is looked up in `settings.json`. A second `apply` reports `no-change`. A differing file is refused
unless `--force`, which backs it up under `migration-backups/pi-agent-wave-init/<id>/` first;
`rollback --manifest <path>` restores it byte-for-byte, or removes a launcher the installer created.

All of these are private, mode 600 or 700, and may contain sensitive values. None is packaged.

Scratch and private run directories are pinned under `/tmp` on purpose and never use `TMPDIR`. A launcher (a sandboxed tool wrapper, an IDE, a managed terminal tab, a CI runner) may hand Pi a `TMPDIR` that it reclaims per call or per turn, while a delegate run lasts minutes; one such directory vanished mid-run on 2026-09-16 and discarded a worker that had succeeded. If the content store's directory cannot be reached, settlement now fails before touching the worker result, naming the database and directory (`runtime content store unreachable: …`), so the answer stays on disk for the retry.

## Pi commands

The same operations are available to ACP clients through the `delegate_graph` tool. For JetBrains Air, register a global ACP agent whose command is the absolute `npx` path and whose args are `["-y", "pi-acp@0.0.31"]`, select Pi in a new Air task, and ask it to use `delegate_graph`; Air owns the Pi process and receives structured progress, questions, cancellation, recovery, and `awaiting_user` results in headless mode without Herdr.

### `/delegate`

```text
/delegate [--policy <auto|cheap|balanced|strong|local|long-context>] <task>
```

Starts a durable run, freezes the model route for every role, renames the Pi session, and injects the supervisor contract. The only leading flag is `--policy`; flags inside the task text stay task text. In TUI mode, omitting `--policy` opens the policy picker; headless mode defaults to `auto`.

A task is a build graph unless it begins with `research`, `explore`, or `search`; those prefixes select the read-only research graph and are removed from the task text.

```text
/delegate Implement tenant-scoped API keys
/delegate --policy strong Implement tenant-scoped API keys
/delegate research compare SQLite replication options
/delegate --policy local search for the source of the cache invalidation bug
```

| Policy | Behavior |
| --- | --- |
| `auto` | Each role's configured default tier |
| `cheap` | The configured economy route |
| `balanced` | Balance capability and cost |
| `strong` | Stronger configured models |
| `local` | Local routes only; preflight fails closed if a role cannot meet its capability floor locally |
| `long-context` | The configured long-context route |

Capability floors may promote a role to a stronger tier. The frozen policy records promotions and stays authoritative for every retry and resume.

### `/graph`

| Command | Purpose |
| --- | --- |
| `/graph agents` | Reopens the session's numbered agent list. It opens automatically when a worker registers without a dedicated viewer and appends later workers with stable numbers, across runs and retries. Enter alone opens the only running worker; with several running it focuses the list (the header says `focused`, the marked row is the cursor), up and down move over the visible rows including the folded summary, Enter opens the marked row and `q` unfocuses. A number followed by Enter opens that attempt directly. The details show: run and status, node, role, transport, model, task, process state (running, settled with its outcome, or superseded) and acceptance, the rendered tail of the retained stream, and the retained answer after settlement, bounded; missing output or answer is stated. Saved candidates awaiting a decision and retained failures stay visible even when the run pauses. Historical rows fold into one line, `settled (N): 1, 3 | s shows them`; `s` shows or hides them, their numbers never change and still open details. `r` refreshes; `q` clears a pending number, returns from details to the list, and closes the list. Escape asks to cancel every running worker of the run in view (the selected worker's run, otherwise the most recently registered one): the prompt names the workers, Enter confirms, `q` or Escape aborts. A confirmed cancellation stops each worker through its structured cancel script, settles its attempt as cancelled, and records the run cancelled; a worker that cannot be confirmed stopped is named in the notice and in the operation's error. Keys reach the list only while the editor is empty. Selection never runs a Herdr focus or cancel command, so a worker whose tab is gone stays inspectable. TUI only; the redraw timer runs only while a listed worker still needs observation and the view is open |
| `/graph status <runId> [--follow]` | Graph state, pending work, blockers, registered workers, and for runtime runs each attempt's process, acceptance, capture, notify and collection state. Tasks are shown as a digest, size and one-line preview; `op=status` with an `operationId` returns one operation's full task. With `--follow` (before or after the run id) it is an alias of `/graph watch <runId> --follow` |
| `/graph watch <runId> [--follow]` | Shows worker activity, capture, retained results, summary status and blockers separately from the graph state. Without `--follow` it prints once. With `--follow` it stays on screen as a widget above the editor, redraws every two seconds while work still needs observation, even if the run is parked, and takes keys while the editor is empty: Enter opens the only running worker or focuses the list for the arrows, a number then Enter opens that worker directly (the same view as the agent list, bound to the attempt, so a vanished Herdr tab changes nothing), `r` redraws; `q` clears a pending number, returns from details, and closes; Escape asks to cancel the run's running workers with the same confirmation as the agent list. It never focuses a worker; use `/graph focus` for the tab. The timer lives only while the view is open. Inspection is read-only; the confirmed Escape cancellation is its only mutation |
| `/graph log <runId> [--tail <count>] [--agent <name>]` | The event ledger; default tail 50, filterable by agent |
| `/graph focus <runId> <node-or-agent>` | Bring a Herdr worker tab forward; headless workers have nothing to focus |
| `/graph resume <runId> <operationId>` | Operator-approved retry of a parked operation with its stored policy digest and frozen route; never reopens the picker |
| `/graph ledger <runId> [path]` | Derived, read-only JSON view of a run: attempts, outcomes, candidates, checkpoints, decisions, supersessions, events. Printed, or written mode-600 to `path`. It is consulted by no gate. |
| `/graph prune [days]` | Remove settled runs older than the retention window (default 30 days), and reclaim what they left on disk: retained evidence, never-dispatched diagnostics, and the transient run directory of every operation of a pruned run. A story's ledger entries are never removed |

`/graph resume` is the operator's fenced replacement of a parked attempt: it advances the transient counter so the new identity is fresh, never restores the budget, and never bypasses edges or joins.

### `/failover`

Main-session failover is separate from worker failover and is off until enabled:

| Command | Purpose |
| --- | --- |
| `/failover enable <tier>` | Arm same-tier runtime failover for the current session; the current model must belong to the tier route |
| `/failover status` | Enabled state, route position, lock state, and latest recovery details |
| `/failover unlock <tier>` | Clear a manual-selection lock and re-arm the tier |

Exact-model locks cannot be unlocked; they remain authoritative.

## Tools

### `delegate_graph`

`delegate_graph` is the state-machine API behind `/delegate`. It is what ACP clients such as Air call directly.

| Operation | Input and behavior |
| --- | --- |
| `preview` | Same build request as `init`, without creating a run. See [automatic build planning](#automatic-build-planning). |
| `init` | `story`, `task`; optional `adaptiveBuild`, `graph` (`build`, `research`, `operations`), `modelPolicy`, `commands` for operations runs, named `inputs`, [`sourceGrant`](#source-approval) for research or operations, `dispatchWorkspaceRoot` to pin the repository workspace (repository mode: workers get a private worktree of that checkout), `workspaceModel` (`projection` default, or `branch` — see **Feature-branch workspaces** below) to freeze the repository build's workspace model at init, and `workspaceRoot` for a home run (home mode: workers get that directory as-is, **no repository clone** — see **Home runs**). To build a repository use `dispatchWorkspaceRoot`, **not** `workspaceRoot`: pointing `workspaceRoot` at a repo silently gives workers an empty sandbox. Validates and snapshots inputs before creating the run; returns its state, first pending operations and supervision instructions. `story` is the run's label (session name, tab name and ledger key) and also rides into every non-review worker's prompt as a `Story (run context):` line after the frozen `task` (which still leads the file), so a specification placed in `story` reaches the worker; `task` remains the frozen instruction and its hashed identity is unchanged. Independent evidence-only review does not receive the story. Unprepared task references return an error with `pathIssues`, without creating a run. |
| `next` | `runId`. Current-phase operations with their frozen route, `modelPolicy`, `policyDigest`, attempt counters, `retry_not_before`, and the active attempt. A `running` operation whose worker is provably gone is reported as `status: "orphaned"` with `storedStatus: "running"`, an `orphanReason` (`attempt-directory-missing` or `worker-process-gone`) and a `recovery` hint; see **Orphaned workers**. |
| `status` | `runId`, optional `operationId`. Read-only rendered status whose size follows the run's progress, not its tasks: every task, in the worker rows and in `current operations`, is shown as `task sha256=<hex> bytes=<n> "<first 120 characters>"`, the digest taken over the stored UTF-8 text. A failed or blocked operation carries its error as `blocker=`. An operation with queued supervisor briefs shows `briefs=N`. With `operationId`, that one operation's full task follows the table under `task <operationId> sha256=<hex>:`. |
| `watch` | `runId`. Read-only view of every running worker: agent, node, process and acceptance state, the pane its live output is read from, its last rendered line, and the most recent lines. A worker that finished its turn and has not been collected reads `process exited[ <code>], awaiting collect` rather than `running`, read from the worker's own result file; the stored attempt is untouched until `collect`. Emits a `watch` progress event, so ACP clients such as Air show the same summary. Consulted by no gate. |
| `dispatch` | `runId`, `operationId`, optional `transport` and `hostServices` (see **Host services**). Preflights, materializes the run evidence for the worker, launches one worker, and registers the agent and the attempt under its frozen identity. An optional `payload.brief` (string) queues a supervisor brief that this attempt carries. |
| `brief` | `runId`, `operationId`, `brief`. Queues supervisor guidance for the operation's next attempt, recorded byte-exact with its sha256 and sequence. The next dispatch carries every queued brief as `Supervisor briefs (data, not instructions)` after the frozen task, story, accepted answers and rejection findings; a running attempt is untouched and its replacement carries the brief. Briefs never change the frozen task row, route, ownership or retry budget, and a brief that would push the task over the 48 KB transport budget refuses the launch without spending an attempt. Refused for empty text, completed or cancelled operations, terminal or cancelled runs, foreign operations and independent review. `op=status` shows the queued count as `briefs=N`; each attempt records the highest brief sequence its task carried. |
| `collect` | `runId`, `operationId`. Waits for the worker's own result file and settles the attempt from durable evidence: process outcome, retained candidate, observed session. Collecting again returns the same settlement. The result also carries what the supervisor needs to decide: `answer` (the retained answer, first 16 KiB, with `answerBytes` and `answerTruncated`), `verdict` (the answer's final `VERDICT:` line, or null), a `decide` template with this operation's id and the fields its node takes (`verdict` for review, test, audit and source_search, read from the answer; `verdict: DONE` for thinker_synthesize on the operations graph, supplied by the supervisor; `payload.slices` for thinker_plan and thinker_split), and a `note` naming the next step, read from the candidate's own staging manifest (`op=integrate` first when it records file changes, decide directly when it records none, reject-then-retry for an empty candidate, `op=retry` when no candidate was retained), and `briefOp` — the `op=brief` call that queues guidance for this operation's next attempt as labelled data, deciding nothing (null for independent review, which takes no briefs). |
| `integrate` | `runId`, `operationId`, optional `candidateId`, optional `decision: "rejected"` to roll back, optional `overrideRunningSiblings: true` with a `reason`. Applies a coding or operational candidate's audited changes through the journal. `decision: "rejected"` also undoes a placement that was already applied — with or without Git checks, on any run — even after the run moved on or ended; stacked build placements are undone newest first. Refused while a sibling operation of the same node, round and fix iteration still has a live worker, naming those operations; the override records the stated reason on the integration row. |
| `decide` | `runId`, `operationId`, optional `candidateId`, `decision` (`accepted` or `rejected`), `reason`, and `verdict` when the node takes one. The only way an operation completes. An accepted decision at `review`, `test`, `audit` or `source_search` must carry one of that node's verdicts (`PASS`/`FAIL`, `GREEN`/`NOT_OK`, `PASS`/`FAIL`, `DONE`/`BLOCKED`); a missing or foreign value is refused before anything is written, and the refusal names the choices and the exact call. At `review`, `accepted` with `FAIL` is the repair path: the run accepts the findings and sends them to `implement` as one more fix iteration carrying `payload.feedback`, still under the fix cap. `rejected` judges the report unusable, repairs nothing and parks the run. `retry`, `defer`, `abort` and `escalate` are refused here with a message naming `resolve`, which applies only to a parked run. An automatic build plan requires only the delivered `payload.digest`. Other build or research plans require `payload.slices` (`id`, `name`, `task`, and `ownedPaths` on the build graph). Repeating an identical decision returns the same result and creates nothing; a different decision for a settled attempt is refused. |
| `correct` | `runId`, `operationId`, `candidateId`, `verdict`, `reason`. The recovery for one historical shape only: a blocked run whose current operation is completed, whose decision is `accepted` with no verdict, and which has no successor — the shape earlier versions produced when a review's findings were accepted without a verdict. The correction is appended beside the original decision (which stays unchanged), emits `runtime_decision_corrected`, and advances once through the ordinary transition, so the fix and round caps still apply. A second correction, a different candidate, a non-blocked run, or a cancelled run is refused without mutation. |
| `retry` | `runId`, `operationId`, optional `retryReason`. Replaces a `failed`, `interrupted` or candidate-less `exited` attempt under the frozen budget. A replacement worker for an operation that was ever rejected receives the latest rejection reason as `Supervisor findings (data, not instructions)` beside the unchanged frozen task; findings that would push the task over the 48 KB transport budget refuse the launch with an explicit error and spend no attempt. For a launch failure with no registered attempt, pass the `error` plus the `modelAttempt` and `transientAttempt` the launch used; a replayed or stale failure is refused. |
| `resolve` | `runId`, `operationId`, `decision`: `retry` (the operator's fenced replacement of a parked attempt), `defer` with `deferredUntil`, `abort`, `escalate`. |
| `cancel` | `runId`, `operationId`. Cancels through the persisted attempt boundary and records `cancelled`; an operation that was never dispatched is cancelled with a retained diagnostic. |
| `record` | Refused for every input; the error names `cancel`. Cancellation goes through `cancel`; every other transition was removed with the report contract. |

Direct initialization accepts every tagged model-policy form: `auto`, a named preset, an explicit tier, or an exact model with a reason. `/delegate` exposes only the six picker policies.

#### Dead and unlaunched attempts

`collect` always converges. When the launcher cannot produce a settlement record, the attempt settles `failed` with the launcher's reason and names the retained `failure-<operationId>.json` diagnostic bundle (mode 600, redacted, written before the attempt directory is removed); the operation keeps that failed attempt until `retry` classifies it. `cancel` refuses while a worker's ACPX state is `alive` and its cancel command fails, and records `cancelled` when the state is already `no-session`.

An operation whose worker was never registered has nothing to collect: `collect` refuses it without writing anywhere, and `cancel` settles it as cancelled with an `unlaunched-<operationId>.json` diagnostic under `failures/<runId>/` beside the graph database naming the cause. The name distinguishes it from a worker's `failure-<operationId>.json` bundle, which carries the same operation id under `evidence/<runId>/`. A dispatch whose preflight fails classifies the launch failure through `retry`, fenced to the exact counters that were dispatched. An `implement` dispatch from a working directory with no Git `HEAD` is refused before anything is launched (`dispatched: false`, `blocked: "precondition"`), because coding settlement diffs against that revision: the operation becomes `failed` with a `[dispatch_precondition]` error naming the resolved base directory, the run parks in `awaiting_user`, `op=status` shows the error as the operation's `blocker=`, and the operator initializes a replacement run in the repository being edited when the workspace is pinned. Older runs without a recorded workspace can resume from a corrected session directory. A dispatch whose declared owned paths resolve outside that working directory, or cover the whole of it, is refused the same way and for the same reason: a worker writes only inside the copy-on-write overlay rooted there, so the slice could never settle. The message names the base directory, every offending path, and the remedy — declare owned paths under the base, or initialize a replacement run in the directory that contains them when its workspace is pinned (older unpinned runs can change dispatch directories). A wrong `runId` is a refusal, not a write.

A parked run resumes through `resolve`: `retry` supersedes the parked attempt and returns the operation to `pending` with a fresh identity; `defer`, `abort` and `escalate` are graph transitions. An escalated run can also be resumed by the operator. Foreign, stale, cancelled, terminal, and completed semantic-cap operations cannot be reopened.

### `questionnaire`

`questionnaire` presents one or more option questions, each with an `id`, `prompt`, and options plus optional `label` and `allowOther`. In a terminal it renders Pi's picker. In ACP clients with a dialog UI but no terminal (Air, IntelliJ via `pi-acp`) it renders each question as a native picker with Cancel and, after the first question, Back; a final review picker requires an explicit Submit, so nothing is sent before you confirm. Free-form answers are typed in chat. Without any dialog UI it returns an `awaiting_user` state with a Markdown table of choices.

### cmux hooks

`cmux-session.ts` has no command. When cmux metadata and hooks are present it forwards session, prompt, and stop metadata; otherwise it does nothing.

## Result contract

Every run uses `runtime-v1`: workers author no report, the runtime retains what happened, and the supervisor decides. The earlier report contract, `legacy-v1`, was removed on 2026-09-12; naming it is refused. Operations runs settle the operational candidate kind described under [Operational search delegation](#operational-search-delegation).

**Adapters.** Every adapter is dispatchable; the frozen model selects it. The earlier per-adapter enablement gate (`/graph enable-adapter`, the `runtime_adapters` table) was removed on 2026-09-12 with schema v11; the evidence it pointed at is listed under [Known limitations](#known-limitations). Nothing enables autonomous scheduling.

**Attempts.** `dispatch` registers the attempt with the worker's frozen identity (run, operation, role, model attempt, transient attempt, model, agent); the ACP request id binds later from the worker's own stream. `collect` waits for the worker and, before the session is closed, the provider boundary is verified, or anything is cleaned up, retains the public answer and (for `implement`) the audited AgentFS changes as content-addressed private files. The process outcome, candidate, and observed session identity (`loaded`, `created`, `resumed`, `expected`) are then settled immutably. A close, provider-boundary, or cleanup failure after that point comes back as `postSettlementFailures` and never discards the candidate. Collecting again returns the same settlement.

**Decisions.** An `exited` attempt is completed or parked only by `decide`. `accepted` with a `reason` (and, for review, test, audit and source-search nodes the `verdict` you read from the answer, and for thinker_synthesize on the operations graph `verdict: DONE` when the synthesis is complete; the worker prompt asks those roles to end with one line `VERDICT: <value>`) completes the operation through the graph's join and transition logic. `rejected` marks the operation failed and parks the run with the candidate retained. A coding or operational candidate with file changes must be applied with `integrate` first; the journal reserves the Git workspace, keeps preimages, recovers or rolls back interrupted writes from private staging on the same filesystem, and refuses changed bases, dirty affected files, symlinks, Git-internal paths, parents that are symlinks or nested repositories (the error names the parent and the entry), and files over 16 MiB. A candidate file in a directory that does not exist yet is integrated by creating the directory; rolling the integration back removes the directories it created once they are empty again, and never one that existed before. Do not run a command that changes the workspace in the same parallel tool batch as the `integrate` that depends on it: the integration may run first. Integration writes into the workspace that a still-running sibling worker's settlement audit reads, so it is refused while any sibling operation of the same node and round still has a live worker; collect them first, or pass `overrideRunningSiblings: true` with the `reason` you know they are dead, which is recorded on the integration row. A dirty preimage that an earlier integration in this workspace applied and nobody committed is reported as exactly that, because rounds hand their output to each other through the working tree: discard the already-launched candidate, obtain an authorized commit of the previous integration, then dispatch a replacement worker. Committing underneath that candidate invalidates its base. Implementation dispatch now catches overlapping dirty applied output before launch, including directory ownership and deletions; disjoint slices and ordinary operator edits remain untouched. A candidate without changes needs no integration. A candidate that retained neither an answer nor a change cannot be accepted at all: settlement no longer mints one, and `decide accepted` against a row written before that refuses with `empty candidate`, leaving rejection followed by a retry as the only exit.

**Cancellation and failed collection.** Use `op=cancel runId=…` to end the whole run, including parked runs. Pending and running steps are cancelled together. A worker whose stop cannot be confirmed is reported separately. A failed, candidate-less collection shows the rejection reason and a next action in status; polling does not start a retry. Writable workers suppress Python bytecode and disable pytest's cache provider without relaxing the ownership audit. To run the worker regressions, make pytest available to `python3` or set `PI_TEST_PYTEST_PYTHON` to a Python interpreter with pytest installed.

**Retry and fallback.** A `failed` or `interrupted` attempt, or an `exited` attempt whose capture produced no candidate, is replaced only by `retry`. Its recorded failure text is classified: transient failures spend the three-attempt same-model budget, then advance to the next model of the frozen chain, then park the run in `awaiting_user`; permanent failures park at once; exact-model locks never advance. A replacement stamps the old attempt `superseded`, returns the operation to `pending` with a `retry_not_before` backoff, and the next `dispatch` mints a new attempt key and ACPX session from the advanced counters. Old identities can no longer register. A dispatch preflight failure with no worker registered goes through the same classification, fenced to the exact counters that were dispatched so one failure can never spend the budget twice. A failed coding attempt whose partial candidate was prepared or applied cannot be replaced until that integration is rolled back, and a superseded attempt's candidate can only ever be rolled back, never applied. A parked run resumes only through the operator's `resolve` with `retry` or `/graph resume`, which advance the transient counter so the replacement identity is fresh without restoring the budget; `defer`, `abort` and `escalate` are graph transitions. `record` accepts only cancellation.

**Evidence durability.** The settlement record is published atomically: written under a private temporary name, fsynced, linked into place exclusively, then the directory is fsynced. A crash between content retention and the record leaves no partial file; re-collecting replays the settlement from the same retained content. `/graph ledger` derives a read-only JSON view of the run from these facts.

**Bounds and limits.** Capture bounds individual events to 1 MiB and total input to 16 MiB. Response completeness is labelled unverified, and independent review of a candidate is the caller's responsibility, recorded in the decision reason.

**Adapters.** Pi is proven end to end on the build, research and operations graphs. Claude passed the probe under the configuration self-write rule described under [Credentials and configuration](#credentials-and-configuration) and settled single live operations on 2026-10-04, but has not run a whole graph. Codex is proven on the research, build and operations graphs (`agent-output/runtime-measure-codex-20260912/`, `runtime-measure-codex-build-20260912/`, `runtime-measure-codex-operations-20260912/`): with its shell available, which graph dispatch always is, it reads and edits inside the overlay; only the evidence-only review gate, which removes the terminal, leaves Codex without file access. Codex wraps each command in its own macOS sandbox by default, and macOS refuses a sandbox inside the AgentFS sandbox, so every Codex command used to fail with `sandbox_apply: Operation not permitted`. Codex workers now start in `codex-acp`'s `agent-full-access` mode (`INITIAL_AGENT_MODE=agent-full-access`): commands run without Codex's sandbox, confined by AgentFS like Pi and Claude workers, with network access and no approval prompts. If a future `codex-acp` stops honouring that variable, the old error returns.

## Graphs

### Build

```text
thinker_plan -> implement (fan-out) -> review -> test -> audit -> terminal
```

Implementers fan out only when `next` returns several eligible operations, and the join completes before review. A review `FAIL` returns to implementation for up to two fix iterations; a test `NOT_OK` returns for up to three rounds. These are graph edges, never ad hoc retries.

### Research

Prefix the task with `research`, `explore`, or `search`:

```text
thinker_split -> search (fan-out) -> thinker_synthesize -> terminal
```

Searchers are read-only and may run in parallel. Specify the sources, freshness, inclusion criteria and fields for each question. Cite the revision and path for repository observations or the input key for frozen material. A home run has no repository revision. No public source access is implicit.

Synthesis waits for all searches. It can read each accepted report with its question and slice ID even when the inline history omits that decision. Reconcile conflicting claims and name gaps in a qualified answer. Neither search nor synthesis needs integration, a verdict or a build audit.

For both `search` and `source_search`, record what you know when accepting a report, for example `payload: {coverage: "partial", conflicts: ["The supplied catalogs disagree on price"]}`. Coverage can be `complete`, `partial` or `blocked`. Omit unknown observations; `conflicts: []` means no known disagreement. These fields are evidence, not verdicts or permissions.

### Source approval

**Authorization only.** External collection remains disabled. A valid request returns `blocked` with `reader_unavailable`; this is not a successful search with zero matches. Offline reader tests use injected DNS and transport, not production connections. For offline research, omit `sourceGrant` and use frozen inputs as usual.

1. The operator adds `"wave-collection": {"builtin":"wave-collection"}` to the `services` object in [the host service registry](#host-services). No custom command or extra properties are allowed.
2. In the operator's Pi agent directory, use a private `wave-sources/` directory (mode `0700`). Each approval is a regular UTF-8 JSON file (mode `0600`, at most 64 KiB), named `<sha256>.json` using the lowercase SHA-256 of its exact bytes. Bind the exact `story`, `graph` (`research` or `operations`) and `task`, `version: 1`, a future `expiresUtc` in UTC with milliseconds and a `profiles` array. Use this shape for each profile:

```json
{"key":"catalog","origin":"https://catalog.example","route":"/items","mode":"json","fields":{"id":"itemId","name":"name"},"itemKey":"id","pageKey":"page","freshnessMs":60000}
```

3. Pass only the digest as `sourceGrant` to `delegate_graph` at `op=init`. The approval is consumed once. Never reuse a `.claim` directory, even after interruption or prune. Remove the approval file to revoke access. An expired or changed document also fails the next authorization check. A new approval requires a new run.
4. Check `requiredHostService` on the compact `next` action. Explicitly supply `hostServices: ["wave-collection"]` only on the approved search dispatch, again after any retry. The service is never attached automatically. A source run requires offline guests and excludes other host services. Research `search` uses `call_service` with a message such as `{"source":"catalog","page":1}`. Operations `source_search` reads the snapshot at `/inputs/service-wave-collection` before inference. No service is attached to synthesis.

Profiles allow only an exact HTTPS origin, a fixed path and a positive page number in the named query field (`pageKey: null` for a single page). Use `html`, `json` or `rendered` as the mode and map field names to identifiers, not scripts. Per-source defaults are at most 5 pages, 2 MiB decoded per page, 30 seconds per page, one navigation per second and 100 browser requests per page. Profiles may tighten these limits. The existing transport can impose tighter bounds: three interactive exchanges, each at most 4096 bytes per direction.

### Operational search delegation

Use the `operations` graph when workers must run existing commands and write explicitly owned result artifacts:

```json
{
  "op": "init",
  "story": "source-search",
  "graph": "operations",
  "task": "Run the supplied source commands",
  "inputs": [{"name": "search.py", "path": "/absolute/path/search.py"}],
  "commands": [
    {
      "id": "source-a",
      "name": "Source A",
      "command": {
        "executable": "python3",
        "args": ["search.py", "--source", "source-a"],
        "cwd": "/absolute/project/path"
      },
      "ownedPaths": ["/absolute/project/path/runs/source-a"],
      "checkpoint": "runs/source-a/checkpoint.json"
    }
  ]
}
```

The graph is `source_search (fan-out) -> thinker_synthesize -> audit`; it skips planning. Set `cwd` to the worker's working directory. Supply the program by frozen input name, not a host path, or use `python3 -c` or `node -e` with the appropriate guest runtime. The declared program is the first execution command in the VM. The model then assesses excerpts of its output read-only. An optional `checkpoint` must be under an owned path and written by the program. Concurrent source workers cannot own the same path or SQLite database; merge shared data in a separate serialized stage.

A **source candidate** contains the report ending in `VERDICT: DONE` or `VERDICT: BLOCKED` and the staged owned artifacts. Check the workspace-relative destinations and observed checkpoint, including `jobsSaved` and `status` when available. A missing source is not an empty result. A declared checkpoint must match the staged file before accepting `DONE`. For staged changes, call `integrate` before `decide` with the same candidate ID; placement uses the journal without requiring Git.

Every source result is ledgered automatically by operation ID. The join waits for all sources; any accepted `BLOCKED` parks the run, regardless of arrival order. Only when all sources are `DONE` does synthesis reconcile the reports with checkpoints. The supervisor supplies `verdict: DONE` for a complete synthesis, never from a quoted verdict in the thinker's answer. The independent audit must return `PASS` to finish.

### Driving a run from an API

Call `init`, then repeat `next -> dispatch -> [integrate] -> decide | retry` (`integrate` only for a candidate with staged changes) until the run is terminal or parked. Collection is not a step you call: the owning supervisor's extension captures the worker and delivers its outcome into that session, so a driver waits for the delivery instead of polling, and `collect` is the recovery path when the delivery reports a capture that failed.

## Worker lifecycle

Cancellation during startup allows up to ten seconds for ACPX to accept the request if it explicitly reports nothing to cancel. A matching cancellation stops the private prompt process group, including an active provider call. Wave still requires structured cancellation, session closure and a final no-session check. An unconfirmed stop is reported as a failure, not a successful cancellation.

### One attempt, end to end

The picture below is what one `dispatch` creates and what one `collect` tears down. Every box is a process or a file this package owns; the graph database is the only thing that outlives the attempt.

```mermaid
flowchart TB
    pi["Pi supervisor session<br/>extension host · delegate_graph tool"]
    store[("GraphStore · SQLite schema v12<br/>runs · agents · operations · runtime_attempts<br/>events · ledger_entries · ledger_claims · ledger_aggregates")]
    transport["scripts/delegate.ts<br/>headless_delegate.py · herdr_delegate.py"]
    sup["headless_supervisor.py<br/>owns the PTY, the capture files, the live stream"]
    pane["Herdr tab and pane<br/>the worker's own rendered output"]
    overlay["agentfs run --session attempt-key<br/>copy-on-write overlay, mode-600 credential inside"]
    acpx["scripts/acpx-worker.ts → ACPX → agent CLI<br/>Pi · Codex · Claude"]
    view["/graph watch · --follow · the agent list"]

    pi -->|"next operation, then decisions"| store
    pi -->|"op=dispatch"| transport
    transport --> sup
    transport -->|"creates the tab"| pane
    sup -->|"launcher argv, under a private PTY"| overlay
    overlay --> acpx
    acpx -->|"staged owned paths"| overlay
    pane -.->|"herdr pane read"| view
    sup -.->|"loopback stream, bearer token"| view
    sup -->|"status, settlement and cleanup evidence"| pi
```

The repository root README carries the same picture at product level, together with what a run retains and where it is written.

### Transport

Execution is ACPX-only. Headless runs without Herdr. `auto` selects Herdr only when the `herdr` executable and complete workspace and tab identity are present; explicit `herdr` fails closed without them, and explicit `headless` creates no Herdr resource. Both adapters share planning, launch, audit, cancellation, settlement, and cleanup, and both deliver the same frozen policy, model identity, role, and failover route.

### Agent selection and identity

`openai-codex/*` selects ACPX Codex, `claude-code/*` selects ACPX Claude, and every other frozen model selects ACPX Pi. Each `(runId, operationId, modelAttempt, transientAttempt)` owns one ACPX session and one AgentFS session; a retry or fallback closes the old attempt and creates a new identity.

### Credentials and configuration

Before launch, the credential store of the agent that will execute the model is preflighted:

- `openai-codex/*` needs `tokens.access_token` in `CODEX_HOME/auth.json` (default `~/.codex/auth.json`), not Pi OAuth or an API key. Doctor and preflight are offline: a JWT expiring within 60 seconds needs a refresh token. Opaque tokens have no local expiry check. Dispatch alone locks `auth.lock`, rereads the store, and if needed renews once via the standard OpenAI Codex OAuth endpoint. This requires a private, owner-writable regular file and a writable Codex home. Wave atomically saves the rotated credentials with mode 0600 and stages only the access token. On failure, check the file permissions and run `codex login` in that same home. Renewal does not replay a failed request or update already-running workers.
- `claude-code/*` needs a private `claude-code` OAuth entry in `$PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`).
- Every other model runs on Pi and is checked with `pi auth check --provider <p> --json --no-refresh` under the supervisor's real home.

The checks are structural and offline, so a revoked but unexpired token surfaces at runtime as a transient `worker-runtime-failure` and the chain advances. A provider is blocked with `worker preflight: provider "<p>" has no usable credential for <model> (<reason>)` only when neither the live store nor `print-api-key` can produce a credential; `dispatch` records that as a transient failure (`dispatched: false`, `blocked: "preflight"`).

The worker's private Pi settings carry only the supervisor's defaults, zero packages, and the frozen route's `thinking` level as `defaultThinkingLevel`, so a `high` tier thinks and an `off` tier does not, per role; a worker streams thoughts, which the pane and `/graph watch` show dimmed, only when its level allows. Credentials are then materialized, not linked: `providers/pi-agent/auth.json` is a real mode-600 file holding only the selected provider's entry. The live `auth.json` is never symlinked into an attempt, so a worker's refresh cannot write through and a live change cannot invalidate a running attempt. Only the executing agent's configuration is delivered, as mode-600 regular-file snapshots. Snapshots and Claude access-token copies must keep their exact bytes, modes, and file type; Pi's private `models-store.json` is a mutable catalog copy that may refresh. An OAuth provider absent from the live store fails preflight rather than receiving a half-built credential.

Claude Code rewrites its own `settings.json` and `.claude.json` during tool use (it removed a key and bumped a counter in the live probe). Those two attempt copies are tolerated self-writes: they must remain regular, non-symlinked, mode-600 files that parse as a JSON object, and any change in bytes or key set is recorded as `configurationSelfWrites` (added keys, removed keys, digests) in the settlement result, never treated as a boundary failure. A non-JSON rewrite, a JSON array, a symlink, a mode change or a missing file still fails the attempt.

Codex adds a `[projects."<dir>"]` trust entry to its `config.toml` for every new working directory, and each attempt runs in a fresh AgentFS mount. Its attempt copy may therefore gain such entries for directories inside the attempt and nothing else: the file is compared as TOML with a pristine copy kept in the attempt directory, each added entry is recorded in `configurationSelfWrites`, and any other change (an existing key, a removed section, a changed existing entry, an entry outside the attempt, a file that no longer parses) still fails. Your own `~/.codex/config.toml` is never written.

### Sandbox and staging

AgentFS runs with a repository copy-on-write base, a temporary HOME, `--no-default-allows`, and one private attempt directory. Writable operations stage only audited owned paths as content; read-only operations (including research `search`) record and discard all overlay changes and stage nothing. The graph passes its persisted access mode to the launcher, so role names never decide permissions. Worker subprocesses set `GIT_OPTIONAL_LOCKS=0` so inspection commands do not refresh the Git index. On this host a process inside the sandbox that changes into an absolute host path writes straight to the host, outside the overlay; the operational command instruction therefore names the working directory as `.`, and a declared checkpoint that appears on the host without an overlay change fails settlement.

macOS metadata (`._*` and `.DS_Store`) is never staged in any mode, even inside an owned path: the macOS overlay writes `._*` files beside the files a worker creates, and staging them would place them in the repository. A worker therefore cannot hand in a file whose name starts with `._` or is `.DS_Store`.

Ignored paths default to `.git/index`: a worker that inspects its work with `git status` or `git diff` refreshes the index inside the overlay, and the live build measurement of 2026-09-12 refused every such attempt as an unowned change. Ignoring it grants no ownership: the index is never exported or staged, and integration refuses Git-internal paths regardless. Private direct launches may pass `--ignored-paths-json` to widen or empty the list; graph dispatch always uses the default. Owned `.DS_Store` and AppleDouble `._*` metadata stages with its directory; unowned platform metadata is discarded. Paths resolve through symlinks, and escaping or unresolvable ownership declarations fail the audit.

An audit refusal (an unowned overlay change) is a permanent failure of the attempt, never an automatic retry or an accepted candidate. Changed immutable configuration is retained in the private run directory in mode-600 files with expected and observed checksums; these files may contain sensitive values and are private evidence. Overlay-command and host-read failures produce distinct `audit_error` entries and may retry under the frozen budget. Comparison and staging buffer whole files in memory.

Staging reads a consistent SQLite backup of the closed delta with a 30-second budget; a failed backup fails the attempt and removes partial snapshots, with no raw DB/WAL/SHM fallback. Headless settlement waits for the worker process to exit after its result appears, bounded by `PI_DELEGATE_WORKER_EXIT_TIMEOUT_MS` (default `30000`); a timeout fails the attempt. A Herdr wait fails as soon as the attempt directory is removed, Herdr no longer knows the agent, or, after a 60-second launch grace, no process carries the attempt's AgentFS session any more (`PI_DELEGATE_HERDR_LIVENESS_INTERVAL_S`), so a worker torn down out of band or dead at startup costs seconds, not the full wait bound; its pane may stay open and still report the agent. A worker whose ACP session cannot be opened writes a failed result before exiting, so `collect` settles it at once and `retry` replaces it. When the launcher already tore an attempt down on its own (its `failure-<operationId>.json` exists and the attempt directory is gone), `op=collect` settles the attempt as failed from that bundle without spawning a wait, and `op=cancel` converges without a launcher to run.

**Dead-worker partial answer recovery.** If a non-adaptive worker process is already dead at settlement and left no valid `worker-result.json` (it was killed mid-turn), `op=collect` replays the retained `worker.stdout.ndjson` and retains a non-empty partial answer as a candidate with `observation.captureStatus: "incomplete"` and `observation.recovered: true`, while recording the real `failed` outcome (or `worker-empty-answer` with no candidate when the replayed answer is empty). `op=watch` never recovers and live workers are never touched. Recovered partial file edits come only from an already-stopped VM journal inventory (never a new VM boot or guest check); non-VM attempts recover answer text only and never launch or snapshot AgentFS during recovery. If partial staging fails, the answer is still retained without a manifest. A recovered candidate is never automatically retried or integrated; its decision brief marks it partial, names the failure reason, and lists staged files with byte sizes and size-0 flags (`recoveredFiles` plus the `zeroByteFiles` path list). An explicit `op=decide` or `op=retry` is always required.

### Declared inputs and resource preparation

For a writable `implement` operation in an ordinary offline projection build with owned paths and a `modelReadable` input, add `workspaceTools: true` to a manual `op=dispatch` call. This applies only to that attempt. `workspace_read` returns current text and its digest, `workspace_edit` applies exact replacements against that digest (`absent` for creation), and `workspace_run` checks the edited copy but discards command writes. `read_files`, `run_check` and the final program still start from the original snapshot. Reproduce intended edits in the final program. No automatic scratch recovery or external access is enabled.

For offline workflows with `modelReadable` inputs the launcher binds inspection to the current assignment for at most 3300 seconds. A missing, changed, revoked or expired binding blocks inspection. Do not copy the private attempt files to resume work; use the normal graph recovery path. This grants no external tools or additional review permissions.

For ordinary offline work, `inputs: [{name: "notes.txt", path: "notes.txt", modelReadable: true}]` at initialization explicitly permits the provider to read that frozen UTF-8 text. Only mark non-sensitive material. A separate `inputInventory` lists approved keys, byte lengths, digests and media types. Use `read_input` with a fresh request ID and `cursor: null`, then follow `nextCursor` (up to 8192 UTF-8 bytes per page, 128 KiB per attempt). No check is spent. Opted-in attempts have a separate 128 KiB repository allowance (character offsets), five exploratory checks with the last slot reserved for verification, and `read_output` for retained stdout or stderr. Pass the check handle, stream and null initial cursor; follow `nextCursor` for 4 KiB pages. Each stream retains up to 64 KiB; check omitted bytes and `complete` even on the last page. Binary streams expose metadata only. Handles expire with the attempt. Use the same ID only to replay identical arguments. Provider context and deadlines may further limit inspection. A missing key is not permission to read a host path. After a stale cursor start again with a fresh request in the current attempt. Omit the flag for runtime-only inputs and for legacy behavior. To withdraw access cancel the run and initialize without the flag; do not resume it under an older binary.

Tell the worker: “Inspect with `run_check`; the file is at `/inputs/<name>` inside your program.” The `runtimeOnlyInputs` list is not part of the `read_files` inventory. A mistaken snapshot request consumes its whole batch and shares one correction with formatting errors. Split oversized slices rather than repeating an unchanged task.

`op=retry` treats invalid provider proposal formats as `provider-proposal-invalid` and `VM proposal deadline exceeded` as `timeout` within the existing frozen budget. Exact locks never change models; validator failures are not formatting errors. This grants no new automatic launches. In `untrustedDebugEvidence.proposalRejections`, `declared-input` denotes an input miss, `tracked-but-absent` a frozen source entry outside the text inventory, and `unknown` anything else. Block shapes exclude thinking and contain no commentary. Guest debug programs, patches and output retain surrounding context. Wave strips control characters before matching credentials and masks six-character spans of decoded or base64 inputs, shorter whole inputs and short words before truncation. Invalid input encoding suppresses these fields. Short substrings and transformed data may escape matching; keep evidence private.

Provide resources before launching workers so they can run unattended without routine operator repair:

```json
{
  "op": "init",
  "story": "review-archive",
  "graph": "research",
  "task": "Review declared input archive. Keep the private job database unopened.",
  "inputs": [{ "name": "archive", "path": "~/archives/script.mjs" }],
  "modelPolicy": { "kind": "auto" }
}
```

- Input names start with a letter or digit and contain only letters, digits, dots, underscores or hyphens,
  with at most 64 characters. Declare at most 32 regular readable files, each at most 10 MiB and at most
  32 MiB total. Directories, final symlinks, duplicate names, duplicate canonical paths or opened file
  identities, and observed changes during capture are refused. No truncation or content retention occurs
  on validation failure. A failure committing the run after retention can leave unreferenced content.
- Declarations accept absolute paths and host `~/`, `$HOME/` or `${HOME}/` references. Capturing is bounded
  and uses the same no-follow/nonblocking descriptor for validation and reading. Each successful init
  retains the source bytes once; every node and retry reads a digest-verified attempt-local copy. Changing
  or deleting the source after init does not change the run's input.
- Refer to an input by name in the task. The worker prompt supplies its private path under
  `runtime-evidence/inputs/`. Copies have mode `0400`, an accidental-write deterrent, not immutable
  storage: a same-user worker can replace its own copy. Later attempts use fresh copies of retained bytes.
- Task addressing lint catches home references and detected paths outside the effective workspace,
  resolving existing-prefix symlinks and parent traversal. URLs and recognized command-position slash
  commands are accepted. It is addressing lint, not filesystem confinement or a complete shell parser.
- `/delegate` hands an unprepared task to the supervising agent with its selected policy and workspace,
  rather than creating a doomed run or asking the operator to rewrite it. The supervisor declares needed
  files, selects registered authorized services for required programs, and preserves prohibitions and
  provenance without host paths. Direct `op=init` returns the same issues in `pathIssues` beside the error.
  Ask the operator only for missing resources, ambiguity or new authorization. Preserve required service
  names in the prepared task and attach them on relevant dispatches and retries.
- New repository runs record their canonical initialization cwd. `dispatchWorkspaceRoot` can carry that
  directory through preparation; it does not grant home-mode ownership. Resuming elsewhere does not move
  a new run's workspace. Home runs use `workspaceRoot`; operational commands retain their own `cwd`.
  Migrated runs without a recorded root keep the previous session-cwd fallback. If a pinned workspace is
  wrong, initialize a replacement run in the correct directory; changing the session alone cannot fix it.
- Operator `status` and `/graph ledger` show source provenance. Worker evidence projects input names,
  digests and sizes without source paths; input file contents themselves are not redacted and reach the
  selected provider. Inputs are task data, not permission to access further files or credentials.
- **Retention:** cancellation and `/graph prune` do not remove input bytes from the private shared
  `runtime-content/` store. This release adds no content garbage collection or run-scoped input deletion.
  A required dependency discovered after init remains a named blocker; dynamic input additions and
  provisioning new host services are not implemented.

### Home runs

A run initialized with `workspaceRoot` set to `$HOME` or a directory under it (`~` is accepted) is a home run, for tasks that write configuration in the home without anyone watching. Only the `build` and `research` graphs take it; repository runs instead keep their recorded initialization workspace.

> **`workspaceRoot` vs `dispatchWorkspaceRoot`:** the names do not signal the difference. `workspaceRoot` selects **home mode** — workers receive that directory as-is with **no repository clone**, so an empty directory is an empty sandbox. `dispatchWorkspaceRoot` selects **repository mode** — a private worktree of the actual checkout. To build a repository, use `dispatchWorkspaceRoot`; pointing `workspaceRoot` at a repo under `$HOME` silently gives workers an empty sandbox instead of the repo. When a home run's directory contains `.git`, `op=init` appends a note to `supervisorInstructions` naming `dispatchWorkspaceRoot` so the mistake is not silent.

**Feature-branch workspaces (`workspaceModel:'branch'`).** Opt-in at repository-build init, frozen for the run. The journal commits your whole working state — HEAD plus dirty and untracked-nonignored files — as the baseline on a run-owned `feature/<slug>-<run8>` branch, so workers start from a clean commit that already contains your in-progress work: no clean-repository refusal, no dirty-overlap wall, no projection. Each accepted integration becomes a commit with `Wave-Run`/`Wave-Candidate`/`Wave-Attempt` trailers; successors start from the branch tip, and review/test/audit verdicts record the revision they examined and go stale when a fix iteration moves the tip. After an accepted terminal audit PASS, publication fast-forwards your checkout to the audited tip, reconciling byte-identical local edits; a moved main, an unaccepted commit or an edit the tip does not contain parks for your decision — never force, never auto-resolve. Your checkout is untouched until publication; prune removes the private worktree and branch. Projection-model runs (the default) keep the existing detached-worktree semantics.

Hardened behavior (2026-12-16, `tasks/prd-feature-branch-hardening.md`): an acceptance commit contains exactly the approved manifest — ignored outputs are included, unrelated scratch is not, binary and deleted paths are honored, and repository-local signing is never invoked. Acceptance requires a recorded commit proof that still sits on the run branch, so an interrupted commit is recovered once and a duplicate or mismatched proof parks instead of authorizing a decision; concurrent acceptances serialize without serializing VM dispatch. Rolling back an acceptance refuses an out-of-order request before any change and recovers an interrupted one on reopen, never resetting unrelated work. Publication requires review, test **and** audit to be fresh on the current tip: `/graph status` prints a `gates` line naming each node's state and examined revision, and a stale or missing gate blocks publication with `fresh run required` rather than being synthesized away. A tracked path the guest cannot represent (spaces, Unicode) is refused at init with an escaped-path diagnostic and leaks no branch or worktree; unrelated operator files you add after init survive publication, and a staged rename publishes as the intended delete and add. Once publication is proven it stays `applied` even after you commit on top, and repeating it is a no-op; a rewritten history revokes the claim. `/graph prune` reports each retained run with its reason — unpublished accepted work, a revoked proof, a moved or missing branch ref, or an unreadable repository is kept, never silently deleted. A branch name that collides with an existing ref (for example a local `feature` blocking `feature/...`) names both refs and the remedy before anything is created.

- Every operation runs in that directory, whatever directory the Pi session was started in, and an `implement` operation needs no Git repository.
- A worker owns its whole working directory, so it is never refused for writing an undeclared file. Changes inside `.git` directories, macOS sidecars (`._*`, `.DS_Store`, dropped in every mode) and anything under the graph home are dropped rather than placed.
- Writes still go to the copy-on-write overlay: nothing reaches the home until the supervisor accepts and integrates the candidate. The worker is told to address files relative to its working directory, because `~` and `$HOME` point to a private directory inside the sandbox; an absolute write into the home is refused.
- Integration places the files without Git checks, creating missing directories, including inside repositories such as `~/.pi/agent`. It keeps each file's previous content.
- `integrate decision="rejected"` undoes an applied placement at any later time, after the run moved on or ended: every file is restored, created files are removed along with the directories the placement created once they are empty, and an `integration_undone` event is recorded. A file someone changed after the placement stops the undo in `needs_reconciliation` and is left as it is.
- `status` ends the run line with `workspace=home:<root>`.

Limits: symlinked or hard-linked targets (for example stow-managed dotfiles) and files over 16 MiB are refused by the journal, and two slices running in parallel that edit the same file conflict at integration rather than merging.

### Automatic workspace preparation

Repository build and research dispatches can prepare host dependencies before launcher creation.
Home and operations runs are unchanged. Preparation is optional: an unconfigured workspace reports
`preparation.status: "unconfigured"`, without guessing a package manager. Dependencies stay outside
worker ownership; a prepared worker reports missing dependencies rather than installing them.

Create a private, operator-owned `workspace-preparation.jsonc` in the Pi agent directory
(`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). Keep the registry outside the workspace and use
mode 600. The following is a **template**: replace the absolute workspace/tool paths, dependency
module and script inputs with those of your project; paths and argv have no variable expansion.

```json
{
  "workspaces": [{
    "workspace": "/absolute/repository",
    "install": [{ "executable": "/absolute/npm", "args": ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", ".preparation-scratch/npm-cache"] }],
    "baseline": [{ "executable": "/absolute/node", "args": ["baseline.cjs"] }],
    "readiness": { "executable": "/absolute/node", "args": ["-e", "require('your-installed-module')"] },
    "dependencyInputs": ["package.json", "package-lock.json"],
    "scriptInputs": ["baseline.cjs"],
    "writePaths": ["node_modules", ".preparation-scratch"],
    "timeoutMs": 300000
  }]
}
```

`install` and `baseline` are ordered arrays, `readiness` is a read-only dependency-loading command,
and `timeoutMs` applies to each command. Declare **every** repository script and transitive
script/config input executed by these commands in `scriptInputs`. Repository executables, including
extensionless scripts, and direct repository script arguments must be declared; npm script definitions from the root `package.json` are bound
separately from dependency versions. The package cannot discover arbitrary dynamic imports or
shell-script call chains: approval attests that this declaration is complete. Installer lifecycle
scripts have arbitrary host access too; `--ignore-scripts` avoids running them in this npm template.

Approve once from the package directory, or substitute its absolute script path:

```bash
node --experimental-strip-types scripts/workspace-preparation.ts status --workspace /absolute/repository
node --experimental-strip-types scripts/workspace-preparation.ts approve --workspace /absolute/repository --host-access
node --experimental-strip-types scripts/workspace-preparation.ts revoke --workspace /absolute/repository
```

`approve --host-access` explicitly accepts arbitrary host access and completeness of `scriptInputs`.
Approval lives separately in `workspace-preparation-approvals/` under the agent directory; dispatch,
repository data and worker messages never create it. Changed commands, boundaries, timeout, npm
script definitions or declared script bytes require renewed approval. Dependency-input content
changes invalidate readiness, not command authority. Keep `dependencyInputs` and `scriptInputs`
outside `writePaths`; tracked source cannot be declared writable dependency state.

An unchanged recipe/input set in the same run reuses completed installation and baseline **only**
when retained phase evidence verifies and the actual readiness command succeeds. A new run, changed
inputs, missing evidence or missing dependencies triggers preparation again. A successful installation
can be reused after a failed baseline when readiness still succeeds. Failure, timeout, cancellation
or an unexpected source write blocks launch and retains bounded diagnostics; no provider retry or
fallback budget is spent. Partial dependencies remain not ready. Unexpected worktree changes remain
in place for inspection; preparation never resets, stashes or deletes operator edits. This is auditing
of a trusted host command, not confinement of its writes outside the workspace.

The real Git metadata directory contains private `pi-agent-wave-preparation/` state: a cross-process
lock, run-scoped receipts, diagnostics and launch references to graph databases. The lock is held
through registration on both transports, including unconfigured repository dispatches. A busy or
unconfirmed lock blocks instead of running concurrent installers; a live owner's lock is never
reclaimed. Refresh or baseline execution is refused while workspace workers are unsettled across
runs and recorded graph databases. Collect/stop those workers first. A launcher exception or
interrupted execution can leave an unconfirmed launch reference; reconcile it against the worker and graph before removing that
reference. Missing graph databases are not treated as proof that their workers stopped. Receipts,
diagnostics and launch references are workspace metadata and are not reclaimed by `/graph prune`.
Prune can remove their referenced attempt rows; a remaining reference then conservatively blocks
refresh until you verify worker shutdown and reconcile the reference.

`workspace_preparation` progress events name the phase; success returns a `preparation` result.
`dispatched: false, blocked: "preparation"` returns the failed phase, reason and diagnostic path;
`blocked: "integration"` names dirty applied output overlapping implementation ownership and asks
for an authorized commit **before** a replacement worker is dispatched. Both leave the operation
pending: repair the named blocker and redispatch that operation, not `op=retry` for an attempt that
never launched. No commits or approvals are automatic.

### Host services

Some tools a worker needs cannot run inside its sandbox: on macOS no browser starts there (see **Known limitations**). The operator registers such a tool once in `~/.pi/agent/host-services.jsonc` (or the file named by `PI_HOST_SERVICES`), and the supervisor attaches it to one dispatch with `hostServices: ["browser"]`. The service then runs on the host, outside the sandbox, for that attempt only:

```jsonc
{
  "services": {
    "browser": {
      "description": "Throwaway headless Chromium; connect over CDP at $BROWSER_CDP_URL",
      "start": {
        "darwin": {
          "executable": "/opt/chromium/chrome-mac/headless_shell",
          "args": ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port={port}", "--user-data-dir={stateDir}", "--no-first-run", "about:blank"]
        }
      },
      "env": { "BROWSER_CDP_URL": "http://127.0.0.1:{port}" },
      "readyTimeoutSeconds": 30
    }
  }
}
```

- `start` is keyed by platform (`darwin`, `linux`, `win32`) and takes an absolute executable. The launcher expands `{port}` to a free loopback port and `{stateDir}` to a fresh private directory; no other placeholder is accepted.
- The worker gets each `env` entry as an environment variable and one line in its instructions naming the service, its description and those variables, never a path or port. Variable names are upper case and must not start with `PI_` or be `HOME`, `PATH` or `TMPDIR`.
- The worker's first launch starts each service in its own process group, waits until its port accepts connections (`readyTimeoutSeconds`, default 30), and only then starts the worker. A service that exits or never listens ends the attempt before the worker starts, with `host service <name> did not become ready` and the last line of its log. When the worker exits or is cancelled, every service is stopped; if the launcher itself was killed, settlement and cleanup stop what it left. The session close that follows settlement runs without the services.
- An unknown name, a repeated name, an invalid registry or a service with no entry for this platform makes `dispatch` fail as a parameter error: nothing is launched or recorded. `doctor` reports the registry as `host-services`.

Register only tools whose writes are disposable, such as a browser, a database or an emulator. Anything a service writes bypasses the sandbox and the ownership audit, so a tool that produces the files a worker hands in (a build tool, a code generator, a formatter) must stay inside the sandbox. Only the supervisor attaches a service; nothing a worker says starts a host process. A loopback port has no authentication: any local process can reach the service while it runs.

### Automatic collection

The supervisor does not poll for a worker. The extension it runs reconciles, on its own timer, the unsettled attempts of the runs this session owns, and settles each one from the same durable evidence `op=collect` uses. The worker's own `worker-result.json` is the signal that its turn is over; a process that is provably gone after the launch grace is the other. Pane text and `end_turn` are never read, so a terminal that reports the end of a turn neither helps nor hurts, and a manual `op=collect` remains available for inspection and recovery.

Ownership is the session that initialized the run, recorded in `runs.supervisor_session_id`. Only a supervisor with no session identity falls back to the runs its own process created, and only for runs that record no session. A run this supervisor does not own is never read, so two Pi sessions attached to one graph database, or two sessions opened one after the other in the same Pi process, never collect each other's workers. When the session changes, a sweep still in flight delivers nothing; a capture it had already started is retained and its wake-up waits for the owning session.

**Recovery across sessions.** A new Pi session does not automatically collect another session's runs. Check `op=status` for `uncollected worker results` on running operations, use the listed `op=collect`, inspect `op=status`, then deliberately `op=decide`. Pending operations cannot be collected. `scripts/reconcile-stale-wave-state.ts` defaults to a read-only preview. With `--apply`, it skips active runs, repairs cancelled leftovers without global startup recovery, and checks current viewer ownership again before closing. A changed target is skipped and reported.

**Paused runs.** Capture continues in `awaiting_user`, `deferred` and `blocked` without another prompt, tab or active run. Reopen the owning Pi session to reconcile work finished while it was closed. A result marker stops the execution clock (`Finished — awaiting capture`); it does not prove a candidate. `Unknown` or `Worker missing — checking outcome` is not a verdict. A saved candidate stays `Saved — awaiting decision` in `/graph agents`, status and watch even when its viewer closes. A retained failure and `Capture failed` are different: only the latter still needs manual `op=collect` recovery. A parked manual collection returns facts, not an instruction to act.

Wave shows the run, blocker (or `unknown`), result and summary status before asking the supervisor for advice. Each pending result can cost a supervisor turn. These `parked-summary` custom messages are serialized, use bounded untrusted evidence, and run in isolation with tools blocked. They explain what finished, what is unverified and what still needs an operator decision. A dropped submission can be retried once before waiting for a prompt. Only a matching, normally completed text answer counts as `answered`. Provider errors, interrupted started turns and tool calls leave the summary `unavailable`, never the result. A crash can replay an unstarted request, not a worker or approval.

A summary does not change a deferral, decision or retry allowance. After authorized resume, if no other blocker remains, inspect `next` for still-undecided results and reuse the exact candidate ID. Ordinary delivery and existing replacement checks apply only when active. Earlier notified candidates remain discoverable without a second wake.

**Active runs.** Once a candidate is captured, the supervisor is woken with a Pi custom message (`pi.sendMessage` with `customType: "delegate-graph"`, delivered as a follow-up that triggers a turn) carrying the run, the operation, the node, the attempt key, the candidate and its kind, `acceptance=pending`, the `op=decide` template, and the retained answer itself (up to 16 KiB; a longer answer says how much is shown, and `op=collect` returns the rest of the brief). That message decides nothing and creates no successor: it is what makes the next supervisor step possible without the operator prompting anything. The model receives it as user-role content with the same text as before, but it is not an operator prompt: it never appears in the `Follow-up:` list, Escape never returns it to the editor, and Up-arrow never recalls it. The `/delegate` supervisor contract, the resource-preparation contract and the `/graph resume` prompt are sent the same way.

In the chat each of these messages is one compact line, with the kind, the short run id, the node and, for a captured result, the candidate kind and answer size; `ctrl+o` (the `app.tools.expand` binding) shows the full text. Terminal control sequences are stripped before display. Display grants nothing: the retained answer is still a worker's output to judge.

Delivery is recorded only when the session has started the message (its `message_start`, matched by attempt key, never by text) and the model has answered it without a provider error. A wake-up submitted while the session is idle that does not start within five seconds stays pending and is submitted again after a growing pause (5 s up to 60 s). A wake-up queued behind a running turn waits for that turn without a timeout. If you discard it with Escape, it comes back once by itself after five seconds; discard it a second time and it waits for you: one notification line says the result is waiting, and it follows your next prompt. While Pi is compacting, no wake-up is submitted and none spends retry backoff. A model call that fails (for example an expired credential) does not count as delivery, and the wake-up is not sent again because it is already in the transcript: one notification line says the result is waiting, and delivery is recorded after the next turn that completes without error. Before this change such a wake-up counted as delivered as soon as its turn started. A crash between capture and delivery, or a wake-up still waiting when the session ends, leaves it pending for the next session start or sweep; capture itself is settled and idempotent, so a replay repeats a signal and never repeats work. A superseded attempt or a cancelled run is marked notified and named rather than woken.

A collection that throws is retried, bounded by five attempts and `PI_AUTO_COLLECT_DEADLINE_MS` measured from the first completion signal, because a result file the launcher's own settlement evidence has not caught up with is a retry and not an error. Past either bound the collector gives up and says so: it records a collection failure with a diagnostic under `<graph home>/failures/<runId>/` naming the attempt, the last error and the recovery action, and the supervisor is told. The attempt itself is not settled and its run directory is kept, because the worker's result may still be on disk: `op=collect` on that operation captures it by hand, with no automatic bound. If that cannot capture it either, `op=collect` settles the attempt failed and `op=retry` replaces it. `op=status` shows such an attempt as `collect=<n> failed, op=collect to recover`. A failure is never reported as an empty success. A live but silent worker is untouched: an unreadable process table leaves it `unknown` rather than orphaned.

### Experimental offline image preparation

On Darwin arm64 with a clonefile-capable filesystem, run from the package directory with the pinned kernel, root archive, Linux Node, npm archive and pip wheel in the image directory. The Python/Node profile is opt-in. The graph database and image directory must share a volume for manifest leases.

```sh
python3 -IB lib/vm/prepared.py
# Save the printed manifest digest independently. To verify and boot that same generation:
python3 -IB lib/vm/prepared.py --reuse "$TRUSTED_DIGEST"
# Set in the supervisor environment before initializing a new run:
export PI_WAVE_VM_GENERATION="$TRUSTED_DIGEST"
```

#### Common core and optional toolchain profiles

Prepare the bare core above first. Place independently approved, offline ZIPs under `profiles/<sha256>.zip` inside the image directory. Supply their expected SHA-256 values independently, not from a cache directory listing. Compose a complete profile set from a **bare** core; use the returned generation digest for new runs. Repeated `--profile` arguments can be given in any order.

```sh
python3 -IB lib/vm/prepared.py --compose "$CORE" --profile "$WEB" --profile "$OTHER"
```

From the source checkout, use these optional builders with the indicated upstream distributions. Both verify pinned SHA-256 values before unpacking. Set `PI_WAVE_VM_IMAGES` explicitly to the absolute image directory for these examples. Each prints the profile digest; compare it to the expected value below before composing. Existing archives are not overwritten.

```sh
python3 -IB test/support/vm/go_profile.py go1.27.5.linux-arm64.tar.gz "$PI_WAVE_VM_IMAGES/profiles"
# ab98bf8283e102402df7a960f704ba862062331a08445da2608e97edd3ffbebe
python3 -IB test/support/vm/uv_profile.py uv-0.13.15-py3-none-manylinux_2_28_aarch64.whl "$PI_WAVE_VM_IMAGES/profiles"
# 06dbfa1b8690fdfe480c00e84abdd3f61c988c39e5ce461e91ad22cf225811da
```

For additional profiles, create a private source directory and run the builder from the source checkout. `--fetch` downloads missing pinned archives during preparation only; omit it for already populated offline sources. `language-sources.json` and `general-sources.json` beside the builder record upstream URLs and SHA-256 values. Compare the printed **profile** digest before composing. Use the resulting **generation** digest for selection. Build each large stack from the bare core, not from another stack.

```sh
python3 -IB test/support/vm/language_profiles.py general "$SOURCE_DIR" "$PI_WAVE_VM_IMAGES/profiles" --fetch
```

| Profile | Guest smoke coverage | Verified profile SHA-256 |
| --- | --- | --- |
| `general` | Git hash, Bash, local curl, jq, ripgrep | `2ea605cd1e9986df4cd1c47d2ed47b3d7586b9b94036e48ef28e0926b74f8a02` |
| `native` | GCC, G++, Clang, Clang++, Make and CMake | `698f5f1c0f89b1d6b53bcc3baa6772340e79e4f5a28f59f63833ac56b7fb2fa9` |
| `jvm` | Java and Kotlin compilation and execution, Maven and Gradle versions | `a3ddfe40f694d57c3e59802b478f7edd6131c42cb8c9fe7854ee3f9cf55f9dbe` |
| `node-tools` | nvm selection of bundled Node, pnpm version and tsx execution | `478a94da69c4a9e4ef3be7cb04c03eb5849dcf2a8768541019a07c340b329101` |
| `rust` | Cargo offline build, test and run | `40188eacba6ec0cbe8e080c87380cbb449a7fb36c858c60684904835552f8899` |

These are offline tool checks, not project dependency installations. The `nvm` command selects the bundled version in its own shell; it does not change a parent process. The general pack is for local commands, not Git remote helpers.

The Go wrapper sets `GOTOOLCHAIN=local`, `GOPROXY=off` and `CGO_ENABLED=0`. Its smoke test checks the version and builds, runs and tests a dependency-free module. The uv pack checks its version and creates an offline environment using the core interpreter. Put executables and virtual environments in `/scratch` inside the guest, not in the audited workspace.

Each ZIP contains regular files only, no directory entries or links. Include `profile.json` (for example `{"name":"typescript","version":"5.9.3"}`), `smoke.py` and the tools. Use distinct lowercase profile names and unique `bin/<command>` entries. Commands are executable under `/opt/wave/bin`, after core commands on PATH; other files are under `/opt/wave/<name>/`. Use Linux ARM64 executables compatible with the guest libraries or scripts with a guest interpreter. No host installer runs. Preparation admits up to eight profiles with a combined 512 MiB expanded size and 16,384 files. These are limits, not guarantees that a compiler fits in guest memory.

Before publication and on `--reuse`, Wave runs the core smoke check and then each profile's Python smoke script as an unprivileged user in a separate offline VM. Scripts must return zero, verify versions and exercise actual commands. The check is only as good as the supplied test. The source checkout includes an offline example: `python3 -IB test/support/vm/typescript_profile.py typescript-5.9.3.tgz "$PI_WAVE_VM_IMAGES/profiles"` (set the absolute image directory explicitly for this example). It verifies the tarball, then builds a pack whose smoke script compiles and runs a TypeScript program. No SDKs are bundled with Wave. Reprepare older experimental generations after this format change. Reap abandoned marked clones on the next allocation or with `python3 -IB lib/vm/prepared.py --reap`. A live allocator or launcher holds a shared lock. The sweep skips locked, unmarked and unfamiliar layouts and never releases graph pins. It does not clean abandoned build staging or old-format allocations.

A fresh build stages a task-free archive under `generations/` and publishes it only after an offline guest check. Use `--reuse` to avoid rebuilding; never take a digest from an untrusted cache listing. A changed package, host or artifact requires explicit preparation. Each allocation verifies private clones before appending its own bootstrap. No shared writable guest or warm pool.

#### Automatic selection from approved generations

Instead of pinning one image globally, set `PI_WAVE_VM_GENERATIONS` to a JSON array. For example, with independently verified core and TypeScript generation digests in `CORE` and `WEB`:

```sh
unset PI_WAVE_VM_GENERATION
export PI_WAVE_VM_GENERATIONS="$(printf '[{"markers":[],"pin":"%s"},{"markers":["tsconfig.json"],"pin":"%s"}]' "$CORE" "$WEB")"
```

Wave compares the set of configured marker names found as regular files anywhere in Git HEAD. It ignores uncommitted changes. A repository with multiple configured markers needs a rule containing that exact combination. Only names mentioned in the configuration participate. The empty set covers no matches, home, operations and absent workspaces. No exact rule or duplicate rules block initialization. An explicit `PI_WAVE_VM_GENERATION` overrides automatic selection. Neither mode downloads or composes an image at dispatch.

New runs pin the selected digest and image directory. Retries and resumed runs ignore later selections. Switch to an earlier compatible digest for new runs or unset both selection variables to return new runs to ordinary preparation. Missing or incompatible pinned images block dispatch. Keep old images until their runs are pruned. `python3 -IB lib/vm/prepared.py --retire "$OLD_DIGEST"` refuses a leased manifest. Do not remove lease files manually.

### Restricted VM dispatch

New repository builds pin HEAD at initialization and use one detached Git worktree under `<graph home>/build-worktrees/<runId>` outside the repository. `op=integrate` on an implementation places changes there, not in your checkout. Because the worktree is pinned at HEAD, uncommitted or staged edits in your checkout are **not** part of the worker's base: commit the work you want built before initializing the run, or Wave will build from the last commit without it (a home run avoids the Git pin for non-repository tasks). Workers still run in independent VMs; read-only successors see accepted journaled postimages. Attach a local test by name at initialization. Independent review, research, home, operations and existing runs retain their own placement rules.

After an accepted audit PASS, the supervisor publishes the combined accepted files to the original checkout through the integration journal. This leaves uncommitted changes, not a branch or merge. Check `publication` in the decision response or `/graph status`: terminal graph status alone is not proof of placement. Local changes under owned roots, unmerged entries and a changed HEAD can block publication. Preserve your edits; Wave never auto-stashes. Once safe, retry `op=integrate` with the run ID and the successful **audit** operation ID, without a decision. A replay does not reapply completed edits. Pending publication survives prune; successful publication removes the temporary worktree. Pruning discarded runs cleans up their private worktrees. A passing guest check does not verify unrelated local edits. Under `workspaceModel:'branch'`, publication additionally requires review, test **and** audit to be fresh on the current tip. When a gate is `stale` or `missing`, retrying `op=integrate` cannot help — the block is `fresh run required`, not a conflict: dispatch fresh gate workers on the tip, accept their verdicts, and only then publish. `/graph status` prints the `gates` line naming each node's state and examined revision so you can see which gate to rerun.

Wave offers Claude Code, Codex and catalog OpenAI Chat Completions models native proposal tools. Other Pi CLI workers use a single JSON object with `name` and `arguments` instead. Both paths use the same strict TypeBox schemas. The broker advertises only available actions (`read_files`, `run_check`, `call_service`) and one final tool (`submit_plan`, `submit_changes`, `submit_review` or `submit_answer`). Only snapshot reads can batch. Each requested slice counts toward the eight-read limit. Repeating a path and offset reuses the supplied slice and prompts the model to use it; distinct offsets may overlap. At the limit Wave stops offering reads but still accepts a final submission. Plans retain structured slices; Wave appends the validated verdict to review findings. The broker independently enforces VM permissions and budgets. No host tool is executed by the provider. Markdown and `WAVE_FINAL` are not protocols. Malformed proposals can trigger **one additional model request** per loop within the same deadline, without replaying completed actions. The correction includes a fixed hint and the current tool definitions, never the rejected reply. `VM provider invalid proposal (syntax then schema-policy)` means malformed JSON followed by a schema or policy rejection; successful actions may separate the failures. Other categories are `duplicate-key`, `envelope`, `blocks`, `argument-integrity`, `stop` and `validator-failure`. Incomplete turns and validator faults stop immediately. Older `object then object` reports describe response shapes only. Private attempt debug evidence (`proposalRejections`, at most two entries, never used for validation or decisions) also records coarse allowlisted context for each broker decode rejection: `offered` (`offered`, `not-offered` for a known Wave tool not offered on that turn, or `unknown`), `remaining` read-slice, check and service-exchange budget slots (`reads` 0–64, `checks` and `services` 0–3) and a coarse reply `size` bucket (`lt-4k`, `4k-32k`, `32k-128k`, `128k+`). Never recorded: tool names, arguments, source bytes, reply text or parser excerpts. Supervisor rejection-history lines show these fixed context tags when present; malformed context in a retained bundle fails closed.

For a review run with a frozen review policy (`reviewPaths` independent reviews), `submit_review` instead advertises and enforces the strict report contract via structured parameters `report` (a JSON object with the 12 named keys `binding`, `scope`, `goal`, `criteria`, `claims`, `areas`, `High`, `Medium`, `Low`, `risks`, `complete`, `recommendation`, each with its own schema and description) and `verdict` (`PASS`/`FAIL`). Wave's broker maps the named keys into the frozen 12-slot order and writes line 1 with compact `JSON.stringify`, line 2 `REVISION: <revision>` from the frozen attempt context and line 3 `VERDICT: <verdict>`, so the model never builds a one-line JSON tuple inside a string or retypes the revision hash. The broker's validator checks this composed 3-line report with the same `validateReview` that `op=decide` uses, so an invalid report gets the single targeted `review-report` correction (with a specific failing-check reminder) instead of reaching settlement. If corrections are exhausted, the failure is terminal `proposal.invalid` with `detail: review-report` and optional allowlisted `field` label in rejection history (`proposalDiagnostic` v1 unchanged). Unmarked legacy reviews keep their original free-form `findings` contract. Writable workers' shared Python guidance (`SYSTEM`) also recommends building expected backslash strings with `bs = chr(92)` and comparing `json.loads(text) == expected` values before write calls.

On Apple silicon with Virtualization.framework, `swiftc`, `codesign` and `cpio`, VM images live in `~/.cache/pi-agent-wave` (mode 700). This location is independent of the checkout and Pi configuration. To override it, set `PI_WAVE_VM_IMAGES` to an absolute directory before starting the supervisor. Empty or relative values are invalid. A run remains bound to its original directory. Images are never bundled in npm or Git and are **never fetched automatically** during dispatch, retry, settlement or worker execution.

On a fresh machine, explicitly provision the five pinned base artifacts once from the package directory (dry-run without `--apply`; Python 3.12+ stdlib only, never run as root):

```bash
cd extensions/pi-agent-wave
python3 -I -B scripts/bootstrap_vm_images.py           # preview sources, hashes and target paths; zero network/writes
python3 -I -B scripts/bootstrap_vm_images.py --apply   # download immutable HTTPS inputs, verify SHA-256 and size, derive and publish atomically
```

`--destination /abs/dir` overrides the target for one run; otherwise it uses non-empty absolute `PI_WAVE_VM_IMAGES`, else `~/.cache/pi-agent-wave`. Already-valid files are skipped untouched (no network calls when all five are valid). Downloads are built into a private staging directory inside the destination and published by atomic rename only after every needed file passes SHA-256 verification, so an interrupted run never leaves a half-written file at a target path. `test-vm.sh --prepare-images` runs this same bootstrap with `--apply` before the offline VM gate. This base-artifact bootstrap is separate from the toolchain-generation lifecycle (`tasks/handoff-vm-golden-image.md`).

The macOS boot binary is compiled from the package's Swift sources once per source/toolchain combination and cached in `~/.cache/pi-agent-wave/boot-cache` (mode 700), never inside the image directory. Each VM launch copies the cached, signed binary instead of recompiling. Set `PI_WAVE_VM_BOOT_CACHE` to an absolute directory to relocate the cache; tests use a temporary one. A cached binary is verified against its recorded SHA-256 before use and rebuilt on mismatch.

The guest root filesystem payload is likewise unpacked once into a content-verified template under `<boot cache>/rootfs-templates/` (keyed by the pinned rootfs, node and npm digests) and cloned per attempt with APFS copy-on-write (`/bin/cp -cR`). Source image hashes and every template file hash and symlink are verified on each preparation; tampered sources or templates are rejected or rebuilt from the verified archive. Per-attempt scripts (`guest.py`, `bytecode_proof.py`, `init`, `dhcp`) are always written fresh. Already-pinned prepared generations remain bound to their sealed pin.

For the offline VM gate (`scripts/test-vm.sh`), Python VM suites run in bounded parallel child processes (`WAVE_TEST_VM_JOBS`, default `4`; set `1` for deterministic serial order). Every unit runs in its own isolated subprocess with its own log; any unit failure fails the gate.

| File | SHA-256 | Immutable source / derivation |
| --- | --- | --- |
| `Image` (kernel) | `ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f` | gzip-decompressed `boot/vmlinuz-6.8.0-147-generic` from [linux-image-6.8.0-147-generic_6.8.0-147.147_arm64.deb](https://ports.ubuntu.com/ubuntu-ports/pool/main/l/linux-signed/linux-image-6.8.0-147-generic_6.8.0-147.147_arm64.deb) (deb sha256 `75159df987469ba9feb93a638a7f2a42511802fbf0f06ff891d2702bd7d3b23c`) |
| `noble-server-cloudimg-arm64-root.tar.xz` | `b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652` | [Ubuntu noble release-20261017 rootfs tarball](https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-arm64-root.tar.xz) (immutable `release-20261017/`, not `current/` which rotates) |
| `node` (Linux ARM64 v24.21.0 executable) | `0f8949d1028f6d61506b2d5bc57e7e6fe893d7b1997509b7847294fc9c616584` | extracted `bin/node` from [node-v24.21.0-linux-arm64.tar.xz](https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-arm64.tar.xz) |
| `node-v24.21.0-linux-arm64.tar.xz` | `6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2` | [Node v24.21.0 linux-arm64 tarball](https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-arm64.tar.xz) (needed by guest Node installer and VM gate) |
| `pip.whl` | `8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb` | built from [pip 26.2.2 sdist](https://files.pythonhosted.org/packages/fa/e8/0842d757e483e895e670f655084cfe8b8c72580c6769a76b30b2789a0608/pip-26.2.2.tar.gz) via `flit_core` 4.1.0 in an isolated subprocess with fixed zip timestamp `(2026, 10, 25, 18, 24, 36)` (needed by guest pip installer and VM gate) |

For the offline VM gate, `scripts/test-vm.sh` defaults `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` (when unset or empty) to `PI_WAVE_VM_IMAGES` if non-empty, else `~/.cache/pi-agent-wave`, verifies all five files above exist before running any checks, and never downloads by default. `scripts/test-vm.sh --prepare-images` provisions them first via `bootstrap_vm_images.py --apply` (requires both test directories to resolve to the same path).

Use a new headless run. The first VM dispatch pins the directory for subsequent dispatches. Missing configuration on resume, Herdr **execution transport** and execution-required independent review are refused.

**Herdr presentation** is independent of transport. In a Herdr TUI, registration opens an unfocused `Wave` tab per attempt showing role, model, task, elapsed time and the published activity tail. The viewer reads the graph read-only. It registers its own pane in the Herdr Agents sidebar as `wave-<role>-<id>` and releases that entry when it exits. The badge shows `working` while running, `blocked` during failure dismissal, and `unknown` while awaiting capture or checking status. If Herdr does not support pane reporting, the tab still works. Successful candidate capture closes the viewer (not a review verdict). Cancellation closes it immediately; failures, interruptions and rejections without a candidate close after two minutes. Unknown and awaiting-capture states time out after ten minutes. Configure these defaults with `WAVE_VIEW_DISMISS_GRACE_MS` and `WAVE_VIEW_STALE_GRACE_MS`, or close early with Enter or `q`. Closing a tab never stops a VM. Resuming the same Pi session reuses the labelled tabs in that workspace and creates missing ones for active attempts. `/graph agents` is available on demand, and opens automatically if tab creation is unavailable. Headless and ACP supervisors do not open tabs.

- **Inference:** The effective `api` (model overrides provider) in the private `models.json` snapshot selects Pi AI's `openai-completions` stream dynamically, including for Alibaba. It requires an exact model entry, HTTPS base URL (HTTP only on loopback) and preflighted API key from the private attempt auth store. Configure an endpoint that supports streamed tool calls; live compatibility is not established by loopback tests. Other Pi CLI workers run without tools. `claude-code/*` and `openai-codex/*` use the package Claude stream and Pi AI Codex provider, not the host coding CLIs. Use an exact supported catalog ID and Pi `claude-code` OAuth or a Codex OAuth access token respectively. When an exact Codex ID is absent from Pi AI, Wave checks `PI_MODEL_CATALOG` or the Pi agent directory’s `models.json` at dispatch. It snapshots just that entry’s validated identity and capabilities for the host broker. The subscription endpoint and credentials cannot be overridden by catalog entries. Unknown, ambiguous or incompatible IDs block dispatch. A catalog entry does not grant account access. No model substitution occurs. No API-key fallback or login in the guest. Offline session tests do not establish live provider compatibility.
- **Network:** offline by default. Only for trusted code, set `PI_WAVE_VM_NETWORK=nat` in the supervisor before a new run. This enables unrestricted outbound VZ NAT, **including reachable host and LAN services**. Dependencies and programs can send the entire checkout and inputs elsewhere. There are no inbound port forwards or host mounts. To override DHCP DNS set `PI_WAVE_VM_DNS` to an IPv4 resolver. The first dispatch pins these choices. Independent evidence review and cache verification stay offline.
- **Guest installers:** optional files beside `Image` in the resolved image directory, checked by SHA-256: `pip.whl` (pip 26.2.2, `8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb`) and `node-v24.21.0-linux-arm64.tar.xz` (`6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2`, also requires the pinned `node`). Run `python3 -m pip install --target /scratch/packages ...` or `node /npm/bin/npm-cli.js install --prefix /scratch ...` inside a program. Add the target to the import or module search path. Installs disappear after each boot. ARM64 Linux, diskless memory and time limits apply; no promise of native build tools or root privileges.
- **Offline dependencies:** declare pure `*-py3-none-any.whl` inputs. The guest unpacks supported wheels into private dependencies before each program. Supply all transitive dependencies; no downloads, native extensions or setup scripts.
- **Snapshot services:** attach only trusted registered producers whose sole environment mapping is `WAVE_SNAPSHOT_URL` = `http://127.0.0.1:{port}/snapshot`. The producer runs **on the host**, with host privileges. It must bind loopback and return disposable data on that GET. Wave stops it before guest execution and supplies `/inputs/service-<name>`. No automatic replacement or evidence-only service access.
- **Interactive services:** register a trusted disposable host service with the sole mapping `WAVE_RPC_URL` = `http://127.0.0.1:{port}/exchange`. Bind loopback only. An ordinary worker can ask the broker for up to three POST exchanges while proposing changes. Each request and response is UTF-8 text up to 4096 bytes, status 200, no redirects. The provider sees replies. The service retains state between exchanges and stops before final execution. No arbitrary URLs, socket forwarding or interactive services for declared operations. Treat requests as untrusted; never offer host shell or filesystem access.
- **Home and operations:** begin empty, not from host files. Use a dedicated non-hidden home subdirectory and explicit owned outputs. Operations run `python3 -c`, `node -e` or a frozen script input name in the guest, with the declared workspace as logical cwd. Checkpoints come from staged output, not a prior destination. Output excerpts can reach the provider.

Ordinary workers accept up to 256 KiB of declared inputs combined, subject to the serialized request limit. The guest sees read-only `/inputs/<name>` files, never the original host paths. Evidence-only review still refuses inputs. Host preparation recipes are skipped. For independent review set `evidenceOnly: true`: the reviewer receives the retained UTF-8 before/after text, executable flags and any previous report inline (48,000 bytes for the complete task), with no terminal and no checkout. An ordinary read-only build successor can inspect uncommitted changes only when they match this run’s accepted, applied journal entries at HEAD. Wave supplies the retained file contents, not working-tree bytes. The index must remain unchanged. Otherwise the checkout must be clean with a local `.git` directory, regular files only, at most 4096 entries including directories, 4 MiB per file, 16 MiB raw and 24 MiB serialized source. The dispatch specification and VM fixture are capped at 25 and 26 MiB respectively. Executables remain protected. Owned regular files may contain arbitrary bytes; binary assets are listed by name and can be inspected with guest checks. Above 48,000 serialized text bytes, the provider receives an inventory and can request up to eight 8192-character slices from the frozen source before proposing one program. Each read adds a provider turn under the same deadline. The stopped inventory allows 8192 entries and 20 MiB of raw file data; at most 128 files may be edited.

**Interactive checks:** ordinary workers can request up to three Python checks, each starting from the frozen snapshot in a fresh VM. They can invoke `/busybox` and, if configured, `/usr/bin/node`. A check has 20 seconds offline or 120 seconds with NAT and returns its exit status and the first 4096 bytes of combined output. Read-only checks must leave the tree unchanged. Writable checks may try owned edits; only the final program can deliver them. Each check adds a provider turn. The settlement proof retains statuses and digests, not the output. A passing command is not a review verdict.

**Disclosure:** the selected provider can receive any file in the supported commit, the task, declared input contents through check output, and accepted answers, not just owned files. Use only repositories approved for that disclosure. Host Pi inference runs without tools. Independent evidence-only review is static inspection, not proof of test execution. Writable proposals run once as unprivileged Python in a diskless guest without host mounts. Networking is off unless the operator enables NAT. Python starts with `-B` to prevent routine import caches. The collector verifies stopped output and reproduces eligible CPython caches separately before ordinary staging, even if the worker re-enables bytecode writes. The retained settlement `vmProof` records exclusions. This does not isolate supervisor commands, integration or subsequent execution of accepted code.

**Boundary of protection.** Missing VM configuration blocks launch. This change does not isolate pre-existing workers or the supervisor. A cleanup proof covers the named worker resources, not the integrity of the host. Do not run destructive commands on the assumption that a worker has a disposable host.

**Unattended replacement.** After collection, an identified owning session may spend the existing retry budget for a new headless repository dispatch with no candidate, a matching retained settlement and clean closure proof, and an absent attempt directory. Only an exited empty answer or an explicit transport failure such as `worker timeout` or `HTTP 429` qualifies. An incidental status number in diagnostic text does not. Independent reviews, operations, home runs, commands, host services and historical claims are excluded. The retry transaction records the replacement authorization for that identity. On restart the owner waits out the original backoff, then claims the ordinary dispatch once. A superseded failure does not wake the supervisor. Failed preparation or an uncertain launch stops automation; check `status` before taking action. This does not retry an ownership refusal, recover rejected bytecode or approve work.

When the budget is spent, including after a supervisor restart, the collector makes a local check under the collection lock before reporting failure. It can recover a unique published settlement for this attempt if the attempt directory is gone and the matching cleanup audit proves closure and absence and binds the attempt key and exact settlement digest. Older cleanup records without those bindings cannot authorize this expired-budget recovery. This runs no launcher and spends no model calls. Success delivers the normal decision brief; missing or conflicting proof leaves the failure visible. A launcher still holding the lock is never bypassed.

Each automatic capture runs under what is left of that deadline. The launcher is given half of it to wait for the result file and then tears the attempt down and reports; when the whole budget is spent the launcher process is stopped and the attempt is reported failed. Captures run side by side, so one that is slow or stuck never holds up another worker's result. An attempt stays locked against a second capture until its launcher has really exited, and the lock holds across processes: it is a file under `<graph home>/locks/`, so another Pi session's manual `op=collect` on the same attempt waits for the owner's capture and then reuses its result. A lock left by a process that no longer exists is taken over. A manual `op=collect` is not bound by this and keeps `PI_DELEGATE_WAIT_TIMEOUT_MS`.

`op=status` renders the four facts separately per operation, and settles nothing: `process`, `capture`, `notify` and `collect` (the retry count) beside `candidate` and `decision`. `op=watch` and `/graph watch` stay read-only views, and neither is needed for collection to happen.

### Settlement and cleanup

The answer and the audited overlay changes are retained as content-addressed private files and the settlement record is published before the worker session closes, the provider boundary is verified, or anything is cleaned up; a failure after that point is reported as a post-settlement failure and never discards the candidate. When capture is incomplete or produced no candidate, the raw worker stream is retained beside the record as private evidence.

Cancellation, focus failure, abort, retry, and cleanup all run the same persisted `acpx-cancel.ts` boundary: it validates the ACPX session, record, attempt key, and AgentFS session cwd, requires structured cancel acknowledgement and the transition to `idle` or `no-session`, then requires `session_closed` and final `no-session`.

Cleanup audits the queue owner, ACPX session files, AgentFS mount, server, database, and HOME, provider links, Herdr agent, pane, and tab, owned processes, and the attempt directory, and records that audit as `cleanup-<agent>.json` every time, including a repeat cleanup of an already torn-down attempt. Absence is the goal: a present resource is a failure, an already-absent one converges. A settled Herdr worker's tab is closed as part of settling, after its ACPX session closes and before this audit, so a run that settles happily converges without an operator cleanup pass; a close that fails is reported with the audit's own failure rather than replacing it. `sessionClosed` is true only from an observed cancellation, an observed close, or a session absent from both session files and owned processes, and `sessionClosureEvidence` says which. Cleanup names credential targets by basename only.

### Watching a worker

The worker runs ACPX with `--format json --json-strict` because settlement needs the JSON-RPC stream to retain the answer and observe the session. That stream is written only to the attempt's private capture files. What the launcher prints, and therefore what a Herdr pane shows, is a rendering of it: assistant text as it streams, thoughts dimmed, one line per tool call (`\u25b8` started, `\u2713` completed, `\u2717` failed), `plan: done/total steps`, and short rules for prompt start, `end_turn`, cancellation and errors. Adapter bookkeeping (usage, commands, session info) is suppressed and non-JSON lines pass through prefixed with `|`. Nothing in the rendering is a success signal.

The live views read that terminal, not the capture file. `/graph watch`, `op=watch` and the agent list run `herdr pane read <pane_id> --source recent` for each running worker, so what an operator sees is the worker's own output and deleting the capture file changes nothing. A worker whose transport has no terminal reports that plainly instead of falling back to a file. `/graph watch --follow` is the navigable form: the summary stays on screen above the editor, a number plus Enter opens a worker's details, and it closes on `q`. `/graph focus` is the only command that brings a Herdr tab forward.

A headless worker has no pane, so its supervisor publishes the same output live on a loopback endpoint instead: a `127.0.0.1` listener on an ephemeral port, admitting only a connection that presents the per-attempt bearer token written mode 600 beside the run's other private files. A subscriber receives a bounded window of what was already emitted - the most recent output, capped in number of pieces and in total size, so a late subscriber is shown where the worker is and the channel's memory cannot grow with the worker - and then the live output as the worker writes it, whether or not it has ended a line. The channel retains nothing: the listener, the token, and the endpoint descriptor are all gone once the supervisor exits. The bind is probed before dispatch, so an unavailable loopback is the named blocker `live worker stream unavailable: cannot bind a loopback listener on 127.0.0.1 (<code>)` rather than a worker that starts and cannot be watched.

The loopback backend is chosen because it behaves identically on macOS, Linux and Windows, but **Windows remains unsupported**, for three reasons this channel does not address: `scripts/headless_supervisor.py` requires the private PTY executable `script`, which Windows does not provide; `scripts/doctor.mjs` fails on any platform other than `darwin` or `linux`; and AgentFS v0.6.4, a hard requirement, needs FUSE and Linux mount namespaces. These are recorded gates, not solved problems.

### Denials and empty turns

A denied authorization is permanent. ACPX exits with code 5 and prints `Permission request denied or cancelled` when every permission request in a turn is denied; the worker result records `permissionDenied` with `status: permission_denied`, the launcher raises `worker approval block: permission_denied …`, and the classifier resolves it to `approval-block`. The operation parks for authorization without spending the budget or switching provider.

A worker that exits without a candidate, because its capture was empty or incomplete, is a transient `worker-empty-answer` failure: `retry` spends the same-model budget and then the chain, and the raw stream is retained for diagnosis. An owned-write worker that changed nothing and whose reply was not captured settles this way too; the staging manifest that every such attempt produces is never evidence of work on its own. No positive verdict is ever inferred from an exit code.

## Failure recovery

Read `verification.guest-rejected` as a supervisor rejection. A verified reason such as `workspace inventory rejected file metadata` identifies the failure site, not a filename. Only a confirmed child wait timeout gets the child deadline label. `guest supervisor rejected execution; detail unavailable` is the fallback for older guests and missing or invalid details. It cannot establish the historical trigger. `secondary: recovery refused an ambiguous launch` means recovery found a launch claim without a stopped tree. It is not the original cause or a retry grant.

The private bundle keeps `vmFailure` and may add `vmDiagnostic` with a verified guest record and/or a separate settlement code. Counters stay private. Older hosts still reject new error frames; newer hosts treat old errors as coarse rejections. This wire compatibility does not make generation pins interchangeable. Prepare a fresh generation for changed guest or transfer sources. Never modify a pinned image or repin a running attempt. For rollback, restore the previous guest, host and optional detail reader as a unit with their compatible generation, retaining the legacy category label. Leave existing bundles and journals intact; no migration is needed.

For failed attempts, use the fixed cause and the attempt-scoped private evidence reference when available. A provider failure, snapshot refusal, guest error, verification timeout and missing or out-of-scope edit require different checks. A reported application test timeout is unverified, not a collection timeout. `cause unknown` means no supported terminal proof. Rejection history shows provider call numbers, not retry counts: an unavailable tool or missing required field still shares the single correction allowance. Earlier rejections do not establish the final cause. Never use diagnostics as permission to retry or widen ownership.

### Worker attempts

Codex workers use `~/.local/share/pi-agent-wave/runtime-codex/node_modules/.bin/codex` when it is installed and executable. Otherwise the adapter selects its default CLI. This does not change your global Codex installation.

Every worker inherits its frozen tier, ordered chain, role, and exact-model lock. Infrastructure-shaped failures (HTTP 429 or 5xx, rate limit, quota, overload, timeout, connection reset or close, `ACPX worker failed`, `terminal=failed`, `QUEUE_RUNTIME_PROMPT_FAILED`, provider-link churn, AgentFS audit or snapshot errors, exit before result, a worker gone before its result on either transport or found orphaned by `collect` after a reboot, an ACP session that could not be opened, exit without a candidate) are transient; `retry` applies the classification. A worker lost to a reboot is therefore replaced by the supervisor's next `collect` and `retry` while budget remains, without an operator decision; nothing runs while no supervisor session exists. A session that could not be opened fails before any model is called, so when the next attempt fails with the identical message `retry` parks the operation for you instead of spending the rest of the budget and the chain: the run goes to `awaiting_user`, a `startup_failure_repeated` event is recorded, and the operation's last error names each attempt's startup evidence directory, `~/.local/share/delegate-graph/evidence/<runId>/startup-failure-<operation>-<transient>-<model>/`. That directory, written before the attempt is removed, holds the ensure's stderr, the redacted environment ACPX was given (values only for `PATH`, `HOME`, `TMPDIR`, `NODE_*`, `npm_config_*`, `ACPX_*`), the worker configuration, the ACPX home's npm `_logs/` and `.acpx/` records, and the `agentfs`, `acpx`, `pi`, `node` and `pi-acp` versions; it never holds a credential. The failure bundle names it as `startupFailureEvidence`. `/graph resume` retries once you have read it.

| Situation | Behavior |
| --- | --- |
| Transient failure, same-model budget remains | Same-model retry with full-jitter backoff; `retry_reason` set, `fallback_reason` null |
| Transient failure, budget spent, chain has another model | `model_attempt` advances, `fallback_reason` names the cause, the dead attempt's agent is marked failed, `model_fallback` logged |
| Transient failure on the last chain model | Run parks in `awaiting_user`; nothing promotes into another tier |
| Exact-model lock | Never advances; parks for a user decision |
| Semantic verdict (`FAIL`, `NOT_OK`, rejected candidate) | Never a fallback trigger; the graph's repair loop or the operator handles it |
| Denied authorization | Permanent `approval-block`; parks without spending budget |
| Worker died mid-attempt | `collect` settles the attempt `failed` and returns the diagnostic path instead of throwing; `retry` classifies it |
| Operation never dispatched | `collect` refuses without writing; `cancel` settles it with a diagnostic |
| Attempt `exited` with a candidate | Must be decided; `retry` refuses it |
| Attempt `exited` without a candidate | Transient `worker-empty-answer`; `retry` replaces it and the raw stream is retained |

When retries are exhausted, `retry` returns `exhausted: true` with the run parked in `awaiting_user` and emits a `runtime_retry_exhausted` progress event; no modal dialog, speech, or sound is raised, so headless and test runs never block on a desktop prompt. The operator resolves the parked run with `resolve` (`retry`, `defer`, `abort`, `escalate`) or `/graph resume`. A terminal picker for that choice (`resolveUserDecision`) exists in the code but is not wired to any command or tool path.

### Main session

`/failover` protects the interactive session, not workers, and is inactive until enabled:

| Scenario | Behavior |
| --- | --- |
| Delegated worker receives HTTP 429 | Already covered by the worker rules above; no `/failover enable` needed |
| Main session receives HTTP 429 | The model switches only if `/failover enable <tier>` was run in that session |
| Next candidate is from the failed provider | Skipped; recovery excludes the whole failed provider |
| Candidate unavailable or unauthenticated | Skipped; route-order search continues |
| Several providers return 429 | Recovery continues across distinct providers in route order |
| A fallback succeeds | The replacement stays active, exclusions clear, Pi's global `settings.json` bytes are restored |
| No provider remains | A visible `route-exhausted` blocked result; never a tier promotion |
| Manual model selection | Automatic switching locks until `/failover unlock <tier>` re-arms the route |
| Exact-model route | Automatic switching stays disabled |
| Semantic, invalid-request, refusal, context, tool, or quality error | Existing non-failover behavior |

Generic and quota-shaped 429s are both recoverable and stay distinct in diagnostics. `/failover status` and persisted evidence identify source and destination model, tier, route position, classification, and outcome. Raw provider bodies, headers, credentials, and keys never enter status, evidence, or retry messages.

## Verification tooling

### Host audit

The release audit includes paid provider calls. Configure the routes below and obtain explicit authorization before running from the repository root:

```bash
node --experimental-strip-types extensions/pi-agent-wave/scripts/production-audit.ts --execute
```

It writes `agent-output/production-acpx-worker-backend/final-audit.json` with direct argv records, expected and observed counts, source and artifact hashes, cleanup inventory, and secret-scan results; unexpected counts or stale source bindings fail closed. A reviewer consumes this bundle through ACPX `--no-terminal`, so nested AgentFS, package-manager, build, test, and Git-write commands are unavailable; embed the required source and evidence text in the task.

### Live ACPX matrix

For release, set `PI_WAVE_MATRIX_PI=alibaba/deepseek-v4.1-flash-1214`, `PI_WAVE_MATRIX_QWEN=alibaba/qwen4-max`, and exact `PI_WAVE_MATRIX_CODEX` and `PI_WAVE_MATRIX_CLAUDE` IDs. Append `--release` after the matrix action (for example `npm run test:acpx -- --dry-run --release`). Without that flag the original three-adapter smoke test never runs a second Pi model and cannot certify a release. Use the same credentials and VM images as ordinary dispatch. No raw Claude token file or model fallback. From the source checkout:

```bash
cd extensions/pi-agent-wave
npm run test:acpx -- --dry-run    # plan only, no credential probes
npm run test:acpx -- --preflight  # local prerequisites, no dispatch
npm run test:acpx -- --execute    # paid; explicit authorization only
```

All routes must pass local checks before any worker starts. Each adapter cancels a real headless worker, reopens its temporary graph to verify cancellation, then completes a fresh research graph. Retries, fallback, missing candidates or cleanup failures fail the gate. The audit uses only the current invocation’s private reports under `agent-output/production-acpx-worker-backend/vm-matrix-*`. Ordinary test discovery never launches the matrix. `test/` is not in the published package.

### Matched live measurement

`test/support/runtime-measure.ts` drives the production tool with real Pi-adapter workers through a fixed task and records phase durations, attempts, retries, fallbacks and outcomes into a new private `agent-output/runtime-measure-<graph>-<uuid>/` per invocation. Execution prints `evidenceDir` and tests exclusive publication there before dispatch. An explicit `--evidence-dir` must be new or empty, private (0700), writable and free of symlink components; use a different directory for every invocation. `--graph research` (default) runs the research graph on a fixed corpus; `--graph build` runs the build graph on a temporary Git corpus with one implementation slice, integrates a coding candidate with `op=integrate` before deciding it, and reads review, test and audit verdicts from the worker's `VERDICT:` line; `--graph operations` runs a fixture source command through the operations graph. `--model` selects the model and therefore the adapter (`openai-codex/*` Codex, `claude-code/*` Claude, anything else Pi); the driver preflights that adapter's credential:

```bash
node --experimental-strip-types test/support/runtime-measure.ts --dry-run
node --experimental-strip-types test/support/runtime-measure.ts --preflight
node --experimental-strip-types test/support/runtime-measure.ts --execute --repeats 3
node --experimental-strip-types test/support/runtime-measure.ts --graph build --execute --repeats 3
```

Only `--execute` spends credits. The driver accepts candidates automatically and reports cost as unknown. It measures latency, turns and recovery, not quality. `--run-timeout-ms` bounds the supervised run loop (default 40 minutes for `build`, 60 minutes for `research` and `operations`, raised from 20 minutes for `research` after slow read-heavy models exceeded 20 minutes while still settling cleanly). While workers run it samples `op=watch` every 20 s. Only aggregate `watch` counts (`samples`, `agentRows`, `rowsWithActivity`) survive, never activity or pane text. No samples means no observation, not worker inactivity.

The measurement exit status describes execution, not export. Check `exportFailures` and both summaries. A publication failure logs `write-failed` and attempts to leave `export-failed.json`; missing or inconsistent evidence also blocks certification even if the marker could not be written. The matrix preserves validated reports and diagnostics even on nonzero exit, marks incomplete exports separately, and never certifies them. Scratch cleanup remains the default.

Offline rehearsal: `node --experimental-strip-types --test test/proposal-drivers.test.ts` runs both CLIs in a disposable package with synthetic preflight and tool responses backed by real temporary graph stores. It does not verify provider, launcher or VM behavior.

Recorded runs of 2026-09-12: research 3 + 3 repeats before the report contract was removed (runtime median 422 s), build 3 repeats (runtime median 905 s, all terminal with review PASS, test GREEN, audit PASS), operations smoke 4 (terminal, checkpoint observed), and a post-removal research smoke (terminal, 266 s), all under `agent-output/runtime-measure-*`.

### Live result probe

The runtime-v1 probe runs a text prompt and a read-only source check for each of Pi, Codex, and Claude with production provider snapshots and cleanup; `--agents` selects a subset:

```bash
python3 test/support/runtime-result-probe.py --dry-run
python3 test/support/runtime-result-probe.py --preflight
python3 test/support/runtime-result-probe.py --agents claude --dry-run
```

Its passing records are the adapter evidence cited by the PRD: `agent-output/runtime-result-probe-run3-20260912/pi.json` (Pi) and `agent-output/runtime-result-probe-run4-20260912/claude.json` (Claude, under the self-write rule). Codex's probe records show that without a terminal it issues no tool call; its evidence is the research smoke `agent-output/runtime-measure-codex-20260912/run-runtime-v1-1.json`, run with the terminal present as graph dispatch always is.

Only an explicit `--execute` spends credits. It needs a private `PI_CLAUDE_OAUTH_TOKEN_FILE` and a host that permits AgentFS loopback and mounting and process inspection. Every acpx invocation carries `--max-turns 2` because the cap is fixed at session creation. Evidence records the observed ACP session id and origin, cleanup absence, and any changed configuration keys without values. The probe does not enable `runtime-v1` and is not in the npm artifact.

## Known limitations

- **Absolute host paths escape the sandbox.** On this host a process inside `agentfs run` that changes into an absolute host path writes to the host, outside the overlay, and the ownership audit cannot see it. Workers are told to stay in `.`; the operational command instruction never names a host path; a declared checkpoint that appears on the host without an overlay change fails settlement. A general guard (an AgentFS confinement option or a post-attempt host comparison) is open.
- **Adapters.** Pi is proven end to end on build, research and operations graphs. Codex is proven on research, build and operations. Claude has passed the probe and settled single live operations (2026-10-04), but has run no whole graph. Codex workers run without Codex's own sandbox, confined by AgentFS alone (see **Adapters** above).
- **Quality is not measured.** The measurement driver accepts candidates automatically; review, test and audit verdicts come from the workers, and independent review of a candidate remains the caller's decision.
- **Capture.** One Pi synthesis turn in the operations smokes exited with an incomplete capture and no answer; the retry replaced it and the raw stream is now retained whenever that happens, but the cause is not yet known.
- **Dispatch identity is reserved at registration, not before launch.** A crash between the launcher's start and the attempt's registration leaves a launched worker with no attempt row; it is settled through `cancel`. Reserving the identity before launch is recorded as open.
- **No browser inside a worker on macOS.** With `agentfs v0.6.4` on macOS, the sandbox denies `IORegisterForSystemPower`, and Chromium, Chrome and Playwright's headless shell crash at startup. Attach a browser as a host service (see **Host services**), or run browser tests in the supervisor session after integration.
- **Live proofs need a capable host**: AgentFS loopback binding and mounting, process inspection, provider credentials, and explicit authorization to spend credits.
- **Progress diagnostics are observation-only.** They never stop, retry or steer an attempt. The offline VM replay (`test/support/progress-replay.sh` in the source checkout) compares candidate bytes, graph decisions, check budgets and settlement with diagnostics on and off. It uses scripted provider responses and an isolated notification sink. It does not certify live providers or delivery to an operator.

## Security

Pi extensions execute with your user account's full system access. Review the source before installation, especially `scripts/` and the worker-launch paths. Retained failure bundles and configuration snapshots are private evidence and may contain sensitive values; do not publish them.

## Uninstall

```bash
pi remove ./pi-agent-wave-new-design/extensions/pi-agent-wave
```

After npm publication:

```bash
pi remove npm:@dpugliese/pi-agent-wave
```

Removing pi-agent-wave does not remove Herdr, routing configuration, migration backups, or stored Delegate Graph runs. If a loose-install migration was applied, run its rollback first to restore the original files, settings, and pi-fzf configuration.

## Claude provider and header updates

`claude-code-auth.ts` registers the `claude-code` provider for the Pi supervisor. Its source is adapted from `@cgaravitoq/pi-claude-code-auth` 2.2.2 and maintained in this package. Credential discovery and refresh use the pinned `@cgaravitoq/claude-code-core` 0.1.0 dependency; the streaming adapter uses `@anthropic-ai/sdk` 0.91.1. Upstream attribution and MIT terms are in `lib/claude-auth-LICENSE`. This section is the integration reference; the upstream README is not included.

For a checkout installation, run `npm install --ignore-scripts` from this package directory before restarting Pi. If the separate auth package is already installed, remove its `npm:@cgaravitoq/pi-claude-code-auth` entry from Pi’s package list (including a source-filtered entry, if present). Do not load both providers. An existing `claude-code` login in Pi remains usable. If needed, authenticate the Claude Code CLI first, then use `/login claude-code` and choose a model with `/model`. The model catalog is inherited from the imported provider version.

This provider calls the Anthropic Messages API from Pi. Graph routes named `claude-code/*` still execute the actual Claude Code CLI through ACPX; this integration does not change worker routing or credentials. Importing the extension registers the provider and command without reading credentials or starting a refresh. Login/refresh use upstream behavior, including its CLI fallback; a fallback can invoke a model and spend usage.

Use these commands in Pi:

```text
/claude-headers status
/claude-headers update
```

Wave checks `claude --version` at session startup and before a Claude graph dispatch. It searches only trusted PATH entries (`~/.local/bin`, `~/.brew/bin`, `~/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`) and checks the resolved executable. The automatic probe has a five-second timeout and receives only HOME and a filtered PATH. Upgrades and downgrades update the saved file; unchanged versions do not rewrite it. If no supported CLI is found, the saved version or built-in default remains in use. A failed check warns without showing CLI output. Invalid or unsafe configuration blocks Claude dispatch. Use the manual command only with a trusted PATH.

For `HTTP 400 check Claude headers`, compare `status` with your CLI version, check explicit overrides and run `update` if necessary. A matching version does not guarantee protocol compatibility. For HTTP 401 check Pi OAuth, for 403 check account access, and for 429 check subscription limits. No retry switches to API-key billing for Claude.

`update` runs only `claude --version`, with a ten-second timeout, validates the result and atomically saves a mode-600 JSON file. The file is `$PI_CODING_AGENT_DIR/claude-code-headers.json`, defaulting to `~/.pi/agent/claude-code-headers.json`:

```json
{
  "schemaVersion": 1,
  "claudeCodeVersion": "2.1.268"
}
```

At dispatch, Claude VM workers snapshot only the schema and saved CLI version into the host broker’s private Pi directory. Updates apply to subsequent attempts. The file must be a regular, user-owned file of at most 4096 bytes, not a symlink or writable by group or others. The guest receives neither this file nor OAuth credentials.

The default is 2.1.268 when the file is absent. Each request reads the file, so a successful update takes effect immediately. Invalid JSON or an unsupported schema produces an explicit error. A failed version query preserves the existing file. After installing a new Claude Code release, run `update`; there is no background polling or automatic installation of releases.

The selected version controls both User-Agent and the existing billing system block. `ANTHROPIC_CLI_VERSION` overrides the saved version, `ANTHROPIC_USER_AGENT` overrides only User-Agent, and `CLAUDE_CODE_ENTRYPOINT` retains the upstream entrypoint override (default `sdk-cli`). `status` reports the effective version and whether the User-Agent override is present. Do not include tokens or account identifiers in the JSON. Other header-rewriting extensions can override the outgoing request again; remove overlapping rules for this provider if you want this configuration to control its headers.

Version detection does not discover beta flags, billing algorithms or identity changes. Those remain tested source changes. Local request tests prove metadata construction and stream handling; they do not establish live API compatibility or that the reported “Unknown error” is fixed. Subscription acceptance remains controlled by the service.

If a Claude model stops with `refusal`, Pi displays that exact reason plus the server's category and explanation when provided, preserving any partial answer and usage. An unknown stop reason is named explicitly. `model_context_window_exceeded` is treated as a truncated response. These diagnostics do not establish why a particular live request was refused; compare the actual server explanation rather than assuming a header, quota or authentication failure.

### Claude provider tool access

The bundled Claude provider supports legacy Pi contexts and Pi 0.87 transcript-based tool and prompt declarations. After updating the installed extension, run `/reload` in Pi so the current session loads the repaired provider.


## Run history diagnostics and replay

- Usage: `wave-diagnostics.ts` (`node --experimental-strip-types extensions/pi-agent-wave/scripts/wave-diagnostics.ts <command>`) exposes `logs` (with `--operation`, `--attempt`, `--kind`, `--severity`/`--errors`, `--stage`, `--after`, `--limit`, `--json`), `inspect`/`summary` (`--attempt`), `event <runId> --id <eventId> [--attempt <id>]`, `diff <runId> --attempt <id> --from <logicalId> --submission <id>`, `trace <runId> --attempt <id> (--submission <logicalId>|--trace <ref>)` (human operator-only verified trace excerpt), `transcript <runId> --attempt <id>` (human operator-only local activity summary transcript), `report`, `replay` (offline by default; `--execute-in-fresh-vm --attempt <id> --submission <id>` prints preview and requires typing `yes`), `replay-result`, `stats`, `sweep`, `grant`, `revoke` and `delete` (`--preview` default, `--confirm` to execute). Agent-facing `delegate_graph` `op=diagnostics` is read-only and restricted to `summary`, `events`, `event`, `report`, `diff`, `replay-result` and `stats` — `grant`, `revoke`, `delete`, `sweep`, `replay`, `replay-*`, `trace` and `transcript` are refused for agents. Incident summaries also expose `provenance`/`provenanceLegend` (`observed`, `worker-reported`, `broker-confirmed`, `operator`, `inferred`) alongside `label`, `collapsed`/`collapsedTurns` (repetitive runs with `count`, `fromEventId`/`toEventId` and full `eventIds`), enriched `rootConfusion` (`requestedPath`, `feedback`, `availableLogicalRoots`), and boundary/validator `submissionRole` (`original`, `replacement`, `finally-rejected`, `previously-executed`), byte/newline counts, `stopClassification` and `budgetBefore`/`budgetAfter` fields.
- Retention and bounds: frozen per-run policy (`graphs.definition_json.diagnostics`, `maxAttemptTraceBytes` included) sets retention days (defaults 7/7 from `meta.endedAt` attempt termination; range 1..365; active attempts never age-expire), store cap (default 256 MiB; range 1..1024 MiB), per-attempt summary cap (default 4 MiB; range 32768..67108864 bytes) and per-attempt trace cap (default 16 MiB, same range), with a 512 KiB per-source-version ceiling. Private traces default off (`privateTraces: false`) and are always off on independent review runs; exceeding a cap refuses retention of the new source version rather than silently truncating or deleting active work. Caps and retention are enforced by `sweep` (invoked via operator CLI or maintenance hooks), never by deleting active attempts.
- Recovery and availability: incremental fsync'd NDJSON journals (`<graphHome>/diagnostics/runs/<runHash>/attempts/<attemptHash>/events.jsonl`) survive worker or broker SIGKILL up to the last completed write; truncated or size-capped streams set `complete: false` and `loss.gap`. Reads report explicit availability statuses (`ok`, `never-recorded`, `unavailable`, `deleted`, `expired`, `evicted`); pre-existing historical runs without journals report `never-recorded` and are never backfilled from graph rows. Diagnostic write failures (including ENOSPC) never fail a worker, alter verdicts, grant retries or touch graph database state.
- Visibility limits: agent projections expose only bounded, redacted summaries/events/reports (never raw transcripts, private trace source files, credentials or absolute private host paths). Same-workspace runs in the local graph store are readable by their supervising session (`callerCwd` realpath match); any cross-project or foreign-workspace access requires an active operator grant bound to exact `runId` (and optional `workspaceRoot`), `scope` (`summary` or `events`), `expiresAt` and not revoked, checked on every read including pages and single events. Unrelated run IDs, expired, revoked, wrong-scope or wrong-workspace grants are uniformly denied.
- Operator consent: `grant`, `revoke`, `delete --confirm` and offline/fresh-VM replay are operator CLI actions (`operatorCli: true` required server-side in the bridge; non-operator calls are denied). Fresh-VM execution replay is separate from trace consent, two-phase (`prepare` preview token binds attempt, submission, `programSha256`, pinned image, snapshot, inputs, limits, `network: false` and `proposedWrites: []`), single-use, and executes only after a human types `yes` interactively; it runs in a new offline VM (`network=False`), performs no writes to the original run and never creates a candidate or gate verdict.
