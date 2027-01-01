# PRD: Continuous live worker transcript

Status: in progress. No commit or push is authorized by this PRD.

## Context and evidence

On `run_9731931c-6478-4fc0-8259-b962d203246c` (implementer worker on `alibaba/deepseek-v4.1-flash-1214`), the live transcript the operator watches (`worker-view` reading `vm-draft.json`) froze for more than seven minutes while the provider stream kept delivering tokens (`vm-activity.json` `lastEventAt` < 1 s old). Observed `vm-draft.json` on calls 7 and 9: `rolled: true`, `visibleAt` frozen at ~+30.5 s into the call, reasoning entries containing frequent newlines (~61 newlines in ~7.9 KB retained tail, so newline-boundary framing was not what stopped updates).

`tasks/handoff-rolling-transcript.md` previously retained the newest safe output per call but explicitly left two upstream limits in place: "Native previews still have a 49152-byte upstream forwarding budget; the window cannot recover frames never sent."

Verified causes in code:

1. `scripts/vm-provider.mjs:111-128` budgets preview frames at `remaining = 49152` bytes per provider call. Each 64-character chunk becomes a JSON envelope of ~95–105 bytes, so roughly 30,000 characters of reasoning exhaust the budget; once `remaining < 0` it sets `preview = false`, disabling all further preview frames for the rest of that model call. Separately, any nonblocking pipe write returning `EAGAIN` (pipe temporarily full) or short write triggers `catch`/`return`, also setting `preview = false` permanently for that call.
2. `vm-provider.mjs` emits `end('tool')` on `toolcall_end`, but never emits `end('reasoning')` or `end('text')`. In `scripts/vm_draft.py` (`_listen`), `text` and `reasoning` only flush complete `\n` lines and flush the trailing unterminated line on the empty terminator; without that terminator the trailing line of every call can sit unpublished until the next `call` resets `pending`.
3. While a model pauses mid-line or emits long prose lines without newlines, `vm_draft.py` only publishes on `\n`, and `scripts/worker-view.ts` clears the entire terminal with `\x1b[2J` on every ~250 ms redraw, producing visible blanking/flicker.

## Goals

- Keep live reasoning, text, tool and check updates flowing for the entire duration of a provider call, not stopping after ~30 KB.
- Recover preview updates automatically after transient pipe backpressure instead of latching preview off.
- Show safe partial-line prefixes when a thinking stream idles mid-line without a newline, never leaking partial credentials.
- Never lose or duplicate text at thinking/text block boundaries or at call boundaries.
- Eliminate full-screen blanking flicker in the live worker viewer without changing its scroll/pause/exit semantics.

## Non-goals and preserved invariants

- Keep per-call scope of `vm-draft.json` and `vm-draft.ts`: a higher `call` still clears entries, pending units, omission flags, `visibleAt` and viewer pause state (per `tasks/handoff-rolling-transcript.md` FR-1, T8). No cross-call transcript archive.
- Keep all rolling retention caps (per-kind UTF-16 units, 48000 total units, 256 fragments, 104000 encoded bytes, `_RAW` 65536 per unfinished unit) and whole-line eviction rules.
- Never weaken `_unfinished` multiline secret detection or `sanitizer(target.parent)` masking. Never publish a partial prefix whose redaction context is unresolved, and never cut inside a tab-delimited record.
- Keep strict isolation: display-only, lossy nonblocking pipe, never written to ACP, graph results, telemetry, provider input, decisions or settlement; a slow or dead observer never blocks or alters worker execution, deadlines, retries or acceptance.
- Never touch active workers, `run_9731931c-*` or the Legal Assistant project. No new dependencies, no host AgentFS.

## User stories and acceptance

Work sequentially: update governing documents, write failing tests and capture RED evidence, implement smallest change to GREEN, then run full gates.

### US-001: Record the contract

- [x] Before behavior changes, record the PRD (`tasks/prd-continuous-live-transcript.md`) and update the VM live transcript sections of `specification.md` and `product.md` to supersede the 49152-byte budget, missing reasoning/text terminators and idle partial-line behavior, cross-linking this PRD while keeping FR-1–FR-8 isolation and redaction rules.

### US-002: Continuous non-latching native preview and mode terminators

- [x] `scripts/vm-provider.mjs` removes the cumulative `49152` byte budget. Nonblocking `EAGAIN`/`EWOULDBLOCK` or short writes drop only the current frame and keep `preview` enabled for later frames; `preview` latches false only on broken/closed descriptor errors (`EPIPE`, `EBADF`, `ENXIO`). Provider results, stop reasons, tool arguments and error classification are byte-identical with preview enabled vs disabled, including an unread full pipe.
- [x] `vm-provider.mjs` emits `end('reasoning')` on `thinking_end`, `end('text')` on `text_end`, and in a `finally` around stream consumption closes any still-open `reasoning`/`text` mode once, so the final unterminated line flushes before the call ends or errors.

### US-003: Idle partial-line preview without secret leakage

- [x] On a real pipe descriptor only (not generator or `BytesIO` test iterators), `scripts/vm_draft.py` uses `select` with a bounded idle timeout (250 ms) instead of blocking line iteration that never wakes during a model pause. On an idle tick (and never on synchronous frame arrival alone), for `reasoning` or `text` pending text without a tab in the current unflushed line, it computes a safe prefix cut after the last whitespace-delimited word, backed past trailing spaces, `=`, `:`, quotes or backslashes, such that `cut` exceeds already-published raw length for that mode entry and `_unfinished` is false on the prefix. Only the newly appended sanitized text since the last published cut is appended under the same writer-local identity, so coalesced fragments never duplicate text. Non-pipe iterator behavior, newline-delimited processing and empty-terminator behavior stay unchanged.
- [x] Before resetting the window on a higher `call`, previously accepted newline lines remain unchanged; no already-published text is duplicated.
- [x] With synthetic secret canaries (bearer, quoted assignments, `sk-`/`sk-ant-` tokens, URL userinfo, PEM keys, folded headers, multiline known secrets) split at every frame boundary with forced idle ticks after every frame, no canary substring or unredacted secret fragment is ever published to `vm-draft.json`, and safe surrounding text survives.

### US-004: Flicker-free viewer redraw

- [x] `lib/worker-view.ts` provides a pure frame renderer used by `scripts/worker-view.ts` that redraws with cursor home (`\x1b[H`), per-line erase (`\x1b[K`) and trailing erase-below (`\x1b[J`), never `\x1b[2J`. Pause, frozen snapshot, `G`/End, failure and exit-timer behavior are unchanged and existing viewer tests pass.

### US-005: Regression proof and quality gates

- [x] New tests are registered and confirmed by name in `test/vm-providers.test.ts`, `test/worker-view.test.ts` and `test/support/vm/test_dispatch.py` (which runs in `test/vm-snapshot.test.ts` via isolated runner). All existing T1–T9 transcript tests pass unchanged.
- [x] All quality gates pass on the final tree with exit 0: `npm --prefix extensions/pi-agent-wave run typecheck`, `extensions/pi-agent-wave/scripts/test-isolated.sh`, `node --experimental-strip-types --test extensions/pi-agent-wave/test/*.test.ts` (with isolated HOME/TMPDIR per `test-isolated.sh`), `git diff --check`, and offline VM gate `extensions/pi-agent-wave/scripts/test-vm.sh` with absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR`. Record exact commands, counts, skips and paths in `agent-output/live-transcript/evidence.md`.

## Quality gates

```bash
npm --prefix extensions/pi-agent-wave run typecheck
extensions/pi-agent-wave/scripts/test-isolated.sh test/vm-snapshot.test.ts test/live-view.test.ts test/worker-view.test.ts test/worker-view-exit.test.ts test/vm-providers.test.ts test/vm-catalog.test.ts
extensions/pi-agent-wave/scripts/test-isolated.sh
git diff --check
```

Offline VM gate run separately with absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR`.
