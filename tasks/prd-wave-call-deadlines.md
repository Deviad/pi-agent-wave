# PRD: Bound every Wave model call and recover interrupted work safely

**Status:** Slice 1 landed on `main` (2026-12-30), reconciled with `product.md` and `specification.md` (which remain the records of authority). Slice 1 (opt-in per-call deadlines on the Python adaptive implementation path only) is implemented and verified offline plus a bounded 3-run live qualification pilot on `alibaba/deepseek-v4.1-flash-1214` (executed 2026-12-30 under explicit operator consent, see "Slice 1 live qualification pilot" below). Slices 2+ (ordinary/non-VM/ACP call coverage, US-006 side channel, US-007 clean-restart consent, default-on rollout) remain **open unimplemented follow-up slices** and unapproved, and any further live provider qualification requires fresh explicit consent. This commit closes Slice 1 only, not the whole PRD. Extend rather than replace `tasks/prd-provider-proposal-reliability.md`, `tasks/prd-vm-progress-reliability.md` and `tasks/prd-automatic-adaptive-task-decomposition.md`. Paths below are relative to `extensions/pi-agent-wave/` unless stated otherwise.

## Reconciliation with committed and working-tree contracts (2026-12-30)

This PRD was written against an older tree. The following committed and working-tree contracts take precedence and must be preserved:

1. **Three-hour adaptive step clock (uncommitted working tree):** `implementationStepMs = 3_600_000 * 3` per step (attempt envelope up to 8 steps + 10 minutes headroom), `attempt_seconds(step_ms)` in `budget_controller.py` and legacy short routes clamped to the 3,300-second envelope. Per-call leases are sub-leases inside a step and never replace step/attempt budgets. Legacy runs without `callPolicy` keep exact behavior and digests.
2. **Trial default correction (live smoke evidence):** earlier `normalMaxMs=90000`, `finalMaxMs=45000` defaults are withdrawn. During the source-reliability live smoke, `alibaba/deepseek-v4.1-flash-1214` produced healthy valid coding completions at ~99 s and ~126 s; 90 s would have killed healthy work and forced a degraded FINAL turn. Replaced Slice 1 defaults: `normalMaxMs=600000`, `finalMaxMs=180000`, `minUsefulMs=15000`, `reapMaxMs=5000`, `finishReserveMs=60000`, `maxFinalCalls=1`. Still trial values, opt-in only, subject to rollout measurement.
3. **Source reliability (`a2a19af`):** authenticated preflight, single shared syntax/format correction budget, `preflight.consume` before staging, protected generated-source checks and explicit renamed-file authorization all stay in force in NORMAL and FINAL. FINAL never resets or adds a syntax correction and never accepts an unauthorized rename.
4. **Adversarial review (`f61f30a`) and implementation specs (`eb11969`):** Slice 1 touches only adaptive `implement`, not reviewer dispatch or `wave-review/1`. FINAL never bypasses spec validation; `spec.*` permanent failures and `SPEC_CORRECTION` rules remain authoritative and never convert into call-deadline retries.
5. **Native retry and lifecycle authority:** new `call.*`/`final.*` codes are diagnosis codes only. They do not broaden `retry` eligibility, `op=retry` authority or model chain advancement; failed FINAL stops settle via existing `VM execution failed: <code>` failure classification with no fabricated successor. Ordinary `op=retry` remains the only retry path and keeps its three-attempt budget.

**Slice 1 regression additions (must pass offline):**

- M19: 3-hour `stepWallMs` step and legacy 3,300 s route keep frozen attempt/step ceilings with `callPolicy` enabled and disabled.
- M20: healthy coding reply completing after 90 s (e.g. simulated 126 s within a 600 s lease) is accepted with no FINAL call.
- M21: FINAL Python syntax failure consumes no new syntax correction and ends `preflight.syntax`/`final.invalid_response` with no further model call.
- M22: timeout or unconfirmed cleanup during a normal or final call blocks FINAL when cleanup is unconfirmed and never triggers guest execution or replay.
- M23: FINAL read/check/service/skill request returns `final.invalid_response` with zero extra tool execution; FINAL source/rename violation stays blocked.
- M24: unclosed trailing `call_open` still yields `UnfinishedProviderCall`; duplicate `call_closed`, wrong `policyDigest`, discarded-call output or mismatched ordinal yields evidence failure and never a candidate.
- M25: `SPEC_*` permanent planner failures and spec preflight refusals are never relabelled as call deadlines or retried.
- M26: final-call reserve is checked before `Control.debit('calls')`; insufficient capacity charges zero calls and launches zero subprocesses.
- M27: crash after confirmed `call_closed` normal timeout but before FINAL launch settles without inventing a candidate and reports paired history, not an unpaired debit.
- M28: omitted `callPolicy` leaves `freezeAdaptiveBuild` digests, `implementationEnvelope`, `ProviderRunner.run` return values and legacy `ChainVerifier` failure shapes byte-identical.

## Introduction

A model may spend all remaining time on a single response. Wave can queue a warning while the response is streaming but cannot insert it into that same request. The operator then sees an unknown failure, with no indication of the active call, remaining options or evidence of useful work. This is a Wave orchestration problem, not an instruction to extend legal-assistant's three-minute test target.

**Regression anchor:** run `run_cc2e26eb-3ee4-499b-8deb-3738a2ba947d`, operation `op_98f3b932-bede-4b8a-8757-d6b8f1566937`, DeepSeek implementation, RED step `c-86cf0a35932565297fdf-0`. Reproduce with synthetic events, not the private archive. The ledger recorded activation, three calls and read debits of three and five. The final progress record shows zero verified steps, nine calls left, no clock time left. The third call lasted 125.742 s from `callStartedAt` to failed progress. The step's elapsed time was approximately 180 s. Earlier relative times below are estimates from ledger file timestamps, not provider latency measurements.

| Relative seconds | Observed event |
|---:|---|
| 0 | Step activated, first call charged |
| 6.524 | Second call charged |
| 54.126 | Third call charged; no validated third reply |
| 180.012 | Failed progress; no guest check or checkpoint |

The retained broker stack ends at `scripts/adaptive/adaptive_session.py:104`, the automatic local-stop branch with no fallback. Settlement ends at `scripts/adaptive/chain_verifier.py:136` with `UnfinishedProviderCall`. The public result was `validation.unknown`. Timing strongly suggests step exhaustion; the sanitized traceback does **not** establish whether the provider was silent, generating, disconnected or truncated. No diagnosis may claim otherwise without new evidence.

## Goals

- Bound every Wave-owned inference call, including planning, implementation, repair, review, testing, audit, research, operations and advice. Cover ordinary and adaptive routes, all supported providers and transports. Do not alter the user's parent Pi conversation.
- Preserve time and call capacity for one final role-valid submission when permitted. No automatic extra spend, attempt, model change or authority.
- Distinguish time spent waiting, receiving events, validating, verifying and cleaning up. Identify exactly where work stopped without retaining content.
- Offer an explicitly approved clean restart only when Wave authorizes a replacement and no verified checkpoint exists.

## User Stories

Implement in dependency order. Each story requires focused tests and the package typecheck. Do not check off acceptance based on a worker narrative.

### US-001: Inventory inference boundaries and freeze policy

**Description:** As an operator, I want all calls subject to one explicit policy so a different role or adapter cannot evade deadlines.

**Acceptance Criteria:**

- [ ] Commit an entry-point matrix mapping graph node, role, transport, executable/SDK, owning deadline, output contract, budget owner and cancellation mechanism to a test. Include non-VM paths, adapters with internal retries and optional features. Exercise a discovery test that rejects an unregistered inference path.
- [x] Validate and bind versioned policy to new runs and attempts. Reject malformed, unknown, overflowing or incompatible values before dispatch. Historical fixtures and already-frozen attempts retain their original semantics.

### US-002: Allocate time and calls deterministically

**Description:** As a worker, I want a genuine final response window before the parent deadline.

**Acceptance Criteria:**

- [x] Test the pure allocator in FR-2 with an injected monotonic clock, exhausted calls, low capacity, exact boundaries, parent deadline earlier than step deadline, and the incident timeline. No negative duration or duplicate reserve.
- [x] Verify ordinary work cannot consume the reserved call or start when only the final window fits. Unavailable budget produces a typed stop without a provider request.

### US-003: Interrupt and reap a long call

**Description:** As an operator, I want a deadline enforced even during continuous output or a blocked pipe.

**Acceptance Criteria:**

- [ ] Drive native, non-native and ordinary paths with offline children that stall on input, stream forever, exit late, fork, or ignore termination. Deadline or cancellation interrupts each path; no orphan, unbounded buffer or accepted partial response.
- [x] A cancellation, uncertain cleanup, ambiguous side effect or elapsed outer deadline prevents the final call. Record the original stop and cleanup separately. Disable or account for hidden retries.

### US-004: Request a final role-valid result

**Description:** As a planner, coder or reviewer, I want one chance to return valid work without bypassing checks.

**Acceptance Criteria:**

- [x] A timed-out normal call followed by confirmed cleanup yields at most one final call within existing limits. A normal valid terminal answer suppresses it. Simultaneous threshold events never produce duplicate calls.
- [ ] Test planning, coding, review and every other registered output family. Reject schema changes, unsupported claims, new exploratory reads and truncated output. A final timeout or invalid reply is terminal for this attempt.

### US-005: Preserve diagnosis through settlement

**Description:** As a supervisor, I want the actual failure and next permitted action instead of an unknown error.

**Acceptance Criteria:**

- [ ] Replay the captured failure shape with a known local timeout and no fallback. Status, notification and worker view show the same primary code, stage, remaining budget, verified count and eligible action. The secondary unfinished-call result remains available.
- [ ] Reject forged, inconsistent, truncated or wrong-attempt records. A missing primary cause stays unknown; evidence integrity failures still block acceptance. Verify crash recovery at every journal boundary.

### US-006: Explain provider progress safely

**Description:** As an operator, I want to distinguish silence from ongoing activity without exposing model content.

**Acceptance Criteria:**

- [ ] Show role, step if applicable, call index, elapsed and remaining durations, last observed activity, event counts, available usage and queued versus delivered instructions. Missing telemetry is unknown, never zero or proof of a stall.
- [ ] Flood, drop and corrupt telemetry. Inference, deadlines and settlement remain independent of observers. Canary secrets, paths, prompts, model output and reasoning text never appear in the new records or public projections.

### US-007: Approve an eligible clean restart

**Description:** As an operator, I want to restart an interrupted atomic step deliberately without trusting partial work.

**Acceptance Criteria:**

- [ ] Prove the decision table in FR-7. No prompt or missing approval, stale identity, revoked permission, exhausted budget, absent retry edge or unsafe cleanup launches nothing. Approval cannot grant a retry.
- [ ] Race two approvals and restart the supervisor after approval. At most one replacement is dispatched. The replacement starts from the authorized baseline with prior spending charged and no unverified output imported.

### US-008: Qualify all routes and roll out

**Description:** As a maintainer, I want reproducible offline evidence before enabling interruption across Wave.

**Acceptance Criteria:**

- [ ] Execute the regression matrix and package gates. Record route coverage, sanitized traces, command results, skips and old versus new behavior. Missing required VM coverage blocks rollout.
- [ ] Demonstrate opt-in, default-on and rollback with mixed historical and new attempts. Update both READMEs and `AGENTS.md` with configuration, diagnostics and the approval workflow. Do not run paid pilots without separate authorization.

## Functional Requirements

### FR-1 — One frozen policy for all calls

Use a strict value object `CallPolicyV1` in proposed `lib/call-policy.ts`. Resolve it once at initialization, include its canonical digest in frozen policy and attempt authority, and validate it again at dispatch and broker admission. No provider, prompt, worker brief or PRD can supply overrides. Proposed initial defaults in milliseconds:

```json
{
  "version": 1,
  "normalMaxMs": 600000,
  "finalMaxMs": 180000,
  "minUsefulMs": 15000,
  "reapMaxMs": 5000,
  "finishReserveMs": 60000,
  "maxFinalCalls": 1
}
```

Require positive safe integers, exact keys, supported version, `maxFinalCalls == 1`, and `minUsefulMs` no greater than either call cap. Check conversions and addition for overflow. Defaults are trial values, not measured provider guarantees. Where the existing verification and cleanup requirement exceeds the default, use the larger mandatory reserve. Do not shorten any existing safety reserve. Reject a policy that cannot admit the minimum required work at preparation. Do not use the example 180 s step duration as a new global timeout.

A **unit** is one adaptive step or, without adaptive steps, the current bounded role operation. All nested model calls must take a lease from that owner. A helper cannot create a fresh operation budget. Separate independent graph siblings retain their own frozen allocations. Protect shared counters with a single writer or transactional compare-and-swap. A non-inference operation, a model catalog lookup, a host test and a VM boot are not model calls; keep their existing limits and charge their elapsed time to the parent.

### FR-2 — Pure deadline calculation

Use monotonic integer nanoseconds inside one clock domain. Convert configuration once. Never send absolute monotonic timestamps between hosts or reuse them across reboot. A remote runner receives a bounded duration; the supervisor continues to enforce its own deadline. A lost clock basis blocks resumption unless authority can reconstruct a conservative remainder.

Let `D` be the earliest applicable hard cutoff for the unit, including parent restrictions and the existing step clock. Apply each **distinct** reservation once. In particular `scripts/vm_broker.py::_proposal` already subtracts `control.plan['reserveMs']` from the outer deadline. Pass that effective cutoff rather than subtracting it twice. The finishing reserve below is for work **inside** the unit, not an additional outer settlement reserve. Track reservation names in the policy adapter.

```text
F = D - finishReserve                  # final child must be reaped by F
L = F - reapMax                        # latest final response cutoff
N = L - finalMax - reapMax             # latest normal response cutoff
normalEnd = min(now + normalMax, N)
finalEnd  = min(now + finalMax, L)
if cancelled or stale or now >= D: STOP
if no remaining authorized call or final already consumed: STOP
if not forceFinal and callsLeft >= 2 and normalEnd - now >= minUseful:
    NORMAL until normalEnd
else if finalEnd - now >= minUseful and final submission allowed:
    FINAL until finalEnd
else: STOP insufficient_capacity
```

A lease is exclusive. Charge each call **before** launch, including a failed spawn or interrupted request. An unlimited legacy count is not implicit authorization: establish an explicit finite limit for new policies, never above the existing limit. A role authorized for only one request starts in final mode with its necessary initial context. Do not manufacture a second call. Preserve tighter provider, attempt, graph, context, token and cost limits. If a final answer is impossible without mandatory evidence, report insufficient evidence rather than request a guess. No automatic extra request after authorization, authentication, rate-limit, integrity, unsafe-tool or provider-policy failures.

**Worked trace:** for an illustrative `D=180 s` and defaults, `F=165`, `L=160`, `N=110`. A third normal request starting at 54.126 s has at most 55.874 s. Stop at 110 s, reap by 115 s, allow the final call up to 45 s for a response by 160 s, finish final cleanup by 165 s and leave 15 s to finish. Recompute from the actual clock at every boundary; never wait out unused time. Qualify the finish reserve against VM measurements before rollout.

### FR-3 — Execute and interrupt safely

State machine: `READY → NORMAL_RUNNING → VALIDATING → READY | VERIFYING`; `NORMAL_RUNNING → STOPPING → REAPED → FINAL_RUNNING → VALIDATING → VERIFYING | FAILED`. Any live state can enter cancellation; it still owes cleanup. A timed-out final goes through STOPPING and REAPED to FAILED, never back to READY. A valid normal proposal proceeds directly to verification. Successful checks, not a model response, determine whether a checkpoint exists.

- `scripts/adaptive/provider_runner.py::ProviderRunner.run/_receive`: extract a common cancellable transport for both branches of `scripts/vm_broker.py::ask`. Replace the ordinary blocking `subprocess.run` path for enabled attempts. Bound stdin, stdout and stderr independently. Wait until the earliest lease boundary, parent boundary, cancellation check or existing adaptive threshold. Check time before spawn, after each wakeup, on child exit and before accepting bytes. Never renew a lease on activity.
- Run a child in an owned process group; retain `_reap` semantics. Close input, request termination, escalate within the lease's reap allowance, drain bounded pipes and confirm group exit. If proof is unavailable, fail closed and retain the cleanup blocker. Never signal unrelated processes. For in-process SDKs use cancellation plus confirmed completion or isolate the adapter in a killable child. A promise timeout alone is insufficient.
- At a race, cancellation or invalid authority wins, then hard deadline, then lease timeout. Accept a complete response only if observed before cutoff. A late callback is fenced by attempt and call ID. No provisional text or partially decoded tool invocation may mutate a workspace. For remote calls distinguish local termination from confirmed remote cancellation; unknown remote spend must be conservatively accounted for or block another request.
- `scripts/vm-provider.mjs::propose`: use the existing retry control when supported. Disable implicit SDK retries for governed requests or require each transport retry to obtain a separate charged lease. No retries inside FINAL. Bind adapters outside the VM to the same policy and conformance tests; do not assume `ask` covers every call.

### FR-4 — Final submission, not another exploration cycle

Use `scripts/adaptive/budget_controller.py::BudgetController` for existing step thresholds. Add a one-way `forceFinal` latch at the unit owner. Set it after an eligible normal lease timeout, a checkpoint/handoff request, or the last normal slot. Coalesce queued messages to the strongest applicable instruction. Record delivery only on successful request handoff, never merely when queued. Do not attempt to edit an in-flight prompt. The lease boundary, not a hoped-for response, guarantees intervention.

Build the final request from frozen instructions, accepted context, validated reads, prior completed tool results and the remaining task. Discard interrupted model bytes. Preserve system authority and exact result schema. Disable exploratory reads, new tool/service actions and model corrections in FINAL; retain the normal broker-owned validation and checks. Do not disable mandatory test execution by the verifier. If expected evidence is absent, use the existing blocked result if supported, otherwise stop without a candidate.

| Role family | Only permissible final output |
|---|---|
| Planner / splitter | Existing structured assignments referencing frozen IDs, checks, ownership and dependencies |
| Implementer / repair | Smallest complete executable proposal for the current authorized paths only; RED cannot add GREEN files |
| Reviewer / tester / auditor | Evidence-backed result under the existing verdict contract; missing evidence never implies PASS |
| Research / advice | Supported answer with existing citations or limitations; no invented source or decision |
| Operations | Existing bounded report on observed state only; no resubmission of a command with uncertain effects |

The normal call timeout is not a new graph attempt. Allow exactly one final submission **only** if eligibility, capacity and cleanup permit. A response that asks for another turn ends as `final.invalid_response`. No fallback to a more permissive route.

### FR-5 — Journal and classify the real stop

Use a versioned append-only record in the existing protected attempt evidence. Keep `debit` as the authoritative charge. Associate a unique `(attempt binding, unit ID, ordinal, call index)` with `call_open`, `call_closed`, and the corresponding debit. Persist the debit and open intent before launch, close exactly once after confirmed disposition, and record verification separately. A crash between debit and open is charged and ambiguous, not permission to reissue. `call_closed` is not a proof of implementation. Extend all writers, strict readers and replay validators together; retain legacy readers. No loose exception-string parsing.

Proposed record example (illustrative values, identity supplied by the existing authenticated envelope):

```json
{"version":1,"event":"call_closed","ordinal":1,"call":3,"mode":"normal","elapsedMs":55874,"stop":"call.deadline","cleanup":"confirmed","response":"discarded","verified":0}
```

A confirmed normal timeout followed by a final call is **not** an unpaired provider debit. Teach `scripts/adaptive/chain_verifier.py` to recognize only a properly paired, charged, discarded interruption under the new version. Reject mismatched ordinals, unknown versions, duplicate closures, forged successes, outputs from discarded calls or missing cleanup. Preserve the existing failure for unexplained unfinished calls. Never convert an interrupted attempt into an accepted result.

Use a typed stop reason at origin, separately retaining `primary`, `secondary[]`, `stage`, `disposition` and `cleanup`. Do not replace the first causal failure with the last thrown exception. A recovered normal timeout is history, not the primary cause of a subsequent unrelated failure. A failed final call is the terminal cause with earlier interruption retained as context.

| Condition | Proposed public code / treatment |
|---|---|
| Individual normal or final response limit | `call.deadline` or `final.deadline`, with mode |
| Step clock / outer clock exhausted | `step.deadline` / existing `provider.deadline` where applicable |
| Token or length termination | `step.tokens` / `provider.length`; never relabel by elapsed time alone |
| No authorized smaller step | `adaptive.split_ineligible` as disposition, retaining the original stop |
| Insufficient capacity / required proof absent | `call.insufficient_capacity` / `final.missing_evidence` |
| Unpaired debit after failure | `adaptive.unfinished_call` as secondary if a trusted primary exists |
| Unconfirmed cleanup or invalid evidence | Block continuation regardless of any prior cause; show separate safety blocker |
| Absent or untrusted diagnosis | `validation.unknown`; never infer timeout from zero remaining alone |

Pass structured stop metadata through `scripts/vm_broker.py::adaptive_session`, `scripts/adaptive/adaptive_session.py`, `scripts/vm_evidence.py`, `scripts/vm_diagnostic.py`, `scripts/vm_dispatch.py` and `lib/failure-diagnostic.ts`. Preserve `LocalStop` reason independently of the no-fallback branch. Do not promote private traceback text to a trusted cause. Update public mappings and graph eligibility separately: a new display code grants nothing.

### FR-6 — Progress telemetry

Extend `scripts/vm-provider.mjs`, `scripts/vm_progress.py`, `scripts/progress_accumulator.py`, `lib/vm-progress.ts` and `lib/worker-progress-projection.ts`. Keep the existing lossy activity channel compatible. Use a separate bounded, versioned side channel for structural facts if necessary; never reinterpret an activity dot as token usage. Emit counters at most once per second plus terminal summaries. Drop slow observers; use bounded queues and saturating counters.

- Track launch, first event, last event, last content delta, completion, validation and verification separately. Durations use the owning monotonic clock. Record `eventCount`, `contentDeltaCount`, provider-reported cumulative input/output token totals if available, `usageSource`, `droppedSamples` and `deliveryState`. Do not estimate tokens from bytes. Treat deltas and cumulative totals differently; test resets and out-of-order frames.
- Display `waiting for first observed event`, `receiving events`, `no recent observed activity`, `validating`, `checking`, or `cleanup pending`. Show time of last observation and telemetry availability. Do not equate transport heartbeat, token count or a completed read with verified progress. Never speculate about hidden reasoning.
- No raw messages, arguments, URLs, credentials, tool payloads, chain of thought or provider error objects in these records. Bind to the current attempt, reject stale records, use the existing private retention policy. Public values come from allowlisted codes and bounded numeric fields only. An absent meter stays unknown and cannot authorize spend.

### FR-7 — Clean restart without a checkpoint

A final call, split, verified replay and clean restart are distinct. Never synthesize a fallback for an atomic leaf. Preserve `lib/adaptive/plan-compiler.ts` ownership and `lib/adaptive/replay-grant.ts` replay checks. Proposed `lib/clean-restart.ts` is an eligibility and consent adapter, not a new scheduler.

| State | Action |
|---|---|
| Attempt active, cleanup unresolved, settlement ambiguous or evidence invalid | No restart; identify blocker |
| Verified prefix available | Existing authorized reverify path only; no clean restart shortcut |
| No verified step, eligible typed interruption, safe baseline, budget and native replacement edge | Offer explicit clean restart, initially unapproved |
| No retry edge, exhausted route, cancellation-only state or unsafe operation | Show actual permitted action; never fabricate a successor |
| Declined, expired, changed or previously consumed approval | No dispatch |

Eligibility is the intersection of existing graph retry rules, frozen recovery permissions, current permission, settled terminal state, archived evidence, confirmed cleanup, zero verified checkpoints, remaining resource limits and a proven safe-to-repeat operation. Exclude externally visible operations unless the existing checkpoint contract proves no effect occurred. The observed failed run is **not** retroactively eligible. A distinct new run requires a separate user decision and normal initialization.

Display exact run, operation, failed attempt, root/revision, replacement route and attempt index, scope, prior charges, remaining budget, no-checkpoint warning and expiry. Default to decline. Use a local explicit confirmation, not worker prose, timeout, unattended headless approval or implicit consent. Bind a one-use receipt to those fields, policy/candidate evidence digests and current graph version. Expire at the earlier of the remaining authorization window or five minutes. Revalidate under the existing graph transaction before consuming approval and reserving the replacement. Use the native retry transition, then the native next/dispatch flow; no direct process launch. Reconcile a crash using the persisted reservation identity, never dispatch twice. Stale or uncertain state requires manual inspection.

Start with a clean guest from the authorized base (current accepted base for repair), not a failed workspace. Carry forward debits and remaining limits. Import no failed edits, partial response, arbitrary logs, unverified tests or new permissions. No reset of retries, provider chain, context, time or cost budgets. An exhausted hard deadline is not renewed by consent.

## Technical Design

### Interfaces and ownership

Use small modules, one class per Python file. Keep policy pure, side effects in adapters, and the existing graph as the sole authority. Names below are proposed unless identified above as existing.

| Owner | Interface | Responsibility |
|---|---|---|
| `lib/call-policy.ts` | `resolveCallPolicy(raw, limits)`, `bindCallPolicy(policy, authority)` | Strict schema, defaults, canonical identity, rollout |
| `scripts/call_policy.py` | `parse_policy(value)` | Validate wire representation; shared golden vectors with TypeScript |
| `scripts/call_allocator.py` | `allocate(policy, balance, now_ns, force_final) -> LeaseDecision` | Pure calculation; tagged normal, final or stop result |
| `scripts/call_session.py` | `CallSession.reserve(unit)`, `.close(lease, outcome)`, `.finalize()` | Single owner of call state, retained charges and latch; compose existing `Control`, do not duplicate its ledger |
| `scripts/adaptive/provider_runner.py` | `ProviderRunner.run(..., lease=...)`, `_receive(...)` | Cancellable child lifecycle, stream boundaries and cleanup; no retry decisions |
| `scripts/vm_broker.py` | `_proposal(...)`, `ask(...)` | Build role-specific final request and route response through existing validators |
| `scripts/call_evidence.py` | `record_open(...)`, `record_close(...)`, `classify_stop(...)` | Stable evidence envelope and cause precedence, no raw exceptions |
| `lib/clean-restart.ts` | `evaluateRestart(snapshot)`, `requestConsent(offer)`, `consumeConsent(receipt, transaction)` | Pure eligibility, local consent, atomic binding to existing retry authority |

`role adapter → CallSession → allocator → charged lease → ProviderRunner → existing response validator → existing proof executor`. The evidence writer observes transitions; the display reads sanitized projections only. Use dependency injection for clock, process control and journal; use a strategy per role for final-output requirements. Do not create a second graph or duplicate the current validators. For a route outside Python, implement the same lease protocol at its existing launcher and run identical vectors; do not move credentials across boundaries.

### Integration sequence and invariants

1. Add failing synthetic incident tests before behavior. Inventory existing inference boundaries and exact graph retry owners in US-001. Preserve the current unknown result for old untyped evidence.
2. Ship readers before writers. Seed fixtures for legacy ordinary, adaptive v1 and automatic v2 attempts. If durable schema changes are necessary, use additive migrations with existing rows byte-identical.
3. Implement allocation and cancellation behind a frozen opt-in. Preserve existing `Control.admit`, `BudgetController.observe`, call debits and outer reserves. Keep current call/step caps as upper bounds. Never increment both legacy and new counters for one request.
4. Add final submission, pairing verification and classification together before enabling any new writer. A failed archive, impossible journal or late reply cannot produce a candidate.
5. Add progress projections and explicit restart consent. Verify all branches with offline routes. Enable by default only after the release gates. Rollback disables new policy selection for new runs; keep readers, authority and frozen in-flight behavior intact.

## Regression Matrix

Use an injected clock and scripted providers, not fixed sleeps, for boundary arithmetic. Real subprocess and disposable guest tests supplement the deterministic suite. Each row asserts calls charged, terminal state, proof count, cleanup and absence of unexpected dispatch.

| ID | Scenario | Expected result |
|---|---|---|
| M01 | Synthetic incident, third call hangs | Normal cutoff 110 s, confirmed cleanup then one bounded final opportunity; no fabricated checkpoint |
| M02 | Same timing, continuous events | Same deadline; activity visible but never extends it |
| M03 | Final yields valid RED | Only test file eligible; proof required before GREEN |
| M04 | Final timeout, malformed output, extra tool request | Distinct terminal causes, no further model call |
| M05 | Early valid normal result | No final request or unused-slot charge |
| M06 | One call left / zero calls / too little time | Final-only if feasible / no launch / no launch |
| M07 | Response just before, at and after deadline | Only fully received pre-cutoff response eligible; cancellation wins ties |
| M08 | Blocked pipe, descendant holds stdout, TERM ignored | Bounded escalation and cleanup; no overlapping calls |
| M09 | Authentication failure, rate limit or revoked authorization | Existing policy governs; no forced final or hidden retry |
| M10 | Typed local stop, empty fallback, unfinished debit | Preserve root and disposition; invalid chain blocks acceptance |
| M11 | Untrusted traceback or missing telemetry | Unknown cause or usage; no leaked content or inferred provider state |
| M12 | Crash before spawn, during stream, after close, before proof | Prior charges retained, no double spending or unverified replay |
| M13 | Simultaneous approval, expired, denied or stale approval | At most one lawful replacement; invalid cases dispatch none |
| M14 | Zero checkpoints but no authorized retry | Explain blocker; no restart button or automatic fresh run |
| M15 | Verified prefix or repair on changed accepted base | Existing replay/repair rules remain authoritative |
| M16 | All role families, transports and enabled providers | No uncovered inference path, unchanged role schema and gates |
| M17 | Missing token meter, event flood, slow observer | Unknown usage where unavailable, bounded memory, unaffected deadline |
| M18 | Legacy attempts, disabled rollout, mixed versions | No reinterpretation of frozen policy, evidence or historical decisions |

## Non-Goals

No extension of the legal-assistant test deadline, automatic model substitution, live provider trial, extraction of private reasoning, new general-purpose retry authority, auto-approval, relaxation of VM isolation, acceptance of partial drafts, or claims that a time limit guarantees a useful answer. No retroactive change to the failed run.

## Design Considerations

Use existing status, worker view and notification surfaces. Example: `Implement · RED · call 3 stopped at normal cutoff · cleanup confirmed · final submission pending · 0 verified`. Show only permitted actions. A stopped provider is not necessarily a failed operation, and a pending final call is not a delivered result. The restart confirmation must explain that unverified work is discarded and prior spending remains charged.

## Success Metrics

- Every registered inference path passes the shared conformance suite. No ordinary or adaptive test can bypass the lease or survive cleanup unnoticed.
- In deterministic fixtures, no call starts beyond its authorization, no accepted response crosses its cutoff, and each eligible interrupted unit receives exactly one final opportunity. No ineligible unit receives one.
- Zero duplicate replacements, unapproved restarts, invalid accepted proofs or canary leaks across the matrix. Every typed incident retains its primary cause across settlement and display.
- Report timing distributions, interrupt-to-reap latency, final-call eligibility, valid final responses, verified checkpoints and unknown classifications separately by role and provider. Use observed counts and denominators; report missing data explicitly. Offline qualification is not evidence of live model performance.

## Open Questions

No product decision blocks the offline prototype. Before rollout, measure whether the proposed finish and reap reserves suffice on supported hosts, document any SDK lacking trustworthy final usage or cancellation evidence, and keep unsupported routes disabled until their adapters meet the contract. Any change to hard limits or authorization needs separate approval.

## Quality Gates

Run from the Wave repository root with `AGENTS.md` prerequisites and disposable test directories. Include the new suites in normal discovery and the VM gate. Verify the package rehearsal uses installed files. Record failures, skips and missing prerequisites explicitly. No live credentials are required for synthetic coverage.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```

## Slice 1 verification record (2026-12-30)

Uncommitted working tree based on `a2a19af13d877963afe375083cd0a4a520b98e94`, with the pre-existing 3-hour `stepWallMs` working-tree budget preserved and recorded in reconciliation item 1. No live provider call, no credential refresh, no commit, push or migration was performed for this increment.

Completed offline gates (logs in `agent-output/call-deadlines/`):

- Focused Python conformance suite `python3 -I -B test/support/vm/test_call_deadlines.py -v`: 22/22 passed (`py-test7.log`, covering allocator boundaries, reserve-before-debit M26, cleanup/unconfirmed blocking M22, single FINAL suppression, FINAL read/tool rejection M23, syntax/source protection M21/M25, 126 s healthy normal call M20, journal pairing mutations M24, crash-before-FINAL M27, 3-hour and legacy route ceilings M19).
- Focused TS suite `node --experimental-strip-types --test test/call-policy.test.ts` and related adaptive/plan suites: 37/37 passed in `ts-test2.log`/`ts-test4.log` (cross-language canonical digest vectors with `scripts/call_policy.py`, M28 byte-identical unmarked freeze/envelope digests, envelope `callPolicy` propagation, all six codes classified permanent and non-deadline, `failureReasons` primary/secondary text and wrong-attempt rejection).
- Full isolated suite `extensions/pi-agent-wave/scripts/test-isolated.sh` (rerun after README/AGENTS updates): 1822 tests, 1817 passed, 0 failed, 5 opt-in/host-condition skips, exit 0, scratch removed `(pass)` (`isolated-final.log`, `post-docs-gate.txt`).
- `npm run typecheck` clean, `git diff --check` clean, Bun package checks (all 8 prescribed files from `extensions/pi-agent-wave/`, run after these doc updates) 54/54 passed (`bun-final.log`), `npm pack --dry-run --json --ignore-scripts` succeeded with 244 entries including the 4 new shipped modules (`pack-final.json`), `npm publish --dry-run --json --ignore-scripts` succeeded (`final-gates.txt`), and Node installation rehearsal passed 2/2 (`install-rehearsal.log`, `install-rehearsal-exit.txt`).
- Real-VM offline checks: `scripts/test-vm.sh` stages passed `npm run typecheck`, 531/531 focused isolated tests and 17 Python suite groups (`vm-gate.log`). Full `test_dispatch.py` (104 test methods, verified by AST inventory and exact ID dispatch: 104 dispatched, 104 unique, disjoint across 4 parallel shards) passed **104/104** on real VMs with 0 failures/errors: batches of 26 ran in 525.8 s (`OK`), 476.3 s (`OK`), 599.0 s (`OK (skipped=1)`, skip is `Dispatch.test_online_service_and_binary` — `'requires explicit network opt-in'`) and 336.2 s (`OK`), all exit code 0 (`dispatch-parallel-summary.json`, `dispatch-par-0.log` … `dispatch-par-3.log`). Sharding by method avoids the 1500 s outer timeout that interrupted two earlier sequential runs (`dispatch_full.log`), which had no failing cases before cutoff. The final `test-vm.sh` step `test_bootcache.py` also passed 6/6 in 182 s (`bootcache.log`), and `test_adaptive_bridge.py` passed 15/15 (`adaptive-bridge-vm.log`). Because method-sharded execution is not a single unbroken `test-vm.sh` invocation, this certifies offline `test_dispatch.py` coverage on this host, not a clean end-to-end `test-vm.sh` exit 0.

Incomplete / deferred items (deliberately left unchecked above):
- Non-Slice-1 criteria remain unticked and belong to later approved slices: full cross-transport entry-point matrix (US-001 line 60), non-adaptive ordinary runner paths (US-003 line 78, partial adaptive native/non-native coverage exists), non-`implement` output families (US-004 line 88, planning/coding on adaptive `implement` only), full budget/stage/eligible-action rendering across every status/notification/worker view (US-005 line 96, primary/secondary and paired history verified), US-006 progress side channel, US-007 clean-restart approval, and US-008 default-on rollout/qualification.
- Historical incident attribution remains inconclusive. Any further live provider pilot requires separate explicit consent for exact revision, routes, spend limits and trial count.

## Slice 1 live qualification pilot (2026-12-30, explicitly authorized)

Consent provenance: user message `m03405` (`proceed and you have my consent for using paid live calls to models`) and explicit questionnaire confirmation `confirm-3` on `m03481` for the fixed 3-run matrix on `alibaba/deepseek-v4.1-flash-1214` (no model chain fallback). Execution used real Linux VMs from `~/.cache/pi-agent-wave`, temporary Git repositories, isolated temporary `DELEGATE_GRAPH_DB` graph homes, real `GraphStore` SQLite and real `delegate_graph` operations. Full evidence with per-ledger records, authorization details and complete spend accounting: `agent-output/call-deadlines/live/evidence.md` and `agent-output/call-deadlines/live/*/summary.json`.

Primary matrix outcomes (driver `--preflight-only` passed exit 0 with 0 dispatches on all three configurations before live launch):

1. **Baseline normal completion** (`normalMaxMs: 180000, finalMaxMs: 120000, minUsefulMs: 15000, reapMaxMs: 5000, finishReserveMs: 60000, maxFinalCalls: 1`, digest `e63607cb6217ca1977fc19572f6d2ce98b32ef825467580615283a8e374c4f7c`): both adaptive `implement` slices recorded `call_closed` `(mode: normal, stop: completed, cleanup: confirmed, response: returned)` at 2510/2573 ms and 2153/2290 ms (0 `call.deadline`), both steps reached `check` + `verified`, and both integrations reached `applied`. Graph did **not** reach `terminal`: the non-adaptive `review` model answers repeatedly failed `wave-review/1` JSON parsing (`Invalid JSON`; mixed object keys inside positional arrays), were rejected without verdict (`decision: 'rejected'`, no verdict, zero gate credit), recovered via 5 successful `op=resolve decision=retry` calls, and the driver stopped at its bounded recovery limit with run `awaiting_user`. `modelAttempt` was `0` on every recorded outcome (no model advances). Two earlier Run 1 driver iterations (`run1-prior-archive/`, `run1-partial-1/`) likewise recorded all 4 baseline normal `completed` pairs and `applied` integrations.
2. **Deadline → FINAL** (`normalMaxMs: 1200, finalMaxMs: 180000`, digest `67cee69ec8425f78c25c5a4e641a798bab52ad79589ed2c7897fdf9f299890cc`): both retained ledgers show `call_closed` `(normal, call.deadline, 1205 ms / 1206 ms, cleanup: confirmed, response: discarded)` followed by paired FINAL `call_open` and `call_closed` `(final, completed, 66827 ms / 67560 ms, cleanup: confirmed, response: returned)`. Slice `st2` reached `check` + `verified` and its candidate integrated `applied` (`state: applied`). Sibling `st1`'s FINAL proposal returned a valid tool-call envelope whose code failed its proof check (`adaptive_assertion_failed` — model code error, chain paired and journaled cleanly, `check` journaled without `verified`); it failed the attempt (`VM settlement refused: validation.unknown`, broker redaction label for non-whitelisted error strings — pre-existing label behavior) and spent 1 ordinary driver `op=retry` (not a `callPolicy` code), with 0 model advances, run ending `awaiting_user`.
3. **Permanent final failure** (`normalMaxMs: 1200, finalMaxMs: 1200`, digest `64751d620c940c9964dc1ceb72b8504ee97c64cb099d4162caa447c31a8deb21`): ledger shows `(normal, call.deadline, 1205 ms, cleanup: confirmed, response: discarded)` → `(final, final.deadline, 1201 ms, cleanup: confirmed, response: discarded)`. Attempt settled `processState: 'failed'` with exact error `VM execution failed: final.deadline` (`adaptive_provider_cause` / ChainVerifier verified the multi-cycle hash-chained journal). `classifyFailure` classified it `permanent` (and all six `callPolicy` codes checked `permanent`). **0 `op=retry` calls**, failed `implement` operation left `status: 'failed'` with `modelAttempt: 0`, **0 model advances**, no replacement dispatched (`afterTerminalFailureNext`). Driver then ran cleanup `cancel` for scratch disposal.

Aggregate spend and invariant accounting across all 9 recorded non-preflight live driver runs (all summary/evidence directories retained in `agent-output/call-deadlines/live/`): 30 `op=dispatch` calls, 3 `op=retry` calls, 8 `applied` integrations, `modelAttempt` = `0` on every recorded outcome (single frozen route, zero model advances), and 21 `call_closed` records across 11 retained `adaptive-*` ledgers (15 normal `completed`, 2 final `completed`, 3 normal `call.deadline`, 1 final `final.deadline`) with **21/21 carrying `policy` equal to their run's frozen `callPolicyDigest`** and `cleanup: 'confirmed'`. These pilot runs verify Slice 1 behavior on the observed route; historical incident attribution remains inconclusive.
