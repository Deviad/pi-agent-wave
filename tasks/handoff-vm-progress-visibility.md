# Handoff: show actual VM worker progress between dispatch and capture

Status: implemented locally on `0d2f2c4`; focused offline verification passed, broader VM dispatch verification incomplete. Scope: Wave, not the Legal Assistant UI.

**Audit update (2026-12-31, offline on `3d4801e`):** acceptance checks 68–73 re-verified offline and ticked. Open follow-up boxes 29–33 (public-text-only live draft) left unticked as **superseded** by the 2026-12-14 operator decision in `tasks/handoff-vm-full-transcript.md` and `AGENTS.md`. Live-provider behavior of the original delayed-loopback comparison remains untested as recorded at line 81.

## Open follow-up — read the model’s output while it is being written

> Superseded in part by `tasks/handoff-vm-full-transcript.md` (operator decision 2026-12-14): the display-only channel now carries requests, reasoning, tool arguments and proposal envelopes with redaction, instead of public text only. The trusted-milestone, bounded-snapshot and never-route-to-decisions invariants below remain in force.

**Local implementation on `0d2f2c4`, focused verification only.** Native text deltas travel over a bounded nonblocking pipe. The viewer shows complete eligible lines from the current call only; unfinished lines and structured or sensitive material are withheld. CLI JSON is final-only. The independent tab offers scroll and resume; inline detail shows the tail. No preview in status or ACP.

Offline proof from `extensions/pi-agent-wave/`: `PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/{vm-snapshot,vm-catalog,runtime-watch,live-view,herdr-worker-liveness,worker-view,package-artifact,package-docs,vm-providers,vm-tools}.test.ts` (82 passed, zero failed/skipped), `python3 -I -B test/support/vm/test_dispatch.py -v -k MandatoryVM` (21 passed, also wrapped by Node), `npm run typecheck`, `git diff --check` passed. A first CLI comparison test raced its temporary directory cleanup against the separate progress writer; isolated the provider call counter in that fixture.

Before: `AssertionError ... /First line 🌊/` with no preview. After: delayed native loopback → shared renderer `First line 🌊` before releasing `Second line`, then both before completion. A separate two-frame test drives inline detail and the independent viewer subprocess from private snapshots. CLI request and timeout parity were tested with a mocked provider. Not verified: physical Herdr keyboard/scroll behavior, a single integrated provider-to-Herdr session, live providers or full enabled/disabled graph and settlement equivalence.

**Original request:** The operator wants to read public assistant text incrementally in the worker viewer, not just see a phase, spinner, token count or final answer. Keep milestone telemetry and the untrusted text preview separate. This is a proposed work order; record the behavior in [product.md](../product.md) and [specification.md](../specification.md) before implementation.

### Reproduction and trace (14 Dec 2026)

Legal Assistant US-006, `run_1ec08081-6c76-4e5c-83fd-254b88288d43`, `op_655645c1-d31b-417a-ac07-2b061bf62b91`, transient attempt 3, `alibaba/deepseek-v4.1-flash`. At inspection around 12:14 EET, `vm-progress.json` last recorded 12:11:07 EET, sequence 28, phase `provider`, calls 6, indexed reads 8, repeats 0, correction false. The operator could not read live model text. The snapshot does **not** establish whether that call was silent, emitting text, producing only tool arguments, or stalled. No provider failure was established.

Working-tree trace, paths under `extensions/pi-agent-wave/`:

- [`scripts/vm-provider.mjs:85–92`](../extensions/pi-agent-wave/scripts/vm-provider.mjs#L85): `propose()` accumulates `toolcall_delta` fragments when tools are offered and awaits `events.result()`. It does not forward public text deltas to a viewer.
- [`scripts/vm_broker.py:100–106`](../extensions/pi-agent-wave/scripts/vm_broker.py#L100): `ask()` uses `subprocess.run(..., capture_output=True)` and decodes completed stdout. Printing chunks there alone would still buffer them and could corrupt the result contract.
- [`scripts/vm_broker.py:355`](../extensions/pi-agent-wave/scripts/vm_broker.py#L355): the ACP `agent_message_chunk` carries the completed answer. A faster viewer refresh cannot recover deltas that were never forwarded.

### Requested behavior and proof
> **Superseded (operator decision 2026-12-14, `tasks/handoff-vm-full-transcript.md` and `AGENTS.md` "VM transcripts are untrusted display-only data"):** the live transcript intentionally renders requests, reasoning, tool arguments and proposal envelopes with credential/host-path redaction and control stripping, rather than a public-text-only "live draft" channel that hides reasoning and tool arguments. Boxes 29–33 below are retained as historical text and left unticked; the later 2026-12-14 transcript contract governs instead.

- [ ] **Red test first:** a loopback provider emits two distinct public text fragments, pausing behind a test barrier after each. Assert the first is readable **before releasing the second**, then both before completion, in the independent Herdr viewer and `/graph watch --follow` or inline detail. Capture before/after transcripts. Exercise native catalog and CLI paths; explicitly label a genuinely non-streaming route as final-only.
  - Audit note (2026-12-31, offline on `3d4801e`): Left unticked: superseded by the 2026-12-14 operator decision above (public-text-only draft is not the shipped live-transcript contract).
- [ ] Keep the trusted phase header visible above a labelled, scrollable **live draft**. Wrap long lines, preserve Unicode across chunk boundaries, allow reading earlier lines without stealing scroll position, and resume tailing on request. Show separate call boundaries. For silent or tool-only calls show “No public text yet” and the actual phase, not invented narration. Never expose private reasoning, tool arguments, raw proposal envelopes, prompts, credentials or provider wire data.
  - Audit note (2026-12-31, offline on `3d4801e`): Left unticked: superseded by the 2026-12-14 operator decision above.
- [ ] Forward only eligible public text through a bounded, private, nonblocking preview channel separate from result stdout, ACP capture and `vm-progress.json`. Bind to attempt, call and sequence. Treat text as untrusted display data: neutralize terminal controls, handle sensitive strings split across chunks, and suppress ambiguous structured content rather than leaking it. Never interpret text as progress, instructions or a verdict.
  - Audit note (2026-12-31, offline on `3d4801e`): Left unticked: superseded by the 2026-12-14 operator decision above.
- [ ] Reconnect mid-call without duplicate or stale text, indicate truncated history, and discard late events after completion or retry. A slow, absent or closed viewer must not stall execution. On failure mark the draft incomplete; on success show the authoritative answer once, without appending a duplicate preview to capture.
  - Audit note (2026-12-31, offline on `3d4801e`): Left unticked: superseded by the 2026-12-14 operator decision above.
- [ ] Compare preview enabled/disabled on the same fixtures: identical provider requests, deadlines, candidate bytes, graph decisions and settlement. Include secret/escape injection, disconnect, tool-only and interrupted streams. Extend the focused offline tests listed below. No live spend or new model calls to generate summaries.
  - Audit note (2026-12-31, offline on `3d4801e`): Left unticked: superseded by the 2026-12-14 operator decision above.

## Problem and evidence

During Legal Assistant US-006, run `run_3b6c42ea-9644-4cc2-ba83-ffbc79b2f08b`, operation `op_1b52455b-76c7-447e-921e-18e434e243dc`, the operator could not tell whether the headless Astra planner was progressing. Compact status reported `thinker_plan`, `running`, last activity `2026-12-14T08:50:55.750Z`, no candidate. A separate host inspection found `boot` and `wave-fixture` artifacts with local modification times 10:52:10 and 10:52:22 EET, then a `vm-provider.mjs` child of `vm_broker.py` with `node=thinker_plan`, `reads=0`, `check=true`.

These observations show work beyond registration, not a confirmed stall or a successful plan. **Correction to the incident report:** zero remaining reads alone does not establish exhaustion. `proposal()` initializes the budget to zero for non-indexed snapshots. A boot artifact also does not prove a guest completed boot. We did not establish which layer dropped or failed to produce updates. Process inspection was a diagnostic workaround, not a proposed monitoring mechanism.

## Desired experience

Without inspecting host processes, an operator can see the last confirmed milestone, current wait and elapsed time, for example:

```text
thinker_plan · GPT-6.3 Astra · running · awaiting provider response (call 3)
Last progress 24s ago · snapshot: indexed, 6/8 reads used, 1 repeated · correction: unused
```

Illustrative only. For inline snapshots show “inline; reads not offered”. For unknown state show “no progress reported”. Never infer success, failure, a hang, or remaining work from silence. A ticking elapsed timer must not advance last progress.

## Trace first, then implement

Paths below are relative to `extensions/pi-agent-wave/`.

1. Follow one synthetic attempt from [`scripts/vm_broker.py`](../extensions/pi-agent-wave/scripts/vm_broker.py) (`serve`, `session`, `proposal`, `ask`) through the existing activity/ACP transport to [`index.ts`](../extensions/pi-agent-wave/index.ts) (`lastActivity`, watch rendering) and [`scripts/worker-view.ts`](../extensions/pi-agent-wave/scripts/worker-view.ts). Determine whether milestones are missing at production, forwarding, storage or display. Record the first lost event in a failing test. Check whether reconnecting readers have a retained snapshot.
2. Emit trusted, bounded milestones around preparation, guest start/return, provider request/return, validated snapshot batches, checks and service waits, validation rejection, correction, and submission. Report only events the producer actually observes. A submitted proposal is not an accepted candidate. Distinguish provider calls, format corrections and graph attempts. Use the same events for CLI and native streams; no model-specific monitoring.
3. Prefer the existing activity channel and read-only viewer endpoint. Bind events to the registered run, operation and attempt, order by sequence, timestamp at the trusted boundary, and ignore duplicates, stale attempts and late events after terminal state. Keep a bounded latest snapshot for reconnect. Separate process liveness, last meaningful progress and elapsed time in the data model. Preserve existing status fields for older consumers.
4. Render one consistent snapshot in compact status, watch, the inline fallback and the independent Herdr viewer. Update on phase changes; coalesce repetitive events. Derive time-in-phase locally. No new polling of graph operations or automatic opening of views. A disconnected viewer or failed telemetry write must not block worker execution or change deadlines.

## Safety and scope

- Allowlist phase enums, existing safe validation categories, bounded counters and trusted timestamps. Derive identity from the supervisor, never model text. No raw stdout/stderr, argv, prompts, repository paths/content, service payloads, tool arguments, credentials, provider bodies or exception strings. Do not mix free-form logging with ACP protocol output. Do not expose host paths to the guest.
- Observability only: no new model calls, retry rules, timeout changes, graph transitions, forced cancellation or settlement authority. Preserve headless execution, VM isolation, frozen routes, automatic capture, existing viewer close/hold behavior and fallback. Avoid a new database or daemon. Follow [AGENTS.md](../AGENTS.md); update [product.md](../product.md) and [specification.md](../specification.md) before behavioral changes.

## Acceptance checks

- [x] A deterministic delayed loopback provider exposes the waiting phase **before** its reply; with a controlled clock, elapsed time increases while last progress stays fixed. The next actual event advances it.
  - Audit note (2026-12-31, offline on `3d4801e`): Recorded offline transcript at line 81 (before `AssertionError: no broker progress while provider is waiting` -> after `phase=provider, calls=1, snapshot=inline`, and controlled-clock `last progress 1s ago` -> `6s ago` with unchanged event time). Fresh offline runs today: focused isolated suite 163/163 pass, 0 skips (`agent-output/task-audit/offline-focused.log`, including `worker-progress-wiring.test.ts`, `live-view.test.ts`, `runtime-watch.test.ts`, `vm-progress-limits.test.ts`, `vm-progress-compat.test.ts`), plus `vm-catalog.test.ts` 4/4.
- [x] Indexed reads, a repeated slice, genuine exhaustion, and an inline snapshot produce distinguishable counters. A malformed proposal then correction shows the safe rejection category without claiming a new graph attempt.
  - Audit note (2026-12-31, offline on `3d4801e`): Broker milestones emit `mark('indexed' if indexed else 'inline')`, `mark('reads', reads=..., repeats=...)` and `mark('rejected', reason=...)` / `mark('correcting')` (`vm_broker.py:623,828,944,985`). Ran `test_indexed_read_correction_is_atomic_and_budgeted` and `test_repeated_snapshot_reads_reuse_content_and_spend_the_read_budget` today (2 tests OK, `agent-output/task-audit/indexed-read-tests.log`): read budget counters decrement per call, repeats tracked, `proposalRejections` records safe reason code (`snapshot.invalid-offset`), malformed proposal then correction succeeds atomically inside one VM attempt with no new graph attempt.
- [x] Preparation, check/service waits and terminal outcomes are observable. A failed or silent provider is not shown as completed. No progress is fabricated from heartbeat or CPU usage.
  - Audit note (2026-12-31, offline on `3d4801e`): Broker milestones cover provider wait/return (`mark('provider')`/`mark('returned')`), check waits (`mark('check')`/`check_return`) and service waits (`mark('service')`/`service_return`), while startup/missing/unbound samples are labelled not-live (`worker-progress-wiring.test.ts` `US-007` cases passed in 163/163). Failed or rejected provider proposals record rejections and never mark completion (`vm-progress-limits.test.ts` terminal/stale tests passed; `test_progress_accumulator.py` 16/16 OK). Milestones derive from broker events, never heartbeat or CPU (`progress-discovery.test.ts` 81/81 combined pass).
- [x] Status, watch and viewer agree on attempt and milestone, including after reconnect. Out-of-order, duplicate and previous-attempt events cannot overwrite current or terminal state.
  - Audit note (2026-12-31, offline on `3d4801e`): Passing tests today: `live-view.test.ts` `broker milestones survive reconnect and agree across watch, status, detail and viewer`, `worker-progress-wiring.test.ts` `status, watch, list and detail format the same projection at one instant` and separate-process viewer test, and `vm-progress-limits.test.ts` `stale sequences, foreign attempts and terminal phases never regress the cache` (all inside 163/163 pass, 0 skips).
- [x] Inject secrets and forged progress text into model output and errors; neither reaches telemetry. Simulate a missing/slow viewer and verify identical outcome, requests, budget and capture behavior.
  - Audit note (2026-12-31, offline on `3d4801e`): Secret canary injection: `progress-episodes.test.ts` `CANARY-OWNER-secret` canary asserted absent from every emitted surface and `test_indexed_read_correction_is_atomic_and_budgeted` asserted `secret-canary` never appears in retry prompts — all passed (`progress-episodes-anomaly.log` 81/81, `indexed-read-tests.log` 2/2). Forged progress: `vm-progress-limits.test.ts` M02 rejects forged sequences/calls/phases; `progress-discovery.test.ts` proves display/diagnostic modules have no authority dependencies (cannot mutate outcome, requests or budget). Missing/slow viewer: `live-view.test.ts` `reading the stream never blocks the view, and an unreachable endpoint is a note` passed in 163/163, and blocked-writer/failed-write simulation is recorded at line 81.
- [x] Demonstrate before/after transcripts using a local delayed provider with synthetic data. Report untested live behavior explicitly. Live provider spend requires separate authorization.
  - Audit note (2026-12-31, offline on `3d4801e`): Before/after delayed loopback transcripts with synthetic data are recorded above (lines 81–82) and the underlying suites re-ran green offline today (163/163 isolated + 4/4 `vm-catalog` + 81/81 progress episodes/anomaly/discovery), with zero live model calls. Untested live behavior is explicitly stated at line 81; live provider spend was not used for this check.

Start with `test/vm-snapshot.test.ts`, `test/vm-catalog.test.ts`, `test/runtime-watch.test.ts`, `test/live-view.test.ts` and `test/herdr-worker-liveness.test.ts`. Run relevant cases through `extensions/pi-agent-wave/scripts/test-isolated.sh`, package typecheck and `git diff --check`. Attach exact commands, results and remaining gaps. No live credentials are needed to reproduce the visibility gap.

## Local verification on the working tree

`serve` emitted the answer only after synchronous `execute`; `ask` waited for the provider without publishing any trusted event. The supervisor forwards output to the live endpoint, so neither the backlog nor reconnect could recover this missing milestone. A private atomic sidecar now carries the latest broker state without mixing it with the ACP stream. No new graph polling or authority.

Delayed synthetic provider transcript (before the first reply byte, both catalog routes): before `AssertionError [ERR_ASSERTION]: no broker progress while provider is waiting`; after `phase=provider, calls=1, snapshot=inline`. Controlled-clock renderer: `last progress 1s ago` → `last progress 6s ago` with unchanged event time. A fresh worker viewer with a separate cache rendered the same check and read counters as status, watch and inline detail. Tests also simulate a blocked writer and failed writes, and reject a stale attempt digest and invalid reason. Actual Herdr interaction, live provider behavior and full VM dispatch coverage remain unverified.

From `extensions/pi-agent-wave/`:

```sh
PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/{retry,vm-snapshot,vm-catalog,runtime-watch,live-view,herdr-worker-liveness,worker-view,package-artifact,package-docs}.test.ts
python3 -I -B test/support/vm/test_dispatch.py -v -k MandatoryVM
npm run typecheck
git diff --check
```

94 Node tests passed with no skips, 16 Python tests passed, both checks clean. Earlier broader `PI_TEST_SCRATCH="$HOME" WAVE_TEST_IMAGE_DIR="$HOME/.cache/pi-agent-wave" WAVE_TEST_RUNTIME_DIR="$HOME/.cache/pi-agent-wave" scripts/test-vm.sh` timed out at the external command bound during dispatch; the separate dispatch rerun was interrupted. Do not count either as a completed gate.
