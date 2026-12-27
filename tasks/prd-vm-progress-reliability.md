# PRD: Reliable Wave progress for long-running VM workers

## Introduction

**Proposed work order, not active policy.** Baseline `a9ef3cfe4622a783e2c7ac9e16941a55036e470c`. Companion to `tasks/prd-agent-capability-platform.md`, `tasks/handoff-vm-progress-visibility.md` and `tasks/prd-adaptive-build-steps.md`, not a replacement. Before changing behavior, update root `product.md` and `specification.md` first per `AGENTS.md`. Paths below are relative to `extensions/pi-agent-wave/` unless identified as repository-root paths. New symbols and schema fields are proposals.

**Problem:** in legal-assistant run `run_27d32402-0e01-4506-9835-b0864e17cb95`, operation `op_5338095a-7557-497c-bcab-8ca3e16e9e48`, status showed `no progress reported`. A private sample showed `sequence=88`, `calls=36`, `phase=provider`, `snapshot=indexed`, `reads=0`, `repeats=0`. Separate diagnostics showed 35 validated replies, no rejected replies and three checks with status 0. No final proposal was present at inspection. These counts do not prove useful edits, passing project tests, a model loop or a dead worker. Reproduce with synthetic data only.

### Confirmed source defects and limits of evidence

- `lib/vm-progress.ts:44–53` rejects calls above 16 and sequence above 96. A valid long-running worker can vanish for new observers; a warm `latest` cache can instead show an old milestone. The incident sample violates the call guard. It had **not** yet reached the sequence guard.
- `scripts/vm_progress.py:115–179` assumes a 97-slot queue can contain the lifetime of an attempt plus shutdown. `mark` and `adaptive_progress` stop publishing at sequence 96. `provider_call()` uses this state too. Deleting the guards alone risks `queue.Full` on the worker path and losing shutdown.
- `lib/vm-progress.ts:103–113` prints `/8 reads used` even though v2 inspection is byte-budgeted. `scripts/vm_broker.py` handles v2 inspection separately from legacy snapshot reads. Zero legacy reads is not evidence that no inputs were inspected.
- `scripts/capabilities/inspection.py` shares exploratory checks between `runCheck` and `workspaceRun`, repository bytes between `readFiles` and `workspaceRead`, and exposes separate input bytes. Its replay cache can return an earlier reply. Do not derive current balances from a response replay.
- `lib/adaptive/build-policy-resolver.ts` defaults to `[70,85,95,100]`. `scripts/adaptive/budget_controller.py` emits `warning`, `checkpoint_requested`, `handoff_requested`, `budget_exhausted` in that order. This controller is opt-in for eligible initial implementations, not a universal supervisor intervention mechanism. `workspaceTools` does not enable `adaptiveBuild`. The observed run did not opt in. No evidence here establishes the cause of earlier provider disconnects.

## Goals

- Keep status accurate beyond the historical limits without unbounded memory, disk writes or blocking the worker.
- Distinguish provider activity, broker milestones, observed work and verified outcomes. Explain what tools were used, what changed and which budgets remain.
- Surface possible repetition, lack of observed advancement, and missing telemetry separately on status, watch, agent list, worker tab and anomaly notifications.
- Surface existing adaptive intervention stages and delivery evidence without duplicate thresholds, authority, retries or automatic cancellation.

## User stories

Land the mechanical repair first. Each story is a separate review unit. Write the failing focused test before the change, then run its regression cases and typecheck. Do not merge a story if its tests are absent from discovery.

### US-001: Accept valid long-running samples

**Description:** As an operator I want the current milestone even if I open status after call 16.

- [x] M01: cold and warm readers accept calls 16, 17 and 36 and sequence 96, 97 and 10,000; the incident fixture shows call 36, never a false empty status.
- [x] M02: invalid integers, unsafe files, foreign attempts, stale sequence, superseded workers and terminal regression remain rejected. Existing legacy read limits stay valid for legacy data.

### US-002: Publish throughout the attempt

**Description:** As a worker I want telemetry to remain cheap and non-fatal for an arbitrarily long attempt.

- [x] M03: both ordinary and adaptive updates cross sequence 96, with provider call and activity correlation intact. A slow consumer sees the latest complete state after it drains.
- [x] M04: stress a stalled writer, failed writes and shutdown; no unbounded queue, producer wait, dropped shutdown signal or change to worker output, exception or exit status.

### US-003: Report actual tool use

**Description:** As a supervisor I want to distinguish input inspection, scratch editing, verification and repeated requests.

- [x] M05: record separate counters for all specified tools, command outcomes and work milestones. Rendering must distinguish a scratch edit from a submitted proposal and an accepted result.
- [x] M06: replays, repeated ranges, blocked calls and unchanged edits do not create false progress. The telemetry is bounded and passes the privacy fixture.

### US-004: Show remaining resources

**Description:** As an operator I want to know whether a model can still read, verify and finish its work.

- [x] M07: shared balances match the real ledger after mixed tool use and replay, including the last available exploratory check. Distinguish unknown, unavailable and zero.
- [x] M08: distinguish legacy read count, v2 bytes, remaining time, check reserve and adaptive step budgets. No invented provider-call or token limit.

### US-005: Explain existing adaptive intervention

**Description:** As an orchestrator I want to know what assistance was requested and what actually happened.

- [x] M09: default and customized policies display authoritative crossings in order, including multi-threshold jumps and steps limited by tokens rather than time.
- [x] M10: queued guidance, delivered instruction, verified checkpoint, handoff request and actual stop are distinct. Non-adaptive attempts show no fabricated adaptive intervention.

### US-006: Detect repetition and quiet periods

**Description:** As a supervisor I want a useful warning without mistaking a long model response for a dead worker.

- [x] M11: deterministic traces separate repeated no-change operations, productive pagination, editing, long verification, active generation and silent provider calls.
- [x] M12: stale, missing or broken telemetry reports uncertainty. Alarm state cannot change dispatch, retry, acceptance, graph state or provider input.

### US-007: Use one projection on every surface

**Description:** As an operator I want the same facts in compact status and the worker tab, with detail on demand.

- [x] M13: status, watch, agent list and tab agree on the same captured instant; narrow terminal rendering preserves the alert and call number. Verify with a temporary Pi terminal and synthetic worker, including reopening the tab.
- [x] M14: stream, milestone and work ages remain independent, active and historical data cannot mix, and a bad optional detail does not hide a valid base sample.

### US-008: Notify once per anomaly episode

**Description:** As an operator I want to be alerted even when no status view is open, without repeated messages.

- [x] M15: one opening notification per episode to the owning session, one escalation on a distinct higher-severity cause and optional recovery. No duplicate from multiple views, auto-collection or session restart.
- [x] M16: notifications contain only safe facts and permitted next steps. Pending adaptive guidance is shown without a second instruction. Rehearse delivery and suppression in a temporary Pi profile.

### US-009: Prove compatibility and rollback

**Description:** As a maintainer I want a safe rollout and a compact diagnostic reproduction without paying for live calls.

- [x] M17: packaged and source readers consume old and new fixtures. Long-session replay in the VM preserves candidate bytes, graph decisions and check budgets with diagnostics on and off.
- [x] M18: update both READMEs and root `AGENTS.md`; verify rollback, cleanup, unsupported schema and disabled-alert paths without touching real user data.

## Functional requirements

**FR-1 — Observation only.** Progress describes an active attempt, not authoritative liveness or settlement. Use graph-native outcomes for exited, failed, cancelled, superseded or awaiting-decision states. Never poll a provider, dispatch an operation, call `collect`, retry, inject a prompt, or infer success from a sample. Reading a view has no side effects. An unvalidated sample cannot trigger a graph action.

**FR-2 — Independent signals.** Display (a) last provider stream event for the current call, (b) last broker milestone, (c) last distinct observed work, and (d) most recent verified checkpoint or authoritative outcome, when available. A stream delta updates only (a); a provider call start updates (b); a new input range can advance (c) but never (d). Display the class of work, not its contents. Do not equate time spent generating with time spent editing.

**FR-3 — Accurate counters.** Provider calls are not graph attempts, model retries, tool calls or successful replies. Count invocation and completion separately. `kind=ok` with a nonzero command exit is a completed command, not a passing test. A check with exit 0 does not prove a specific assertion. Unavailable exit status is unknown. A pending action is not a completed edit. If tool visibility was not enabled, show `not instrumented`, never zero.

**FR-4 — Use existing control policy.** Observe actual adaptive events and effective frozen thresholds. Never instantiate another `BudgetController` for rendering. Existing intervention takes precedence over advisory text. On ordinary workers report diagnostic findings to the owning supervisor; do not silently enable adaptive execution. `op=brief` applies to a future eligible attempt only and cannot steer the running worker. Do not recommend it on independent review. An alert is not permission to stop an attempt, change model, widen ownership or spend money.

**FR-5 — Fail safely.** Telemetry remains best effort, private and bounded. On a write error the work continues. On an invalid sample preserve valid same-attempt history only as explicitly stale. A malformed detail, clock regression or unavailable stream may reduce confidence, never manufacture an alarm about the worker. Use distinct states `not_yet_reported`, `unavailable`, `invalid`, `stale`, `current` and `terminal`. Do not treat time since a milestone alone as proof that the file is stale: the file is not a heartbeat.

## Technical design

### Ownership and call flow

```text
vm_broker / inspection / adaptive Control
    → ProgressAccumulator (attempt-local, bounded facts only)
    → LatestMailbox → existing private atomic writer
         vm-progress.json + optional vm-work.json
Activity observer → vm-activity.json (independent, bound to current call)

readProgress + readWork + graph-native attempt identity
    → projectWorkerProgress(now, facts) → summary / details / watch / worker tab
    → existing owner observation cycle → AnomalyDetector → EpisodeLedger → notify owner

No arrow from telemetry back to worker execution or graph decisions.
```

**Conventions:** proposed modules use one class per file. Use plain typed records and pure functions for parsing, classification and rendering. Isolate time, publishing and notification through injected ports for tests. Keep Python in the producer and TypeScript in the reader, with shared golden JSON fixtures rather than duplicated undocumented assumptions. Use discriminated unions and validated `unknown` inputs. No `any`, casts to bypass checking, raw provider or tool outputs, new database for diagnostics, new background polling service or new dependency. Follow repository packaging and ownership rules.

| File and symbol | Implementation task |
|---|---|
| `lib/vm-progress.ts` / `parse`, `readPrivateSnapshot`, `readProgress`, `activeProgress`, `renderProgress` | Remove historical counter ceilings; retain safe-integer, field, file and identity validation. Keep legacy exports compatible. Join optional detail after validation. |
| `scripts/vm_progress.py` / `tracking`, `mark`, `adaptive_progress`, `provider_call`, `_publish` | Replace lifetime queue assumptions with latest-value delivery. Keep context reset, activity observer and existing atomic file semantics. |
| New `scripts/progress_mailbox.py` / `LatestMailbox` | `offer(snapshot)`, `close(final_snapshot)`, `take()`; single producer, one writer, no filesystem work on producer. |
| New `scripts/progress_accumulator.py` / `ProgressAccumulator` | `begin(method, now)`, `complete(kind, outcome, novelty, balances, now)`, `adaptive(event, effective, now)`, `freeze(sequence)`; store only bounded fields, not source text. |
| `scripts/vm_broker.py` / `_proposal`, `session` and `scripts/capabilities/inspection.py` / `invoke` | Observe actual method, cache branch, outcome and authoritative post-call balances, once per event. Do not change tool replies. Track legacy checks in their existing execution path. |
| `scripts/adaptive/control.py` / `Control.emit`, `Control.verified`; `scripts/adaptive/budget_controller.py` / `observe`, `delivered` | Consume existing events at the caller; leave accounting, threshold policy and delivery mechanism unchanged. |
| New `lib/vm-work.ts` | `readWork(folder, binding, sequence): WorkSnapshot \| undefined` and strict parser. Reuse secure reader with explicit per-file byte limits. |
| New `lib/worker-progress-projection.ts` | `projectWorkerProgress(facts, now): ProgressView`; pure DTO projection shared by all surfaces. Renderers format, never recompute policy. |
| New `lib/progress-anomaly.ts` | `classify(observation, previous, now): Diagnostic`; pure state transition with ordered rules below. |
| New `lib/progress-episodes.ts` / `EpisodeLedger` | `advance(binding, diagnostic)`, `claim(eventKey)`, `finish(binding)`; deduplicate in the trusted owner, not the VM. |
| `lib/worker-view.ts`, `index.ts`, `lib/auto-collect.ts` | Trace callers of `activeProgress` and `renderProgress`; wire projection to existing views and the owning session's existing observation cycle. Do not change collection eligibility, intervals, deadlines or result delivery. |
| `lib/proposal-diagnostic.ts`, `scripts/delegate_core.py`, `scripts/vm_draft.py` | Audit other consumers for stale limits and correlation. Keep proposal evidence, drafts and display snapshots separate. Do not weaken unrelated submission limits. |

### Phase A — mechanical repair, before richer telemetry (US-001–002)

1. In `parse`, accept `sequence` from 1 through `Number.MAX_SAFE_INTEGER` and `calls` from 0 through the same bound. Reject floats, booleans, negatives and unsafe numbers. Preserve the legacy check on `reads`, `repeats`, phase, attempt digest, rejection reasons and correction flag. Do not relax unrelated adaptive policy bounds. Check cold reads and the same-attempt `latest` cache; never overwrite a higher sequence or a terminal phase. An old cached sample is not a fresh read.
2. Keep `vm-progress.json` within its existing 1,024-byte limit, `vm-activity.json` unchanged. Do not attach histories. The base file remains usable even if all optional features are disabled. Keep wall timestamps for observation, monotonic clocks for elapsed work and budgets. If safe integer bounds are exhausted, stop emitting a misleading counter and mark telemetry unavailable without changing execution. Never wrap or reuse an attempt key.
3. Replace the lifetime queue in `tracking`. One pending immutable snapshot per attempt, not one write per event. Under a short memory-only condition lock, `offer` swaps the pending value and signals; `take` waits on the consumer side only. Never hold the lock during serialization or disk I/O. Coalesce pending samples; cumulative counters survive skipped sequence numbers. No queue-full exception or unbounded producer retry. `close` atomically stores the latest terminal value and sets a closed flag, not a sentinel competing for capacity. Consumer drains the last value before exiting, with best-effort delivery only; the worker never waits for a writer thread or disk. Do not promise terminal persistence on process kill.
4. Remove **both** sequence guards. Centralize sequence increment and freezing so ordinary and adaptive updates cannot diverge. Preserve the active provider call identity even if the writer drops a sample. Take immutable copies of nested data before publication. Keep the existing private file protocol: owner-only regular files, no symlink following, bounded reads, temporary write and atomic replacement. Limit steady-state snapshot publishing to four batches per second per attempt, bypass the delay for terminal updates. No timer-generated fake milestones.

```text
offer(value): under condition, if open replace pending with value; notify consumer
close(final): under condition, replace pending with final if present; set closed; notify
take(): under condition, wait until pending or closed;
        if pending, return it and clear slot; otherwise return END
writer: take → optionally coalesce until cadence → write outside lock → repeat
```

Test slow I/O with a barrier, not timing guesses. `provider_call()` must still match `_Activity` after sequence 96. Publisher failure must not mask a worker exception. Ship phase A independently; no new model, protocol, thresholds or supervisor behavior required.

### Phase B — bounded observation contract (US-003–005)

Proposed optional sibling `vm-work.json`, schema 1, maximum 8 KiB UTF-8. One latest snapshot, not an event log. Write detail before its matching base. Both carry the same attempt digest and sequence; readers ignore mismatches, never combine different generations. If a race occurs, return valid base alone and try on the next normal observation. Keep a last-known good detail only with an explicit historical label, never for a live alert. Do not increase the existing base or activity reader limits. Unknown versions are unavailable. Store no absolute paths or host input names.

Synthetic shape (the digest is a fixture placeholder; tests substitute the digest of a synthetic attempt key):

```json
{
  "version": 1,
  "attempt": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "sequence": 88,
  "inspection": "v2",
  "lastWork": {"at": 1700000000000, "kind": "new_input_range"},
  "active": null,
  "tools": {
    "readInput": {"started": 3, "ok": 3, "blocked": 0, "failed": 0, "replayed": 0},
    "workspaceEdit": {"started": 1, "ok": 1, "blocked": 0, "failed": 0, "replayed": 0}
  },
  "remaining": {"readBytes": 42000, "repositoryBytes": 82000, "checks": 2, "milliseconds": 91000, "providerCalls": null, "outputTokens": null},
  "repeat": {"kind": "none", "consecutive": 0, "since": null},
  "adaptive": null
}
```

**Validation:** base binding is SHA-256 of the existing attempt key, not model input. Reject unknown tool names, arbitrary strings, oversized files, malformed timestamps, invalid enums and inconsistent counters. For each tool, `ok + blocked + failed + replayed <= started`; at most one in flight for serial execution. Use exact safe integers. An absent tool is not instrumented; include zero counters for offered but unused tools. `remaining` values are exact non-negative integers or null when not measured. Expose a separate supported/disabled state for adaptive execution. `active` is null or `{kind, startedAt, deadlineAt}` with approved tool kind and nullable deadline. No arbitrary user-controlled keys. Reject a bad detail without rejecting the base. Never calculate a negative age or use future samples as proof of recent work.

**Instrumentation algorithm:** count the request at dispatch. On completion record exactly one outcome, even on a validation denial or typed exception; use scoped cleanup and preserve original exceptions. Observe cache hits at the actual cache branch. Record the shared post-operation budget from the owner, not cached `remaining` or a sum of guessed costs. Time-only refresh at render is labelled estimated remaining wall time based on the last observation, never used for enforcement. `workspaceRun` and `runCheck` share one exploratory-check balance; a paged output read is not a new check. Do not present a reserved final action as an available exploratory slot. When a provider has no metered token budget, report unknown, not zero or a guessed percentage.

| Tool ID | Work signal | Not a work signal |
|---|---|---|
| `readInput`, `readFiles`, `workspaceRead`, `readOutput` | First observed new nonempty range for that resource revision | Replayed ID, same range with fresh ID, empty EOF, denied read |
| `workspaceEdit` | Successful change of the actual scratch content digest | Identical replacement, stale precondition, refused edit |
| `workspaceRun`, `runCheck` | First completed observation of a changed command/input revision or changed result class | Same failing check repeatedly on unchanged state; output pagination |
| Existing submission and adaptive events | Distinguish submitted, validated, checkpoint verified and graph-settled milestones | Draft text, provider heartbeat, suggested checkpoint, queued advice |

Keep comparison keys ephemeral in producer memory only: resource identity, revision and canonical range, ignoring request IDs; check identity plus workspace revision and stable status class, ignoring timestamps, output noise and transient handles. No raw parameters, hashes of secrets, paths, command arguments, code, prompts, draft/reasoning text, environment, URLs, credentials or output fragments in public or private progress. Use a bounded per-attempt window of 32 observations. Count exact repeated ranges, ignore fresh IDs, and classify ambiguous comparisons as unknown. Do not claim global uniqueness after eviction. Reset streaks at a verified revision change or distinct observed advancement. The count of check exits by `zero`, `nonzero`, `unknown` is separate from the transport outcome. Keep old activity samples scoped to the matching provider call even when a detail update occurs during a stream.

**Adaptive bridge:** `adaptive` is null when disabled; otherwise project the existing step identity, effective thresholds, crossed events, pending guidance, actually delivered guidance, stop reason, remaining step time and metered token balance. Use fixed enum values and a bounded ordinal, not free-form step text. Step identity changes reset step state only; operation totals persist. Populate from `Control.emit`, the existing delivery acknowledgement and verification path, not from inference. Preserve the existing `projectAdaptive` fallback on legacy data. Never invent delivery because the next call started.

| Default crossing | Existing event | Correct display | Never infer |
|---|---|---|---|
| 70% | `warning` | Budget warning, pending or delivered as observed | Supervisor already intervened |
| 85% | `checkpoint_requested` | Checkpoint requested | Checkpoint verified |
| 95% | `handoff_requested` | Handoff requested | Another worker started |
| 100% | `budget_exhausted` | Existing controller's actual stop reason | Retry allowed or candidate accepted |

The percentages are defaults only. Time or measured tokens can cross a threshold. A single observation may cross several thresholds: retain the ordered crossings for this step, show the highest applicable state once, report delivery only for actual acknowledgements. Do not send duplicate instructions. Preserve the controller's stop and reserve semantics. Display `adaptive off` on ordinary attempts and `adaptive unknown` when evidence is unavailable.

### Phase C — anomaly detection and display (US-006–008)

Use a pure reducer over previous owner state, the latest consistent snapshot, activity and current time. Run in the existing owning-session observation cycle, independent of status views. No new graph polling, transcript mining, model call or test execution. Below are **proposed diagnostic defaults**, not new intervention thresholds. Keep in one injectable immutable policy object for deterministic tests; do not override existing budgets.

1. If attempt exited, was superseded or no longer belongs to this session, stop evaluation and drop live notices. Show the graph outcome. If no valid sample arrives for 60 seconds after verified launch, or the reader repeatedly sees invalid data for 60 seconds, classify `telemetry_unavailable`, not worker failure. Missing optional detail on legacy runs is normal. Require a second consistent observation before notifying. Reset time windows on clock discontinuity.
2. `repeated_action`: at least three consecutive equivalent completed no-advance operations spanning at least 60 seconds. Compare semantic identity, not just tool names or elapsed time. Repeated check failures on the same revision qualify; distinct pages and retries after a real edit do not. Count only events observed by the producer; never count repeated status reads. Include a bounded reason such as `same_read`, `same_failure` or `same_refusal`.
3. `provider_quiet`: current phase is provider, stream observer is known available, and no stream event for 120 seconds since call start or last event. A null first event means waiting; unavailable observer means unknown. Do not infer silence from an unsupported adapter. A running tool whose deadline has not expired gets its own `executing` status, not a provider alert.
4. `active_without_work`: fresh current-call stream events within 30 seconds, no distinct observed advancement for 180 seconds, and at least three completed provider calls since the last advancement. A single long answer is `generating`, not a loop. Label this a possible delay, not a proven stall. Use an explicit start baseline if no work has yet been observed. Never reset that baseline on token activity. If essential signals are absent, do not classify.
5. Priority for a single presentation: authoritative terminal state, telemetry uncertainty, overdue tool with a known deadline, repeated action, provider quiet, active without work, normal activity. Suppress conflicting lower-confidence labels. Show adaptive state alongside the primary label; if adaptive guidance is pending or delivered, report that rather than proposing a second intervention. An existing hard stop still wins. No new cancellation, retry, budget adjustment or guidance channel.

**Delivery:** derive an opaque episode key from the attempt binding, anomaly kind and producer-recorded onset sequence. Keep onset stable across fresh observer samples and process restart. The trusted owner stores a bounded private claim receipt beside existing attempt-local diagnostics, not in the guest workspace. Serialize claims across observers using exclusive creation, validate owner and attempt, and retain only active/last episode metadata until normal attempt cleanup. Use a single private per-attempt state file with atomic replacement under the existing owner serialization; an exclusive claim must survive a crash before notification. Prefer at-most-once alerts over redelivery after an ambiguous crash. No model-visible instructions, synthetic worker results, `decide` templates, or automatic re-entry into the graph. Use the existing operator notification mechanism; where unavailable keep the anomaly visible in status. Render even without a tab open. Clear an episode on observed work, current-call stream recovery for quiet, restored telemetry for missing data, or terminal state. Do not issue a recovery notice on cancellation. A new qualifying episode can notify again. Do not repeatedly notify for lower-priority symptoms or threshold crossings belonging to the same episode.

**Display contract:** preserve existing compatibility fields. Add optional `work` and `diagnostic` summaries to validated watch data; use the same projection in status, list and tab. Compact line shows phase, provider call number, last stream age, last distinct work age and dominant warning. Expanded view adds milestone age, tool counts, check exit classes, remaining resources, adaptive state and uncertainty. Use legacy `/8` only for actual legacy indexed reads. In v2 show remaining byte balances; if schema unavailable omit the denominator. Cap line width, escape rendered labels and preserve frozen scroll. Do not overwrite model identity or worker role. No changes to the draft transcript.

Synthetic example, not an assertion about the incident:

```text
Generating · call 36 · stream 2s ago · last distinct work 4m ago · possible delay
Broker milestone 10s ago | input pages 3 | scratch edits 1 | checks 2 left
Adaptive off | no verified checkpoint | no submitted candidate
```

## Implementation sequence and tests

1. Create a synthetic reproduction using `test/live-view.test.ts` and fixtures beside `test/support/vm/test_dispatch.py`. Demonstrate cold-reader rejection and stale cached fallback at call 36 before changing the reader. Verify the writer independently. No production transcript, private run folder, provider or real workspace.
2. Land US-001 and US-002 with unchanged base shape. Verify `test/proposal-diagnostic.test.ts` and `test/worker-view.test.ts`. Make one stable golden fixture consumable by both Python and TypeScript, including private file permissions and synthetic binding.
3. Add US-003–005 behind optional detail support; test `test/adaptive-plan.test.ts`, `test/adaptive-build.test.ts` and `test/support/vm/test_adaptive_chain.py`. Compare event order and frozen counters before/after. Do not touch policy defaults to make tests pass.
4. Add US-006–008 using a fake clock and notification sink. Prove an owning headless session without a visible tab still gets one alert. Verify actual terminal layout in a temporary profile; screenshots or sanitized terminal capture are evidence, not control input.
5. US-009: verify package inclusion and replay the trace using isolated VM doubles. Document troubleshooting, thresholds, stale-state rules and rollback. Record exact commands, outputs, file paths and limitations per story. No live paid runs or installation changes.

| ID | Input | Expected result |
|---|---|---|
| M01 | Cold call 36/sequence 88, cached 16 → 17, then sequence 97 and 10,000 | Latest displayed; activity matches current call. |
| M02 | Invalid number, wrong owner/binding, symlink, old sequence, late sample after terminal | No invalid update or revival. |
| M03 | Alternating progress and adaptive marks across 10,000 events | Last cumulative counts correct; no loss of call identity. |
| M04 | Frozen writer, disk error, exception during shutdown | Bounded memory; producer completes with original result; close never blocks on disk. |
| M05 | Every v2 tool plus successful transport with nonzero check exit | Correct counters, no false test success. |
| M06 | Replay ID, new ID same range, no-op edit, private canaries | No fake advancement, no sensitive strings in any surface. |
| M07 | Interleave `workspaceRun`, `runCheck`, cached response and final denial | Current ledger matches, no extra charge on replay. |
| M08 | Legacy indexed, v2, unavailable tokens, zero checks | Correct units, reserve separated, no invented limits. |
| M09 | Default/custom time and token thresholds, multiple crossings at once | Exactly the controller's ordered events, no duplicate control effects. |
| M10 | Undelivered request, acknowledged guidance, verified checkpoint, ordinary run | Four distinct states, no automatic brief. |
| M11 | Same failed check over 60 s, changing pages, long command, silent and active stream | Only qualified cases alert; same snapshot read repeatedly never increments counters. |
| M12 | Mismatched optional file, missing activity, wall-clock jump, stale cache | Honest uncertainty, no graph or worker mutation. |
| M13 | Same fixture on all surfaces, narrow and wide terminal | Matching call, reason and balances; no corrupted scroll. |
| M14 | Stream-only update, late previous-call sample, terminal transition | Correct independent ages; no stale live state. |
| M15 | Concurrent observers, no tab, restart, recovery and second episode | At most one notice per opening and escalation; later distinct episode can notify. |
| M16 | Pending handoff plus warning, independent review, hostile content | No duplicate assistance or unauthorized action; safe notification. |
| M17 | Long synthetic session with diagnostics enabled and disabled, packaged and source | Same work results, routing, evidence authority and budgets. |
| M18 | Old writer/new reader, unsupported detail, disabled alerts, rollback | Core repair remains functional, cleanup bounded, no user state modified. |

## Non-goals

No new supervisor intervention policy, mandatory adaptive mode, provider changes, VM networking, model replacement, prompt steering, tool-budget expansion, evidence-based auto-acceptance, legal-assistant code changes or paid benchmarking. No claim that diagnostics alone speed up the worker. No implementation as part of this document.

## Success metrics

- Every scenario M01–M18 has recorded evidence. No false `no progress reported` on the incident fixture or long-session replay.
- Producer memory stays bounded by one pending and one in-flight snapshot plus the fixed comparison window. No observer-induced worker failure. No more than one opening notification for the same episode.
- No duplicate adaptive delivery, no sensitive canary in emitted diagnostics and no change to authoritative graph state in comparative tests. Record measured overhead and alert latency with workload and clock source; do not substitute a live-provider claim for a fixture result.

## Rollout and rollback

Ship the reader before the producer. Keep the small base and new detail independently readable. Enable richer display before notifications. Provide an operator-only alert disable switch in the existing settings path, default alerts on for supported owner sessions after fixture validation. Disabling alerts must not disable base progress or budget enforcement. On regression disable alerts, then detail production, retaining the mechanical limit fix. Never roll back only the parser to the old limits while long attempts are active. Expire private detail and episode state during ordinary attempt cleanup. Do not mutate historical run records.

## Open questions

No blocking choice for the mechanical repair. Validate diagnostic time windows against deterministic traces before rollout. If live supervisor steering is desired for ordinary workers, specify it in a separate authorization and control-plane proposal; this PRD deliberately uses only existing intervention paths.

## Quality Gates

Run from the Wave repository root with prerequisites from `AGENTS.md`. Missing images, runtimes or tools are blockers. Confirm actual discovery and attach the matrix, privacy checks and terminal evidence separately. The following are implementation gates, not claims about the current PRD-only change.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```

## Acceptance evidence (2026-12-27)

**Historical record, superseded for acceptance by [the remediation PRD](prd-vm-progress-reliability-remediation.md).** The 228-test result cited for M11–M16 is withdrawn: entries 07 and 09 named a nonexistent test. See `agent-output/vm-progress/delegate-ledger/11-remediation-path-correction.md`. The separate working-tree results, including the later offline VM replay, are in `agent-output/vm-progress/remediation/evidence-index.md`; they do not certify a release.

All evidence is offline, under `agent-output/vm-progress/` (private, never packaged). Ledger entries are in `agent-output/vm-progress/delegate-ledger/`.

| Milestone | Evidence |
| --- | --- |
| M01–M02 | `delegate-ledger/01-us001-reader.md`; `us001.out` (red 8-fail then 31/31 focused; incident fixture call 36) |
| M03–M04 | `delegate-ledger/02-us002-producer.md`; `us002.out` (mailbox producer, barrier stress, 10000-event counters); `dispatch1-3.log` (79 OK, skipped=18) |
| M05–M08 | `delegate-ledger/04-us003-us004-reader.md` + `05-us003-us004-producer.md`; `us003-reader.out`, `us003-producer.out` (strict `readWork`/`parseWork`/`joinWork`, 8192 accepted/8193 rejected, balances, privacy fixture) |
| M09–M10 | `delegate-ledger/06-us005-adaptive-bridge.md`; `us005-bridge.out` (adaptive display/guidance bridge, `test_adaptive_bridge.py` 14 OK) |
| M11–M12 | `delegate-ledger/07-us006-us008-anomaly-episodes.md`; `test/progress-anomaly.test.ts` + `test/progress-episodes.test.ts` in the 228-test focused gate |
| M13–M16 | `delegate-ledger/09-us007-wiring.md` (M13–M14 projection/surfaces) + `07-us006-us008-anomaly-episodes.md` (M15–M16 episode semantics); 228/228 focused gate incl. `test/worker-progress-wiring.test.ts`, `test/live-view.test.ts` (disposable-terminal rehearsal, reconnect/reopen), `test/worker-view.test.ts`, `test/auto-collect-e2e.test.ts` (temporary `PI_CODING_AGENT_DIR`) |
| M18 | `delegate-ledger/08-us009-compat-rollback.md`; `us009-report.md`; compat 15/15 (`us009-node-gate.log`) + Python fixture 3 OK (`us009-python-fixture.log`); rollback/cleanup/unsupported-schema/alert-independence logs `us009-m18-*.log`; docs in both READMEs and root `AGENTS.md` (this slice, `us009-docs-report.md`) |
| Full suite | `full-suite.log`: 1570 tests, 1565 pass, 0 fail, 5 skips, 115 suites, scratch removed (pass) |

**M17 at the original gate (historical): partial evidence, VM-boot replay not run.** The packaged-and-source-reader half is proven: `full-suite.log` line "M17 packaged readers: the npm artifact parses old-format and real-producer snapshots" passes, and `us009-m17-*.log` cover old-writer/new-reader, strict detail refusal and the golden invalid corpus. The long-session replay was done with the real Python producers plus isolated VM doubles (`us009-m17-producer-parity-replay.log`, `test/support/vm/test_progress_compat.py`, 3 OK), not a booted VM: `scripts/test-vm.sh` was not run (`WAVE_TEST_IMAGE_DIR`/`WAVE_TEST_RUNTIME_DIR` unset; the script has no progress-only filter). That run did not prove kernel-level long-session parity; see `us009-report.md` "VM gate: NOT RUN".

**M17 closed by the [remediation](prd-vm-progress-reliability-remediation.md) on `327868b47a29683d30597d4387ae6f24d544fffd`.** In `agent-output/vm-progress/remediation/final/`, `raw-suite.log` records source and packaged reader compatibility. The paired offline VM runs in `replay/summary.json` preserved candidate bytes, graph decisions and check budgets with observation off and on. See `index.md` for the measurement limits and `independent-review.md` for the independent PASS. Notification rollout is not included.
