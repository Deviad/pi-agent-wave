# PRD / implementation handoff: keep Wave worker transcripts live

**Status:** implemented and verified locally, uncommitted. Evidence in `agent-output/rolling/`: `gates.sh` (types, focused, python, full, vm; each corresponding log exits 0), `ui003-004-evidence.md` and `ui004-pty.txt`, `final-review.out`. `git diff --check` exited 0. Full isolated suite: 1171 passed, 0 failed, 2 opt-in skips (live credentials, real Herdr tabs). Named Python tests: 54 passed; maxima across scenarios 104000 bytes, 48000 UTF-16 units, 256 fragments. Native previews still have a 49152-byte upstream forwarding budget; the window cannot recover frames never sent. Target: `pi-agent-wave-new-design`, not the application being tested. Source inspected in the working tree based on `ae59ce3490202f1bcbccc5c6b85825d194cb8d46`. Verify paths against the implementation checkout. Paths below are relative to `extensions/pi-agent-wave/` except where marked repo root.

## Introduction

An implementer tab reported `awaiting provider response (call 5) · last stream event 0s ago · last progress 922s ago`. The transcript said `truncated`. Pressing G removed `(paused)` but did not reveal newer text. This proves that follow mode resumed, **not** that more displayable text arrived. The existing writer can stop retaining output until the next call. The same symptom can also occur when a provider emits events with no displayable content. Make the two cases distinguishable without guessing what the model is doing.

## Goals and decisions

- Retain the newest **safe** output within existing bounds, not the oldest prefix. Never increase limits to postpone the bug.
- Show three independent facts: last provider stream event, last change to the live displayable transcript, last workflow milestone. None implies a file edit, useful work, a result or a stall.
- Freeze a snapshot when scrolling back. Continue ingesting live output. G jumps directly to the latest retained tail.
- Keep the observer optional, private, bounded and unable to influence execution.

## User stories and implementation order

Work sequentially. Start each behavior with a failing regression, record the failure, implement the smallest fix, then rerun. Do not mark checks complete from source inspection alone.

### US-001: Record the new contract

As a maintainer, I want one authoritative description of what Wave keeps and what it discards.

- [x] Before code, update the VM live transcript sections of repo-root `product.md` and `specification.md` (currently near lines 27 and 39). Replace the prefix/discard-overflow rule, not the transport, confidentiality or lifecycle rules. Cross-link this handoff. Reconcile conflicting operator instructions in the READMEs.
- [x] Product text specifies rolling safe tail, paused snapshot, G and all three indicators. Technical text specifies FR-1–FR-8, bounds, legacy behavior and omission cases below. Verify no remaining current instruction requires freezing at capacity.

### US-002: Retain the newest safe output

As an operator, I want to see new complete lines after the same call has produced more than one window of output.

- [x] Writer passes T1–T4. Late markers survive repeated per-entry, total and encoded-size overflow without another provider call. No stale mode blocks subsequent entries.
- [x] Reader accepts the writer's actual Unicode snapshots and rejects invalid ones. Existing confidentiality, isolation and nonblocking tests pass.

### US-003: Explain apparent inactivity

As an operator, I want to distinguish provider events without displayable text from actual changes to the transcript and from workflow milestones.

- [x] Both tab and inline detail show the three independent indicators, with explicit unknown states. T5–T6 pass. Status/watch retain their metadata-only contract.
- [x] Verify in a terminal with the synthetic fixture below: provider-only events change neither transcript time nor milestone time. No warning, retry or cancellation is triggered.

### US-004: Read history without losing my place

As an operator, I want scrolling to pause only my view and G to catch up immediately.

- [x] T7–T8 pass. Paused content survives complete live-buffer turnover. G resumes without waiting for another provider event. Switching calls clears the freeze.
- [x] Verify in the real terminal viewer with synthetic input, including resize, narrow layout, call change and terminal state. This is a terminal interface, not a browser component; use terminal capture, not Playwright.

### US-005: Prove end-to-end behavior

As a maintainer, I want reproducible evidence that observing long runs neither leaks data nor changes results.

- [x] T9 and the quality gates pass. Record commands, exit codes, test names, maximum observed sizes, sanitized before/after terminal captures and any skipped prerequisites. No real worker content in evidence.
- [x] Document keyboard behavior, limits, missing text and rollback. Have a separate reviewer check redaction across eviction and failure isolation.

## Functional requirements

1. **FR-1 — Scope.** Keep one rolling draft per attempt and current provider call. Retain the existing JSON-lines transport `[call, mode, chunk]`, call markers `native`/`cli`, empty content terminator and 64-character chunk protocol. Ignore older calls. A higher call resets all entry, pending, omission, timestamp and pause state. A duplicate marker for the same call must not erase output.
2. **FR-2 — Retention.** Append in display order. Drop oldest safe content first. Preserve existing labels and order of surviving fragments. Set `truncated` on any omission; sticky until call change. A full buffer is never a reason to stop consuming the call. Do not fabricate partial content for providers that only send completed envelopes.
3. **FR-3 — Safety.** Sanitize before retention, slicing, caching or publication. Never expose a suffix stripped of its secret-bearing context. Suppress ambiguous material rather than guessing. Continue with the next safe unit.
4. **FR-4 — Time.** Preserve `lastEventAt` from provider activity and `at` from the workflow milestone. Add `visibleAt` to the private draft only: UTC epoch milliseconds when the writer last changed the retained displayable body. This is not a token counter or the time the operator looked at it. Ages are independent.
5. **FR-5 — Visibility.** In both worker detail surfaces, show `stream`, `live text` and `milestone` ages or explicit unknown/unavailable states. Always label untrusted content, current call, history loss and pause state. Never imply that G retrieves evicted history.
6. **FR-6 — Pause.** Scroll freezes one immutable snapshot. Headers and clocks remain live. G or End discards the frozen view and follows the newest retained content. No replay queue.
7. **FR-7 — Lifecycle.** Existing result, failure, dismissal, cleanup and expiry rules win over pause. Never revive stale output or let a preview failure fail the worker. Preserve attempt identity and sequence checks.
8. **FR-8 — Isolation.** No draft data or derived content in telemetry, ACP, graph decisions, provider input, logs, persisted history or candidate capture. Never change deadlines, heartbeat, model routes, retries, acceptance, graph state or provider behavior.

## Design: what the operator sees

Example only; ages are illustrative. Keep the existing worker identity and outcome above this block.

```text
awaiting provider response (call 5) · stream 0s ago · milestone 922s ago
Live transcript · untrusted · call 5 · live text 37s ago · older output omitted
LIVE · ↑/↓ scroll · g oldest retained · G tail
│ newest safe line
```

When paused replace the controls line with `PAUSED · G latest · live buffer advancing` **only** after a newer body arrives; until then use `PAUSED · G latest`. The live text age still describes the live buffer. For withheld or oversized units say `some content omitted`; for legacy `truncated` without a reason say `truncated`. Never say `stuck`, `writing files` or `generating code` based on these clocks. Preserve the existing incomplete/failed label. At narrow widths wrap or split status rows, subtract actual rendered header rows from body height, leave at least one body row where physically possible and keep the latest line visible. Inline detail shares the same transcript formatting; do not install global keyboard bindings there.

## Technical specification

### Change map and cause

| File | Current behavior → required change |
|---|---|
| `scripts/vm_draft.py` `_listen` | `capped` suppresses a mode, `blocked` suppresses a call, `[:cap]` keeps prefixes, `rawbuf` re-sanitizes growing input. Replace with bounded framing, sanitization and rolling retention. Do not simply remove guards. |
| `scripts/vm_evidence.py` `sanitizer` | Reuse existing credential, header, URL, path and control masks. Do not weaken shared evidence handling. |
| `scripts/vm_progress.py` `_write` | Reuse atomic private write. Size-check the exact encoding used here. Do not put transcript fields in progress/activity snapshots. |
| `lib/vm-draft.ts` `snapshot`, `draftLines` | Validate optional metadata, retain cache and terminal sanitization, separate reading a draft from wrapping it. Preserve `draftLines` callers. |
| `lib/vm-progress.ts` `renderProgress` | Reuse existing clocks; if changing labels, preserve shared consumers and compatibility tests. Do not import drafts here. |
| `scripts/worker-view.ts` | Current `top` indexes a changing array. Freeze content, not just its offset. Continue reading while paused. |
| `agent-list.ts` | Inline detail uses `draftLines`; verify parity, no transcript in summaries. |

### A. Writer and bounds

Keep these independent limits. Count retained text in **UTF-16 code units** to match JS `.length`; Python can measure validated text with `len(s.encode('utf-16-le')) // 2`. Remove whole Unicode scalars, never half a surrogate pair. Reject or replace malformed scalars before encoding. Do not slice UTF-8 bytes.

| Kind | Retained units per logical entry |
|---|---:|
| request, proposal, tool | 16384 |
| text, reasoning | 8192 |
| check, check_return, service, service_return | 4096 |
| All entries combined | 48000 |

Also enforce the existing **104000 bytes** reader limit for the entire serialized snapshot, including JSON escapes, metadata and entry overhead. Proposed additional bounds: 256 retained fragments, 65536 raw Unicode scalars per unfinished unit per kind. These are independent safety limits, not larger display allowances. No unbounded queue, file, history or retained raw copy.

**Framing before eviction:** distinguish a logical entry (one mode through its empty terminator) from a display fragment (one contiguous run of that entry). Assign a local entry ID on first content. Track pending data separately by mode. For text/reasoning, process complete newline-delimited records as they arrive; process a final unterminated record on the empty terminator. For other modes, buffer through the terminator and sanitize the entire envelope. A terminator clears only that mode's pending state and ID, even after overflow. Never reorder interleaved streams by appending to an older fragment across another mode. Coalesce only adjacent fragments with the same ID. IDs stay private to the writer.

**Redaction boundary:** a newline is not always safe. Keep unresolved multiline units together, including private-key blocks, folded credential headers, multiline quoted secret assignments and known multiline secrets. Hold a possible continuation until disambiguated; do not publish partial secrets. Normalize controls and bidi overrides before matching; apply `sanitizer(target.parent)` and strip remaining unsafe controls before storing. Preserve safe surrounding structured text. A split delimiter across frames must behave as if received together. Do not independently sanitize arbitrary sliding raw suffixes. If a safe boundary cannot be established within the raw bound, drop that unsafe unit, mark omission, drain without buffering until a proven safe boundary or that mode's terminator, then recover. For an oversized single opaque envelope discard only that envelope. Ordinary long sequences of short safe lines must roll continuously, not hit this fallback. No speculative text for unfinished lines; stream age may advance alone. Test the actual sanitizer patterns, not just a fake replacement function.

**Retention pseudocode** (not a second transport):

```text
on safe nonempty fragment:
    append sanitized fragment in arrival order
    trim oldest units of this logical entry across its surviving fragments to its kind cap
    trim oldest global units to TOTAL; drop empty fragments and oldest excess fragments
    mark any loss; detach references to evicted fragments, including active modes
    build candidate with next sequence and prospective visibleAt
    while encoded candidate exceeds 104000 bytes:
        evict oldest whole fragment if required, otherwise trim its oldest scalars to fit
        rebuild candidate including omission flags; never cut serialized JSON
    compare final [(kind, displayText)] to previous retained body
    if unchanged: preserve visibleAt; else if nonempty: advance visibleAt
    publish valid bounded snapshot atomically
```

Prefer whole-line eviction where it keeps the newest line. If one sanitized line exceeds the window, keep its largest safe suffix and indicate loss outside body text. Use bulk trimming or binary search to fit encoded size, not repeated encoding per character. Measure `json.dumps(state).encode()` as `_write` does today; recheck after final metadata. Avoid repeatedly writing unchanged bodies on every tiny chunk. Preserve nonblocking pipe behavior. New-call marker must clear stale content even before the first line. No backpressure from the observer into provider execution.

### B. Private snapshot and clocks

Extend `vm-draft.json` additively; existing `attempt`, `call`, `sequence`, `entries: [{kind,text}]`, `truncated` remain. Proposed optional fields: `visibleAt: number | null`, `rolled: boolean`, `omitted: boolean`. `rolled` means old safe content evicted; `omitted` means unsafe/oversized content suppressed. Either implies `truncated`. Legacy readers may ignore additions. Legacy snapshots without fields remain readable; never infer rolling or age from modification time, sequence or refresh time.

- Use a controllable wall clock in tests. Initial `visibleAt` is null. Compare sanitized, rendered body content before width wrapping, ignoring trailing whitespace hidden by `trimEnd`. No reset for identical bodies, timestamp-only rewrites, empty frames, hidden fragments, polling, resize, scrolling or provider-only events. Include visible changes to any labelled kind. Sequence is ordering, not a clock.
- Reader: keep private-file checks (regular file, no symlink, no group/world access), digest, positive sequence, exact call, known kinds, caps and bounded cache. Validate optional timestamps as positive safe integer milliseconds, not in the future; invalid/missing time → `live text unknown`, null → `no live text yet`. Ignore invalid optional flags; never interpolate raw metadata. Retain last valid same-call body on transient failure, never across attempts or calls. Recompute ages on render, not receipt. Provider activity unavailable is not zero. Preserve existing phase-specific stream semantics; when not applicable, say `stream n/a` in detail.
- Keep separate files: `vm-activity.json` supplies stream time, `vm-progress.json` supplies milestones, `vm-draft.json` supplies live text time. Use the existing progress renderer for the first two. Never parse rendered strings to derive state. Do not add a transcript reader to graph status/watch.

### C. Viewer state machine

Extract a small pure viewer-state transition for testability. Keep `live` and optional `frozen` as immutable **validated** bodies, not raw frames. Keep one scroll offset into the frozen body. No mutation of cache entries. Read newest draft once per refresh. Wrap using existing `terminalText` and `wrapTextWithAnsi` handling. Derive controls and clocks separately from body rows.

| Event | Transition |
|---|---|
| Start / new attempt / new call | Clear frozen view, old live body, prior fallback and offset. Start LIVE. |
| LIVE + update | Replace live, show last body rows. |
| LIVE + Up/k, Down/j or g | Copy/reference immutable current body once, enter PAUSED, apply key from tail; g goes to first retained row. Empty body: no-op. |
| PAUSED + update | Replace live only. Never change frozen body or scroll position. Compare live and frozen bodies to signal new content, not sequence alone. |
| PAUSED + navigation | Move within frozen rows and clamp; reaching bottom does not resume automatically. |
| Resize | Rewrap the chosen body; preserve top logical line and nearest valid character offset, clamp to bounds. Never mix live rows into frozen view. |
| G / End | Drop frozen, clear offset, show latest live tail on next redraw even without new input from provider. |
| Failure / result / dismissal | Release frozen state. Respect `viewerExitDecision`, existing incomplete-draft and authoritative-result precedence. Ignore late writes. |

Do not create a second polling loop or change the exit timer. CLI providers can have request/response-only visibility. Preserve this distinction.

## Regression plan and success metrics

Start in `test/support/vm/test_dispatch.py` (`MandatoryVM`, run through `test/vm-snapshot.test.ts`) for actual Python listener tests and `test/live-view.test.ts` for reader, viewer and inline integration. Check `test/vm-catalog.test.ts`, `test/worker-view.test.ts`, `test/worker-view-exit.test.ts` for existing contracts. Use temporary private directories, fake clocks and synthetic frames only. Snapshot **during** the call, not just after close. Exercise the real writer-to-reader boundary at least once.

| ID | Input / action | Required observation |
|---|---|---|
| T1 | One call, one open text entry; feed numbered short lines past 8192 units repeatedly. Repeat for reasoning. | Before terminator, consecutive samples show distinct newest markers, oldest gone, `rolled` true. Final unterminated line appears on terminator. |
| T2 | Interleave modes, exceed 48000 across entries repeatedly, then send another tool and text entry. Include a safe 20000-character tool envelope with final sentinel. | Correct arrival order, per-ID caps, newest sentinel retained, later entries visible. No permanent block. |
| T3 | Emoji, combining characters, quotes, backslashes, many tiny entries, long single line, oversized opaque unit, then valid input. | Every snapshot parses in TS, obeys all caps including encoded bytes, no broken surrogate, omission indicated, safe output resumes. |
| T4 | Synthetic secrets split at every frame boundary and across eviction: bearer, URL userinfo, host path, folded header, quoted assignment, multiline key, controls and bidi. | Inspect **every** write and rendered frame. No secret canary or exposed suffix, no terminal injection. Safe surrounding text and later safe marker survive. |
| T5 | Advance fake time; update only stream activity, then publish new safe line, then advance only milestone. Include repeated identical and empty frames. | Only corresponding timestamp changes at each step. No timestamp inferred from refresh, content length or sequence. |
| T6 | Old shape, bad timestamp, future time, wrong digest/call, stale sequence, nonprivate file, symlink, malformed and oversized JSON, missing preview. | Unknown or unavailable labels, no cross-call fallback, no crash, no new graph data. |
| T7 | Pause with Up, feed enough new lines to evict all frozen lines, navigate, resize, press G without sending another frame. Repeat with End. | Frozen lines stable at fixed width; live clocks continue. Newest marker on first redraw after resume. Only one frozen window. |
| T8 | While paused switch calls, inject late old frames, then finish or fail and exercise dismissal. | No stale body, no delayed exit, result remains authoritative. Inline and tab agree on metadata and latest content. |
| T9 | Run same synthetic broker scenario with observer enabled, disabled, unread pipe and failed publication. | Same authoritative result, calls and exit behavior; no hanging writer. No draft canary in progress, activity, ACP, graph output or subsequent provider input. |

**Terminal rehearsal:** extend the existing live-view fixture to emit labelled synthetic lines in controlled batches, waiting for each viewer refresh with a bounded timeout. Capture LIVE before and after overflow, PAUSED before and after complete turnover, G with the producer idle, and next-call reset. Assert markers, not screenshots alone. Use a disposable terminal, never send keys to an operator's running task. A pass requires every applicable row above; do not claim throughput from this functional test.

## Non-goals

No persistent transcript archive, full-history recovery, larger transport limits, provider changes, extra model data, token estimates, file-change tracking, stall detection, alerts, automatic cancellation, credential access, new dependencies or database migrations. No changes to the legal-assistant test-performance project. Do not modify unrelated dirty files or restart active runs.

## Quality Gates

From the Wave repository root, use the repository's isolated runner for the Node suite. The first command is the focused development loop; the full run is the completion gate. Run the offline VM gate separately with the documented absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` prerequisites. Record unavailable prerequisites as blocked, not passed. No live credentials or provider runs.

```sh
sh extensions/pi-agent-wave/scripts/test-isolated.sh test/vm-snapshot.test.ts test/live-view.test.ts test/worker-view.test.ts test/worker-view-exit.test.ts test/vm-catalog.test.ts
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
git diff --check
```

Confirm the suite actually executes the new Python cases by test name; if not, wire them into the existing Python test harness before claiming completion. Record any pre-existing failures separately. Follow repo-root `AGENTS.md` for additional package checks if packaging changes. No commit, push or publication is authorized by this handoff.

## Rollout, rollback and open questions

Ship writer, reader and viewer together. No migration. Existing attempts may still show legacy truncated prefixes; missing content cannot be reconstructed. Verify new behavior on a fresh synthetic attempt. Roll back by reverting only this feature's writer, reader, viewer and related documentation changes together; leave private attempt files and graph state untouched. Verify older snapshots still render. No unresolved product decisions; if safe redaction cannot be established for a boundary, omit that unit and document the limitation rather than weakening the sanitizer.
