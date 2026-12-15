# Handoff: full live transcript for VM workers

Status: implemented and verified 2026-12-15. Offline gate green; the separately authorized live VM matrix is blocked by provider/model availability, not a code defect (see Verification). Scope: Wave VM worker observability.

## Original request

The operator repeatedly saw only:

```text
awaiting provider response (call 5) · last progress 13s ago · snapshot: indexed, 8/8 reads used, 0 repeated · correction: unused
── Live draft · untrusted · call 5 ──
No public text yet
```

and said (paraphrased from the session of 2026-12-14): they want to see everything happening — the call to the model and the answer — not just a phase line. Via the scope questionnaire the operator chose **full live transcript in the viewer** and **keep credential redaction**.

## Why the old view was empty (established by code inspection)

- `scripts/vm-provider.mjs` forwarded only `text_delta` events; `toolcall_delta` fragments were accumulated for validation but never displayed; reasoning was never forwarded.
- `scripts/vm_draft.py` `_UNSAFE` blocked any line containing braces, brackets, angle brackets, backticks, backslashes, controls or credential-looking words, and suppressed the rest of the call after one blocked line.
- The request payload was never published; the decoded proposal reached the operator only through the authoritative result after capture.
- At call 5 with 8/8 reads used the model is emitting a tool call (check, service or final proposal), which the old preview never shows. "No public text yet" was the expected display for a healthy worker, not a stall.

This overturns the recorded "never preview tool arguments, reasoning or CLI envelopes" invariant. The operator owns the plan of record; `specification.md` (VM live transcript paragraph), `product.md` (VM live transcript paragraph) and `AGENTS.md` were updated first, on 2026-12-14, before any code change.

## Design of record

The private nonblocking preview pipe becomes a typed transcript channel. Full contract in `specification.md`; summary:

- Frames `[call, mode, chunk]`, chunks ≤ 64 characters, empty chunk terminates an entry. Call markers `[call, 'native'|'cli', '']` reset the transcript per call.
- Modes: `request`, `reasoning`, `text`, `tool`, `proposal`, `check`, `check_return`, `service`, `service_return`.
- `vm-provider.mjs` streams reasoning deltas, text deltas and completed tool calls (name + raw wire arguments at `toolcall_end`). The broker publishes the request (system + payload) before the provider subprocess, the assistant message content as `proposal` after stream decoding and **before** proposal validation (rejected replies stay visible), and check/service frames around guest checks and interactive exchanges.
- Redaction replaces suppression: `vm_evidence.sanitizer` (known credentials from the attempt's provider snapshot, PEM/header/assignment/token shapes, URL userinfo, host paths) plus control and bidi stripping. Structured content renders with `[redacted]`/`[host-path]` masks.
- Bounds: per-entry 16384 (request/proposal/tool), 8192 (text/reasoning), 4096 (check/service); whole transcript 48000 characters; overflow discards and marks `truncated`, never splices. Snapshot `vm-draft.json` shape `{attempt, call, sequence, entries: [{kind, text}], truncated}`, mode-600 atomic replace. `finalOnly` retired.
- Renderer `lib/vm-draft.ts`: heading `── Live transcript · untrusted · call N ──`, labelled entry kinds, wrapped `│ ` content lines, `No activity yet` when empty. Consumers (`scripts/worker-view.ts`, `agent-list.ts` attemptDetail) keep their signatures, scroll, stale/terminal and digest/call/sequence guards.

## Invariants preserved

- Transcript content never enters `vm-progress.json` (trusted milestones only), ACP capture, telemetry, graph decisions, provider input or settlement. Display grants no authority; the supervisor treats everything shown as untrusted data, never instructions.
- Observer errors, slow/absent/blocked viewers never affect provider requests, deadlines, candidate bytes or capture. Lossy pipe semantics: drop on overflow, never wait, never splice.
- Credentials are never rendered raw: known-secret replacement happens on complete lines/buffers before publication; redaction is tested before truncation with synthetic credentials.
- Guest execution output stays in the authoritative result and retained evidence; the transcript covers the provider loop (requests, replies, checks, services).
- No new model calls, retry rules, timeout changes, graph transitions or settlement authority. No live spend to prove this work order.

## Acceptance checks

- [x] Red test first: a loopback native provider emits reasoning deltas, public text and a tool call with arguments behind test barriers; each is readable in the shared renderer **before** the call completes, labelled by kind; the `request` entry is visible while the provider is waiting, before the first response byte.
- [x] CLI route: request visible before completion, proposal envelope visible after completion; provider argv, payload, deadlines, candidate bytes and settlement identical with preview enabled vs disabled.
- [x] A rejected proposal is still visible as a `proposal` entry; the rejection milestone and correction budget are unchanged.
- [x] Redaction: synthetic credentials split across chunks, PEM keys, Authorization/Cookie headers, bearer and `sk-` tokens, URL userinfo, host paths, terminal escapes and bidi overrides are masked or stripped; structured JSON and code are displayed. Known credentials from the attempt's provider snapshot never render.
- [x] Bounds: per-entry and whole-transcript overflow mark `truncated` and discard; a blocked writer disables preview without stalling the provider.
- [x] Stale/duplicate/terminal: previous-call frames, post-finish frames and digest mismatches are ignored; reconnect reads the latest snapshot without duplicates; failed attempts show the incomplete transcript.
- [x] Focused offline gate: `PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/{vm-snapshot,vm-catalog,runtime-watch,live-view,herdr-worker-liveness,worker-view,package-artifact,package-docs,vm-providers,vm-tools}.test.ts`, `python3 -I -B test/support/vm/test_dispatch.py -v -k MandatoryVM`, `npm run typecheck`, `git diff --check`. Report exact counts and remaining gaps; live provider behavior stays unverified unless separately authorized.

## Existing tests that change contract

- `test/support/vm/test_dispatch.py::test_draft_is_lossy_private_and_line_gated` — suppression assertions become redaction assertions; `finalOnly` assertion retired.
- `test/support/vm/test_dispatch.py::test_cli_preview_final_only_and_request_parity` — CLI now publishes request/proposal entries; parity assertions stay.
- `test/vm-catalog.test.ts` draft-provider fixture — the task text now appears in the `request` entry (that is the point); known-credential masking assertions stay.
- `test/live-view.test.ts` — snapshot writers move to the entries shape; heading and empty-state text updated.

## Verification (2026-12-15)

Implementation lives as working-tree edits to tracked `lib/vm-draft.ts` and `scripts/vm_draft.py` (streaming raw-buffer redaction), `scripts/vm-provider.mjs`, `lib/vm/transfer.py` and the tests. The new gap tests caught two real bugs, both fixed: (1) a PEM credential leak — the streaming sanitizer re-sanitized already-sanitized text line-by-line, so a private key's `BEGIN` line was masked but its body and `END` line leaked; fixed by re-sanitizing the accumulating raw buffer so multi-line patterns match. (2) A name collision — the buffer dict named `raw` shadowed the `for raw in reader:` loop variable, throwing a silently-caught `TypeError` that killed the listener after only the `request` entry; renamed `rawbuf`.

Implemented test names (the design section above used planned names): `test/support/vm/test_dispatch.py::test_transcript_is_lossy_private_and_redacted`, `::test_cli_transcript_request_and_proposal_parity`, `::test_rejected_proposal_stays_visible`, `::test_transcript_redacts_credential_shapes_and_bounds_total`; `test/vm-catalog.test.ts` draft-provider fixture asserts `→ request.*payload` is visible during streaming.

### Offline gate (fresh runs on this tree)

- Focused Node VM gate (`scripts/test-isolated.sh`, the VM/live/package files): **87 pass, 0 fail, 0 skip**.
- Python `MandatoryVM`: **29 tests OK**. Full Python VM discover: **81 OK, 17 opt-in skips, 0 fail**.
- `npm run typecheck`: clean. `git diff --check`: clean.
- Full Node suite (`PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/*.test.ts`): **863 tests, 861 pass, 0 fail, 2 opt-in skips** — green (evidence `full-suite.log`). The skips need a real Herdr workspace. With the **default `/tmp` scratch** the same suite shows **7 failures** (evidence `full-suite-tmpscratch.log`), all AgentFS containment tests (`test/agentfs-sandbox.test.ts` credential-symlink/write-refusal, failure-bundle retention, pi-configuration isolation): AgentFS passes `/tmp` writes through to the host, so a test asserting a write is *refused* fails when scratch is inside `/tmp` (e.g. `test/agentfs-sandbox.test.ts:108` `Expected "actual" to be strictly unequal to: '0'`). `scripts/test-isolated.sh` documents this and prescribes scratch outside `/tmp`; under `PI_TEST_SCRATCH="$HOME"` all 7 pass. Host conditions, not code defects; no assertion weakened. **Correction:** an earlier note this session cited "787 pass / 29 fail / 13 skip" — that figure was wrong; the measured counts are 861/0/2 with the prescribed scratch and 854/7/2 with default `/tmp` scratch.

### Release checks (authorized m00301, run 2026-12-15; evidence `agent-output/vm-full-transcript-release-2026-12-15/`)

- `npm pack --dry-run --json --ignore-scripts`: exit 0, **130 packed entries**, `@dpugliese/pi-agent-wave` 0.2.0.
- `npm publish --dry-run --json --ignore-scripts`: exit 0.
- Node-only installation rehearsal (`test/package-install-rehearsal.test.ts`): **1 test, 1 pass, 0 fail, 0 skip**.
- Bun package checks: **50 pass, 0 fail** across 8 files (bun **1.4.5**, installed via the official prebuilt-binary script into `~/.bun/bin`, independent of nvm). Run from `extensions/pi-agent-wave/` so test discovery does not pick up stale `agent-output/validation-*/fixture/` repo copies (a bare repo-root `bun test <paths>` treats them as substring filters and runs the fixture copies too, whose stripped README/product.md cause ENOENT). `brew install bun` was abandoned: no bottle exists for this macOS, so it compiles LLVM/rust/bun from source (1+ hour, 322 build failures in 30 days).

### Live VM matrix (authorized m00301; evidence `agent-output/production-acpx-worker-backend/vm-matrix-ScAy09/`, Dec 15 08:11)

- **PASSED on all three paid routes**: pi=`alibaba/deepseek-v4.1-flash`, codex=`openai-codex/gpt-6.3-astra`, claude=`claude-code/claude-opus-4-7`.
- Each route JSON is written (exclusive `wx`) only after `verifyRun` asserts `terminal=true`, `finalStatus='terminal'`, `failures=[]`, every operation `completed`, and `dispatches`/`collects`/`completions` equal the node count (**4 each**), with a distinct `cancelledRunId` proving durable cancellation.
- `productionSourceSha256=7a7fabb7353b8a3f7caefd25722d0559894eb7c1d077194944b3376e1a759325` equals the current `productionSourceDigest(root)` — the matrix validated this exact source; the gate also refuses if production sources change mid-run.

### Remaining gaps / not done

- Live **reasoning is display-only**: it streams to the transcript but is not part of the retained capture, so it is not replayable after settlement (request/text/tool/proposal are retained).
- No commit, push or merge performed; changes are uncommitted working-tree edits. Other modified files in the tree (`retry.ts`, `store.ts`, `vm_broker.py`, `product.md`, etc.) are pre-existing work, not part of this change.
