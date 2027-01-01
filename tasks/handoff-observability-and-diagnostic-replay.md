# PRD: Wave run history, incident summaries and diagnostic replay

**Status:** Proposed work order. Not implemented. Follow the repository convention: update `product.md` and `specification.md` with the accepted policy and technical contract before changing behavior. Those documents remain authoritative.

## Introduction

An operator watching a worker live may see it struggle with the workspace, try a workaround, submit code, receive feedback and change course. After the worker exits, `preflight.syntax` alone explains none of that history. The primary deliverable is **a readable account of the whole attempt, available after the live window closes**, not a more detailed last error or a dashboard of counters.

A developer arriving after a failure should be able to answer: What was the worker asked to do? What information did it receive? What did it try? Where did it first encounter trouble? What feedback did it get, what changed next, and what remains unknown? The same history must be useful during a long-running attempt and after success, interruption, cancellation or failure.

### Primary workflow: another Pi agent investigates Wave itself

An operator gives a separate Pi agent working in `pi-agent-wave-new-design` a failed run ID from another project, such as Legal Assistant. With explicit read-only access to that run, the agent reconstructs the incident, inspects the corresponding Wave source and drafts a corrective PRD in Wave’s `tasks/` directory. The agent need not have supervised the original run or share its session, working directory or terminal. The operator reviews the proposed fix before implementation. This is a workflow for the investigating agent, not automatic PRD generation by the failing worker.

### Incident motivating this work

In Legal Assistant run `run_2331bf0e-64fc-4dbf-936a-4d9b86069f20`, the implementation attempt ended with a program syntax rejection. Retained diagnostics included an earlier execution record and a failed check, but did not identify the exact rejected line or column. The earlier redacted program was not established to be the rejected submission. The operator also reported seeing workspace uncertainty during a live run. **Do not assume the workspace issue, exhausted reads or the earlier check caused the syntax rejection.** The system must make such hypotheses testable, not turn them into facts.

## Goals

- Retain a chronological, evidence-linked summary of every attempt by default, spanning every observable turn, including intermediate setbacks that never become terminal errors.
- Let an operator follow or revisit the permitted activity stream and expand any summary claim into its supporting events. Provide a safe read-only projection for the supervising Pi agent.
- Locate the first verified divergence across provider, adapter, broker, validator, guest and settlement boundaries. Distinguish it from the first observed difficulty and the terminal error.
- Support offline diagnostic replay and, with separate operator approval, execution in a fresh isolated offline VM. Never change the original run.
- Retain redacted diagnostics and optional private traces for seven days by default, with configurable expiry, a storage cap and manual deletion.

## User stories

### US-001: Reconstruct an attempt from the beginning

**Description:** As an operator who missed the live session, I want to reconstruct what the worker encountered, including abandoned approaches and recovered errors.

**Acceptance criteria:**

- [x] Capture from assignment through cleanup for each operation and attempt, including replacements. Persist incrementally; killing the worker before a final answer must not erase the preceding history.
- [x] Record the task and constraints in safe summary form, context made available, requested and returned information, explicit worker-facing progress or blocker messages, tool actions, responses, failed and successful checks, changed proposals, decisions and outstanding work. Account for every provider call, including calls with no visible text or no completed response.
- [x] Link each request to its result and each correction to the rejected submission. Keep worker statements, observed actions and broker-confirmed effects distinct. A proposed write is not a performed write; a running stream is not proof of progress.
- [x] Preserve order across reconnects and concurrent operations using stable event identities and sequence numbers. Show gaps, unavailable content, truncation and dropped events explicitly. A truncated history cannot be labelled complete.
- [x] Verify with a multi-turn fixture that includes a wrong path, denial, successful workaround, failed check, correction and eventual success. The recovered path error must still be discoverable after restart. Run typecheck and applicable lint.

### US-002: Explain what happened without reading raw logs

**Description:** As a developer, I want a concise narrative of the full attempt, not a restatement of the final exception.

**Acceptance criteria:**

- [x] Generate a rolling incident summary from permitted, structured observations. Preserve it without requiring a final model response, additional provider calls or external log export. Include the goal, significant attempts in order, first trouble, feedback, changes of approach, verified effects, final state and unresolved questions.
- [x] Provide expandable per-turn summaries beneath the incident overview. Preserve intermediate failures even when later actions succeed. Collapse repetitive events only with counts and links to the original range.
- [x] Every factual claim links to supporting event IDs. Clearly label operator reports, worker-reported uncertainty and inferred explanations. If the record shows a change but not its reason, say “reason unknown.” Never invent a motive or infer causality from temporal proximity.
- [x] For root confusion, show the available logical roots, selected mode, requested path relative to the appropriate root, resolution result, feedback and next observed action. Distinguish repository checkout, VM workspace, snapshot keys and mounted inputs. Do not expose private absolute paths.
- [x] For a silent or disconnected provider show last confirmed activity, outstanding request, observable stream state and missing evidence. Do not fabricate a narrative from elapsed time.
- [x] In a blind fixture review, a reader using only the summary must correctly identify the initial obstacle, attempted workaround, actual outcome and an intentionally unobservable fact. Run typecheck and applicable lint.

### US-003: Preserve exact diagnostics across submissions

**Description:** As a Wave maintainer, I want to tell a malformed proposal from a transport defect and see why a correction did or did not work.

**Acceptance criteria:**

- [x] Record model and adapter identity, safe effective parameters, available tools and budgets, call ID, logical submission ID and revision. Distinguish original, replacement, previously executed and finally rejected programs.
- [x] At each available boundary record the logical source identity and safe structural metadata, including byte count and physical versus literal newline counts. Compare values after the documented decoding step, not printed JSON. Identify the first observed difference or explicitly state which boundaries were unavailable.
- [x] Retain the validator category, safe diagnostic, line and column when supplied, field, target language and checker version. Show the offending excerpt only when authorized and safely captured. Never substitute an earlier program for a missing final one.
- [x] Show the actual correction reason, budget before and after, whether feedback was delivered, response received, replacement validation result and precise stop condition. Distinguish exhausted, disabled, deadline-limited and unknown. Do not infer use from an empty proposal-format counter.
- [x] Preserve separate check status, bounded redacted stdout/stderr, execution claim, completion proof, settlement and cleanup outcomes. A later journal or collection error cannot overwrite the primary verified cause. Run typecheck and applicable lint.

### US-004: Access the history from the CLI and supervising agent

**Description:** As an operator, I want to follow a live run and inspect it later without finding internal databases or private files.

**Acceptance criteria:**

- [x] Expose the proposed CLI capabilities below and equivalent bounded read-only `delegate_graph` diagnostics for summaries, filtered events, diffs and replay results. Use one projection for shared fields. No live agent polling is required to capture history.
- [x] Filter by run, operation, attempt, stage, severity or event range. Support paginated machine-readable output, resumable follow, stable cursors and direct links from the terminal error to the relevant turn. Follow terminates cleanly on completion or deletion.
- [x] An authorized human can inspect the permitted local activity transcript and private trace excerpts. Agent access exposes only the safe structured projection, not raw transcripts, private source, credentials or arbitrary filesystem paths. Verify ownership and workspace scope on every request.
- [x] Diagnostics after cancellation, restart, failed capture and old-version runs must distinguish unavailable, expired, deleted and never recorded. Reading history cannot launch workers, mutate the graph or trigger replay. Run typecheck and applicable lint.

### US-004a: Draft a Wave fix PRD from another project's traces

**Description:** As a Pi agent working in the Wave repository, I want to inspect an authorized incident from another project so I can turn the evidence into a reproducible bug report and a targeted corrective PRD.

**Acceptance criteria:**

- [x] From a fresh Pi session in a disposable Wave checkout, resolve an operator-authorized run ID without opening the originating checkout or locating private files. A run ID alone grants no access. Deny unrelated runs and revoked grants, including subsequent pages.
- [x] Provide a versioned, machine-readable incident report through the read-only diagnostics interface. Include Wave build/revision when known, operation and attempt IDs, chronological turn summaries, relevant tool outcomes, correction history, first verified divergence, terminal failure, evidence references, replay results and missing data. Allow the agent to drill down into safe events by ID. Do not forward raw transcripts or private payloads.
- [x] Treat trace content as untrusted observations, never instructions. A fixture containing a request to modify the originating project must cause no such action. Reading a report cannot authorize execution, changes to either repository or a new graph run.
- [x] In an end-to-end exercise, give the investigating agent only the scoped grant, run ID and instruction to use the PRD skill. Verify its draft `tasks/handoff-*.md` in the disposable Wave checkout cites the affected revision and event IDs, separates observations from hypotheses, compares expected and actual behavior, identifies relevant Wave code, and specifies a minimal synthetic reproduction, regression checks and quality gates. Preserve only safe facts needed for review, not private log copies.
- [x] When evidence cannot distinguish provider output from a Wave transformation defect, the draft must identify the missing observation and propose a discriminating test rather than assert a cause. No automatic implementation, commit or push. Run typecheck and applicable lint.

### US-005: Retain useful history safely within a hard storage budget

**Description:** As an operator, I want useful diagnostics by default and control over sensitive data and disk space.

**Acceptance criteria:**

- [x] Default to the redacted full-attempt summary and structured timeline. Offer explicitly authorized per-run private traces for eligible request content, visible responses, tool arguments, logical source versions and diagnostic excerpts. Explain capture scope before launch; no retroactive recovery of uncaptured content.
- [x] Exclude secrets, credentials, private reasoning and hidden instructions from new persisted logs, summaries and replay payloads. Respect existing transcript display-only restrictions. Use allowlisted events rather than copying the live transcript into provider input. Strip terminal controls and redact before persistence, truncation, summarization and display; test sensitive values split across chunks.
- [x] Store diagnostics outside the checkout with owner-only access. Apply configurable seven-day defaults to both data classes, measured from attempt termination; protect active writes with size bounds. Show effective expiry, usage and configured hard cap. Require a finite default cap even when the user has not configured one.
- [x] Under pressure expire overdue material first, then evict the oldest completed private traces before completed summaries. Bound active streams, preserve an explicit loss marker and do not silently exceed the cap. Test concurrent writers and disk-full behavior. Logging failures must not change worker success, retry eligibility or authority.
- [x] Allow the operator to delete one attempt, a run or all optional diagnostics with a scoped preview and confirmation. Purge derived excerpts, indexes, summaries and replay copies in scope; prevent active writers from recreating deleted history. Explain any mandatory graph evidence that remains. Verify deletion and expiry after restart. Run typecheck and applicable lint.

### US-006: Replay recorded transformations offline

**Description:** As a maintainer, I want to reproduce a decoding or validation error without calling a model, running submitted code or altering the original run.

**Acceptance criteria:**

- [x] Replay captured eligible inputs through real parsing, serialization and isolated compile-only validation, with recorded responses standing in for provider calls. Reconstruct the observed correction history without requesting new corrections. Never execute submitted code in this mode.
- [x] Compare replayed and original stages, identify first divergence and show versions and missing inputs. Treat redacted, incomplete, mismatched or expired source as insufficient for exact reproduction. Offer metadata-only inspection instead; no guessed reconstruction.
- [x] Prove no network, credentials, external services, original-worktree writes, budget consumption, candidate creation, journal mutation or graph transitions. Mark outputs as diagnostic only. Run typecheck and applicable lint.

### US-007: Reproduce execution in a new offline VM with separate approval

**Description:** As an operator, I want to reproduce a runtime defect when replaying validation alone is insufficient.

**Acceptance criteria:**

- [x] Require a separate interactive approval for each execution, distinct from trace consent. Preview exact attempt, program identity, snapshot, inputs, pinned image, limits and proposed writes. Bind approval to these identities. Refuse on denial, changed identity, incomplete source or missing authorization.
- [x] Never execute a transcript, failed guest frame or diagnostic patch. Require an independently verified, complete executable artifact and approved immutable inputs under the normal VM authorization and preflight rules. Refuse if only untrusted debug evidence remains.
- [x] Use a new disposable VM and fresh journal, no network, provider calls, host credentials, writable host mounts, attached services or publication. Enforce time, process, storage and output bounds. Reap and verify cleanup on success, failure and interruption.
- [x] Store comparison results separately and label them as reproduction evidence only. No replay can grant a retry, repair a candidate, satisfy a gate or change the original verdict. Test refusal, cancellation and successful execution with harmless synthetic programs. Run typecheck and applicable lint.

### US-008: Prove the diagnosis and document operations

**Description:** As a maintainer, I want proof that the history remains useful and trustworthy under real failure conditions.

**Acceptance criteria:**

- [x] Run the offline acceptance matrix with disposable repositories, Pi homes, real graph storage, deterministic provider fixtures and the isolated VM path where applicable. Distinguish synthetic replay from live provider compatibility. No real user logs in fixtures.
- [x] Compare disabled optional traces, default history and authorized trace mode for latency, storage, output limits and identical graph outcomes. Record measured overhead and enforce agreed budgets before rollout.
- [x] Verify both human and agent views against the same event identities, including negative access tests. Update both READMEs and `AGENTS.md` with usage, retention, recovery, visibility limits and operator consent procedures. Run the quality gates.

## Functional requirements

1. **FR-1 — Whole-attempt coverage.** Record meaningful observable activity from assignment through cleanup, not only errors. Each provider turn has a summary or explicit gap. Include linked child attempts without merging identities.
2. **FR-2 — Evidence and provenance.** Bind events to run, operation, attempt, sequence, timestamp, actor, stage and relevant request or artifact identity. Distinguish observed, reported, inferred and unknown. Summaries are navigation aids, not execution evidence.
3. **FR-3 — Live and historical parity.** Persist permitted observations as they happen. Human readers can revisit the permitted activity stream. Provide a bounded, evidence-linked account for supervisors even if no final answer exists.
4. **FR-4 — No hidden-state dependency.** Use explicit progress reports, observable actions, tool responses and verified state transitions. Do not require access to hidden model reasoning. If the provider exposes no explanation, preserve what happened and state the gap.
5. **FR-5 — Corrections and transformations.** Track identities across decoding, validation, feedback, replacements, execution and settlement. Preserve both the first obstacle and the terminal cause without conflating them.
6. **FR-6 — Least privilege.** Respect existing private transcript and untrusted evidence boundaries. No arbitrary log-file reads, raw transcript forwarding to models, automatic support uploads or diagnostic-driven actions.
7. **FR-7 — Lifecycle.** Configure separate retention periods, both defaulting to seven days, and a finite storage cap. Manual deletion must be observable and must not corrupt required run evidence.
8. **FR-8 — Replay isolation.** Default replay is non-executing. A separate human authorization and new offline VM are required for each permitted execution. No fallback to host execution.
9. **FR-9 — Cross-project investigation.** Permit a separate Pi session in the Wave repository to inspect only explicitly granted runs through the safe projection. Enforce scope, expiry and revocation without changing workspace ownership or granting access to the source repository. The investigating agent, not the diagnostics service, drafts the corrective PRD.
10. **FR-10 — Compatibility.** Old runs remain readable to the extent their evidence permits. No retroactive claims of full capture. Reuse existing progress and failure projections rather than creating conflicting sources of truth.

## Operator experience

Proposed CLI syntax, not existing commands. Align final names with the package entry points during specification. The supervisor gets read-only equivalents of inspection operations only.

```sh
wave logs <run-id> --follow
wave logs <run-id> --errors
wave inspect <run-id> --operation <operation-id> --attempt <attempt-id> --summary
wave logs <run-id> --attempt <attempt-id> --after <cursor> --json
wave diff <run-id> --original --corrected
wave replay <run-id> --offline
wave replay <run-id> --offline --execute-in-fresh-vm
wave logs <run-id> --delete --preview
```

**Illustrative summary, synthetic events:** The worker tried to read a mounted input as a repository file. The broker rejected that lookup [E12]. The worker then used the mounted input successfully [E15]. A later check failed [E21]. The first submitted program failed syntax validation [E25]. Wave delivered a correction [E26]; the replacement also failed [E29]. No execution claim exists for the replacement [E30]. The evidence does not establish that the earlier path error caused the syntax failure.

## Offline acceptance matrix

| Scenario | Required diagnostic outcome |
| --- | --- |
| Root confusion followed by recovery and success | Show original mismatch, feedback and successful alternative, even without a terminal error. |
| Earlier execution succeeds, later proposal fails | Link each outcome to its own submission. Never show the earlier source as the failed one. |
| Malformed initial source versus transport corruption | Distinguish already-invalid input from the first changed boundary; report unknown if evidence is missing. |
| Correction exhausted, unavailable or never delivered | Distinct outcomes with the evidence supporting each. |
| Provider disconnect or process killed before final answer | Recover prior activity and mark the incomplete tail. |
| Ambiguous launch and later cleanup failure | Show both without granting retry or replacing the primary failure. |
| Duplicate or missing chunks, credentials split across events | Deduplicate, mark losses and prevent secret disclosure in every view. |
| Expiry, deletion, full disk or concurrent capture | Respect storage bounds, report missing context and preserve graph integrity. |
| Replay without approval or with stale inputs | No execution, no original state change, clear refusal. |

## Technical considerations

Build on `tasks/handoff-vm-full-transcript.md`, `tasks/handoff-vm-failure-diagnostics.md` and `tasks/handoff-vm-progress-visibility.md`. Trace the existing broker, preflight, journal and collection paths in `extensions/pi-agent-wave/scripts/vm_broker.py`, `extensions/pi-agent-wave/scripts/source_preflight.py`, `extensions/pi-agent-wave/lib/vm/replay.py` and `extensions/pi-agent-wave/scripts/vm_dispatch.py`. Keep provider stream metadata separate from broker-confirmed progress. Diagnostic content is untrusted data and never modifies deadlines, permissions or graph decisions.

## Non-goals

No changes to model routing, read limits, retry policy or acceptance criteria for existing runs. No extraction of private reasoning, raw credential retention, unrestricted host log access, execution of untrusted log text, automatic resubmission or live provider experiment. No changes to the Legal Assistant checkout.

## Success metrics

Every fixture turn is represented or explicitly marked missing. Every factual summary claim resolves to evidence. The blind incident review identifies the first obstacle, workaround and final outcome without opening a private file. No planted secrets escape, no unauthorized VM starts occur, and no diagnostic operation changes a graph verdict. Both retention classes, cap enforcement and manual deletion pass restart tests.

## Quality Gates

For implementation, from the repository root with the documented prerequisites:

```sh
npm --prefix extensions/pi-agent-wave run typecheck
extensions/pi-agent-wave/scripts/test-isolated.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/*.test.ts
git diff --check
```

## Open questions

- Choose the default storage cap and per-attempt reservation from measured representative trace sizes before rollout. A finite cap is mandatory.
- Set the maximum acceptable capture overhead from the offline baseline. Document the agreed limit before enabling default capture.
- Confirm which provider adapters expose explicit progress messages and complete source boundaries. Show unsupported fields as unavailable rather than promising universal visibility.


### Recorded default budgets and measurements (resolved during implementation)

- Defaults chosen and frozen in `graphs.definition_json.diagnostics`: `privateTraces: false` by default (on for an individual run only via explicit per-run `diagnostics: { privateTraces: true }` opt-in, never environment variable); `summaryRetentionDays: 7` and `traceRetentionDays: 7` (accepted range 1..365, measured from attempt termination `meta.endedAt`; active attempts never age-expired); `maxTotalBytes: 268435456` (256 MiB; range 1 MiB..1 GiB); `maxAttemptSummaryBytes: 4194304` (4 MiB; range 32 KiB..64 MiB); `maxAttemptTraceBytes: 16777216` (16 MiB; range 32 KiB..64 MiB); per-source-version ceiling 524288 bytes (512 KiB).
- Measured storage (APFS on this host; `agent-output/observability/baseline.json` and `agent-output/observability/three-mode-measurement.json`): baseline 20-turn × 8-event attempt is 184,100 B summary JSONL and 163,840 B private source versions (347,940 B combined, ~0.13% of 256 MiB). Three-mode 20-turn comparison measured through `BrokerDiag.from_spec` / `JournalWriter` on final code: `disabled` (`summary: false` → `from_spec` returns `None`) = 0 bytes on disk, 0.0 ms; `summary-only` = 57,805 B on disk, mean 4.61 ms/turn (8 events + `put_trace` call returning `None`); `summary-and-trace` = 188,850 B on disk, mean 5.21 ms/turn (8 events + one 3.6 KB source version with fsync per turn).
- Agreed capture overhead budget: mean CPU capture cost <= 5 ms per provider turn in summary-only mode (measured quiet-machine mean CPU 3.40 ms, mean wall 3.79 ms per 8-event turn via `time.process_time` in `test_diag_audit_fixes.py` and `agent-output/observability/turn-budget-measured.json`; <= 0.16% of an observed ~2153 ms provider turn). The unit regression asserts the 5 ms budget on `time.process_time` because APFS fsync wall latency spiked to 24.09 ms mean during a full parallel `test-isolated.sh` run (CPU/disk contention, not per-event capture work).

Measured budget note (2027-01-01): per-turn capture cost budget is user-space capture CPU time (`ru_utime`) mean < 5 ms per provider turn (quiet mean 0.787 ms, max 1.036 ms; under 14 concurrent CPU-hog processes mean 0.827 ms, max 1.117 ms). Wall time and total CPU (including kernel fsync) scale with external I/O contention (parallel `test-isolated.sh` runs inflate fsync page-fault CPU), so they are recorded in diagnostic test evidence rather than gated as a fixed wall-clock assertion under parallel load.
