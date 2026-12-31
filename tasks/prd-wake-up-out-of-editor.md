# PRD: Keep Wave's supervisor messages out of the input area and history

## Introduction

**Status: implemented and shipped.**

> **2026-12-31 status audit (offline, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Status corrected from the 2026-12-17 proposal. Wave no longer calls `pi.sendUserMessage`: worker-result wake-ups, both contracts and the `/graph resume` prompt are `pi.sendMessage` custom messages (`customType: "delegate-graph"`, `lib/supervisor-messages.ts`). They never enter the `Follow-up:` list and are never recalled to the editor by Escape or Up-arrow; a dropped wake-up is resubmitted once and then held for the operator's next prompt; nothing is submitted during compaction. Fresh offline verification on this revision: `node --experimental-strip-types --test test/supervisor-message-delivery.test.ts test/supervisor-messages.test.ts test/capability-output-tools.test.ts test/capability-input.test.ts` passed 59/59 (0 failed, 0 skipped); automatic-collection custom-message tests also passed (`node-wake-extra.log`, 80 pass / 80 tests). All 84 checkboxes in this document were already `[x]` (0 unchecked). The proposal text below is kept as historical record as of 2026-12-17. Written 2026-12-17 against `f8d6f15` on `main`. It replaces `tasks/prd-escape-safe-worker-dispatch.md`, which targeted Herdr `pane run` and would not have fixed the symptom below.

Wave talks to the supervising model by sending it messages. Today all four kinds are sent with `pi.sendUserMessage`, so Pi treats them as text the operator typed:

| # | Message | Site (`extensions/pi-agent-wave/`) |
| --- | --- | --- |
| 1 | Worker-result wake-up (`[delegate-graph] worker result captured …` / `… not captured …`) | `index.ts:976`, text from `lib/auto-collect.ts:captureMessage` and `failureMessage` |
| 2 | `/delegate` supervisor contract | `index.ts:1759` |
| 3 | Resource-preparation contract | `index.ts:1762` |
| 4 | `/graph resume` prompt | `index.ts:1839` |

The operator-visible defect, reported with a real example of message 1:

- **Input area.** A wake-up queued behind a running turn is shown as `Follow-up: …`, and Escape moves the whole text, retained answer included, into the editor (Pi 1.8.0 `interactive-mode.js:2596-2598`, `:4141-4144`).
- **History.** Whenever Pi re-renders a session it adds every user-role message to the editor history (`interactive-mode.js:3400-3401`), so Up-arrow recalls Wave's messages.

The fix is to send these as Pi **custom messages** (`pi.sendMessage`), which the model still receives as user-role content (`core/messages.js:97`) but which Pi never puts in the follow-up text list or the editor history.

### What is measured and what is not

A headless probe drove both delivery paths through real Pi sessions (1.8.0 and 0.84.1) with a scripted provider and no network. Script and logs: `agent-output/supervisor-custom-messages/` (`probe.mjs`, `probe-pi-1.8.0.log`, `probe-pi-0.84.1.log`; private, not packaged).

Measured on Pi 1.8.0:

- **Idle:** a custom message with `triggerTurn: true` starts a run; `message_start` fires with `role: "custom"`, the `customType` and the `details` passed in.
- **Behind a running turn:** the custom message is delivered after the current assistant message. While queued it is invisible: `pendingMessageCount` is 0 and the follow-up text list is empty.
- **Escape (simulated as `clearQueue()` + `abort()`):** a queued custom message is dropped with no trace. Today's user message is dropped too; its text is what `clearQueue()` returns for the editor.
- **Abort without clearing the queue:** the custom message stays queued and is delivered during the next user turn.
- **Manual compaction:** the user path is refused (`Cannot submit a prompt while compaction is in progress…`). The custom path is not refused; it starts a model run concurrently with the summarisation call. The message survived in both orderings tried.
- **No credential:** the user path throws `No API key found`. The custom path starts the run, fires `message_start`, then ends with an assistant message whose `stopReason` is `error`; no model call is made.

Not measured, read from code only or unknown:

- The editor and Up-arrow history in a live terminal session. The probe is headless.
- Auto-compaction (by code reading it runs inside a run), tree navigation with a branch summary, and a session with no model selected.
- `deliverAs: "nextTurn"` for custom messages.
- Sites 2-4. The probe exercised only the wake-up shape.

## Goals

- None of the four messages can reach the editor, the `Follow-up:` line or the Up-arrow history.
- The supervising model receives the same text as today, byte for byte.
- A wake-up is recorded delivered only once Pi has started it and the run that carried it did not end in a provider error.
- A wake-up Pi drops is resubmitted once, then held until the operator acts. It is never lost and never recorded delivered.
- No wake-up is submitted while Pi is compacting.
- Wake-ups appear in chat as a compact line that expands to the full text.
- Pi 1.8.0 becomes the only supported and tested Pi version.

## User Stories

### US-001: Record the new delivery contract in the plan of record

**Description:** As a maintainer, I want the specification to describe custom-message delivery before any code changes, so that the implementation follows a recorded decision.

**Acceptance Criteria:**

- [x] `specification.md` no longer states that the supervisor is woken with `pi.sendUserMessage` (`:295`) or that acknowledgement is the `input` / `before_agent_start` event within `WAKE_ACK_TIMEOUT_MS` (`:1689-1700`)
- [x] `specification.md` states: delivery through `pi.sendMessage`, acknowledgement at `message_start`, the provider-error rule, the drop rule (one resubmission, then hold), and the compaction hold
- [x] `specification.md:1810` and `:1842` name Pi `1.8.0` instead of `0.84.1`/`0.84.2`
- [x] `product.md:147` no longer says the contract is sent "as a user message through `pi.sendUserMessage`"
- [x] This commit changes no file under `extensions/pi-agent-wave/`
- [x] `git diff --check` passes

### US-002: Move the supported Pi version to 1.8.0

**Description:** As an operator running Pi 1.8.0, I want Wave built, typechecked and rehearsed against the version I run, so that its compatibility claim is true.

**Acceptance Criteria:**

- [x] `extensions/pi-agent-wave/package.json` `devDependencies` pin `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` at `1.8.0`; `package-lock.json` matches
- [x] `npm run typecheck` passes with no cast, `any` or ignore directive added. A trial run against 1.8.0 types reported these errors, which must be resolved: `cmux-session.ts:151` and `index.ts:1790` (`prompt` does not exist on `BeforeAgentStartEvent`), `index.ts:1264` and `:1283` (`ExtensionContext` is missing `tools`, `executeTool` of `ExtensionToolContext`)
- [x] `cmux-session.ts` sends the `prompt-submit` hook with a `prompt` field only when `event.messageType === "user"`; for a run started by a custom message it sends the hook with no `prompt` field
- [x] `test/cmux-session.test.ts` covers both cases
- [x] `test/package-install-rehearsal.test.ts` rehearses exactly `["1.8.0"]` and passes
- [x] `test/package-docs.test.ts` requires `1.8.0` in the README and no longer requires `0.84.1` or `0.84.2`
- [x] `README.md:207`, `README.md:365` and `extensions/pi-agent-wave/README.md:59` name Pi `1.8.0` only
- [x] The Node requirement of Pi 1.8.0 (`>=22.19.0`) is stated wherever the READMEs list requirements
- [x] The JetBrains Air rows state the Pi version their rehearsal actually used; no Air claim is made for Pi 1.8.0
- [x] Full isolated suite passes

### US-003: One supervisor message type with a compact renderer

**Description:** As an operator, I want each Wave message to appear as one or two lines I can expand, so that a 16 KiB retained answer does not flood the chat.

**Acceptance Criteria:**

- [x] All four messages use `customType: "delegate-graph"`, `display: true`, and a `details.kind` of `worker-result`, `worker-result-failed`, `supervisor-contract`, `resource-preparation` or `resume`
- [x] `details` carries the identifiers the renderer and the acknowledgement need (`runId`; for wake-ups also `operationId`, `node`, `attemptKey`, candidate id and kind, answer byte count) and no credential or host path
- [x] A renderer registered with `pi.registerMessageRenderer("delegate-graph", …)` shows, when collapsed, at most two lines: the kind, the short run id, the node, and for a captured result the candidate kind and answer size
- [x] When expanded (`options.expanded`, the `app.tools.expand` binding, `ctrl+o` by default) it shows the full message text
- [x] Terminal control sequences in the retained answer are stripped before rendering; a test feeds an answer containing an escape sequence and asserts none reaches the rendered lines
- [x] `content` is unchanged from today's text: a test asserts `captureMessage` and `failureMessage` output is byte-identical before and after
- [x] A test renders the component to lines for each `details.kind`, collapsed and expanded
- [x] Typecheck passes
- [x] Verify in a live Pi 1.8.0 terminal session (see US-010). This is a terminal UI, so the browser check from the `check-component` skill does not apply

### US-004: Deliver wake-ups as custom messages, acknowledged when they start

**Description:** As an operator, I want worker-result wake-ups to stay out of my input area and history, and to be recorded delivered only when the model has really been given them.

**Acceptance Criteria:**

- [x] `index.ts` sends wake-ups with `pi.sendMessage(…, { triggerTurn: true, deliverAs: "followUp" })`; `pi.sendUserMessage` is no longer called for them
- [x] A wake-up is acknowledged by a `message_start` event whose message has `role: "custom"`, `customType: "delegate-graph"` and the wake-up's `details.attemptKey`. Matching is by attempt key, not by message text
- [x] The `input` and `before_agent_start` acknowledgement handlers (`index.ts:1789-1790`) are removed
- [x] `markCollectionNotified` runs only after acknowledgement and after the provider-error check of US-007
- [x] A wake-up submitted while the session is idle that sees no `message_start` within `WAKE_ACK_TIMEOUT_MS` is treated as not delivered and retried with the existing backoff (`WAKE_RETRY_FLOOR_MS` to `WAKE_RETRY_CEILING_MS`)
- [x] A wake-up queued behind a running turn is not timed out and not resubmitted while that turn runs; it resolves at `message_start` or when the run settles without it (US-006)
- [x] Waiting for a queued wake-up does not keep a sweep open for the length of the turn, and does not delay capture or delivery of other attempts
- [x] A superseded attempt or a run that is no longer active is still marked notified without a message
- [x] The one-line `ctx.ui.notify` on delivery is kept
- [x] No schema change: `CURRENT_SCHEMA_VERSION` is unchanged
- [x] `test/auto-collect.test.ts` and `test/auto-collect-e2e.test.ts` are rewritten for the new signal; no assertion about what is proved is removed
- [x] Typecheck passes

### US-005: Hold wake-ups while Pi is compacting

**Description:** As an operator, I want no wake-up to start a model run while Pi is summarising the session, so that Wave never runs in a state Pi's own prompt path forbids.

**Acceptance Criteria:**

- [x] A hold starts at `session_before_compact` and ends at `session_compact` or `session_compact_failed`
- [x] The hold also ends whenever `ctx.isIdle()` is observed true, so a missed end event cannot hold wake-ups forever (on Pi 1.8.0 `isIdle` is false while compacting)
- [x] While held, a pending wake-up is not submitted, is not recorded delivered, and spends no retry backoff
- [x] After the hold ends, the wake-up is submitted on the next sweep
- [x] A real-session test starts a manual compaction, makes a wake-up pending, and asserts no `message_start` for it and no extra model call until `session_compact`
- [x] Typecheck passes

### US-006: Resubmit a dropped wake-up once, then hold it

**Description:** As an operator, I want a wake-up I discarded with Escape to come back once on its own and then wait for me, so that it is neither lost nor fighting me.

**Acceptance Criteria:**

- [x] A wake-up is "dropped" when it was queued behind a running turn and that run reaches `agent_settled` with no `message_start` for its attempt key
- [x] The first drop: the wake-up is resubmitted automatically after `WAKE_RETRY_FLOOR_MS`, subject to the compaction hold
- [x] The second drop of the same attempt: no further automatic submission in this session. One `ctx.ui.notify` line names the run and node and says the result is waiting
- [x] A held wake-up is released when a run started by an operator prompt is active, and is delivered as a follow-up to that run
- [x] A held wake-up stays pending in the store (`collection_notified_at IS NULL`), so the existing replay at `session_start` delivers it after a restart
- [x] The sweep report distinguishes a held wake-up from an unacknowledged one
- [x] A late start of an earlier copy (abort without clearing the queue) acknowledges the attempt; at most one duplicate message can result, and the test names that case
- [x] A real-session test covers: drop then automatic resubmission and delivery; two drops then hold; release on the next operator prompt
- [x] Typecheck passes

### US-007: A run that ends in a provider error is not a delivery

**Description:** As an operator whose credential has expired, I want the wake-up to stay pending until the model has actually answered, so that a run is not silently stalled.

**Acceptance Criteria:**

- [x] After `message_start` for a wake-up, delivery is recorded only when an assistant message without `stopReason: "error"` follows it
- [x] If the run ends with a provider error, the wake-up is not recorded delivered and is not sent again; the message is already in the transcript
- [x] It is recorded delivered at the next assistant message in that session that completes without error
- [x] One `ctx.ui.notify` line reports that the result is waiting because the model call failed
- [x] A real-session test uses a provider with no credential and asserts: `message_start` seen, `collection_notified_at` still null, exactly one copy of the wake-up in the transcript, then delivery recorded after a later successful turn
- [x] Typecheck passes

### US-008: Send the `/delegate` and `/graph resume` messages as custom messages

**Description:** As an operator, I want the supervisor contract, the resource-preparation contract and the resume prompt kept out of my history too.

**Acceptance Criteria:**

- [x] `index.ts:1759`, `:1762` and `:1839` send through `pi.sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"`
- [x] No `pi.sendUserMessage` call remains in `extensions/pi-agent-wave/*.ts` or `lib/`; a test greps for it
- [x] `supervisorContract` and `resourcePreparationContract` output is byte-identical to today's; a test asserts it
- [x] Issued while the session is idle, each starts a run at once, as today
- [x] Issued while a turn is running, each is queued as a follow-up instead of failing
- [x] A dropped message of these kinds follows the US-006 rule; its pending state lives in memory only and ends with the session
- [x] Every test double that supplies `sendUserMessage` for these paths supplies `sendMessage` instead
- [x] Typecheck passes

### US-009: Real-session regression for the reported symptom

**Description:** As a maintainer, I want a test on a real Pi session that fails on today's code, so that the defect cannot come back unnoticed.

**Acceptance Criteria:**

- [x] `test/supervisor-message-delivery.test.ts` drives a real Pi 1.8.0 `AgentSession` with a scripted provider, a temporary agent directory and an in-memory session; no network, no real credential
- [x] With a wake-up queued behind a running turn, `clearQueue()` returns no text for it (this is the text Pi would put in the editor)
- [x] No message with `role: "user"` in the session carries any of the four Wave messages
- [x] The model's context contains the wake-up text exactly once after delivery
- [x] The file is captured failing on `f8d6f15` behaviour before the fix, and that failure output is kept under `agent-output/supervisor-custom-messages/`
- [x] The test sets `DELEGATE_GRAPH_DB` and `PI_CODING_AGENT_DIR` to temporary paths
- [x] Typecheck passes

### US-010: Observe the fix in a live terminal session

**Description:** As the operator who reported the defect, I want to see in my own Pi window that the text no longer reaches the input area or the history.

**Acceptance Criteria:**

- [x] In a Pi 1.8.0 terminal session with this checkout loaded, a worker result arrives while the supervisor is mid-turn: no `Follow-up:` line shows the wake-up
- [x] Escape during that turn leaves the editor empty
- [x] After restarting or resuming the session, Up-arrow in the editor recalls no Wave message
- [x] The wake-up appears in chat as the compact line and expands with `ctrl+o`
- [x] A screenshot or terminal capture of each point is kept under `agent-output/supervisor-custom-messages/`
- [x] If a paid model is used, the run has explicit operator authorization; a locally registered scripted provider needs none

### US-011: Synchronize the documentation and the gate record

**Description:** As a reader of the READMEs, I want them to describe what Wave now does.

**Acceptance Criteria:**

- [x] `extensions/pi-agent-wave/README.md:702` describes custom-message delivery, the compact display, the drop rule and the compaction hold
- [x] The README states the behaviour change of US-007: a wake-up after a failed model call waits for the next successful turn instead of being retried on a timer
- [x] `AGENTS.md` records the new gate: counts, skips and source revision from the run actually made, and what was not run
- [x] `test/package-docs.test.ts` passes
- [x] `git diff --check` passes

## Functional Requirements

- FR-1: Wave must not call `pi.sendUserMessage` anywhere in shipped code.
- FR-2: Every message Wave sends to the supervising model must be a custom message with `customType: "delegate-graph"`, `display: true` and a `details.kind`.
- FR-3: The `content` of each message must be byte-identical to the text sent today.
- FR-4: A wake-up must be acknowledged only by a `message_start` event carrying its `details.attemptKey`.
- FR-5: Delivery must be recorded (`markCollectionNotified`) only after FR-4 and after an assistant message without `stopReason: "error"` has followed.
- FR-6: A wake-up queued behind a running turn must not be timed out or resubmitted while that turn runs.
- FR-7: A wake-up whose run settles without starting it must be resubmitted once automatically. After a second drop it must be held until a run started by an operator prompt is active, or until the session restarts.
- FR-8: No wake-up may be submitted between `session_before_compact` and the matching `session_compact` or `session_compact_failed`. Observing `ctx.isIdle() === true` must also end the hold.
- FR-9: A held or unacknowledged wake-up must stay pending in the store so that `session_start` replays it.
- FR-10: The renderer must show at most two lines when collapsed and the full text when expanded, with terminal control sequences stripped from worker output.
- FR-11: `details` must never contain a credential or a host path.
- FR-12: The change must add no schema migration.
- FR-13: Pi `1.8.0` must be the only Pi version named in `package.json` `devDependencies`, both READMEs, `specification.md`, the docs test and the installation rehearsal.
- FR-14: Displaying a message must grant nothing: the retained answer stays evidence for the supervisor to judge, and no decision, retry or successor may follow from rendering or from delivery.

## Non-Goals

- No change to what a wake-up says, to `WAKE_ANSWER_BYTES`, or to the `op=decide` template.
- No change to graph topology, retry budgets, evidence gates, model policy or the `/delegate`, `/graph`, `delegate_graph` contracts.
- No fix for other extensions that inject user messages (`remote-pi`, `pi-agent-goal`, `billion-context-pi`).
- No support for Pi `0.84.x` after this change, and no claim for Pi versions newer than `1.8.0` (npm `latest` was `1.10.0` on 2026-12-17).
- No new JetBrains Air rehearsal. Air rows keep the Pi version they were rehearsed on.
- No automatic re-trigger on a timer after a provider-error run (US-007 is a deliberate change from today's retry).
- No durable pending state for the three command-triggered messages.
- The Herdr `pane run` dead-code cleanup from the superseded PRD is dropped, not carried over. The superseded text is kept privately at `agent-output/supervisor-custom-messages/superseded-prd-escape-safe-worker-dispatch.md`.

## Design Considerations

- Collapsed line, captured result: `[delegate-graph] worker result captured · run 879e592b · thinker_plan · research · 507 bytes`, followed by the expand hint Pi supplies.
- Collapsed line, failure: `[delegate-graph] worker result not captured · run … · <node> · <reason, truncated>`.
- Collapsed line, contracts and resume: kind, short run id and graph.
- Pi's default rendering for a custom message is a `[customType]` label followed by the whole content as Markdown; the registered renderer replaces it.
- `lib/live-stream.ts:stripAnsi` already exists for control stripping.

## Technical Considerations

- **Extension API on Pi 1.8.0.** `pi.sendMessage` returns `void` and reports a failure only to Pi's error handler, like `sendUserMessage`; its return proves nothing. `ctx.hasPendingMessages()` counts only user-text queues and is false for a queued custom message.
- **`before_agent_start` is not a usable signal.** On 1.8.0 it fires for a custom-started run with `messageType: "custom"` and no `prompt`, and does not fire at all for a custom message queued behind a running turn.
- **Sweep shape.** `deliverPending` (`lib/auto-collect.ts:445`) awaits `deps.deliver` inside the sweep's `Promise.all`. A wake-up queued behind a long turn must not hold that await open; pending submissions need their own in-memory registry resolved by session events.
- **Releasing a held wake-up.** Submitting at the operator's `input` event can race the start of the operator's own run; submit once that run is active. `deliverAs: "nextTurn"` may be a simpler carrier (Pi injects such messages beside the next user prompt, `agent-session.js:1596-1599`), but it was not probed and its `message_start` behaviour is unknown.
- **Abort without clearing the queue.** Wave cannot tell this from a drop, so the single resubmission can produce one duplicate message. A duplicate message never duplicates work.
- **cmux hook.** `cmux-session.ts` forwards `before_agent_start` as `prompt-submit` and `agent_end` as `stop`, and only when `CMUX_SURFACE_ID` is set. For a run started by a custom message it fires `prompt-submit` with no `prompt` field. That is what already happens at runtime on Pi 1.8.0 (`event.prompt` is undefined there and JSON drops it), and it keeps every `stop` paired with a `prompt-submit`. One consequence: the `/delegate` contract text is no longer forwarded to cmux as a prompt. What cmux does with either hook is unverified; cmux is not installed on the authoring host. Decided by the author on 2026-12-17 because the operator uses Herdr, not cmux.
- **Test doubles.** 22 files under `test/` and `test/support/` reference `sendUserMessage`. Registering a renderer at extension load also means every fake `ExtensionAPI` needs `registerMessageRenderer`.
- **Typecheck trial.** The four errors listed in US-002 came from a path-mapped trial in which part of `pi-ai` 0.84.1 was still resolved. Treat the list as indicative, not complete.
- **Installation rehearsal.** It reaches npm, which `AGENTS.md` permits, and needs Node `>=22.19.0` (host has `v24.21.0`).
- **Real-session tests.** Pi 1.8.0 ships a scripted provider at `@earendil-works/pi-ai/providers/faux`; the probe shows how to wire it. `AGENTS.md` requires real reachable dependencies over fixtures.
- **Constraints from `AGENTS.md`.** Tests use temporary agent directories and `DELEGATE_GRAPH_DB`; user notification is `ctx.ui.notify` only; no casts or ignore directives; no commit, push or publish without an explicit request.

## Success Metrics

- Zero `pi.sendUserMessage` calls in shipped code.
- In the live check, zero Wave messages recalled by Up-arrow and zero characters placed in the editor by Escape.
- The model context holds each wake-up exactly once in every tested ordering except the documented abort-without-clear case, which holds at most two.
- No wake-up is recorded delivered in the no-credential test until a successful turn.
- Full isolated suite: 0 failures, with the same two opt-in skips as the current gate.

## Open Questions

1. After a provider-error run (US-007), should Wave ever re-trigger a turn by itself, for example once after a successful `/login`? This PRD says no.
2. Should the three command-triggered messages (US-008) get durable pending state, so a dropped contract survives a restart? This PRD says no.
3. Does auto-compaction emit `session_before_compact` early enough for the hold in US-005? Read from code only; US-005's test should cover it if a scripted provider can trigger it.
4. Should Pi `1.10.0` be rehearsed alongside `1.8.0`? Out of scope here by the operator's choice of "1.8.0 only".

## Quality Gates

Run from the repository root with the isolated-suite prerequisites in `AGENTS.md`. The first command is the focused gate; the second is the full suite. Never point tests at the operator's real Pi home or graph database.

```sh
(cd extensions/pi-agent-wave && scripts/test-isolated.sh test/supervisor-message*.test.ts test/auto-collect*.test.ts)
extensions/pi-agent-wave/scripts/test-isolated.sh
(cd extensions/pi-agent-wave && npm run typecheck)
git diff --check
```

Separately, and reported separately: the Node-only installation rehearsal on Pi 1.8.0 (`node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts`), the pack and publish dry-runs, and the live terminal check of US-010. Bun package checks and the offline VM gate are recorded as not run if their prerequisites are absent.
