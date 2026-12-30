# PRD: Per-Call Deadlines and Final-Turn Recovery for Adaptive Implementation

**Status:** Slice 1 landed on `main` in commit `100aca1` (2026-12-30). This document is now the completed specification and verification record of that opt-in feature. **Nothing in this document is an open task or backlog item.** Do not plan follow-up work from this file unless explicitly asked.

**Authority:** `product.md` and `specification.md` (§ Per-call deadlines (Slice 1)) remain the technical plan of record. This file records the same contract plus test and live-pilot evidence.

**Scope boundary (read first):** this feature applies only to governed adaptive `implement` steps (steps running with `control.budget`) in runs that explicitly freeze `adaptiveBuild.callPolicy`. It is opt-in forever: runs that omit `callPolicy` produce the exact prior frozen policy, `policy.digest`, adaptive envelope and runtime behavior.

## What was removed from earlier drafts, and why

Earlier drafts of this file bundled speculative follow-up items, several of which were obsolete, superseded or contradictory. They have been removed from this PRD so an implementing agent cannot mistake them for approved work:

- **Non-VM / host AgentFS / ACP worker deadline matrices (old US-001 non-VM rows, US-003 “all transports”, old M16):** removed because they conflict with VM-only cutover (`AGENTS.md` → Product invariants: new workers require pinned VM images; host recipes, AgentFS launch and fallback are retired). Non-adaptive in-VM broker loops (`vm_broker.py` with `control is None`), `marked_correction_claim` and host advisory turns (`parked_advice`) already execute under outer deadlines and `ProviderRunner` cancellation and are deliberately unchanged by this feature.
- **Separate progress side channel, 1-second telemetry emitter, new side-channel counters (`contentDeltaCount`, `usageSource`, `droppedSamples`) and fixed six literal progress labels (old FR-6 / US-006 and associated progress-matrix rows):** removed because they conflict with and are superseded by the committed progress reliability contracts (`AGENTS.md` → worker lifecycle and VM progress sections, `tasks/prd-vm-progress-reliability.md`, `tasks/prd-vm-progress-reliability-remediation.md`, `tasks/handoff-vm-progress-visibility.md`). Those documents own `lib/worker-progress-projection.ts`, `lib/vm-work.ts`, `lib/vm-progress.ts`, `lib/progress-anomaly.ts` and `scripts/progress_accumulator.py`. Call deadlines emit only existing bounded progress events and allowlisted `vmDiagnostic` fields. **Do not build a second progress side channel or progress timer for call deadlines.**
- **Clean-restart consent and `lib/clean-restart.ts` (old FR-7 / US-007 and old M13):** removed from this PRD. `lib/clean-restart.ts` does not exist. The six stop codes below are **permanent** failures that never grant `op=retry`, automatic replacement (`scheduleReplacements`) or model-chain advancement. Any future clean-restart proposal must be a separate work order with its own operator-consent model and must explicitly reconcile with permanent failure classification and the native `store.retryRuntimeAttempt` / `scheduleReplacements` transitions.
- **Default-on `callPolicy` rollout:** removed as a future slice of this file. `callPolicy` stays opt-in; changing that default would require a new product decision, not this PRD.
- **Historical incident-attribution proof as an acceptance gate:** removed as a gate. The cause of earlier operator-observed stalls remains inconclusive; live qualification below verifies current pinned-`callPolicy` behavior only.

## Goal

A long model call on a governed adaptive `implement` step previously held the whole step budget with no bounded per-request cutoff and no bounded last-chance submission. With `callPolicy` frozen, each model request gets its own monotonic lease inside the step and outer budgets. A normal call that hits its lease cutoff with confirmed child cleanup gets at most one narrowed FINAL submission. Typed terminal stops settle with permanent diagnosis codes instead of legacy `validation.unknown` or `VM proposal deadline exceeded` where a paired `callPolicy` terminal record exists.

Defaults were chosen after live observations of healthy coding responses around 99s and 126s, which ruled out the earlier 90s/45s trial defaults: normal lease up to **10 minutes** (`600000` ms) and FINAL lease up to **3 minutes** (`180000` ms). The separate change making the default governed adaptive step budget **3 hours per step** (documented in `README.md`) is independent of `callPolicy`; leases never extend or mutate step or attempt budgets.

## Non-goals

- Changing runs without frozen `callPolicy` (their frozen policies, envelopes, digests and ledger loop stay byte-identical / behavior-identical).
- Changing ordinary non-adaptive VM workers, non-adaptive roles (`review`, `test`, `audit`, research/operations workers), `marked_correction_claim` or `parked_advice` host turns.
- Extending step, outer attempt, provider-call-count or token budgets, or relaxing protected files, rename rules, ownership, source preflight or implementation-spec validators.
- Any clean-restart flow, progress side channel, progress alert delivery or default-on enablement.
- Any paid live provider run without fresh explicit operator consent (the 2026-12-30 three-run pilot below was one-time authorization).

## Functional requirements (as implemented on `main`)

### FR-1. Policy schema, canonical digest and freeze plumbing

`CallPolicyV1` is the exact 7-key object below. **Both TypeScript (`normalizeCallPolicy` in `extensions/pi-agent-wave/lib/call-policy.ts`) and Python (`validate_call_policy` in `extensions/pi-agent-wave/scripts/call_policy.py`) require all seven keys with no unknown keys — neither function fills defaults for partial objects.** Callers use the exported `DEFAULT_CALL_POLICY` constant to supply defaults.

| Key | Default | Constraint |
| --- | --- | --- |
| `version` | `1` | exact integer `1` |
| `normalMaxMs` | `600000` | positive integer ≤ `Number.MAX_SAFE_INTEGER` |
| `finalMaxMs` | `180000` | positive integer ≤ `Number.MAX_SAFE_INTEGER` |
| `minUsefulMs` | `15000` | positive integer ≤ `min(normalMaxMs, finalMaxMs)` |
| `reapMaxMs` | `5000` | positive integer ≤ `Number.MAX_SAFE_INTEGER` |
| `finishReserveMs` | `60000` | positive integer ≤ `Number.MAX_SAFE_INTEGER` |
| `maxFinalCalls` | `1` | exact integer `1` |

All seven keys must also satisfy `(normalMaxMs + finalMaxMs + reapMaxMs + finishReserveMs) * 1_000_000 <= Number.MAX_SAFE_INTEGER` (IEEE-754 safe-integer nanosecond bound, tighter than `int64`). Python `validate_call_policy` raises `ValueError('call_policy_invalid')`; TS `normalizeCallPolicy` throws `Error('[call_policy] invalid callPolicy')`. TS TypeBox `callPolicySchema` (`lib/adaptive/automatic-mode.ts`, also exported on `index.ts` as optional `adaptiveBuild.callPolicy` with `additionalProperties: false`) matches the same constraints.

`callPolicyDigest` is the lowercase hex SHA-256 of canonical JSON of the validated policy with keys sorted alphabetically (`JSON.stringify` over TS `normalizeCallPolicy` output whose fields are constructed in alphabetical order, and Python `json.dumps(..., sort_keys=True, separators=(',', ':'), ensure_ascii=False)`).

- Default policy digest: `f038308c376e806d541661e7155ece470b77960b10b8c4e6a3962f54585ae7a8`
- Custom vector `{finalMaxMs:20000, finishReserveMs:20000, maxFinalCalls:1, minUsefulMs:5000, normalMaxMs:30000, reapMaxMs:1000, version:1}` digest: `92e93bade919e7b2f9c631b65a2f08dbda445d1f7eb390a52648598dab73e1fd`

Plumbing (verified paths):
- `lib/adaptive/build-policy-resolver.ts` `freezeAdaptiveBuild` accepts optional `callPolicy` for explicit v1 (`version: 1`) and v2 automatic inputs, normalizes it and adds `callPolicy` and `callPolicyDigest` to the frozen `policy` (and therefore to `policy.digest`) **only when set**.
- `lib/adaptive/automatic-init.ts` passes `adaptiveBuild.callPolicy` through `freezeAdaptiveBuild` for both `mode.version === 1` and v2 `effectiveMode === 'auto'`; automatic mode without `callPolicy` merges no `callPolicy` key.
- `lib/adaptive/step-plan-validator.ts` `implementationEnvelope` copies `callPolicy` and `callPolicyDigest` onto the adaptive envelope only when `policy.callPolicy` is present.
- `scripts/vm_dispatch.py` and `scripts/adaptive/control.py` (`Control.__init__`) validate `envelope['callPolicy']` and require `callPolicyDigest` to match, failing with `call_policy_invalid` before execution. Prompts, worker briefs, providers and per-dispatch switches cannot set or override `callPolicy`.

### FR-2. Pure lease allocator (`scripts/call_allocator.py`)

`allocate(policy, balance, now_ns, force_final)` validates inputs and returns a plain dict `{action, mode, duration_ns, deadline_ns, reason}` using integer monotonic nanoseconds (`MS = 1_000_000`):
- `action` is `'normal'`, `'final'` or `'stop'`; `mode` is `'normal'`, `'final'` or `None`; `deadline_ns = now_ns + duration_ns`; `reason` is `None` on launch or one of `'cancelled'`, `'step.deadline'`, `'call.insufficient_capacity'` on stop. Durations are never negative.

`balance` uses snake_case keys (the broker passes `control.budget.window()` plus `cancelled` and `calls_left`, `vm_broker.py:669–673`):
- required: `step_end_ns`, `outer_end_ns`, `reserve_ns` (non-negative ints `< 2**63`);
- optional: `cancelled` (bool, default `False`), `calls_left` (`None` or non-negative int).

Window bounds (outer `reserve_ns` is subtracted once here; `finishReserveMs` is the in-step finishing reserve, never an extra outer reserve):

```text
d = min(step_end_ns, outer_end_ns - reserve_ns)              # effective step cutoff
f = d - finishReserveMs * MS                                 # final finishing-reserve start
l = f - reapMaxMs * MS                                       # final lease start limit
n = l - finalMaxMs * MS - reapMaxMs * MS                     # normal lease start limit
min_useful = minUsefulMs * MS
```

Decision order:
1. `cancelled` is `True` → `stop` / reason `cancelled`.
2. `now_ns >= d` → `stop` / reason `step.deadline`.
3. `calls_left is not None and calls_left < 1` → `stop` / reason `call.insufficient_capacity` (decided before debit, spawns nothing).
4. Let `normal_end = min(now_ns + normalMaxMs * MS, n)`. If `not force_final` and `(calls_left is None or calls_left >= 2)` and `normal_end - now_ns >= min_useful`, return `normal` with duration `normal_end - now_ns`.
5. Let `final_end = min(now_ns + finalMaxMs * MS, l)`. If `(calls_left is None or calls_left >= 1)` and `final_end - now_ns >= min_useful`, return `final` with duration `final_end - now_ns`.
6. Otherwise `stop` with reason `step.deadline` if `d - now_ns < min_useful` else `call.insufficient_capacity`.

`CallSession.plan` (`scripts/call_session.py`) also refuses `action='stop', reason='call.insufficient_capacity'` once `final_launched` is true (never a second FINAL) and raises `ValueError('adaptive_call_sequence')` if a call is already open. In the broker, `extra_force_final` is true when `control.budget.pending()` is `'checkpoint_requested'` or `'handoff_requested'`, and `session.force_final` latches on a normal `call.deadline` close. Broker mapping of pre-open stop reasons: `cancelled` → `ValueError('adaptive_cancelled')`, `step.deadline` → `AdaptiveStop('step_time')`, `call.insufficient_capacity` → `CallStop('call.insufficient_capacity', secondary=session.secondary(), verified=len(control.completed))` (raised before `call_open`, so no new call record is opened and nothing is debited).

**Worked trace (verified by executing `allocate` with `DEFAULT_CALL_POLICY`):** with `D = 12 min = 720 s` remaining to `d` (outer reserve already subtracted), `f = 11m00s (660 s)`, `l = 10m55s (655 s)`, `n = 7m50s (470 s)` measured from `now = 0` at step start:

| Elapsed at decision (`now`) | `calls_left` | Result |
| --- | --- | --- |
| `0s` (`0m00s`) | 4 | `normal`, duration `470000` ms (`470 s`, bounded by `n`) |
| `120s` (`2m00s`) | 3 | `normal`, duration `350000` ms (`350 s`, still bounded by `n`) |
| `465s` (`7m45s`) | 2 | `final`, duration `180000` ms (only 5 s left to `n` < `minUsefulMs` 15 s, so normal is skipped) |
| `480s` (`8m00s`) | 1 | `final`, duration `175000` ms (`l - now = 655s - 480s`, also `calls_left = 1` forbids normal) |
| `695s` (`11m35s`) | 1 | `stop` / `call.insufficient_capacity` (25 s left to `d` ≥ 15 s, but no `minUsefulMs` window before `l`) |
| `710s` (`11m50s`) | 1 | `stop` / `step.deadline` (10 s left to `d` < `minUsefulMs`) |
| `0s` (`0m00s`) | 0 | `stop` / `call.insufficient_capacity` |

### FR-3. Child lease, reaping and FINAL narrowing (`provider_runner.py`, `vm_broker.py`)

- Every launched call is charged exactly once with `Control.debit('calls')` before spawn. The broker computes `call_deadline = min(deadline, lease['deadline_ns'] / 1e9)` and calls `ask(..., call_deadline, policy, ..., lease=lease)`. Implicit provider SDK retries are disabled (`policy['noRetries'] = True` for the native `vm-provider.mjs` policy under a lease), so one request holds one charged lease.
- `ProviderRunner.run(..., lease={'deadline_ns', 'reap_max_ns'})` uses the same child process group, bounded pipes, selector loop and `_reap` process-group kill for native and non-native governed calls; stream activity never extends a lease.
- On lease timeout, `ProviderRunner` reaps with `_reap(child, reap_s)` (where `reap_s = reap_max_ns / 1e9`). Only confirmed cleanup raises `CallLeaseExpired`; if reaping/cleanup is unconfirmed it raises `CallStop('call.cleanup_unconfirmed')`, which closes with `cleanup='unconfirmed'`.
- In the broker (`vm_broker.py` lines 705–751):
  - `CallLeaseExpired` on a normal call closes `session.close(step_id, 'call.deadline', 'discarded')` (cleanup `'confirmed'`), latches `force_final`/`had_timeout`, and loops so `session.plan` selects FINAL on the next iteration. `CallLeaseExpired` on a FINAL call closes `'final.deadline'`/`'discarded'` and raises `CallStop('final.deadline', secondary=session.secondary(), verified=len(control.completed))`.
  - `CallStop` closes with `stop=error.code` (`cleanup='unconfirmed'` only for `call.cleanup_unconfirmed`, otherwise `'confirmed'`) and `response='discarded'`, then re-raises.
  - Transport/provider `ProviderFailure` (including legacy `'VM proposal deadline exceeded'`) is re-raised **without** `session.close`, leaving the trailing call unclosed like legacy behavior. Collection then raises `UnfinishedProviderCall` on an unchanged journal — never a `callPolicy` stop code.
  - A `Rejection` (protocol/schema rejection from the model) closes `'final.invalid_response'` on FINAL (raising `CallStop('final.invalid_response', ...)`) or `'rejected'` on normal (re-raised).
  - FINAL runs with `final_policy(policy)` and `FINAL_HINT` in place of the ordinary `hint`. `final_policy` sets `reads=0, check=False, services=[], skills=False, noRetries=True` and removes `workspace`, `readInput`, `readOutput`. FINAL disables exploratory tool loops and syntax-correction hints.
  - FINAL acceptance requires `content` to be a dict with exact keys `{'answer', 'program'}`, both strings, non-blank `answer`, `bool(program) != spec['readOnly']`, and (when `program` is non-empty and source preflight is enabled) `preflight.validate('program', content['program'], min(deadline, lease['deadline_ns'] / 1e9))` returning `None` (any preflight refusal/`Rejection` fails FINAL). It then closes `('completed', cleanup='confirmed', response='returned')`. A failed FINAL validation never launches another call.

### FR-4. Journal pairing and verifier (`call_session.py`, `adaptive/chain_verifier.py`)

Records are appended through `control.reserve(...)` alongside the existing journal records. Every record carries the frozen 64-hex `callPolicyDigest` in `policy`:

- `call_open` exact keys: `{kind: 'call_open', version: 1, ordinal, call, mode, step, policy}` where `ordinal` is the step ordinal, `step` is `step['id']`, `mode` is `'normal'` or `'final'`, and `call` is a 1-based sequence number per step (`1..N`).
- `call_closed` exact keys: `{kind: 'call_closed', version: 1, ordinal, call, mode, step, policy, elapsedMs, stop, cleanup, response}` with `elapsedMs` a non-negative integer and `ordinal`/`call`/`mode`/`step`/`policy` identical to the matching `call_open`.

Allowed `(stop, cleanup, response)` close combinations in `ChainVerifier._consume_calls`:

| `mode` | `stop` | `cleanup` | `response` | Effect in verifier |
| --- | --- | --- | --- | --- |
| normal or final | `completed` | `confirmed` | `returned` | ordinary paired completion |
| `normal` | `call.deadline` | `confirmed` | `discarded` | sets `force_final = True` and `discarded_unrecovered = True` until a valid completion or terminal close |
| `normal` | `rejected` | `confirmed` | `discarded` | paired rejection close |
| normal or final | `aborted` | `confirmed` | `discarded` | verifier-allowlisted non-terminal close (sets `aborted`, forbids further records); **not emitted by the Slice 1 broker today** |
| `final` | `final.deadline` | `confirmed` | `discarded` | terminal stop close (`secondary` includes `'call.deadline'` if `force_final` is set) |
| `final` | `final.invalid_response` | `confirmed` | `discarded` | terminal stop close (`secondary` includes `'call.deadline'` if `force_final` is set) |
| `final` | `final.missing_evidence` | `confirmed` | `discarded` | verifier-allowlisted terminal close; **reserved in `STOP_CODES` and allowlists, but not emitted separately by the Slice 1 broker today** (FINAL evidence/validation failures close as `final.invalid_response`) |
| normal or final | `call.cleanup_unconfirmed` | `unconfirmed` | `discarded` | terminal stop close (note `cleanup='unconfirmed'`) |

Verifier rules and outcomes on an unchanged ledger (`{p.name for p in self.root.iterdir()} == expected` and `store.load()[0] == head`):
- Per-step state persists across paginated `collect()` calls (`self._call_state` keyed by `ordinal`).
- A trailing `debit('calls', ...)` without `call_open`, or a trailing `call_open` without `call_closed`, raises `UnfinishedProviderCall` (legacy transient handling, which checks `vm_failure_matches_attempt` separately).
- A paired terminal close at unchanged end raises `AdaptiveCallStopped(code, secondary=..., verified=len(answers))`.
- A paired normal `call.deadline` close with no subsequent FINAL at unchanged end raises `AdaptiveCallStopped('call.deadline', verified=len(answers))` — a confirmed timeout that ran out of step capacity before FINAL, still permanent and never treated as an unpaired transport failure.
- Any record after a terminal close or after an `aborted` close, any `mode='normal'` `call_open` after `force_final`, any second FINAL `call_open`, any further non-`calls` debit while `discarded_unrecovered`, wrong `call` sequence, wrong/missing fields, wrong `mode`/`stop`/`cleanup`/`response` tuple, negative or non-integer `elapsedMs`, or wrong `policy` digest raises `ValueError('adaptive_call_pairing')` (misplaced debits before an open call raise `ValueError('adaptive_debit_mismatch')` and budget overflows raise `ValueError('adaptive_budget_exceeded')`).
- Runs without `callPolicy` keep the exact legacy `debit`/`call_open` loop (`UnfinishedProviderCall` on trailing debit/`call_open`, legacy `ProviderFailure` classification and legacy `'VM proposal deadline exceeded'` handling).

### FR-5. Diagnosis, permanence and progress non-interference

The six public stop codes (`STOP_CODES` in `scripts/call_policy.py`) are closed and exact:

| Primary code (`VM execution failed: <code>`) | `STOP_MESSAGES` text | Trigger in broker | Typical `secondary` |
| --- | --- | --- | --- |
| `call.deadline` | `call deadline exceeded` | paired unrecovered normal `call.deadline` (e.g. step capacity ran out after timeout before FINAL launched) | `[]` |
| `final.deadline` | `final call deadline exceeded` | FINAL lease cutoff (`CallLeaseExpired` on FINAL) | `['call.deadline']` when an earlier normal call timed out |
| `call.insufficient_capacity` | `call insufficient capacity` | pre-launch capacity stop (not enough window for FINAL / `calls_left` exhausted / FINAL already launched); no new call opened | `['call.deadline']` when an earlier normal call timed out |
| `final.invalid_response` | `final invalid response` | FINAL `Rejection` or FINAL shape/source-preflight validation failure | `['call.deadline']` when an earlier normal call timed out |
| `final.missing_evidence` | `final missing evidence` | allowlisted reserved code (see FR-4 note; broker currently emits `final.invalid_response` for FINAL validation failures) | `['call.deadline']` when present on a FINAL close after normal timeout |
| `call.cleanup_unconfirmed` | `call cleanup unconfirmed` | child process-group cleanup not confirmed on lease cutoff | `['call.deadline']` only if propagated with `session.secondary()` on a prior timeout path; broker `session.close` records `cleanup='unconfirmed'` without mutating `secondary()` for non-FINAL unless present in `error.secondary` |

Mapping and gates:
- `scripts/vm_diagnostic.py` maps both directions (`_BROKER_CODES` and `_SETTLEMENT_CODES` map message → code using `CODE_BY_STOP_MESSAGE`) so `broker_code`, `settlement_code` and `TERMINAL_FAILURE` recognize `'VM execution failed: <code>'` for all six codes.
- `scripts/delegate_core.py` `adaptive_provider_cause` requires the frozen `callPolicy` envelope and attempt-matched `vm_provider_failure` stream match (or matching `AdaptiveCallStopped`/`CallStop` message) and emits `VM execution failed: <code>`. The failure bundle `failure-<operation>.json` includes `vmDiagnostic = {version: 1, guest, secondary}` when `secondary` is non-empty, and `lib/failure-diagnostic.ts` renders the primary code and the exact secondary suffix `; secondary: earlier normal call deadline exceeded; output discarded`. Display labels never change retry or graph gates.
- `lib/retry.ts` `classifyFailure('VM execution failed: <code>')` returns `{kind: 'permanent', reason: 'unclassified'}` for all six codes; `isProposalDeadline` matches only the exact legacy string `'VM proposal deadline exceeded'`. Therefore none of the six codes triggers transient `op=retry`, `scheduleReplacements` automatic replacement or frozen-chain model advancement.
- Progress non-interference: `callPolicy` changes none of the progress side-channel, telemetry availability (`available`/`unavailable`/`unsupported`), anomaly-alert (`PI_WAVE_PROGRESS_ALERTS`) or `worker-progress-projection.ts` contracts in `AGENTS.md`. It only adds allowlisted `vmDiagnostic` fields on failure and uses existing bounded progress milestones.

## Acceptance criteria (landed Slice 1 — all satisfied)

- [x] **AC1 Policy validation, defaults and digest parity:** `lib/call-policy.ts` and `scripts/call_policy.py` enforce the exact 7-key schema and safe-integer sum bound; TS TypeBox `callPolicySchema` parity, canonical digest vectors `f038308c…` and `92e93bad…` and `[call_policy] invalid callPolicy` / `call_policy_invalid` failures are covered in `extensions/pi-agent-wave/test/call-policy.test.ts`.
- [x] **AC2 Opt-in freeze and omitted byte-identity:** with `callPolicy` omitted, frozen `policy`, `policy.digest` and adaptive `implementationEnvelope` are byte-identical to legacy; with `callPolicy` set, both `callPolicy` and `callPolicyDigest` bind into `policy.digest` and the envelope and are revalidated by `vm_dispatch.py` and `Control`. Covered by `test/call-policy.test.ts` (`M28` and digest cases) and `test/support/vm/test_call_deadlines.py`.
- [x] **AC3 Lease allocation and reserve discipline:** `allocate` produces exact integer durations bounded by `n`/`l`, checks `cancelled` first and `calls_left` before debit, never emits negative durations and never launches a normal call after `force_final` or a second FINAL (`test_call_deadlines.py` allocator cases).
- [x] **AC4 Normal timeout → one FINAL, narrowed policy and unchanged preflight:** a confirmed normal `call.deadline` closes `discarded`, disables further normal calls, narrows FINAL via `final_policy`, and passes FINAL output through unchanged source preflight / protected / rename / spec checks without extra syntax-correction calls (`test_call_deadlines.py` broker integration cases and `test/support/vm/test_adaptive_bridge.py` 15/15).
- [x] **AC5 Paired journal verification and legacy fallback:** exact-key `call_open`/`call_closed` pairing, sequence `call` numbers, cross-`collect()` pagination, terminal/unrecovered-normal `AdaptiveCallStopped` vs unpaired trailing debit/`call_open` `UnfinishedProviderCall`, rejection of duplicate closes, wrong digests, post-terminal records and post-timeout normal calls (`test_call_deadlines.py` and `ChainVerifier` suites).
- [x] **AC6 Six permanent stop codes with diagnostic parity:** `vm_diagnostic.py`, `vm_broker.py`, `chain_verifier.py`, `delegate_core.py`, `lib/failure-diagnostic.ts` and `retry.ts` agree on the six codes; all six classify `{kind: 'permanent', reason: 'unclassified'}` with no automatic retry, replacement or model advance (`test/call-policy.test.ts` retry classification cases, `test_call_deadlines.py` broker-to-collect cases).
- [x] **AC7 Offline completion gates on the exact landed tree:** full isolated suite via `scripts/test-isolated.sh` 1822 tests, 115 suites, 1817 pass, 0 fail, 5 named opt-in skips (`agent-output/call-deadlines/isolated-final.log`); `npm run typecheck` clean; `git diff --check` clean; Bun 8-file package checks 54/54 (`bun-final.log`); `npm pack --dry-run` 244 entries including `lib/call-policy.ts`, `scripts/call_policy.py`, `scripts/call_allocator.py`, `scripts/call_session.py` (`pack-final.json`); `npm publish --dry-run` OK (`final-gates.txt`); installation rehearsal exit 0 (`install-rehearsal-exit.txt`); real-VM offline `scripts/test-vm.sh` 531/531 (`vm-gate.log`) plus method-sharded `test_dispatch.py` 104/104 across 4 shards (`dispatch-parallel-summary.json`, method-sharded caveat recorded), `test_bootcache.py` 6/6 and `test_adaptive_bridge.py` 15/15 (`adaptive-bridge-vm.log`).

## Live qualification pilot record (2026-12-30 — completed, one-time authorization)

Operator consent: user message `m03405` (`proceed and you have my consent for using paid live calls to models`) and explicit 3-run matrix confirmation `confirm-3` (`m03481`) on route `alibaba/deepseek-v4.1-flash-1214` (single frozen model, no fallback chain), real Linux Firecracker VMs, offline guest checks, isolated temporary graph homes and Git repositories. Runner and full records are local gitignored evidence under `agent-output/call-deadlines/live/` (index: `agent-output/call-deadlines/live/evidence.md`).

| Run | Frozen `callPolicy` summary | Observed ledger and outcome |
| --- | --- | --- |
| Run 1 baseline (`normalMaxMs: 180000`, `finalMaxMs: 120000`, digest `e63607cb…`) | Normal completions well under lease | 4 normal calls all `(normal, completed, 2153–2573 ms, confirmed, returned)` with matching `policy` digest; 2 steps `verified` and both `implement` integrations `applied`. Graph parked `awaiting_user` because the **non-adaptive `review`** model repeatedly returned malformed `wave-review/1` JSON: 6 invalid candidates rejected without verdict, 0 verdict credit. Adaptive path itself passed. |
| Run 2 normal timeout → FINAL (`normalMaxMs: 1200`, `finalMaxMs: 180000`, digest `67cee69e…`) | Two 1200 ms normal leases interrupted, both FINALs completed | Slice `st2`: `(normal, call.deadline, 1205 ms, confirmed, discarded)` → `(final, completed, 66827 ms, confirmed, returned)`, then `check` + `verified` and integration `applied`. Sibling `st1` FINAL proposal failed its own code assertion (`adaptive_assertion_failed`, a model coding error after clean pairing): broker redaction surfaced pre-existing label `VM settlement refused: validation.unknown`, 1 ordinary `op=retry` on that non-`callPolicy` failure, 0 model advances. Run parked `awaiting_user`. |
| Run 3 normal timeout → FINAL timeout (`normalMaxMs: 1200`, `finalMaxMs: 1200`, digest `64751d62…`) | Both leases time out → permanent failure | `(normal, call.deadline, 1205 ms, confirmed, discarded)` → `(final, final.deadline, 1201 ms, confirmed, discarded)`; `processState: 'failed'`, error exactly `VM execution failed: final.deadline`, `classifyFailure` = `{"kind":"permanent","reason":"unclassified"}`, 0 `op=retry` calls, `modelAttempt: 0` on every attempt. |

Aggregate across all 9 recorded non-preflight live driver runs (including driver-loop abort/retry recoveries before the final Run 1):
- 30 `op=dispatch` calls, 3 `op=retry` calls (all on non-`callPolicy` review/adaptive failures), 8 integrations `applied`, `modelAttempt = 0` on every recorded attempt outcome (0 model-chain advances).
- 21 `call_closed` records across 11 copied ledgers (15 `normal/completed`, 2 `final/completed`, 3 `normal/call.deadline`, 1 `final/final.deadline`); **21/21 carry `policy` equal to their run's frozen `callPolicyDigest`** and all have `cleanup: 'confirmed'` and a paired `call_open`.

Remaining caveats recorded honestly (none are Slice 1 open tasks):
- Historical stall incident attribution remains **inconclusive**; the pilot proves current behavior under frozen `callPolicy`.
- Non-adaptive `review` nodes on `alibaba/deepseek-v4.1-flash-1214` produced malformed positional-array `wave-review/1` JSON repeatedly; review gate protection worked (invalid candidates rejected without verdict). This is outside `callPolicy` scope (which covers adaptive `implement` only).
- A FINAL program that parses and passes source preflight but later fails its guest proof check (`adaptive_assertion_failed`) can still surface the pre-existing broker redaction label `validation.unknown` rather than a `callPolicy` code — it is not a `callPolicy` timeout or pairing defect, and retry eligibility for it follows legacy `validation.unknown` rules.
