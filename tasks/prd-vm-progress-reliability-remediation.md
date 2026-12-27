# PRD: Make VM progress telemetry trustworthy and release-ready

**Offline acceptance: PASS on `327868b47a29683d30597d4387ae6f24d544fffd`.** See `agent-output/vm-progress/remediation/final/` for the criteria map (`criteria.md`), gate results and limitations (`index.md`), and independent verdict (`independent-review.md`). Notification rollout requires separate approval.

## Introduction

**Original work order.** Baseline `a9ef3cfe4622a783e2c7ac9e16941a55036e470c` with the uncommitted implementation of `tasks/prd-vm-progress-reliability.md`. This PRD does not replace the original product requirements. It defines the corrections required before that implementation may be merged, released, or treated as satisfying them.

An independent adversarial review of the implementation returned **REJECT** with **9 High** and **9 Medium** findings. The original PRD marks M01–M18 complete, but those acceptance claims are **not accepted** until the remediation criteria below are met and independently reviewed on the final tree. Keep anomaly notifications disabled by default throughout remediation.

The review confirmed that the mechanical sequence/call counter repair works, but the observation, accounting, repetition, notification, adaptive-display, compatibility and evidence layers can still produce incorrect operator-facing conclusions.

Read the [solution design](#solution-design) for ownership and data flow, the [implementation contracts](#implementation-contracts) for algorithms and failure behavior, and the [verification plan](#verification-plan) for what proves them. These are **proposed implementation decisions**, not claims about the current code. Before implementing a behavior or architecture change, reconcile it with [the technical plan of record](../specification.md) and [the product record](../product.md) as required by the repository contract.

### Confirmed review findings

Paths are relative to `extensions/pi-agent-wave/` unless stated otherwise.

| ID | Severity | Finding |
| --- | --- | --- |
| H-01 | High | Invalid or stale telemetry can reuse a cached milestone and raise a false `provider_quiet` alert (`lib/vm-progress.ts`, `lib/worker-progress-projection.ts`, `lib/progress-anomaly.ts`). |
| H-02 | High | V2 resource reporting still shows the legacy `/8` read denominator and hides v2 byte/check/time balances; command exit classes are discarded (`lib/vm-progress.ts`, `lib/worker-progress-projection.ts`, `scripts/progress_accumulator.py`). |
| H-03 | High | Repetition duration is measured from `now`, not from the first and last completed operations, so waiting alone can manufacture an alert; unrelated operations share a streak (`scripts/progress_accumulator.py`, `lib/progress-anomaly.ts`). |
| H-04 | High | A fresh pagination cursor for the same resource bytes is classified as new work, so re-reading the same pages can hide repetition (`scripts/capabilities/inspection.py`, `scripts/capabilities/frozen_input_reader.py`, `scripts/progress_accumulator.py`). |
| H-05 | High | Provider calls are counted when they start, and owner and display projections disagree because they use different diagnostic baselines (`scripts/vm_progress.py`, `lib/worker-progress-projection.ts`, `lib/progress-anomaly.ts`). |
| H-06 | High | A second quiet episode during the same provider call cannot notify because episode identity does not change after recovery (`lib/progress-episodes.ts`, `lib/progress-anomaly.ts`). |
| H-07 | High | Collection evaluates progress before checking for the authoritative completion signal, so a warning can be emitted after a result exists (`lib/auto-collect.ts`). |
| H-08 | High | Adaptive thresholds, crossings, pending/delivered guidance and verified checkpoints are parsed but not rendered or used to advance observed work; compact and expanded views show `tokens unknown` despite authoritative balances (`scripts/adaptive/control.py`, `scripts/vm_progress.py`, `lib/vm-progress.ts`, `lib/worker-progress-projection.ts`, `index.ts`). |
| H-09 | High | The rollback regression test reads `HEAD:lib/vm-progress.ts` as its “old” reader, so it fails as soon as the implementation is committed (`test/vm-progress-compat.test.ts`). |
| M-01 | Medium | Missing telemetry disappears from watch, agent-list and worker-detail surfaces because projection requires a valid base sample (`index.ts`, `agent-list.ts`, `scripts/worker-view.ts`). |
| M-02 | Medium | Narrow-terminal rendering hides the call number and dominant warning outside the visible width (`agent-list.ts`, `test/worker-progress-wiring.test.ts`). |
| M-03 | Medium | Adaptive milestone updates invalidate legitimate stream activity for the same provider call (`scripts/vm_progress.py`, `lib/vm-progress.ts`). |
| M-04 | Medium | Malformed work detail that violates serial-tool invariants can still produce an overdue-tool alarm (`lib/vm-work.ts`, `lib/progress-anomaly.ts`). |
| M-05 | Medium | Workspace tools are reported as offered even when workspace-tool policy is disabled (`scripts/vm_broker.py`). |
| M-06 | Medium | Diagnostic state cleanup misses attempts that are cancelled or leave `running` between sweeps (`index.ts`, `lib/auto-collect.ts`). |
| M-07 | Medium | New Python progress, mailbox and adaptive suites are absent from standard test discovery (`test/vm-snapshot.test.ts`, `scripts/test-vm.sh`, `test/support/vm/test_progress_*.py`). |
| M-08 | Medium | The required real-VM long-session replay and workload-based overhead/alert-latency evidence are missing (root `tasks/prd-vm-progress-reliability.md`). |
| M-09 | Medium | The completion report claims an audit correction entry and re-audit that are not present in retained evidence; ledger entry 09 cites a nonexistent test file (root `agent-output/vm-progress/delegate-ledger/`). |

## Goals

- Make every displayed progress conclusion traceable to a valid, correctly correlated observation, or explicitly label it unavailable, stale, invalid or unknown.
- Count completed provider calls, command outcomes, resource balances and offered tools accurately for both legacy and v2 inspection modes.
- Detect repetition only from equivalent, completed, no-advance operations spanning the required time.
- Deliver at most one notification per genuine episode, including a second episode in the same provider call, and never after authoritative completion.
- Show complete adaptive and checkpoint evidence using existing control events without creating authority or new interventions.
- Present the same captured instant on status, watch, agent list, worker tab and notifications, including constrained terminals and missing telemetry.
- Make compatibility, rollback, discovery and VM evidence durable and reproducible from a committed tree.
- Replace misleading completion evidence with an honest, independently audited result.

## User stories

### US-001: Return explicit telemetry validity and bind stream activity to the provider call

**Description:** As an operator, I need stale or invalid telemetry to produce uncertainty rather than a worker warning, and valid stream activity to remain attached to its actual provider call.

**Acceptance criteria:**

- [x] The reader result distinguishes `not_yet_reported`, `unavailable`, `invalid`, `stale`, `current` and `terminal` from the cached value; a cache hit never claims freshness after a failed read. `lib/vm-progress.ts` preserves the last validated value only with its validity/stale label.
- [x] Run a paired regression through the collection owner and the read-only worker tab, not just the classifier. Start each arm with the same valid provider milestone, an observable same-call stream with no later activity, no tool in flight and no terminal result. Use the same injected clock and refresh both views at 122 seconds:
  - **Failed refresh:** remove the base file after the initial read; both views must report telemetry uncertainty, never `provider_quiet`, `active_without_work` or an overdue tool. Repeat with malformed bytes to cover an invalid refresh.
  - **Genuine silence:** leave the valid base file readable; both views must report `provider_quiet` for that call. Assert the expected diagnosis in each arm, not merely that the views agree. Run with operator notifications muted: this tests classification, not delivery.
- [x] Stream activity is compared against the matching provider call identity and call-start boundary, not every later broker milestone. An adaptive warning or other progress update during the same call preserves a previously valid stream timestamp (`M-03`).
- [x] Projection exposes the observation/validity needed by both owner and read-only views; no view reconstructs a cached milestone as current.
- [x] Focused tests and `lib/progress-anomaly.ts` tests cover invalid, stale, missing, clock-regression, terminal and same-call adaptive cases.

### US-002: Count actual completions, resources and tool availability

**Description:** As an operator, I need counts and balances to match what actually completed and what is actually available.

**Acceptance criteria:**

- [x] Provider invocation and completion are separate counters in the producer and reader. A call in flight is not counted as completed; after two completions and a third call in flight, the third call is not an `active_without_work` input yet (`H-05`).
- [x] `workspaceRun` and `runCheck` record command exits by `zero`, `nonzero` and `unknown`; transport success with a nonzero exit never appears as a passing check or zero-exit command (`H-02`).
- [x] Remaining byte balances, checks, milliseconds, provider-call limits and token balances render according to inspection mode. Legacy `/8` appears only for a real legacy indexed read; v2 never displays a legacy read denominator. Unknown, unavailable and zero remain distinct (`H-02`).
- [x] Tool availability comes from the effective policy. When workspace tools are disabled, the corresponding tools are `not instrumented`/unavailable rather than offered with zero usage (`M-05`).
- [x] A producer and reader fixture with 42,000 input bytes, 82,000 repository bytes, two checks and 91,000 ms renders all values without losing the v2 balances.
- [x] Owner observation and every display projection use the same diagnostic snapshot/state input; a fixture observed at one instant produces the same classification in both.

### US-003: Make novelty and repetition measures semantic and bounded

**Description:** As a supervisor, I need to distinguish genuinely new work from repeated reads while keeping producer memory bounded.

**Acceptance criteria:**

- [x] Novelty compares a canonical resource revision plus byte offset and length (or equivalent normalized range), never the transport cursor/request ID. Re-reading the same two pages with fresh request IDs records zero new work and increments repetition (`H-04`).
- [x] The bounded observation window records semantic identity, attempt/operation identity, first observed completion and last completion for each repeated operation. Repetition qualifies only when at least three equivalent operations completed with `lastCompletedAt - firstCompletedAt >= 60 seconds`; elapsed time with no new operation never manufactures a streak (`H-03`).
- [x] Streaks compare equivalent operations, not only tool names: distinct refused operations, distinct failures and different previously visited pages do not combine; the same failing check on unchanged state does.
- [x] A verified edit/revision change or distinct observed advancement resets the relevant streak. Replayed calls, blocked calls, unchanged edits, empty EOF and same-snapshot status reads do not advance work.
- [x] Privacy tests prove no raw paths, request IDs, command output, secrets or content enter persisted or rendered progress.
- [x] Regression tests include the review’s 2-second three-read episode followed by 60+ seconds of provider generation with no fourth read.

### US-004: Reject impossible optional work details without hiding valid base samples

**Description:** As an operator, I need malformed optional detail to be rejected rather than turned into a false tool alarm.

**Acceptance criteria:**

- [x] `readWork`/the work parser validates cross-tool invariants before use: at most one serial tool is in flight, active-tool identity matches the active entry, deadlines are not earlier than their start timestamps, and counters are internally consistent.
- [x] An impossible snapshot containing two in-flight tools, a mismatched active tool or a deadline before its start is rejected as invalid work detail; a valid base milestone remains available without an overdue-tool warning.
- [x] The reader never combines base and optional detail from different attempts or sequences; an unavailable detail is labeled unavailable, not zero.
- [x] Focused tests cover valid, malformed, stale, old-schema and mismatched fixtures.

### US-005: Give every anomaly episode a durable, distinct identity and enforce terminal precedence

**Description:** As an on-call operator, I need one notification for each genuine episode, a later episode to notify again, and no notification after the attempt reached an authoritative outcome.

**Acceptance criteria:**

- [x] With `PI_WAVE_PROGRESS_ALERTS` unset or `0`, a qualifying episode remains visible in progress views, the notifier is not called, and no delivery timestamp (`deliveredAt`) is recorded. Only explicit opt-in permits delivery; exercise it with an isolated recording sink during remediation.
- [x] A receipt means the in-session notifier accepted the notice, not that the operator read it. Test an accepted notice against a muted, unavailable or failing notifier. A claim alone, or a sink that skips notification and returns normally, is not a delivery receipt. Preserve claim-before-send and do not replay an ambiguous claim after restart.
- [x] Episode keys are derived from attempt binding, anomaly kind and a producer/owner-observed onset boundary that changes after recovery. Two separate quiet periods during one provider call produce two distinct keys and two allowed openings; repeated observations of one period produce one claim (`H-06`).
- [x] Identity remains stable across fresh observers and supervisor restart, and a crashed claim is treated as at-most-once rather than re-notified after an ambiguous write.
- [x] The collection path checks authoritative completion/terminal status before observing live progress. If a result file or terminal cancellation/supersession exists, no live anomaly notification is emitted for that attempt (`H-07`).
- [x] Ownership and attempt identity are rechecked under the existing collection serialization. A worker that transitioned to terminal/superseded/cancelled between checks is ignored.
- [x] Diagnostic state is reconciled each existing sweep: attempts no longer eligible or no longer running have their state removed; no map entry grows indefinitely after cancellation or transition (`M-06`).
- [x] Recovery suppresses the active episode; a new genuinely qualifying episode can notify again. Cancellation/supersession never produces a recovery notification.

### US-006: Render the existing adaptive bridge and verified checkpoint state accurately

**Description:** As an orchestrator, I need to see the actual adaptive policy crossings and guidance delivery without inventing interventions or overriding existing control.

**Acceptance criteria:**

- [x] `projectWorkerProgress` renders effective thresholds, ordered crossing events, pending versus delivered guidance, handoff request, stop reason and verified checkpoint state from the authoritative existing `Control`/adaptive records (`H-08`).
- [x] Custom thresholds and token-limited steps display their observed values; a valid metered token balance is never rendered as `tokens unknown`. No limit is invented when the provider has no token budget.
- [x] A verified checkpoint emits the existing work milestone at its real verification event; it is distinct from a requested checkpoint, submitted proposal and graph-settled result.
- [x] Adaptive guidance remains advisory in display and notification. It never adds a prompt, retries, changes model/ownership, calls `decide`, or creates a second instruction; ordinary workers show `adaptive off` or `adaptive unknown` as appropriate.
- [x] The review fixture with 91 tokens and acknowledged guidance renders the actual thresholds/guidance/checkpoint across all views and is covered by a deterministic trace.

### US-007: Project the same facts on every surface, including missing data and narrow terminals

**Description:** As an operator, I want consistent progress information in status, watch, agent list and worker detail even when telemetry is absent or the terminal is narrow.

**Acceptance criteria:**

- [x] A single capture instant projects the same phase, call number, work age, dominant warning, balances and adapter state to status, watch, list and tab; `WatchedAgent` carries structured `work` and `diagnostic` summaries rather than dropping them (`M-01`).
- [x] When no valid base milestone exists, every surface still displays the applicable uncertainty/diagnostic state (`not_yet_reported`, `unavailable`, `invalid`, `stale` or `terminal`) rather than an empty row or “reading live stream” as the only state.
- [x] Compact rendering at 40 columns includes the dominant alert and call number within the visible line, preserving the required labels by truncating lower-priority detail. Verify with an actual terminal-width renderer, not only substring checks (`M-02`).
- [x] Expanded rendering includes milestone age, tool counts, command exit classes, remaining resources, adaptive state and uncertainty; terminal state and frozen scroll are not corrupted.
- [x] No stream, milestone or work timestamp is reused from a different provider call or attempt; terminal/live data cannot mix.
- [x] Terminal/worker UI verification uses a temporary Pi profile and synthetic worker; the browser-only check-component criterion is not applicable to this terminal surface, so record the equivalent terminal capture and sanitized evidence.

### US-008: Make compatibility and rollback tests independent of HEAD and discoverable

**Description:** As a maintainer, I need the rollback and compatibility proof to keep passing after commit and to run in the normal gate.

**Acceptance criteria:**

- [x] The old-reader/old-writer fixture is a pinned historical source or packed fixture independent of `git show HEAD`; it passes on the committed tree and still proves old data can be read and unsupported detail rejected (`H-09`).
- [x] All new Python progress, mailbox, accumulator and adaptive test modules are included in the standard isolated/VM discovery paths; a test asserts the expected new suites are discovered (`M-07`).
- [x] Compatibility tests cover old writer/new reader, new writer/old reader, unsupported schema, disabled alerts, rollback and cleanup without touching real user data.
- [x] A fresh checkout at the final commit passes the focused compatibility tests without relying on uncommitted files.

### US-009: Produce real-VM, performance and truthful audit evidence before completion

**Description:** As a maintainer, I need release evidence from the actual offline VM path and an honest audit trail.

**Acceptance criteria:**

- [x] `sh extensions/pi-agent-wave/scripts/test-vm.sh` runs with valid image/runtime configuration and records a fresh result; if images/runtime are unavailable, completion is blocked rather than substituted with doubles (`M-08`).
- [x] Replay the same deterministic long-session workload twice in a booted offline VM, from the same inputs and initial budgets. Retain a harness observation count for **each completed run**: the optional diagnostic observer/classifier ran in the on arm and did not run in the off arm. An environment flag, missing log or muted notification sink alone is not evidence. Compare candidate bytes, graph decisions, check budgets and settlement authority across arms; all must match. No production or paid provider run is required.
- [x] Record workload size, clock source and elapsed measurements for both arms. Report measured observer overhead and the latency from an anomaly first qualifying to receipt by an isolated test sink; do not send operator notices to measure latency (`M-08`).
- [x] Record fresh first-hand evidence for every H/M finding under `agent-output/vm-progress/`. Append a ledger correction identifying the `test/vm-progress.test.ts` references in entries 07 and 09; cite actual commands and raw results without rewriting either entry (`M-09`).
- [x] The gate logs and fresh-context independent semantic audit identify the same final source revision. The auditor checks the retained raw outputs, including both replay arms and the ledger correction. Require a retained PASS before marking any checkbox complete; it does not authorize enabling notifications.
- [x] The completion report distinguishes completed gates from unavailable/blocked gates and does not claim a correction/re-audit that has no retained artifact.

## Functional requirements

- **FR-1 — Validity is data.** Readers return value plus validity/freshness and never silently substitute a cached value after a failed read. Invalid, stale, missing or mismatched telemetry cannot manufacture a worker alarm.
- **FR-2 — Correlation is exact.** Provider stream activity, broker milestones, work milestones and verified outcomes remain separate and are bound to the current attempt and provider call. A later milestone cannot invalidate an earlier valid stream event for the same call.
- **FR-3 — Counts are completions.** Provider call invocation and completion are separate. Command transport success does not imply zero exit. Only authoritative post-operation balances are displayed. Tool availability reflects effective policy.
- **FR-4 — Novelty is semantic.** Work advancement and repetition compare canonical resource/revision/range or command/result identity, never cursors, request IDs or timestamps. Repetition requires equivalent completed operations spanning the configured window.
- **FR-5 — Optional detail is fail-closed.** Cross-tool invariants and timestamp ordering are validated before classification; malformed detail never hides a valid base sample but cannot trigger an alarm.
- **FR-6 — Episodes are distinct and terminal-safe.** Episode keys change after recovery, claims are durable and at-most-once, and authoritative completion/cancellation/supersession suppresses live notices. Observation continues when delivery is muted; only notifier acceptance can produce a delivery receipt.
- **FR-7 — Adaptive evidence is observational.** Render existing control events and delivered/verified acknowledgements; never create an intervention, recommendation, duplicate instruction or authorization.
- **FR-8 — One projection, all surfaces.** Status, watch, list, detail and notification use the same captured instant, including uncertainty when no base snapshot exists.
- **FR-9 — Tests are durable and discoverable.** Rollback fixtures do not depend on mutable HEAD; new Python suites run in the standard gate.
- **FR-10 — Evidence is first-hand.** Real VM, performance and independent audit evidence are required for completion; ledger and completion reports must match retained artifacts.

## Non-goals

- No new adaptive policy, thresholds, supervisor steering, automatic cancellation, retry, model switch, budget expansion or ownership widening.
- No provider/network/live paid run requirement and no production registration.
- No new database, background polling service, unbounded history or dependency.
- No browser UI; this is a terminal/status and worker-observation surface.
- No claim that diagnostics improve worker speed or establish worker liveness.
- No implementation in this PRD document.

## Technical considerations

- Keep the existing one-writer, bounded mailbox protocol and private file permissions. Any schema addition to `vm-work.json` is versioned and additive; old readers retain their existing behavior, and readers never combine mismatched attempts/sequences.
- Preserve the public `readProgress`/`renderProgress` compatibility exports where possible; add structured validity and projection fields rather than overloading legacy numeric fields.
- Put validity, accounting, episode identity and projection rules in pure typed functions/ports with injected clocks and writers so owner and display paths cannot diverge.
- Do not add raw operation identifiers, paths, arguments or output to persisted telemetry. Semantic keys may be ephemeral or opaque and must be privacy-tested.
- Prefer deriving command/test outcomes and balances from the existing inspection/control ledger at the actual post-operation path, including cached/replayed branches.

## Solution design

**The key boundary:** the broker can report what it observed; only the existing lifecycle and settlement paths establish what happened to the attempt. For example, `provider` identifies a request in flight, `returned` identifies a response before proposal validation, and `finished` means the broker returned. None is a candidate, a passing check or a graph decision. A **capture** is one read of the evidence at a stated instant; an **episode** is one qualifying condition from onset until observed recovery. Neither is a graph attempt.

```text
Broker / inspection / adaptive events → attempt-local accumulator → latest-value mailbox
                                                        ↓ private base, activity, optional detail
Current lifecycle + bound files + one clock reading → validated capture
Validated capture + previous owner state + policy   → diagnostic (pure transition)
Diagnostic → shared view → status / watch / list / detail / worker tab (read only)
Diagnostic → eligible owner only → durable claim → in-session notifier → delivery receipt
```

| Responsibility | Existing integration points | Boundary to enforce |
| --- | --- | --- |
| Produce facts | `scripts/vm_broker.py`, `scripts/capabilities/inspection.py`, `scripts/adaptive/control.py` | Observe the actual request, serialized inspection outcome or controller event. Never infer it by parsing a transcript or issue a second operation to measure the first. |
| Accumulate and publish | `scripts/progress_accumulator.py`, `scripts/vm_progress.py`, `scripts/progress_mailbox.py` | Translate facts into bounded counters and enums. Freeze one generation, then publish outside the operation path. Only the publisher waits for file I/O; observation must not charge a budget or fail the worker. |
| Decode and classify | `lib/vm-progress.ts`, `lib/vm-work.ts`, `lib/progress-anomaly.ts` | The file adapter checks identity, permissions and size. Decoders validate `unknown` into typed values. The reducer takes validated data, prior state, policy and time; it does no I/O and cannot notify or mutate the graph. |
| Coordinate and deliver | `lib/auto-collect.ts`, `lib/progress-episodes.ts`, `index.ts` | The existing owner sweep checks eligibility. The ledger owns episode transitions and claims. `index.ts` wires the clock and notifier; it does not implement a second classifier. |
| Present | `lib/worker-progress-projection.ts`, `index.ts`, `commands.ts`, `agent-list.ts`, `scripts/worker-view.ts` | Format one immutable view. A redraw, another open tab or a restarted viewer never advances owner state, claims an episode or sends a notice. |

Keep these responsibilities in the existing feature modules. Separate I/O from a decoder or reducer when necessary to test it; do not introduce a new service, bus, class hierarchy or generic repository. Use a small port where behavior actually varies (private reader, clock, notification sink). In TypeScript, exhaustively match tagged states; in Python, accept only bounded, validated primitives at the publication boundary. No casts, `any`, ignore directives or catch-all defaults to turn bad input into healthy telemetry. Contain expected I/O and decode errors **at the telemetry adapter**; never swallow the original broker, check or collection exception.

## Implementation contracts

### Capture validity and the cross-language wire (US-001, US-004)

Retain the base and activity limits of 1,024 bytes each and the optional work-detail limit of 8,192 bytes. Read only the attempt's private regular files, checking the opened descriptor (including private mode, size and bounded complete read); reject symlinks, malformed bytes and unsupported shapes. Select by the current attempt binding, not a path or name supplied by a worker. Take `now` once per capture. The proposed internal observation is a **tagged union**: only `current` carries a sample usable for a live worker diagnosis. Other variants may carry a separately labeled `lastKnown` for display, never as the live sample. Keep the existing `readProgress` and `renderProgress` compatibility entry points; do not use their value-only result to decide freshness.

| Base observation | Reader decision | Permitted interpretation |
| --- | --- | --- |
| `not_yet_reported` | Verified launch, no first publication yet, within the existing startup window | Waiting for telemetry; no evidence of provider silence. |
| `unavailable` / `invalid` | No sample after the startup window, failed refresh or unreadable file / malformed, unsafe or wrongly bound bytes | Show the reason immediately. Keep any earlier good value historical. The policy's confirmation window affects **notice eligibility**, not the truth of the read. |
| `stale` | A historical sample, a regressing generation or evidence that cannot be placed on the current time window | Show the last known age as historical. A successfully re-read, identical generation is **not** stale merely because no milestone was published: the base is not a heartbeat. |
| `current` | A valid file was read for this binding and coherent generation; identical content at the same sequence is valid | Classify only with the additional signals required for that particular diagnosis. Changed milestone contents at the same sequence are inconsistent; do not silently accept them. |
| `terminal` | Authoritative lifecycle ends live observation, or a terminal broker milestone freezes the base | Graph state supplies any outcome. If only the broker returned, show “awaiting capture”; never infer successful settlement from it. |

**Call boundary.** Keep base `calls` as the started-call ordinal. At `mark('provider')` capture the start timestamp for that call; carry it unchanged across adaptive marks. The proposed additive base field is `callStartedAt`; keep extended adaptive data in optional detail and verify the largest base still fits. Do not change the three-field `vm-activity.json` wire. Use an activity time only when attempt and call match and `callStartedAt ≤ lastEventAt ≤ capturedAt`. A known available observer with `lastEventAt: null` means *no event yet*; an unsupported, unreadable or mismatched observer means *unknown*. For older data without a provable call-start boundary, omit the unsupported diagnosis. Never substitute the newest milestone time. Wall times are for correlating files; use a monotonic clock for local durations and budgets. A clock reversal or discontinuity invalidates the interval and restarts confirmation, not the attempt.

**Versioned optional detail.** Use `vm-work.json` version 2 for the proposed additions: completed calls and their count at last work, effective tool availability, command exit counts, and first/last completion times for the repeat streak. This wire version is independent of inspection mode `legacy` or `v2`. Keep a strict decoder for version 1 and one for version 2; normalize both to one internal read model. Unmeasured fields from an older writer stay unknown. The attempt's single milestone publisher freezes detail with the base attempt digest and sequence; it publishes detail first, then base, by private same-directory atomic replacement. These files are **not a transaction**. A reader joins only an exact pair; absent, malformed, unsupported, stale and mismatched detail are distinguishable from measured zero. On a race return the valid base without the detail and wait for the next normal observation; no spin or extra polling. Retain the single pending mailbox value, at most four steady-state publish batches per second and the terminal bypass. If a counter cannot be represented safely, stop using that measurement; never wrap or reset its value in the same attempt. A failed detail write must not prevent a base write.

### Accounting, novelty and adaptive events (US-002, US-003, US-004, US-006)

| Question | Where to take the fact | Implementation rule |
| --- | --- | --- |
| Did a provider call complete? | The `provider` and `returned` marks in `scripts/vm_broker.py:ask` | Increment started at entry and completed once at a real return. A returned but subsequently rejected proposal is still a return, not a valid proposal; a timeout before return is not one. Publish cumulative `completedCalls` in the new detail. Capture the completed count **at the last distinct advancement** so coalesced writes cannot move the baseline. Do not derive completions by subtracting one from starts. |
| Was a tool offered or executed? | Effective catalog/policy on this call; `Inspection.invoke` around execution, including early exits | Derive availability from the same final policy used to offer tools, not a static list of possible methods. Distinguish currently unavailable, offered but unused, and previously used; changing availability does not erase cumulative counts. Emit one terminal tool outcome per start. A replay is not a second execution. |
| Did a command succeed? | Actual `runCheck` or `workspaceRun` execution result | Record transport outcome separately from `{zero, nonzero, unknown}` exits. A successful response may carry a nonzero exit; a command launched without an observed exit has an unknown exit. Do not count a replay or pre-execution refusal as a fresh exit. None of these counters authorizes a test verdict. |
| What remains? | Post-operation inspection ledger and, where applicable, the active controller's measured balances | Read `readBytes`, `repositoryBytes`, `checks`, `milliseconds`, `providerCalls` and `outputTokens` from their respective owners; label scope and units at the sample. On replay read current balances, not cached reply balances. A missing field from one ledger must not erase a known value from the other. Zero is exhausted, unmetered is not zero, unknown is not a limit. Use `/8` only with positive evidence of legacy indexed reads; omit it if the mode is unknown. |
| Was guidance delivered or a checkpoint verified? | `Control.emit`, the existing delivery acknowledgement and `Control.verified` in `scripts/adaptive/control.py` | At `step_verified`, emit `checkpoint_verified` once for that verification before freezing its generation. Show the effective thresholds, ordered crossings, queued versus acknowledged guidance, handoff, stop, verified count/time and metered balance. A request, proposal submission or later provider call proves none of the other events. Keep step-local state separate from attempt totals. The seven-field legacy shape supplies only what it recorded. |

**Decoder invariants.** Check exact schema keys, allowlisted methods/reasons, non-negative safe integers and safe aggregate sums. For each tool, finished is `ok + blocked + failed + replayed`; across *all* serial tools, the sum of `started − finished` must be zero or one. Zero requires `active: null`; one requires `active.kind` to identify the sole outstanding tool, with any deadline at or after start. Completed provider calls cannot exceed starts; exit counts cannot exceed non-replayed command attempts. A repeat with no observations has no interval; a qualifying interval must have ordered completion times and a corresponding count. Reject inconsistent detail rather than clamping it into a plausible state. A bad deadline must not hide a valid base or produce an overdue alert.

**Semantic repetition algorithm.** Obtain a private comparison descriptor at the successfully resolved operation, not from its envelope. For reads, use resource identity, revision and canonical returned interval: for `FrozenInputReader`, the resolved byte offset and decoded byte length; for `OutputReader`, the retained stream segment and position, not the opaque cursor. Keep byte and character offsets explicit; never compare offsets in different units or join across omitted output. For a check or refusal use normalized operation identity, relevant revision and bounded result/reason class. If equivalence cannot be proved, classify it as unknown.

1. Keep comparison keys in the attempt-local 32-observation window only. Persist **aggregates**, never the keys, hashes of user input, raw paths, handles, request IDs, arguments, excerpts or output. After eviction do not claim lifetime uniqueness.
2. A verified distinct range, changed content or distinct check observation advances work. Preserve `proposal_submitted` and `checkpoint_verified` as separate non-tool advancements. Empty EOF, transport replay and an unchanged edit do not. Distinguish “already seen” from “same as the preceding operation”: rereading pages A then B is not new work, but A and B do not form one repeated-action streak.
3. For consecutive equivalent completed no-advance operations record count, first and last **completion**; reset on advancement or a different identity. Evaluate the policy against `lastCompletedAt − firstCompletedAt`, never `now − firstCompletedAt`. Three rapid repeats followed by a quiet minute cannot cross the duration threshold without another qualifying completion. A status refresh is not an operation.

### Owner state, delivery and recovery (US-005)

Use the existing collection sweep and per-attempt serialization (`sweepAutoCollection`, `tryCollectionLock`). Before advancing episode state, resolve current ownership, binding, operation/lifecycle, liveness and result marker. If completion is signaled, take the existing collection path **without** observing a live episode. Recheck under the lock and immediately before the sink call, including after any claim. A busy lock or unverifiable ownership means skip the notice, not block collection or treat the attempt as finished. Do not nest acquisition of the same collection lock. Reconcile the owner's in-memory map against all eligible bindings on each completed sweep; close authoritatively terminal attempts silently, drop local state for foreign attempts without touching their files. A failed or partial inventory is not proof of recovery.

| State / event | Owner action | What survives a restart |
| --- | --- | --- |
| First qualifying observation | Display the diagnosis. Require confirmation on a succeeding owner observation; multiple viewers do not count. | No delivery claim yet. |
| Confirmed new episode | Under owner serialization, assign a bounded durable generation. Form the key from attempt binding, anomaly kind and the onset generation, **not** solely the base sequence or current time. Reuse it until positive recovery. | Same generation for the same episode, even across a restart. Another quiet period in the same call after recovery has a different generation. |
| Muted or no notifier | Keep the episode visible. Only an explicit `PI_WAVE_PROGRESS_ALERTS=1` permits the real sink; unset, `0` and unrecognized values do not. Enabling delivery alone is not a new onset. | No delivery timestamp and no queued notice to replay. |
| Eligible to notify | Persist an exclusive claim **before** calling the in-session sink. Model the adapter result explicitly: accepted, suppressed/unavailable, or failed. Set `deliveredAt` only on acceptance. Do not confuse an exception caught in a UI wrapper with a successful return. | A claim is an attempt to deliver, not a receipt. A crash before send or after send but before recording acceptance is ambiguous: do not retry. Prefer a missed alert to a duplicate. |
| Recovery, escalation or terminal | Clear on evidence appropriate to the cause (e.g. current-call stream resumes for quiet), not on a missing file. Preserve the existing single-escalation rule; any follow-up notice needs its own claim and a genuinely delivered opening. Cancellation, supersession, loss of ownership and terminal cleanup issue no live notices. | Keep bounded active/last state and unresolved claims in the private attempt area; normal cleanup owns their removal. Never recreate a cleaned attempt directory for telemetry. |

Version changed ledger records. Validate owner and binding before using or replacing any state. Use private exclusive creation for claims and atomic same-directory replacement for state; make the claim durable before sending (flush file and directory as supported). A corrupt, foreign, unsupported or ambiguously written record suppresses sending; do not reset it to “no previous claim.” A collection lock orders collectors, not every producer of `worker-result.json`: test result publication between the first read, claim and final delivery check. If ordering cannot be established, suppress the notice rather than asserting terminal safety. No ledger failure may change collection deadlines, retries or settlement.

### Projection and terminal presentation (US-001, US-002, US-006, US-007)

Separate **capture** (I/O), **classify** (pure state transition) and **format** (pure view). One owner capture has an attempt binding, base sequence when present, observation instant, validity, joined work and effective policy/state. Match that input when comparing surfaces. The reducer prioritizes terminal, telemetry uncertainty, overdue tool with a validated deadline, repeated action, provider quiet, active without work, then normal. Eligibility for each alarm requires its own signals; losing evidence is not evidence that the worker stopped. Preserve the existing policy thresholds and hard-stop precedence; no new intervention or second adaptive controller.

Use the first-slice regression to choose the smallest cross-process handoff. If existing data suffice, demonstrate parity with a fresh worker-tab process. If owner history is essential, publish **one** private, size-capped, versioned, atomically replaced read model bound to owner, attempt, source generation and capture instant. Readers validate it and the current lifecycle; a missing, obsolete or mismatched handoff yields “diagnostic unavailable,” never a fresh classification from default state. Do not add a timer or persist history in the graph database. Multiple owner captures may share one base sequence; never use sequence alone as proof that two classifications were made at the same instant.

The shared projection returns a view for an eligible attempt even with no base file. Keep existing watch fields compatible and `work`/`diagnostic` additive; all renderers consume the structured view rather than interpreting formatted strings. At 40 terminal cells reserve space for the dominant label and call first, then add identity, ages and balances if they fit. Use the existing terminal width/truncation helpers, not string length. Expanded detail keeps the full bounded labels, units and uncertainty. Redrawing or opening a tab changes neither frozen scroll nor episode state.

## Implementation order and parallel ownership

**First product slice:** make delivery default-off and prove the muted and accepted receipt cases in US-005. Then run the US-001 paired 122-second regression through the owner and worker tab. Keep the failing reproduction and passing results. Do not split further product work until both arms pass. Use the result to agree on validity, attempt/call identity and capture time. Reuse an existing shared input if it suffices; introduce a bounded, attempt-bound diagnostic snapshot only if the regression demonstrates why it is needed.

**Verification can start immediately:** pin the historical reader, add discovery checks (US-008), and check the pinned image and Linux runtime (`WAVE_TEST_IMAGE_DIR`, `WAVE_TEST_RUNTIME_DIR`) with an offline test boot. Record any missing prerequisite early. A successful boot is not the US-009 replay; a blocked boot allows local fixes to continue but blocks certification.

**After the first slice:** agree on the versioned work-detail fields and episode transitions before handing off files. Assign each writable source or test file to one owner per wave. Paths below are relative to `extensions/pi-agent-wave/`.

| Owner | Work and handoff |
| --- | --- |
| Producer and accounting | Own the Python producers, inspection and adaptive event paths, and `lib/vm-work.ts`. Supply completion, balance, semantic-range and verified-checkpoint fixtures to the integrator (US-002/003/004/006). |
| Episode lifecycle | In parallel with accounting, own `lib/progress-episodes.ts` and `lib/auto-collect.ts`. Prove recovery, terminal precedence, ownership rechecks and state cleanup (US-005). Hand off the observed episode state; do not add another classifier. |
| Projection and views | One integrator owns `lib/vm-progress.ts`, `lib/progress-anomaly.ts`, `lib/worker-progress-projection.ts`, `index.ts` and the terminal surfaces. Integrate both handoffs and extend the paired regression to all views (US-001/002/006/007). |
| Verification | Own the compatibility/discovery fixtures, offline replay and measurement harness (US-008/009). Prepare these alongside product work; run final gates only after integration. The final auditor is independent of these owners. |

## Rollout and rollback

Keep operator notifications off through integration and certification. Run the quality gates, paired real-VM replay and workload measurements on the final revision, then obtain the independent audit of that revision. If implementation changes after testing or audit, rerun affected gates and obtain an audit covering the new revision. Even after PASS, enabling notifications requires a separate explicit rollout decision.

**Order within an approved release:** deploy readers that accept both detail versions and the default-off sink before switching the optional detail writer to version 2. Verify the old/new fixture matrix before that switch; the result does not authorize rollout. On upgrade, carry a prior active or unresolved claim as already claimed; if it cannot be mapped safely, suppress delivery for that episode until a verified recovery. Do not initialize a new generation solely because the binary changed. Test restart in both directions. On downgrade, set `PI_WAVE_PROGRESS_ALERTS=0` explicitly before restoring an older binary whose unset default may differ.

If remediation fails, disable notifications and optional detail production while retaining the already-verified counter repair. Never roll back a reader to the historical counter ceilings while long attempts are active. Do not rewrite historical run records; append corrections to evidence.

## Success metrics

- Every H-01–H-09 and M-01–M-09 scenario has a reproducible test or retained measurement with a named artifact.
- No invalid/stale/missing/malformed sample produces a provider or tool alarm in deterministic tests.
- Owner and all read-only views classify the same fixture identically at one capture instant.
- Two quiet episodes in one provider call produce two allowed openings; repeated observers and restarts produce no duplicate.
- Real VM replay preserves candidate bytes, graph decisions and check budgets with diagnostics on and off.
- Final independent audit is PASS on the final tree; no completion claim precedes its retained report.

## Open questions

None blocking. If the offline VM image/runtime is unavailable, completion remains blocked until the authorized environment supplies `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR`; doubles may provide supplementary evidence but cannot satisfy M-08.

## Verification plan

Write the failing regression first for each defect, observe the intended failure, then make the smallest change that passes. Refactor with that test green. Keep one synthetic trace and the same expected facts for the Python writer, TypeScript reader and packaged reader under `extensions/pi-agent-wave/test/support/progress-golden/`. Use deterministic clocks and barriers for interleavings, not sleeps. The implementation is not production-ready on the strength of a unit test alone.

| Layer | Tests and negative controls | Evidence to retain |
| --- | --- | --- |
| Domain and wire contracts | Table-driven validity, call-boundary, cumulative-counter, semantic-range, serial-tool and adaptive cases. Exercise unknown versions, future/regressing times, safe-integer limits, no metering and maximum valid payload sizes. Repeated reads of one capture must not create progress. | Red/green test names and raw commands. Cross-language fixtures prove both acceptance and rejection. Measure line **and** branch coverage for remediated production logic (target at least 90% each); do not lower an existing gate or exclude error branches. |
| Local integration and concurrency | Real private temporary directories and existing store/locking adapters. Interrupt between detail/base writes, claim/send/receipt, and result publication/notification. Simulate an unreadable or oversized file, denied notifier and owner restart. Assert both the observable label/receipt **and** unchanged authoritative state. | Ordered events in synthetic fixtures; no real user data. Include a dependency check that classifier/formatting code cannot call the graph, notifier, file writer or provider, and that display code never opens a claim. |
| Operator journey and compatibility | Run the paired 122-second regression, the two-episodes-one-call restart case, and the 40-cell actual terminal rendering with a temporary Pi profile. Pin the historical reader by source revision and fixture identity, not current HEAD. Test old/new writers and readers, unsupported detail/ledger versions and rollback from the packed artifact. Verify normal discovery includes the Python suites. | Exact capture instant, visible line/cell width, expected vs actual facts, fixture provenance, discovered test names and package contents. Canary checks cover emitted files, labels, notices and retained logs. |
| Real-VM release proof | Boot the pinned offline VM and replay the same deterministic workload with diagnostic observation on and off. Record actual observer invocation counts in **both** arms. Use the same input, route, starting budgets and scripted provider behavior. Compare candidate bytes, graph decision sequence, budget consumption and settlement authority; ignore only declared incidental fields such as wall times. | Per-arm raw outputs, image/runtime and source identities, workload size, clock source, elapsed times, measured difference and qualification-to-acceptance latency. Record variability across repeated measurements; make no performance claim from an unmeasured threshold or a muted notifier. Missing VM prerequisites block release. |

For implementation review, attach a finding-to-evidence index: **H/M ID → story → command/test → observed result → artifact → source revision**. Record negative controls, skipped work and limitations beside passes. Apply the repository's normal style, type, test and architecture checks in CI or its approved local gate; no new runtime dependency or developer hook is authorized by this document. Keep public troubleshooting/rollback guidance in sync at implementation time. The final gate and independent audit cover the same revision, not this design draft.

## Quality Gates

Run from the repository root on the final committed tree with prerequisites from root `AGENTS.md`:

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```

Also run the focused compatibility/package/documentation gates and the independent semantic ledger audit; record commands, exit status, log paths and any unavailable prerequisite explicitly.
