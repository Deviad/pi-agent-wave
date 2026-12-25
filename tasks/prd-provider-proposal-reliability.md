# PRD: Provider proposal reliability and diagnostics

**Status: both required Pi routes passed live checks; release not certified. No live calls authorized by this document.**

Current validation policy supersedes the earlier Qwen Flash experiments below. `agent-output/production-acpx-worker-backend/pi-pair-F7y82j/`, digest `988c9b70f73b3735b9dabe543d0e708fb84ffed7edb83af948ce6f0b6fc204af`: primary `alibaba/deepseek-v4.1-flash-1214` (pi) completed 4/4 with 0/16 replies rejected; `alibaba/qwen4-max` (qwen) completed 4/4 with 0/21 rejected. Both lifecycle checks passed with complete coverage. This pair is not a full release matrix: Codex and Claude were not authorized for this run. Do not mix earlier certificates. Focused offline checks: `agent-output/pi-release-pair/combined.log`.

US-005/T10 evidence: `agent-output/native-commentary/` on `ae59ce3490202f1bcbccc5c6b85825d194cb8d46` plus working changes (production digest `883f37e0e31d049a97351ba31d745fa5f47d9f8489d8cfa3b6d0e098c56ce0db`). `red.log` before decoder change; `green.log` focused tests. Initial full runs exposed a stale mixed-block expectation and a 30 s harness timeout. Updated the expectation to check native argument integrity and JSON-only rejection separately. `bounded.log`: full isolated suite with `--test-concurrency=2`, 1240 passed, 0 failed, live probe and Herdr skipped. `vm-alone.log`: offline VM gate passed separately, online service skipped. No timeout or budget change. Prior live results below do not certify this revision.

Offline evidence: `agent-output/provider-proposal-reliability/` (`baseline.log`: 1240 passed, 2 opt-in skips, 0 failed; `vm.log`: offline gate passed, network skipped before the final lifecycle and test-driver repairs; `baseline.digest`: production-source fingerprint; `final-audit.out`: scoped ledger and repair PASS). US-004 has a reproduction but not a complete scored baseline. T11 remains open. No provider guidance change or rollout approval.

### Live observations — 2026-12-25

Same production digest `a3da14a4301e55beb500808665d31215d2fb41c0e37ca857f255c0c6550a4ff1`. Evidence below is relative to `agent-output/production-acpx-worker-backend/`. The initial matrix was interrupted (`vm-matrix-24snyX`); do not score it. The revised matrix `vm-matrix-SmA85Y` passed with DeepSeek substituted for Qwen. The separately authorized Qwen run used the same `measure` lifecycle, one research repeat and stop-on-failure. These are separate observations, not a combined passing certificate.

| Model | Completed / dispatched | Observed rejected / validated replies | Coverage |
| --- | --- | --- | --- |
| `alibaba/deepseek-v4.1-flash-1214` | 4/4 | 0/8 | complete |
| `openai-codex/gpt-6.3-astra` | 4/4 | 0/7 | complete |
| `claude-code/claude-opus-5-5` | 4/4 | 0/12 | complete |
| `alibaba/qwen3.8-flash` | 1/3 | 5/12 | partial; not eligible for scoring |

Qwen: `qwen-repeat-HDWn3Y/pi/run-runtime-v1-1.json`, exit 1. All five observed rejections were `text + toolCall`. Planning rejected call 2, accepted the correction on call 3 and completed. One search rejected call 1, accepted call 2, then rejected call 3. The other rejected call 2, accepted call 3, then rejected call 4. Both ended in `proposal.invalid`; no synthesis or graph retry. The immediate corrections worked, but compliance did not persist. This does not establish the historical synthesis response shape.

Operator decision after reproduction: US-005 changes native decoding instead of prompt wording. References to a guidance intervention or its rollback below now refer to this decoder change. Investigate partial coverage before scoring. Any further paid runs need fresh approval.

 Paths below are relative to `extensions/pi-agent-wave/` except root documents, `tasks/` and `agent-output/`. Baseline: working tree based on `ae59ce3490202f1bcbccc5c6b85825d194cb8d46`, including the uncommitted VM failure diagnostics work. Locate by symbol, not line alone. If `failureReasons` or the display/model split is missing, reconcile that dependency first. This work order does not replace `product.md` or `specification.md`.

## Introduction

The operator needs to know **what the provider returned structurally, what Wave did next, and why the worker stopped**, even after the temporary graph is gone. In `agent-output/vm-diagnostics/live/run-runtime-v1-1.json`, run `run_9f42b47a-c5d9-448e-839c-e954a77866e5`, `alibaba/qwen3.8-flash` completed planning and both searches. `thinker_synthesize` failed without a candidate: `VM provider invalid proposal (blocks then blocks)`. The failure referenced a deleted temporary file. The graph was still active; the driver stopped on failure. This was not a guest rejection.

A **call** is a provider request inside a worker attempt. A **proposal** is a reply submitted to Wave's validator. A **correction** is the existing opportunity to ask again inside that attempt, not a graph retry. `blocks` means the non-thinking block count or kind failed validation. Empty output, multiple blocks and a single unsupported block can all qualify. The historical shape is unknown. Never report `text + toolCall` as observed in that incident.

## Goals and delivery order

- Phase A: make every measured attempt accountable as verified, partial or unavailable. Preserve sanitized failure details across both cleanup boundaries. Show the same explanation in reports and every operator view.
- Phase B: reproduce a specific failure, then change guidance only if supported by evidence. Do not trade correctness for acceptance rate.
- Release: require authorized **DeepSeek V4.1 Flash 1214 (primary Pi), Qwen 4 Max (second Pi), Codex and Claude** validation on the release candidate. An offline pass alone is not rollout approval. An unreproduced incident is not a fixed incident.

## User stories

Implement in order. For each story save a failing test or negative control, the minimal change, green output, source revision plus dirty-source digest, commands and exit codes under `agent-output/provider-proposal-reliability/`. Use temporary homes, graph databases and synthetic data. Back up dirty files before touching them. Run typecheck and diff checks on each change. Do not mark a blocked criterion complete.

### US-001: Define and validate proposal facts

As a maintainer, I want one contract so Python and TypeScript cannot disagree about what happened.

- [x] Before behavior changes update root `product.md` and `specification.md` with FR-1–FR-9, schema, privacy, gates and rollback. Preserve the previous guest-diagnostics contract.
- [x] Implement design A–B with shared valid/invalid fixtures. T1–T3 pass, including old bundles and malformed optional data. No database migration or new prompt content.

### US-002: Retain evidence across cleanup

As an operator, I want the failure report to survive removal of the worker, graph and matrix scratch directories.

- [x] Implement design C for direct measurements and the matrix, including nonzero exits, exception paths, retried attempts and successful corrections. T4–T6 pass without keeping the run root.
- [x] A missing export is visible and disqualifies live certification, but never changes the graph result, masks the original error or prevents cleanup.

### US-003: Explain failures consistently

As an operator, I want to distinguish unsupported output from a timeout, a guest error or a graph retry.

- [x] Implement design D and T7–T8. Verify actual compact and expanded terminal rendering, reports and unchanged Pi model inputs. No raw content or dead evidence links.
- [x] Update both READMEs and root `AGENTS.md` workflow guidance: examples, failure limits, private evidence location, retention, consent and rollback.

### US-004: Establish the baseline before changing prompts

As a maintainer, I want to reproduce the issue without guessing what the provider returned.

- [x] Build the offline replay and metrics in E. T9 passes. Freeze Phase A as the baseline.
- [ ] Obtain separate live authorization before any paid experiment. Record exact routes and limits.
- [ ] Run the approved baseline; record the source and result of each observed rejection. If the target shape is unavailable or not reproduced, report that and stop compliance work. Diagnostics-only rollout still requires US-006.

### US-005: Improve compliance only for a demonstrated failure

As an operator, I want fewer invalid proposals without accepting ambiguous output.

- [x] Record the native compatibility rule and offline threshold in the plan of record. Add T10 failing before changing the decoder.
- [ ] Demonstrate the targeted correction and unchanged policy offline. If no qualifying evidence, explicitly record deferred, do not implement a speculative workaround or claim a reliability improvement.

### US-006: Prove the release candidate

As a release owner, I need proof across all four model routes, not just the provider that failed.

- [ ] All offline gates and independent review of privacy, completeness and policy parity pass. Record exceptions and skips by name.
- [ ] T11 passes on DeepSeek 1214, Qwen 4 Max, Codex and Claude for the same candidate. Record per-route metrics and comparison, including failed trials. Apply the decision table in E. A missing route, missing consent, missing evidence or mixed source digests blocks rollout.

## Functional requirements

- **FR-1.** Only matching terminal evidence establishes `proposal.invalid`. A prior rejection is history, not the terminal cause. Preserve `vmFailure`, guest detail, secondary settlement events and other categories.
- **FR-2.** Record call number, reason, validated subtype if present, ordered non-thinking block kinds, exact bounded count or explicit overflow, correction action and result. Never invent absent facts.
- **FR-3.** Bind facts to run, operation and immutable attempt identity. Obtain node, adapter and exact model from trusted frozen graph data. A retry never inherits details from another attempt.
- **FR-4.** Persist only allowlisted metadata outside scratch. Never export provider text, reasoning, tool names or arguments, prompt text, exception strings, credentials, paths from messages, transcripts, guest output, database files or raw bundles.
- **FR-5.** Render one operator projection across measurement JSON/Markdown, matrix reports, status, watch, list/detail, disposable tab and failure notifications, including parked presentation where available. Keep model-facing data unchanged in Phase A.
- **FR-6.** No new correction, retry, fallback, deadline, authorization, candidate, integration, verdict or recovery path. No diagnostic field controls execution. Never use stored evidence as provider input.
- **FR-7.** Default cleanup stays enabled. Evidence failure is nonfatal to settlement. Report export health separately from execution success. Never treat missing data as zero.
- **FR-8.** Every compliance change must target a reproduced class. Keep native and JSON validation strict and equivalent. Compare matched workloads and disclose sample size.
- **FR-9.** No automatic paid checks. All four live routes must pass before rollout. Keep offline, provider compatibility and improvement claims separate.

## Design and technical implementation

### A. Follow the existing data path

| Location | Current behavior → required change |
| --- | --- |
| `scripts/vm_proposal.py` `Rejection`, `decode` | Excludes thinking, keeps first three kinds and `+more`. Compute bounded count from that same filtered list **before** slicing. Do not change validation order. |
| `scripts/vm_broker.py` around `ask`, `record_rejection`, `corrected` | Capture actual correction transitions and counters. Include the snapshot rejection branch that shares the budget. A catalog failure may have no provider call. |
| `scripts/vm_diagnostic.py`, `scripts/vm_evidence.py` `record_rejection` | Reuse existing reason/detail vocabulary, binding and private publisher. Current history retains the last two entries. Keep its old field set unchanged. |
| `scripts/delegate_core.py` `write_failure_diagnostics` | Project validated optional facts into a sibling `proposalDiagnostic` field. Do not widen raw debug retention. Capture success metrics separately before worker cleanup. |
| `lib/failure-diagnostic.ts` `rejectionHistory`, `failureReasons` | Existing reader validates shape but prints reason only; history suffix reaches both audiences. Add a separate display projection, not extra text in the shared suffix. |
| `test/support/runtime-measure.ts` collect loop and teardown; `test/support/acpx-matrix-gate.mjs` `measure` | First deletes graph root; second deletes driver scratch even on failure. Export at both boundaries. |

### B. Proposed private contract, version 1

Keep legacy `untrustedDebugEvidence.proposalRejections` readable without modification. Do not append keys there: the current TS reader rejects unknown keys. Add a separate bounded record. Example below is synthetic, not a captured response:

```json
{
  "version": 1,
  "binding": "<existing lowercase SHA-256 of attemptKey>",
  "calls": 4,
  "validatedReplies": 4,
  "rejectedReplies": 2,
  "events": [
    {"call": 3, "reason": "blocks", "kinds": ["text", "toolCall"], "count": 2},
    {"call": 4, "reason": "blocks", "kinds": ["text", "toolCall"], "count": 2}
  ],
  "correction": {"afterCall": 3, "hint": "blocks", "nextCall": 4, "result": "rejected"}
}
```

- Use exact key sets, no coercion. Integers must be finite safe integers in `0..2147483647`, never booleans. Calls in events are positive, ordered and no greater than `calls`; `null` only for documented non-provider events. `rejectedReplies <= validatedReplies <= calls`. Never clamp corrupted counters. Limit encoded record to 4096 UTF-8 bytes and events to the last two; maintain totals separately. Validate both at write and read. Unknown version, impossible relations or unsafe bytes discard only this optional record.
- `reason` and optional `detail` use existing closed vocabularies and valid pairings. Only `blocks` can carry `kinds` and `count`; require both together. Map unknown kinds to literal `other`. Keep the first three in order, preserving duplicates. Count `0` requires `[]`; otherwise length must equal `min(count,3)`. Above 255 use literal `256+` with three kinds. Render truncation explicitly. Legacy `+more` means **at least four**, not exactly four. Do not infer native mode, tool validity or user intent from block shape.
- `correction` is null if none scheduled; otherwise `afterCall` identifies the triggering event (nullable for non-provider rejection), `hint` is a fixed reason code, never hint text. `nextCall` is null until the next request starts. Result enum: `scheduled`, `sent`, `accepted`, `rejected`, `interrupted`. `accepted` means the corrected proposal passed validation, **not** task success. `rejected` requires a matching rejection on that next call. Do not attribute a later unrelated rejection to a previously accepted correction. If evidence ends early show last observed state; never infer delivery from a budget flag.
- Update a broker-local accumulator at actual transitions: before request, when a reply reaches validation, on validator acceptance/rejection, when scheduling correction, and on request interruption. Count each reply once; exclude catalog errors, transport failures before a reply and downstream execution errors from rejected-reply totals. Test shared snapshot-budget consumption separately. Keep observations outside control decisions; bounded best-effort writes must not replace the original exception. No second provider request for instrumentation.
- Reuse the existing attempt-bound private evidence path and atomic writer pattern. Preserve the accumulator through later debug updates. Publish a sanitized final metrics sidecar for **every** measured attempt, including successes, in the graph's private evidence area before attempt removal. Use a distinct filename keyed by the validated attempt binding, not operation alone; never modify immutable settlement or use this as input to `decide`. On abort or missing final snapshot mark partial. If adding a helper, ensure packaging includes it and add a manifest test.

### C. Export algorithm and safety

1. In `runtime-measure.ts`, after collection and **before** retry/decision/early return, look up the exact attempt via the graph store. Repeat a deduplicated sweep in teardown while the store is open, including failed and superseded attempts. Do not depend on a successful `collect` or parse a path from `record.failures`. Do not export unrelated runs.
2. Load failure evidence using the same fixed path, safe bounded read and `runId`, `operationId`, `attemptKey` checks as `failureReasons`. Require the matching binding on debug and on new metadata independently. Read the sidecar by derived binding only. A matching identity is not proof of content safety. If sidecar and bundle disagree, report `conflict` and suppress disputed detail. Preserve independently verified primary cause. Legacy fallback may show validated history, never fabricated correction outcomes or totals.
3. Build a fresh object, never spread an input record. Proposed report keys: `version`, `runId`, `operationId`, `attemptBinding`, `node`, `adapter`, `model`, `outcome`, `cause`, `coverage`, `diagnostic`. Use fixed enums, validated graph identifiers and bounded route identifiers. `coverage`: `complete`, `partial`, `missing`, `invalid`, `conflict` or `write-failed`. Unknown values fail closed. Derive public summaries from these fields only. No raw errors in new exports; replace stale temporary diagnostic references in reports with a verified relative reference or `detail unavailable` without changing the underlying graph error.
4. Write `proposal-diagnostics/<runId>/<attemptBinding>.json` below the measurement evidence directory. Private directories 0700, files 0600. Validate every path component, reject symlinks, traversal and nonregular entries, use private temporary files and atomic exclusive publication. A duplicate with identical validated bytes is idempotent; different bytes never overwrite. Report failures through a fixed status in the run summary or a constant stderr fallback. Do not keep whole roots or copy logs. Same retention as the owning measurement evidence; document manual removal. No new background cleaner.
5. In matrix `measure`, after child exit **even if nonzero**, validate and promote only the allowlisted report and artifacts to the matrix evidence directory under the adapter name, before scratch removal. Rebuild relative links, check expected route and digest, preserve original failure and always run cleanup. Do not skip existing `verifyRun`, source digest, cancellation or settlement checks. If a route fails, unrun routes are blocked, not passed. Dry-run/preflight start no workers and produce no pretend results.

### D. Operator design

Example expanded rendering for the synthetic record above:

```text
Invalid provider proposal · expected one tool call or one JSON proposal
thinker_synthesize · alibaba/qwen3.8-flash
Call 3: text + toolCall (2 blocks)
Correction: one block requested
Call 4: text + toolCall (2 blocks) · correction rejected
No candidate · see private measurement evidence
```

Compact first line: `Invalid proposal: text + toolCall; correction rejected`. At narrow widths preserve cause first, clip by display width, put identifiers and evidence last. Show `No candidate` only from actual settlement. For one unsupported block say `unsupported block`; for zero say `no non-thinking blocks`. If only terminal proof exists say `Invalid provider proposal; detail unavailable`. If another cause won, show it first and label rejections `Earlier history`. Never turn prior history into an instruction to retry.

Use a pure projector for structured facts and short/expanded strings. Wire through `lib/worker-lifecycle.ts`, `agent-list.ts`, `scripts/worker-view.ts`, `commands.ts`, `index.ts`, `lib/auto-collect.ts`, `lib/supervisor-messages.ts` and `lib/parked-delivery.ts` as applicable. Preserve `message.content` and tool results used as model input; use `details.displayContent` or existing display-only renderers. Do not add summaries to advisory prompts, transcript capture or telemetry. Keep delivery keys, recovery text, refresh and dismissal behavior. Test actual Pi conversion, not just object properties.

### E. Experiments, metrics and release decision

Freeze the same synthetic research fixture, route IDs, transport, limits and trial count before the baseline. Record the production-source digest for each variant and verify the only intended difference is the intervention. Use the existing research measurement and matrix lifecycle, not operator projects. Keep intentional cancellation probes separate from scored research attempts. Never count calls as independent completed runs.

- For each route and variant report rejected replies / validated replies, `blocks` rejections / validated replies, corrected proposals accepted / correction requests sent, clean terminal runs / started research runs, and evidence coverage (complete attempts / observed attempts). Show raw numerators and denominators, interrupted corrections and all failures. Zero denominator = `N/A`; missing counters = incomplete, not zero. Recompute from artifacts in tests. Report costs unknown unless metered.
- For native replies only, ignore exactly one string text block beside exactly one tool call in either order. Never interpret that text as an action. For multiple calls, request one action at a time. For empty/unsupported replies inspect adapter normalization before changing wording. Select only from fixed hints based on **current in-memory validator facts**, never persisted diagnostics or provider strings. Outside that exception do not strip commentary. Never choose between calls, edit arguments, concatenate responses or discard extra calls. Evaluate native structured output only if the route already supports it and parity tests pass; new provider capabilities require separate design approval.
- Before each paid invocation obtain explicit authorization for exact routes, repeats and spend boundary. Append `--release` to the matrix actions below. Use `PI_WAVE_MATRIX_PI=alibaba/deepseek-v4.1-flash-1214`, `PI_WAVE_MATRIX_QWEN=alibaba/qwen4-max`, `PI_WAVE_MATRIX_CODEX` for Codex and `PI_WAVE_MATRIX_CLAUDE` for Claude. Validate adapter mapping, images and credentials without printing secrets. Use Pi-managed Claude OAuth. No provider substitution. Rehearse the same driver with temporary synthetic targets first. `npm run test:acpx -- --dry-run` and `npm run test:acpx -- --preflight` from the package are preparation, not live proof. Only after approval run `npm run test:acpx -- --execute`. A matrix smoke run is not a statistically reliable comparison. Additional matched trials require separate authorization.

| Observation | Decision |
| --- | --- |
| Missing route, failed lifecycle/cleanup, unresolved evidence mismatch, incomplete scored coverage or unapproved spending | Block rollout; preserve reports. No automatic rerun. |
| All routes pass, no reproduced target | Diagnostics only eligible; defer US-005 and disclose unknown historical shape. |
| Target reproduced; change does not reduce target rejection rate, worsens any route's completion or rejection rate, or comparison lacks matched denominators | Do not ship guidance change. Revert it separately and revalidate the actual release candidate. |
| Target reduced, no route regression, all routes pass on candidate | Eligible for operator review. Report observed rates and limits, not a general reliability guarantee. |

## Test matrix

| ID | Exercise | Required result |
| --- | --- | --- |
| T1 | Real decoder: thinking plus one supported reply, thinking only, unsupported singleton, text plus call, duplicate calls, four and over 255 blocks, native disabled | Original accept/reject outcomes; exact shape or explicit overflow; no payload text. |
| T2 | Broker with scripted responses: reject twice, reject then succeed, corrected reply accepted then later failure, interruption, catalog error and snapshot miss | Actual call numbers and correction result; unchanged request count, deadline and shared correction budget. |
| T3 | Cross-language fixtures: bad binding, stale retry, foreign run, extra keys, invalid kinds/count, huge input, legacy history, corrupt writer | No contamination; original outcome survives, unavailable fields remain unknown. |
| T4 | Temporary graph: failed synthesis, retry and corrected success; remove worker and graph roots | Separate durable records still readable, successful metrics included, no dangling references. |
| T5 | Fake matrix child writes valid report then exits nonzero; repeat with absent or hostile report | Parent retains only validated data, removes scratch, reports original failure and coverage. |
| T6 | Synthetic credentials, ANSI, host paths and hidden markers in each raw field; link swap, duplicate, permission denial, partial file | Scan JSON, Markdown, terminal and stderr. No markers, escape, overwrite, leaked scratch or policy changes. |
| T7 | Same fixture through all D surfaces at 80×24 and narrower; old bundle and unrelated terminal cause | Consistent primary, ordered calls, explicit fallback, working dismissal and recovery. |
| T8 | Compare actual converted supervisor and parked inputs, tool results and graph decisions with diagnostics on/off | Byte-identical model input in Phase A; same route, retry, deadline, authorization and acceptance. |
| T9 | Aggregate mixed failed, successful, interrupted and missing attempts; mutate one count or drop an adapter | Recompute exact ratios, reject inconsistent data, block incomplete certification. |
| T10 | Replay repeated commentary plus one native call, both orders, and JSON-only negative controls | No correction for valid pairs. Invalid calls fail as standalone calls. No prompt or budget changes. |
| T11 | Authorized candidate matrix | Each route proves cancellation after reopen, fresh terminal research, expected model, clean settlement and durable sanitized reports. Preserve failures and skips. |

Extend `test/support/vm/test_failure.py`, `test/support/vm/test_dispatch.py`, `test/failure-diagnostic.test.ts`, `test/failure-policy-parity.test.ts`, `test/auto-collect.test.ts`, `test/parked-advice.test.ts`, `test/runtime-watch.test.ts` and `test/worker-view.test.ts` where relevant. Add `test/proposal-measurement.test.ts` for driver and matrix boundary tests; extract import-safe helpers rather than importing a CLI that starts work. Verify Python tests actually run under the selected harness. Never execute guest supervisor cleanup on the host.

## Non-goals and rollback

No historical reconstruction, raw response archive, automatic replay, retry expansion, permanent scratch retention, provider-specific validation bypass, image repinning, schema migration, production mutation or publication. Disable/revert experimental guidance first. If diagnostics regress, revert new producers and readers together, retain old coarse labels and leave existing evidence intact. Re-run compatibility and policy controls and require the matrix on the rollback candidate before planned rollout.

## Success metrics and open questions

Success requires complete scored coverage, no synthetic leaks, no control-flow differences, verified deletion of temporary roots and clean live lifecycle on every required route. Improvement additionally requires the matched comparison above. The operator must supply exact current routes, trial count and authorization before live work; these are execution prerequisites, not defaults. The original response shape remains unknown.

## Quality Gates

Offline only, from repository root. Supply existing absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` for the separate VM gate. Report missing prerequisites as blocked. Never place paid commands in the merge hook.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
git diff --check
```
