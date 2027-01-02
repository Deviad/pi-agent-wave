# pi-agent-wave — Technical Specification

## Run history, incident summaries and diagnostic replay

Full PRD: `tasks/handoff-observability-and-diagnostic-replay.md`. This section records the authoritative contract; diagnostic records are observation-only and never a gate, retry grant, candidate or authority source.

### Storage, policy and measured defaults (resolves PRD Open questions)

- Frozen per-run policy lives in `graphs.definition_json.diagnostics` (`init`/`preview` option `diagnostics?: { privateTraces?: boolean, summaryRetentionDays?: number, traceRetentionDays?: number, maxTotalBytes?: number, maxAttemptSummaryBytes?: number, maxAttemptTraceBytes?: number }`, or `false` only on non-review runs to opt out of new attempt capture; independent reviews (`reviewPaths`/`evidenceOnly`) never store private traces and keep summary capture only). Unmarked runs still receive default redacted summary capture when dispatched through current `vm_dispatch.configure` (observation-only, never alters historical rows or verdicts); `delegate_graph` exposes `diagnosticsPolicy` reader that verifies `sha256` of `definition_json` just like `readBudgetForRun`.
- Default policy (all tool-verified integers): summary capture ON (`privateTraces: false` unless explicitly authorized per run at `init`), `summaryRetentionDays = 7` and `traceRetentionDays = 7` (both measured from `meta.endedAt` attempt termination; active attempts never age-expired), finite `maxTotalBytes = 268435456` (256 MiB), `maxAttemptSummaryBytes = 4194304` (4 MiB), `maxAttemptTraceBytes = 16777216` (16 MiB), per trace source version ceiling 524288 bytes. Configurable ranges: retention days integer 1..365; `maxTotalBytes` integer 1048576..1073741824; `maxAttemptSummaryBytes` and `maxAttemptTraceBytes` integers 32768..67108864 (defaults 4194304 and 16777216); single trace source version ceiling 524288 bytes. No retroactive recovery of content never captured in private trace mode.
- Measured baseline (`agent-output/observability/baseline.json`, APFS on this host): representative structured event 1149 bytes; a 20-turn attempt at 8 events/turn is 160 events = 184100 bytes of summary JSONL plus 163840 bytes for twenty 8 KiB private source versions (347940 bytes combined typical footprint, roughly 0.13% of the 256 MiB cap). Open+flock+write+fsync+close per event measured mean 0.053 ms (p95 0.106 ms); mean 8-event turn write overhead 0.422 ms = 0.0196% of a 2153 ms observed provider turn. End-to-end emission budget before rollout: mean CPU capture time (`time.process_time_ns()`, excluding external APFS fsync blocking/preemption under parallel test load) <= 5 ms per provider turn and <= 5% of attempt wall time for attempts >= 30 s (measured ru_utime mean 0.787 ms quiet, 0.827 ms under 14-CPU-hog load) (asserted by benchmark regression test). Turn capture cost is regression-gated on mean user-space CPU (`ru_utime`) < 5 ms per provider turn (quiet mean 0.787 ms, max 1.036 ms; 14-CPU-hog load mean 0.827 ms, max 1.117 ms).
- Diagnostics live outside the checkout at `<graph home>/diagnostics/` (or injected `diagnosticsDir` config in tests; there is no `WAVE_DIAGNOSTICS_DIR` environment override), directories mode `0700`, files mode `0600`, created atomically (`O_EXCL` temp file, `fsync`, `os.replace`) and appended under `fcntl.flock` on a sibling lock file `<attemptHash>.lock` that is never inside the deletable attempt directory. Attempt directory names use `sha256(attemptId)[:24]` and `meta.json` stores the exact `attemptId` verified on read.

### Event journal, redaction and completeness (US-001, US-003, FR-1..FR-6)

- Incremental append-only NDJSON `events.jsonl` (`fsync` per event under lock so SIGKILL of worker/broker preserves all prior events). Each event is an object with keys `id` (unique per attempt, `ev-<seq:08d>-<8hex>`), monotonic `seq` starting at 1, `at` timestamp, `runId`, `attemptId`, `waveRevision` (Wave git HEAD or package version when available, else `unknown`), `stage` (e.g. `lifecycle`, `provider`, `validation`, `guest`, `settlement`), `actor`, `kind` (e.g. `assignment`, `lifecycle`, `provider`, `tool`, `boundary`, `validator`, `correction`, `check.result`, `execution.claim`, `execution.result`), `provenance` (`observed`, `reported`, `inferred`, `unknown`), `severity` (`info`, `warn`, `error`), redacted bounded `summary` (<= 400 chars after redaction), bounded redacted `data` (carrying `logicalSubmissionId`, `programSha256`, etc. when present) and `links` (event IDs such as `boundaryEventId`, `rejectedEventId`, `replacesEventId`); `operationId` is recorded in `meta.json` (and joined into query results), not as a separate top-level event field.
- Ordering and concurrency: `seq` is allocated under the per-attempt flock so concurrent broker/outer/supervisor writers never produce duplicate sequence numbers; event `id` is stable for the life of the attempt record and never reused after tombstone. Reconnects/replacements are separate `attemptId` journals linked by `runId` and `previousAttemptId` metadata; child attempts are never merged into parent identity.
- Completeness and loss: truncated, dropped or size-capped streams set `meta.truncated = true`, `complete = false` and increment `meta.droppedEvents` with an explicit `loss.gap` marker event. Summaries never label a truncated history complete. Missing boundaries, unavailable events and incomplete provider tails are reported explicitly (`providerTail` carries last confirmed activity event ID, outstanding request event ID, stream state and missing evidence — never a narrative fabricated from elapsed time).
- Redaction before persistence and truncation: ANSI/control sequences stripped, then known provider secrets from attempt `providers/` plus API-key/bearer/password/token/private-key/email patterns redacted, then truncated; summaries and reads run defense-in-depth redaction again on read. Streaming chunk reassembly (`redact_chunk_sequence`) reassembles an overlap window and pushes cut points past crossing secret spans so credentials split across chunks are never persisted or emitted. Private reasoning/hidden instructions are never recorded; worker free text is recorded only as short redacted `worker.statement` events with `provenance: 'reported'` distinct from observed broker/guest actions. Proposed writes are recorded with `executed: false` unless a separate observed guest/settlement event confirms effect.
- Root confusion classification (`classify_path`): `/inputs/...` -> `input-mount`; `/workspace/...` -> `vm-workspace`; POSIX/Windows absolute host paths -> `absolute-host-path` (only basename and SHA-256 prefix stored, raw host path never persisted); matching `source` keys -> `snapshot-key`; declared inputs -> `input-key`. Root-confusion summaries report selected root mode (`repository-checkout`, `vm-workspace`, `snapshot`, `input-mount`), requested root kind and relative label, available root modes, resolution outcome/reason, feedback event ID and next observed action event ID, without private absolute paths and without asserting causality.

### Source boundaries, validator and correction fidelity (US-003)

- Source fingerprints record `sha256`, UTF-8 `bytes`, `physicalNewlines` (`text.count('\n')`) and `literalNewlines` (`text.count('\\n')`). Boundary chain per `logicalSubmissionId`: `provider-decoded` (after `vm-tools.mjs`/broker JSON tool decode) -> `preflight-input` (entry to `preflight.validate`) -> `execution-input` (command passed to guest run) -> `settlement` (returned settlement/manifest summary). First verified divergence is reported only when two observed boundary hashes differ (naming `fromStage`, `toStage`) or when an observed execution outcome contradicts a claimed state; otherwise `null` with explicit `unavailableBoundaries`. Earlier programs are never substituted for a missing final one (`neverSubstituteEarlierProgram: true`); original, replacement, check-only, previously executed and finally rejected programs carry distinct `logicalSubmissionId` values linked by `replaces`/`correctsEventId`.
- Validator events record category (`syntax`, `verification` or `ok`), field, language (`python`), checker (`guest-python-compile`), parsed `line` and `column` when supplied, safe `diagnostic` string and `preflightPermitted` (true only when `preflight.permits` holds `sha256(text)` digest). `category: "verification"` records guest submission-verification rejections from `verify_submission` with the redacted first-line check feedback (diagnostic only, never altering submission correction budgets), links its boundary by `logicalSubmissionId`, links a succeeding replacement to an earlier failed verification via `replacesEventId`, and emits `correction` events with `reason: "verification"` (`phase: "delivered"` when correction continues, `phase: "stopped"` with `stopCondition: "submission.verification-exhausted"` on the final exhausted round). Offending source lines are never placed in summary events; excerpts exist only inside authorized private traces and only if redaction-safe, linked by `excerptTraceRef`.
- Correction events record `reason`, actual source budget before/after (observed from the exclusive `.correction` budget file state and preflight debit outcome, never inferred from the proposal-format counter), `delivered` (true only when the next broker `ask` actually carries the hint to the provider), `responseReceived` (true when that `ask` returns a response), replacement `logicalSubmissionId` and `replacementValidation` (`valid`, `invalid`, `not-submitted` or `unknown`), and precise `stopCondition` (`continued`, `exhausted`, `disabled`, `deadline-limited` or `unknown`, or `submission.verification-exhausted` for verification rounds). `assignment` events are emitted at most once per attempt across repeated broker process invocations (serialized by a cross-process file lock in `<diagRoot>/.locks/`). `meta.lastRelevantSummary` / `lastRelevantEventId` track the latest signal-bearing failure/diagnostic event (`error`/`warn` non-terminal, `validator`, `check.result`, `lifecycle.error`, `provider.decoding`) rather than a generic closing line so `terminalFailure.lastRelevantSummary` preserves the root cause. Bridge `stats` accepts optional `runId` and returns `scope: "run"` (byte/file counts scoped to that run directory only) or `scope: "store"` when omitted.
- Check, execution, settlement and cleanup outcomes are separate event kinds (`check.result` with exit status and bounded redacted stdout/stderr excerpts plus completion proof flag; `execution.claim` and `execution.result` linked to the exact final program `logicalSubmissionId` and marked `reused-verified-tree` vs `guest-execution`; settlement/cleanup notes appended by lifecycle hooks after collection/close). A later journal or collection error is a separate `cleanup.error`/`settlement.error` event and never overwrites `primaryCause` computed from the earliest terminal source/execution failure.

### Incident summaries, projections, access control and CLI (US-002, US-004, US-004a, FR-9, FR-10)

- One canonical deterministic Python reducer (`scripts/diag_summary.py`) derives rolling incident summaries and projections on demand from incrementally persisted events — requiring no final model response, extra model calls or external log export, and giving live and historical readers the exact same event identities. `incidentOverview` is a list of claims `{ kind, text, label, provenance, evidenceEventIds }` (`label` in `observed`, `worker-statement`, `operator-report`, `inferred`, `reason unknown`, `missing-evidence`; `provenance` in `observed`, `worker-reported`, `broker-confirmed`, `operator`, `inferred` with `provenanceLegend` and `collapsed`/`collapsedTurns` alongside full `turns`). Per-attempt summaries carry `attempt.correctionStopClassification` (`exhausted`, `disabled`, `deadline-limited`, `unknown` when a correction stopped without recorded cause, `null` when no correction stopped), recorded from broker budget/deadline state (`budgetBefore`/`budgetAfter`, `feedbackDelivered`, `responseReceived`) rather than inferred from an empty format counter; every factual claim's `evidenceEventIds` are non-empty existing event IDs. Intermediate failures stay visible inside `turns` and `incidentOverview` even after later success; repetitive runs collapse only as `{ collapsed: true, kind, count, fromEventId, toEventId, eventIds }` preserving counts and original IDs. Every change without observed reason states `reason unknown`; causal claims from temporal proximity are never emitted.
- Typed TypeScript client `lib/diagnostics.ts` and CLI `scripts/wave-diagnostics.ts` (`node --experimental-strip-types .../scripts/wave-diagnostics.ts <command>`) invoke `scripts/diag_cli.py` and share one projection. CLI subcommands: `logs <runId> [--cursor <token>] [--follow] [--follow-timeout-ms <ms>] [--until-ms <epochMs>] [--limit N] [--kind <k>] [--severity <s>|--errors] [--stage <s>] [--after <seq>] [--operation <id>] [--attempt <id>] [--json]` (`--follow` terminates only with `stopReason` `completed`, `deleted`, `unavailable` or `timeout`/`until-ms`; human output never loops forever; bridge `events` returns `nextCursor` string/int token, string `cursor` input and `complete` bool derived from attempt `meta.complete`, and filters `operationId` before applying `limit`), `inspect <runId> [--attempt <id>] [--json]` (`summary` alias), `event <runId> --id <eventId> [--attempt <id>] [--json]`, `diff <runId> --attempt <id> --from <eventId|logicalId> [--submission <logicalId>] [--json]` (human `operatorCli: true` gets `diffKind: 'exact-source'` with bounded 16 KiB unified `textDiff` only when both original and corrected traces exist, have `redacted == false` and match `sha256(storedText) == originalSha256 == recorded programSha256`; agents with an `events`/`report` grant and tampered/redacted/absent traces get `diffKind: 'metadata-only'` without `textDiff` or source text — never diffing substituted programs), `trace <runId> --attempt <id> (--submission <logicalId> | --trace <ref>) [--json]` (human `operatorCli: true` only; returns verified unredacted trace `text` with `sha256Verified: true`, refuses redacted/mismatched traces without text; always `status: 'denied'` for non-operator/agent calls), `transcript <runId> --attempt <id>` (human `operatorCli: true` only summary transcript lines; `denied` for agents), `report <runId>`, `replay <runId> [--attempt <id>] [--json]`, `replay-result`, `replay <runId> --execute-in-fresh-vm --attempt <id> --submission <id>` (interactive human preview and `'yes'` approval), `delete <runId> [--attempt <id>] [--confirm]`, `sweep`, `stats`, `grant <runId> [--scope summary|events] [--ttl <minutes>] [--workspace <path>]` and `revoke <grantId>` (operator-only).
- `delegate_graph` exposes the read-only op `op: "diagnostics"` through `lib/diagnostics.ts` `handleDiagnosticsTool` with `operatorCli: false`. Agent views are exactly `summary`, `events`, `event`, `report`, `diff` (metadata-only projection), `replay-result` and `stats`; all other views (including `replay`, fresh-VM replay, grants and deletion) return `status: "denied"`. Optional fields include `runId`, `attemptId`, `operationId`, `eventId`, `cursor`, `after`, `limit`, `kinds`, `severities`, `stages`, `submissionId`, `grantId` and `graphHome`. Agent calls never launch workers, never run replay execution, never grant access and never mutate graph state. Incident reports (`summary`/`report`/`build_incident_report`) also include `firstVerifiedDivergence` (first boundary-hash difference for one logical submission, or `null`) and `replayResults` (stored offline replay results); `providerSilence` in attempt summaries reports `outstandingRequestEventId`, `elapsedMs`, `requestSummary`, `streamState` (`no-response-recorded` or `terminated-without-response`), `lastConfirmedActivity` and `missingEvidence`, and never treats elapsed time as model state evidence.
- Least privilege (FR-6/FR-9): agent projections (`delegate_graph op="diagnostics"` and any `agent=1` CLI mode) expose only safe structured summaries, bounded redacted events and metadata/diffs marked non-executable — never raw transcripts, private trace source files, credential files or absolute private paths. For runs in the caller's own local `dbPath` graph store whose workspace matches the caller (`workspaceRoot` realpath equal to run init/dispatch workspace or operator cwd), the supervising agent is authorized as owner. For any cross-project `graphHome` / foreign run ID, an active operator grant in `<diagRoot>/grants/<grantId>.json` (`grantId` bound to exact `runId`, `scope` `'summary'` or `'events'`, `expiresAt`, optional `workspaceRoot`, `revokedAt`) is required on EVERY read including subsequent pages and single-event lookups; run ID alone grants no access, and unrelated run IDs, expired, revoked, wrong-scope or wrong-workspace grants are denied uniformly. Human operator CLI without `agent` mode can inspect local private trace excerpts (`trace` excerpt command) for local runs.
- Availability statuses returned by every read path: `ok`, `never-recorded` (capture absent / pre-dates observability or disabled by policy — explicitly not a claim of full capture for old runs), `unavailable` (run exists but attempt journal unreadable/missing before capture started), `deleted` (operator tombstone), `expired` (retention or storage-cap trace/summary expiry tombstone / `meta.traceExpired`), `evicted` (storage-cap eviction tombstone — reported with `expired` compatibility reason). Reading history never mutates graph DB, spawns workers or executes replay.

### Offline replay and fresh-VM execution replay (US-006, US-007, FR-8)

- Offline replay (`diag_replay.run_offline_replay`) reads only attempt `events.jsonl` and `trace/*.json` inside `diagnostics/` (mode 0600, regular non-symlink, `nlink == 1`, realpath inside attempt trace dir). It runs replay work in an isolated child process `scripts/diag_replay_worker.py` (`python3 -I -B`, fresh temporary working directory, clean environment containing only `PATH`, `TMPDIR` and `LANG` so no credentials or graph database path reach it, network `connect`/`create_connection` patched to raise and record attempts inside the child) and uses recorded responses and bundles instead of any provider call. For recorded program versions it runs compile-only syntax checks `compile(source, '<wave-diag-replay>', 'exec', ast.PyCF_ONLY_AST)` (AST-only compile, never bytecode execution and never a guest VM or `Preflight.validate` boot) and verifies `json` round-trip and `sha256(source)` against recorded `programSha256`. For recorded model `proposal` events carrying a verified unredacted `responseTraceRef` bundle it runs real `vm_proposal.parse` -> JSON serialization round-trip -> `vm_proposal.decode` and compares `decodeOk`, `decodeReason` and decoded digest against the recorded outcome (`matchesRecordedDecode`). It never executes submitted code, never touches network, journals or graph storage, never requests new corrections and never mutates original results. A version is exact-replayable only when its trace exists, is unexpired/un-evicted and `redacted == false` and `sha256(storedText) == programSha256`; otherwise it is marked `metadata-only` with explicit `reason` (`source-not-retained`, `redacted-source`, `trace-expired`, `trace-evicted`, `checksum-mismatch`) and never guessed. Results report per-version recorded vs replayed validator `category`/`line`/`column` match, first divergence, recorded boundary divergences, correction history, checker version note, `diagnosticOnly: true`, and verified non-interference invariants (`graphDbSha256Unchanged`, `journalFilesUnchanged`, `networkAttempted: false`, `codeExecuted: false`, `subprocessLaunched: false`, `budgetMutated: false`, `journalMutated: false`, `originalWorktreeWritten: false`, `candidateCreated: false`). Stored results live in `<diagRoot>/runs/<runId>/replays/<replayId>.json` (0600), outside graph evidence and journal files.
- Fresh-VM execution replay (US-007) is two-phase and never executed from `delegate_graph`:
  1. `prepare_vm_replay` requires an exact, unredacted trace source whose `sha256` matches a recorded preflight `validator` `category: 'ok'` (or `preflightPermitted == true`) event for that `logicalSubmissionId` and `programSha256` AND an independent guest verification of those exact bytes (`check.result` or `execution.result` with `ok: true` and matching `programSha256`, or a `validator` `category: 'verification'` event with `verificationOk: true` and matching `programSha256`). Preflight-only, syntax-only, redacted or source-less submissions fail closed (`incomplete-source`, `untrusted-evidence-only`, `unverified-artifact`).
  2. Approval is separate from trace consent, single-use and human-interactive. Preview binds `attemptId`, `submissionId`, `programSha256`, `pinnedImage` (resolved 64-hex generation manifest), `snapshotSha256`, `inputs`, `limits` (`timeoutSeconds: 30`, `maxOutputBytes: 4000`), `proposedWrites: []` and `network: false`. Bridge `replay-preview`/`replay-approve`/`replay-execute` require `operatorCli: true` and `interactiveConfirmed: true` for approval; agent-facing `delegate_graph` `op=diagnostics` refuses all `replay-*` views (`status: 'denied'`). Interactive execution runs only through `scripts/wave-diagnostics.ts replay <runId> --attempt <id> --submission <id> --execute-in-fresh-vm` after typing `'yes'` on stdin (`readSync(0)`); `'no'`/EOF/non-`yes` refuses with exit 1 before boot. Execution runs in a real fresh offline VM via `vm.prepared.boot_generation` (`network=False`) and removes the temporary work directory (`cleanupVerified` reflects actual removal).
- Retention/cap/deletion sweep runs on demand at read/CLI `sweep` and piggybacks bounded checks inside broker journal writer maintenance cadence (never a new supervisor timer). Expiry order under cap pressure: overdue traces/summaries past retention -> oldest completed private traces (`endedAt` ascending, recording explicit `loss.gap` `trace.evicted` marker and `meta.traceEvicted`) -> oldest completed summaries (tombstoned `evicted`) -> active streams are never deleted by sweep but are already bounded by per-attempt caps and block non-loss writes with explicit dropped counters when global cap is saturated. All `OSError` (including `ENOSPC`) inside diagnostic writers are caught, counted and disabled for that writer session — never changing worker success, retry eligibility or authority. Deletion previews first; confirmed deletion purges `events.jsonl`, `meta.json`, `trace/`, and (for whole-run deletion) `replays/`/`repro/` and run directory, leaving only tiny tombstone markers outside deleted attempt directories (`tombstones/<runHash>.json` for whole-run deletion and `tombstones/<runHash>__<attemptHash>.json` for attempt deletion/expiry under `<diagRoot>/tombstones/`) and never touching mandatory graph database rows or `evidence/<runId>/` graph evidence (explained in deletion result). Active writers re-check tombstones under lock and never recreate deleted history. Restart persistence holds because all state and tombstones are on disk.

## Worker read budget policy

Full PRD: `tasks/prd-vm-read-budget-policy.md`.

- New runs freeze `readPolicy: { version: 1, repositoryBytes }` in hashed `graphs.definition_json` (configurable at `init`/`preview` via `readPolicy?: false | { repositoryBytes?: number }`; default 131072 bytes = 128 KiB; integer range 16384..4194304). `readPolicy: false` and independent review (`reviewPaths`/`evidenceOnly`) omit the marker and keep legacy `/8`. Unmarked historical runs keep exact legacy `/8` behavior and ledger units. No environment variable is read for the budget; retries and replacements read the same frozen `definition_json` row.
- Broker propagation: `--vm-read-budget <N>` (only when non-null `readBudgetForRun`, not independent review, no host services, network != `nat`) → mode-0600 `worker-config.json` `config.readPolicy` → `spec.readPolicy` and adaptive `envelope.plan.readBudgetBytes`. Per-call `read_files` `maxItems: 8` and per-slice 8192-char page size stay fixed.
- v2 `Inspection` (`repository_bytes=131072`): exact replay by request `id` costs 0 bytes via `self.requests`; justified new-ID rereads are allowed and charged within the byte budget (rereads are never blocked by a 3-repeat count, preserving `test_serial_last_bytes`); batches containing only already-served ranges attach a non-blocking `note` on their `kind='ok'` reply reporting zero-new-content repeats. Byte-budget exhaustion remains a non-fatal `blocked('budget_exhausted', ...)` reply with `remaining.repositoryBytes`.
- Legacy broker `read_files` budget mode (`spec.readPolicy` or adaptive `plan.readBudgetBytes`): deduplicated new slices append to `payload['slices']` (structural cap 512, byte budget and context budget are the real limits); already-supplied `(read, offset)` items cost 0 new bytes and stay in `payload['slices']`. Non-fatal feedback is delivered to the model in `payload['readBudget']` (`status`, `remainingBytes`, `slicesBytes`, `guidance`) instead of raising `ValueError` on byte or context (`workflow.inputBudget`) exhaustion; zero-new-slice streaks warn at 1–2 and report non-fatal `status: 'repeat_limit'` at ≥3. Malformed ranges/keys still raise `ValueError`.
- Legacy progress schema `lib/vm-progress.ts` is unchanged (`reads` in `0..8`, `repeats` in `0..reads`); budget-mode `mark('reads')` clamps display counters with `min(8, len(slices))` and `min(reads, repeats)`. Byte balances travel in `payload['readBudget']` and `Inspection` `remaining.repositoryBytes`.
- Adaptive ledgers (`control.py`, `chain_verifier.py`): `readBudgetBytes` present in `plan` → `reads` debit `count` is UTF-8 bytes of new slices (one `debit` after `calls` only when `new_bytes > 0`) and ceiling is `plan.readBudgetBytes`; absent → legacy `count` is slice count and ceiling is 8. `chain_verifier.py` verifies prior archives against prior frozen `plan` and fails closed if inherited `spent` exceeds current ceilings. `_preview_repair` prices report UTF-8 bytes against `control.read_budget - control.reads` in budget mode, `(8 - control.reads) * 8192` otherwise.
- Excluded modes: independent `evidenceOnly` review, attempts with host services attached, and `nat` network dispatch never receive `--vm-read-budget` and keep legacy `/8`. VM-only execution and zero AgentFS usage are unchanged.

## Source reliability contract

`tasks/handoff-source-reliability.md` defines the acceptance matrix. Separate the worker grammar (CPython 3.12 exec) from the generated-file checker catalog. Bind syntax-only requests to exact bytes, assignment, field, dialect, checker provenance and limits. Use authenticated disposable guest frames; no source in the validation command, workspace, host parser or public diagnostics. Refuse unavailable or incompatible validation. Only a synchronous pre-claim syntax result may request a same-field replacement, after exclusive durable attempt-local debit shared with format corrections. Revalidate all replacements. Never infer safety from absent completion. Preserve primary cause and settlement uncertainty independently.

Operator discovery reads approved checker receipts and pinned generation manifests without invoking host candidates. An executable on PATH is only a manual setup lead, never compatibility proof. Manual comparison accepts a private settlement or proof as data only, checks the repository root and actual Git HEAD against the expected proof revision and each requested postimage hash, and refuses mismatched reports. Show correction history alongside, never instead of, terminal diagnostics even with proposal evidence. For a generated-file failure identify the first matching private source report by one-based position and bounded positive line and column when known. Never expose a filename in the public diagnostic. No display or operator report grants authority.

Host approval pins operator-supplied standalone bytes and their declared version, not a PATH match. Generated manual commands clear inherited environment, require the pinned runtime version before parsing and use stdin. Rehearse them in temporary Linux guests only. BusyBox copies retain a busybox-prefixed basename for applet dispatch. Reject group/other writable checkers, changed approved permissions and unsafe targets. Installations serialize across processes, verify the destination before recording success and report failure independently. Manual reports are project-bound even for a global executable. Refuse redirected installation directories, including symlinked parents. Verify prepared generation receipts against the selected image root and all sealed files before registration. A failed destination must not replace its prior receipt. Report missing manual coverage by dialect and requested file, not just tool family.

The trusted checker catalog maps exact file markers or suffixes to language, dialect, runtime, parse mode and pinned image provenance. Conflicting selectors block; no project-controlled registrations. A synthetic checker may exercise the same batch response contract in tests only.

Generated-file checks cover authorized postimages, not deletions or unknown/binary content. Bind each result to revision, path, digest and checker identity; changed bytes invalidate results. Required unchecked or invalid files block acceptance. Manual reports are separate. A verified installation requires explicit package, scope and destination approval; prefer repository settings over user defaults. Never change frozen profiles, infer host execution authority, elevate or run project installers. Experiments are offline until separately approved.

## Adversarial review v1

Freeze the packaged UTF-8 rubric, version, SHA-256 and report schema inside each new build's hashed graph, with a second identity in run_initialized. Only absence from both verified records means legacy. Validate before dispatch and acceptance (including corrections); never substitute current wording. Bind the report to run, operation, attempt, policy and current revision (independent snapshot, branch tip, or digest of frozen baseline and accepted implementations). Keep review permissions unchanged. Budget the policy before launch, never clip.

`submit_review.findings` is one JSON array line (ordered tuples, no object keys), then LF and `REVISION: <revision>`. Wave appends LF and one `VERDICT: PASS|FAIL`. Maximum retained UTF-8 answer 32768 bytes including trailer; existing tighter transport limits apply. Oversize, malformed, missing, stale or inconsistent reports are invalid: reject and use existing recovery, never award credit. Tuple: [binding,scope,goal,criteria,claims,areas,High,Medium,Low,risks,complete,recommendation]. Binding is the Wave-provided identity tuple; claims, areas, severity and risk rows follow the frozen rubric. Empty arrays explicitly mean none. Required gaps and unresolved mandatory claims block even with no findings. High requires REJECT, otherwise incomplete or Medium requires REVISE, otherwise Low requires ACCEPT WITH NOTES, else ACCEPT. Only the latter two match PASS. Preserve full retained feedback; show counts and gap categories, not private excerpts. Validation checks structure and consistency, not truth. Supervisor scrutiny, repair scope, separate tests and audit remain mandatory.

Marked review proposal parity (`tasks/handoff-marked-review-report-proposal.md`): for a `review` node where `graphStore.reviewerContext(...)` exists, `index.ts` passes `--vm-review-report` JSON `{revision, binding}` to `delegate_core.py` (validated for `node == 'review'`, 64-hex `revision`, 7-element `binding` with `binding[3:5] == [runId, operationId]`, `binding[6] == revision`, and compact `Binding:` JSON line plus `REVISION: <revision>` line present in the task prompt) into `worker-config.json` `reviewReport`; `vm_dispatch.configure` revalidates shape and sets `spec['reviewReport']`. Broker `policy` includes `reviewReport` only when `spec['reviewReport']` is present. In `vm-tools.mjs` `toolsFor`, only when `policy.reviewReport` is present, `submit_review` parameters are `{ report: Type.Object({ binding, scope, goal, criteria, claims, areas, High, Medium, Low, risks, complete, recommendation }, { additionalProperties: false }) , verdict: choices(policy.verdicts) }` (12 named object keys in fixed key order, typed per-field JSON Schema with per-field descriptions instead of untyped `items: {}` arrays; `binding` is a 7-item array, `scope`/`goal`/`criteria` are `Type.String` non-whitespace strings, `claims`/`High`/`Medium`/`Low`/`areas`/`risks` are arrays of fixed-length rows with `minItems`/`maxItems` and explicit row descriptions, `complete` is `Type.Boolean`, `recommendation` is `choices(['ACCEPT', 'ACCEPT WITH NOTES', 'REVISE', 'REJECT'])`, plus `verdict`; no `findings` string parameter and no tuple-`items` arrays). Each field description states the exact row format, enum values and that strings must have no newlines/tabs/control characters (`validateReview` `text` rule). Tool description states that Wave maps the 12 named keys into the frozen tuple order `[binding,scope,goal,criteria,claims,areas,High,Medium,Low,risks,complete,recommendation]`; the legacy `submit_review` tool object stays byte-identical. In `normalize` for `submit_review` with `policy.reviewReport`, build the tuple array from those 12 named properties in exact frozen order and compose `answer = JSON.stringify(tuple) + '\nREVISION: ' + reviewReport.revision + '\nVERDICT: ' + verdict` (compact `JSON.stringify` guarantees a single line 1 and exact trailer lines; model never serializes the tuple string or types the `REVISION:` line) and validate with `validateReview` from `lib/adversarial-review.ts` (lazily loaded via `createRequire`, single validator, frozen rules/message text unchanged) against `{ binding: reviewReport.binding, revision: reviewReport.revision }`. `lib/adversarial-review.ts` also exports frozen `REVIEW_REPORT_FIELDS` (the exact 18 closed `check` field labels, containing no model text) and `reviewReportField(error)` which returns `field` only when `error` carries that non-enumerable label from a failed `check` and the fixed `[review_report] ` message prefix. On `validateReview` failure `normalize` throws `InvalidProposal('review-report')` carrying validated `.field`; CLI emits `{rejected: 'review-report'}` plus `field` only when allowlisted. `vm_proposal.schema` accepts `{rejected: 'review-report'}` with at most one `field` key (must belong to mirrored `vm_diagnostic.REVIEW_REPORT_FIELDS`, else `validator-failure`) and raises `Rejection('schema-policy', detail='review-report', field=...)` (`Rejection.field` allowlisted, `decode` sets `error.name = 'submit_review'`). `review-report` stays a fixed entry in `vm_diagnostic.DETAIL_HINTS` (never a `HINTS` reason code); its hint plus closed `vm_diagnostic.REVIEW_FIELD_HINTS[field]` per-check reminder guide the correction. Existing single format-correction budget applies: invalid marked reports never become candidates and never execute, a second invalid reply raises `VM provider invalid proposal (schema-policy then schema-policy)` classified as terminal `proposal.invalid`, and `proposalRejections` record `detail: 'review-report'`, optional allowlisted `field` (only with `detail: 'review-report'`) and existing `offered`/`remaining`/`size` context. `rejectionHistory` accepts `field` only on `review-report` with a `REVIEW_REPORT_FIELDS` member and renders `field:<label>` inside fixed extras; `proposal-diagnostic.ts` frozen `proposalDiagnostic` v1 stays unchanged. Broker `marked_review_guide` states the named `report` object keys, concrete `binding` array JSON, that Wave builds the tuple and `REVISION:`/`VERDICT:` lines, the verdict rule and a named `submit_review(report={binding:[...], scope:..., ...}, verdict="PASS")` example; legacy `guide` example unchanged. Native tool-call integrity: in `vm_proposal.decode` when a native `toolCall` block raises `argument-integrity` before parsing arguments, attach `error.name = block['name']` when `block['name']` is a string (never stored raw; only used for allowlisted `offered` classification and internal hint selection). When broker format correction has `reason == 'argument-integrity'` and `error.name == 'submit_review'` on a turn with `policy['reviewReport']`, the correction hint uses a fixed targeted reminder: emit one complete JSON tool call to `submit_review` whose arguments are a JSON object containing all 12 named `report` fields plus `verdict`, properly escaping quotes/backslashes inside strings and avoiding trailing commas or truncation, keeping each string concise and newline-free. Python `vm_diagnostic.REVIEW_REPORT_FIELDS` and TS `adversarial-review.REVIEW_REPORT_FIELDS` parity is pinned by test. Frozen rubric/digest, `validateReview` rules, `checkedReview` at `op=decide` and unmarked legacy review behavior are unchanged.

### Adaptive implementation clock

New adaptive implementation steps default to 10,800,000 ms, including repair. For this budget admit up to eight default activations with ten minutes of enclosing headroom for startup, replay and settlement; ACPX gets five additional minutes. Validate aggregate capacity and debit replay as before. Keep legacy shorter frozen routes on their original 3,300-second envelope. Progress accepts remaining time through the new step limit. No change to ordinary workers, capability leases, per-check deadlines, provider call counts, cancellation or retry policy.

### Per-call deadlines (Slice 1)

Specification and verification record: [tasks/prd-wave-call-deadlines.md](tasks/prd-wave-call-deadlines.md) (Slice 1 landed on `main` in `100aca1`; that file is a completed record, not a backlog of follow-up tasks). Slice 1 covers only the Python adaptive governed implementation path (`implement` on a step with `control.budget`) and is strictly opt-in per run through `adaptiveBuild.callPolicy` in `freezeAdaptiveBuild` (explicit v1 and v2 automatic builds). Omitted `callPolicy` produces the exact prior policy shape, digest and runtime behavior. Slice 1 never applies to ordinary workers, non-adaptive roles, advisory turns or other transports.

- `lib/call-policy.ts` and `scripts/call_policy.py` validate `CallPolicyV1` with all seven exact keys required (partial objects are rejected; `DEFAULT_CALL_POLICY` supplies defaults to callers): `version=1`, `normalMaxMs`, `finalMaxMs`, `minUsefulMs`, `reapMaxMs`, `finishReserveMs`, `maxFinalCalls=1`, positive safe integers, `minUsefulMs <= min(normalMaxMs, finalMaxMs)` and `(normalMaxMs + finalMaxMs + reapMaxMs + finishReserveMs) * 1_000_000 <= Number.MAX_SAFE_INTEGER`. Trial defaults are `normalMaxMs=600000`, `finalMaxMs=180000`, `minUsefulMs=15000`, `reapMaxMs=5000`, `finishReserveMs=60000`, `maxFinalCalls=1` (the earlier 90s/45s trial defaults were withdrawn after observed 99s and 126s healthy coding completions). `freezeAdaptiveBuild` accepts optional `input.callPolicy`, resolves it to canonical policy plus `callPolicyDigest`, includes it in `policy.digest` and `implementationEnvelope` copies both onto the envelope; `vm_dispatch.py` and `Control` revalidate the envelope copy and digest before use. No provider, prompt or worker brief may override it.
- Pure `scripts/call_allocator.py::allocate(policy, balance, now_ns, force_final)` uses integer monotonic nanoseconds and `balance` keys `step_end_ns`, `outer_end_ns`, `reserve_ns` (plus optional `cancelled` and `calls_left`, passed from `control.budget.window()` with broker additions) with effective cutoff `d = min(step_end_ns, outer_end_ns - reserve_ns)` and bounds `f = d - finishReserveMs*1e6`, `l = f - reapMaxMs*1e6`, `n = l - finalMaxMs*1e6 - reapMaxMs*1e6`. Outer `reserve_ns` is subtracted once here; `finishReserveMs` is the in-unit finishing reserve and is never an extra outer reserve. After a normal `call.deadline` or checkpoint/handoff instruction, `CallSession` also forces FINAL even with `calls_left` unconsumed, subject to the same `l` window and `minUsefulMs` checks. It returns `normal`, `final` or `stop` (`cancelled`, `step.deadline`, `call.insufficient_capacity`) and never a negative duration. Every launched call is charged once via `Control.debit('calls')` before spawn. Insufficient capacity is decided before debit and spawns nothing.
- `ProviderRunner` takes an optional `lease` (`deadline_ns`, `reap_max_ns`) and uses the same child process group, bounded pipes, selector loop and `_reap` group kill for both native and non-native governed calls; a lease is never extended by stream activity. Native `vm-provider.mjs` calls under a lease set `policy.noRetries=True` (`maxRetries: 0`). Cancellation wins over hard step/outer cutoff, which wins over lease timeout; a complete response is accepted only if observed before lease cutoff and not cancelled. Unconfirmed group cleanup blocks any FINAL call and fails closed.
- `CallSession` (`scripts/call_session.py`) lives for one adaptive step, latches `forceFinal` on normal lease timeout or checkpoint/handoff instruction, and permits at most one FINAL call under `maxFinalCalls=1`. FINAL disables exploratory reads, checks, services, skills and source-syntax correction hints, keeps broker schema/source preflight validation and `preflight.consume`, and permits only a valid terminal `{answer, program}`; an extra tool request, invalid reply or FINAL timeout ends the attempt (`final.invalid_response` / `final.deadline`). Spec validators, permanent specification blocks and existing check execution remain mandatory.
- Journal pairing: for call-policy runs each launched call is preceded by `debit('calls', 1)` and appends exact-key `call_open` `{kind, version:1, ordinal, call, mode, step, policy}` and exactly one `call_closed` `{kind, version:1, ordinal, call, mode, step, policy, elapsedMs, stop, cleanup, response}` (`ordinal` = step ordinal, `call` = 1-based per-step sequence). `ChainVerifier._consume_calls` validates strict `valid_stop` (`stop`/`cleanup`/`response`) tuples, matching digests and sequence numbers across paginated `collect()` calls: post-terminal/post-`aborted` records, normal opens after `force_final`, second FINAL opens, non-`calls` debits while `discarded_unrecovered` and invalid tuples raise `ValueError('adaptive_call_pairing')` (misplaced debits `adaptive_debit_mismatch`, overflows `adaptive_budget_exceeded`), never acceptance. A trailing `debit('calls')` or `call_open` without close on an unchanged ledger raises `UnfinishedProviderCall`; transport/provider `ProviderFailure` intentionally leaves that trailing call unclosed. Runs without `callPolicy` keep exact legacy behavior.
- Diagnosis: terminal paired stops surface via broker `CallStop` or verifier `AdaptiveCallStopped` and map through `vm_diagnostic` `_SETTLEMENT_CODES`/`_BROKER_CODES` literals for all six codes (`call.deadline`, `final.deadline`, `call.insufficient_capacity`, `final.invalid_response`, `final.missing_evidence`, `call.cleanup_unconfirmed`) to `VM execution failed: <code>` (`final.missing_evidence` and non-terminal close `aborted` are verifier-allowlisted values not emitted separately by the Slice 1 broker today). `delegate_core.adaptive_provider_cause` and `publish_adaptive_failure` recognize `AdaptiveCallStopped` only for matching attempt and call-policy envelopes, so `vmFailure` and `lib/failure-diagnostic.ts` show the same primary code on display and model reasons while earlier normal timeouts remain history. Retry classification (`retry.ts`) and graph eligibility are unchanged: these codes grant no automatic retry or chain advance. Unpaired/ambiguous calls still retain `UnfinishedProviderCall` and legacy `validation.unknown` fallback.
- Scope boundary: this contract emits only existing bounded progress events plus allowlisted `vmDiagnostic` stop fields and is opt-in only. Progress telemetry, shared projection and alert delivery remain governed solely by the progress reliability contracts (`AGENTS.md` and `tasks/prd-vm-progress-reliability*.md`), never by a second side channel from this feature. Non-adaptive/host/advisory calls, clean-restart consent and default-on `callPolicy` rollout are outside this contract; none of them is tracked as an open task in this document.

## Implementation specifications

Adopt the compiler contract in [tasks/prd-implementation-specifications.md](tasks/prd-implementation-specifications.md) for live repository coding runs. `delegate_graph` accepts init/preview option `implementationSpec` (boolean): omitted enables specifications for supported new repository builds, `false` opts out before freeze, and `true` requires a supported mode or fails initialization with `SPEC_UNSUPPORTED_MODE`. Historical runs and runs without a frozen marker keep their existing unmarked encodings, decision payloads and dispatch envelopes. Readers inspect only markers in the hashed graph definition or hashed `automatic_runs` decision, never environment variables or per-dispatch flags.

Supported production markers, all frozen at initialization before any candidate exists:
- Automatic v2 projection (`implementationSpecVersion: 1` plus `obligations` in `sealed`, bound by `automaticDigest` in the hashed graph definition): applies when `decision.sealed` exists, `workspaceModel` is projection and every criterion resolves to approved check-catalog templates. Template metadata in `lib/implementation-spec/catalog-obligations.ts` supplies exact per-unit `Obligation` facts (`kind`, `artifacts`, `collaborators`, `required` source/fixture decisions, `cases`, `exclusions`); a novel approved check without catalog metadata is left unmarked by default (or refused with `SPEC_UNSUPPORTED_MODE` on explicit `implementationSpec: true`). Recompile from the retained Thinker candidate at preview, acceptance and dispatch via `compileSpecifications`; goals come from typed `recipe.artifacts` actions and symbols, never `Mandatory <phase>` prose or advisory Thinker prose. Use the existing digest-only `op=decide` payload (`{digest}`). The accepted decision payload is the `BoundPlan` (`{ledger, recipes, slices, manifests, policyDigest, digest}`) and is verified against recompilation before integration and acceptance.
- Ordinary repository projection and branch builds (`ordinarySpecVersion: 1` in the hashed graph definition): non-adaptive builds with a frozen `buildTree`, no `reviewPaths`, offline or ordinary network policy, and repository root (`dispatchWorkspaceRoot`). The marked `thinker_plan` returns `{slices, design: {spans, recipes}}`; broker `vm-workflow.json` carries `specificationSource` (the exact frozen run task UTF-8 text) so half-open byte spans are computed and pre-checked against exact bytes, with nonshared span IDs partitioned across recipes and `unitId`/`ownedPaths`/artifact paths bound per slice. `op=decide` requires `{slices, digest}` matching `previewOrdinary`. Implement dispatch revalidates the retained planner candidate and decision via `scopedOperation`, supplies only that slice's recipe, owned span text and retained findings, and omits the planner's mixed-phase report pages. Feedback repairs append retained findings to `slice.task` (matching `scopedOperation`'s deterministic task) and verify scope before integration and acceptance. Named inputs (modelReadable and runtime-only), authorized `hostServices` and explicit per-dispatch `workspaceTools` keep their normal policy grants; recipes never widen them.
- Explicit adaptive v1 repository builds (`v1SpecVersion: 1` in the hashed graph definition, `adaptiveBuild` v1 and no `decision.sealed`): the marked planner returns `{slices (with steps), recipes}` and never `manifests`. At `op=decide` the supervisor supplies named-proof `manifests`; `compileInitialV1` validates them through `acceptedPlans`/`validatePlan` against frozen named inputs and binds `candidateId`, native slice digests and ordered `recipes` into the accepted `BoundPlan`-style payload `{slices, manifests, digest}`. `v1Binding` reproduces that exact binding from the retained decision payload before initial dispatch and candidate acceptance. Initial envelopes carry step and fallback recipes derived from active artifacts; feedback uses the existing nonadaptive repair path without replay or v1 repair recipes.

Planner tools and broker boundary (`scripts/vm-tools.mjs`, `scripts/vm_broker.py`): marked planners receive closed `submit_plan` schemas plus `request_clarification`. `request_clarification` returns `{"unresolved":...}` which never compiles into an accepted plan; preview surfaces its blocker for operator decision. `request_clarification` is never rejected by broker `normalize` shape checks. Automatic marked `submit_plan` is validated inside `vm-tools.mjs` `normalize` by `compileSpecifications` using the frozen `ledger` and full `AdaptiveBuild` policy carried in `vm-workflow.json` `adaptive` (and `toolsFor` must keep broker `inputBudget` accounting accurate since `adaptive` carries ledger/policy metadata). Ordinary marked `submit_plan` runs pure `decodeRecipe` and span/obligation partition checks against `specificationSource` in `normalize`.

Correction and durable allowance: a marked planner gets at most one correction per logical planning decision, shared between format/schema rejections and correctable semantic recipe issues (`SPEC_FIELD_MISSING`, `SPEC_PHASE_MISMATCH`, `SPEC_CASE_MISSING`, `SPEC_REFERENCE_INVALID`). Inside `vm_broker.py` `_proposal`, before sending that one correction turn, the host broker atomically creates an exclusive mode-0600 claim file `spec-correction-<key>` in the run's private `evidence/<runId>/` directory, where `<key>` is the TS-computed `runtimeDigest` over `{runId, operationId, scope, implementationSpecVersion}` (scope binds the trusted ledger/source and policy digest; never attempt ID). A crash or restart cannot reset a spent claim. The correction turn uses the same frozen model route, passes only bounded issue codes and safe hints from `DETAIL_HINTS` (never raw model output), and is subject to the existing turn deadline and `inputBudget` check in `ask` before any provider request. Uncorrectable codes (`SPEC_AUTHORITY_CONFLICT`, `SPEC_SOURCE_AMBIGUOUS`, `SPEC_BINDING_STALE`, `SPEC_CAPACITY`, `SPEC_UNSUPPORTED_MODE`) never trigger a correction. A second invalid answer, an already-claimed allowance, or insufficient remaining budget raises `ValueError` with a `SPEC_*` code mapped by `_SETTLEMENT_CODES` to bounded `spec.*` codes (included in `_EXECUTION` so `TERMINAL_FAILURE` matches them); `retry.ts` `classifyFailure` classifies `VM execution failed: spec.` as permanent `specification-block` so blocked recipes never spend provider retry budgets or advance the model chain.

Worker scope and repair: for marked automatic implement steps, `specificationEnvelope` binds `specifications` for each step and fallback leaf into `automatic.binding`, `verifyBinding` and `retainedDesign`/`confirmSlices` reject altered recipes or stale digests. Broker `_scope_assignment` replaces mixed `parentContext` with structured exclusions (plus repair `findingsDigest` and instruction), restricts pages to the bound repair report when applicable, and verifies `findingsDigest` before hashing. `projectRepair` narrows to invalidated units on the current accepted `baseDigest` and rechecks lasting proofs only; repair assignments reference `@wave/report-repair` data, and repair binding must not require transitional RED replay. Non-recipe briefs are labelled data, not scope authority; where marked repair prohibits extra briefs, refuse with `SPEC_SOURCE_AMBIGUOUS` before launch rather than silently dropping them.

Catalog fact fidelity: built-in catalog obligations (`lib/implementation-spec/catalog-obligations.ts`) must state the exact fixture-enforced contract in `required` decisions, step details and cases, including canonical test source AST equivalence and exact `sys.argv` positions where the frozen proof checks them, sourced from exported fixture constants (`timerTestSource`) rather than paraphrased placeholders that admit a different AST or argv interpretation. Changing obligation facts never alters frozen check fixtures or `catalogDigest`; recipe `done.proofRefs`, artifact paths/symbols and kinds remain validated against the frozen plan authority. For every catalog family, CLI flag order and positional `sys.argv` indices in `required` and `cases` must match the exact `materialize` proof invocation and the reference `controls.good` positional reads (never a paraphrased flag permutation such as placing `--lane base` before `--output PATH` for `time-hook-command.py`); canonical test sources (`hookTestSource`, `timerTestSource`) and reference hook contracts (`hookReferenceSource`) are embedded single-line with escaped newlines so all strings satisfy the 1024-byte/no-control-character recipe rules. Regression tests verify each generated obligation's flag order, positional indices and strings against the executable fixture and `controls.good`.

Frozen check failure semantics: automatic v2 step proofs (`scripts/adaptive/step_executor.py`) are terminal for the attempt when a check exits with an unexpected status or mismatched assertions (`adaptive_check_failed`), and a partial chain does not settle as a candidate (`chain_verifier.py`); settlement surfaces this as an operation failure without a candidate rather than a graph-level `review`/`test` `FAIL`/`NOT_OK` verdict, so graph repair rounds advance from accepted negative review/test reports (not from failed-proof attempts). Unmapped internal `adaptive_*` ValueError labels currently surface through `vm_diagnostic.settlement_code` as `validation.unknown`; that diagnostic mapping is unchanged.

Marked repair unit selection from retained reports: `decideRuntimeCandidate` binds `payload.feedback` to the raw retained reviewer/test report (and appends `VERDICT: FAIL` or `VERDICT: NOT_OK`); that full report is delivered verbatim to the repair worker through `@wave/report-repair` and `repairAssignment`. Report prose is never a scope or check-authoring authority, and repair selection must never fail `decide` on report phrasing. `selectMarkedFindingUnits` (exposed through `findingUnits` in `lib/implementation-spec/repair.ts`) selects unit IDs deterministically from the frozen slice: explicit whole-token mentions of slice unit IDs (or unambiguous criterion IDs shared by only one slice unit) narrow `named`, `lasting` units of the slice are always unioned in, and when `named` is empty all slice unit IDs are selected; dependency closure via `selectRepairProofs` on canonical `<unitId>: repair` lines (which carry only known unit IDs and the word `repair`, never review prose) yields the selected units in slice order. `projectRepair` checks that caller-supplied `units` equal `findingUnits(text)` (`SPEC_SOURCE_AMBIGUOUS` only for an inconsistent explicit `{text, units}` pair from a non-TS caller, never from prose phrasing), and runs `deriveRepairPlan`/`preflightRepair` with canonical unit lines for check selection so `requireFrozenChecks` never fires on phrases like "add a regression test" in review prose and `invalidated` always equals `findingUnits` (`store.ts` uses the same canonical lines for marked `preflightRepair` at graph advance). The repair step's `goal` (and thus worker `currentStep.goal` and `operation.task`) is `repairAssignment(slice, report)` — the bounded instruction naming the `runtimeDigest({task: slice.task, answer: report})` digest of `pages['@wave/report-repair']` and directing the worker via `read_files` to read the full retained report and original task — never bare `modify <path>` artifact lines without the report reference (bare goals caused workers to submit no-op programs that failed `derive_delta` with `missing owned edit`).

Out of scope for markers (unmarked legacy path only): research, operations, home `workspaceRoot` builds, independent `reviewPaths` builds, non-repository builds without `buildTree`, and non-offline automatic v2 runs. Include implementation-spec modules in package files (`lib` is already packaged), typecheck, isolated tests and the offline VM gate. Live paid ambiguity experiments remain separately gated and are not run by default activation.

Specification capacity and recovery policy (`tasks/handoff-specification-capacity-recovery.md`): supported new specification-enabled builds (`ordinarySpecVersion: 1`, `v1SpecVersion: 1`, or automatic `implementationSpecVersion: 1` including automatic v2 catalog builds) freeze `specRecoveryPolicy: {version: 1, limits, modelLimits, digest}` inside the hashed graph definition (`graphs.definition_json.specRecoveryPolicy`, included in the run's pinned graph row sha256) at `init`/`previewBuild`, computed via `freezeSpecRecoveryPolicy(plannerModelLimits(...))` from `lib/implementation-spec/limits-text.mjs` (+ `limits-text.d.mts`, re-exported from `lib/implementation-spec/limits.ts`) and frozen model catalog windows (`contextWindow`, `maxTokens`); `previewBuild` and `initRun` compute the identical policy object. `GraphStore.specRecoveryPolicy(runId)` re-checks the pinned definition hash through `specificationGraph(runId)` and `validateSpecRecoveryPolicy` (which recomputes the canonical policy digest) and throws `SPEC_BINDING_STALE` on either drift. Historical runs with no frozen marker keep exact legacy behavior, including resumed and replaced attempts. Historical runs with no frozen marker keep exact legacy behavior, including resumed and replaced attempts (never today's default inferred from time or code version). `limits.ts` is the single source of truth for 1,024 UTF-8 bytes per decoded recipe string, 8,192 canonical UTF-8 bytes per recipe, and 32 entries per bounded recipe list (alongside stricter schema bounds and outer envelope caps), and feeds `contract.ts` schema/max checks, `decodeRecipe`, `toolsFor` descriptions, planner guidance and correction hints. Recipe limits apply per recipe only, never to the whole plan envelope. Separately, the retained planner `answer` of a capacity-recovered plan is bounded to 131,072 UTF-8 bytes (128 KiB), matching the `RuntimeContentStore.read(answer, 128 * 1024)` read limit used by `previewOrdinary`, `previewV1` and `compileRetained`, so recovery can never retain an answer that store readback later refuses.

Structured capacity issues: validation measures decoded strings (UTF-8 byte length), canonical recipes (`canonical` serializer bytes) and list lengths on the safely parsed, envelope-bounded tree before collapsing schema errors. A bounded, versioned `issue` object (`version: 1`, closed `code` (`SPEC_CAPACITY` or an existing `SPEC_*` validation code), `kind` in `recipe_bytes` | `string_bytes` | `list_count` | `execution_budget`, validated `unitId` (`plan` or matching unit id pattern), `field` (known schema path with bounded `[0-31]` indices only), `limit`, `actual`, `measure` (`utf8_bytes` | `canonical_bytes` | `count` | `budget_units`), trusted-derived `correctable` boolean, plus bounded `omitted` count on multi-issue envelopes) is carried through `vm-tools.mjs` rejection output, `vm_proposal.py` and `vm_broker.py` `_proposal`. Strict `validateSpecIssue` (and matching Python `validate_spec_issue` in `scripts/vm_broker.py`) rejects invalid versions, unknown keys/codes/kinds/measures, mismatched `limit` or `measure` for the kind, `actual <= limit` for overflow, `execution_budget` with `correctable: true` (`limit >= 0`, `actual > limit`, `budget_units` only), `field` not matching `^(recipe|units|design|recipes|slices|spans|budget)` followed by at most 8 whitelisted segments or `[0-31]` indices (max 240 chars), and `unitId` other than `'plan'` or matching `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$` (`unitId` is bounded to `'plan'` on unsafe input, never echoed raw). Issues are deduplicated, deterministically ordered and bounded to 8 with an exact `omitted` count (`issues.length + omitted` equals the measured count); issue construction never omits the blocking disposition. `vm-tools.mjs` `measureSpecProposal` runs before collapsing schema errors on the safely parsed tree; an unauthorized change on non-overflowing authority fields (`paths`, `checks`, `artifacts`, `done.proofRefs`, `kind`, `goal`, `after`, required decisions, missing required shape) or invalid `envelope`/`draft` (`capacity-blocked`) yields `correctable: false` / non-capacity `SPEC_*` blocking codes and blocks before correction. Raw model text, invalid keys/values, prompts and arbitrary exception messages never enter issues; `DETAIL_HINTS` and the claim eligibility recompute everything from the host validator and frozen ledger.

Budget admission, compact or partition repair, and proven split: before optional exploration reads or checks in a marked planner broker session (and before each loop turn), broker `_proposal` calls pure `admitSpecExploration` through the `admit` op of `scripts/spec-correction-claim.mjs` (fail-closed fallback denies correction if the bridge fails) using residual monotonic time (`deadline - time.monotonic()`), remaining call budget (`4 - repeats`, or conservative supported call bounds), actual serialized request plus instructions byte size (`req_bytes`), `correctionUsed` (`corrected !== null`) and frozen `workflow.inputBudget`. Default reserves are `finalMs` 20,000 ms, `repairMs` 20,000 ms, `settleMs` 5,000 ms, `exploreMs` 10,000 ms, `finalBytes` 65,536 B, `correctionOverheadBytes` 131,072 B and `explorationOverheadBytes` 32,768 B: `canSubmitFinal` requires `remainingMs >= 25,000`, `remainingCalls >= 1` and `requestBytes + 65,536 <= inputBudgetBytes`; `canCorrect` additionally requires `!correctionUsed`, `remainingMs >= 45,000`, `remainingCalls >= 2` and repair bytes headroom; `allowExploration` additionally requires `remainingMs >= 55,000`, `remainingCalls >= 3` and exploration bytes headroom. `reason` is `'reserved'`, `'reduced-headroom'`, `'correction-exhausted'` or `'final-budget-insufficient'`; `headroom.tokens` is always `'unknown'` (never a guessed token count) and `requestBytesRemaining` is numeric when `inputBudgetBytes` is known, otherwise `'unknown'`. When `!canSubmitFinal` the broker refuses to dispatch (`SPEC_CAPACITY`, zero provider sends); serialized request size above `inputBudget` also aborts before send with `SPEC_CAPACITY`. When `canSubmitFinal` but `!canCorrect` (or `correctionUsed`) the broker sets `instructions` with the final-submission reserve note and latches `final_only_recovery` so even a subsequent measured overflow sends no correction turn; an otherwise valid final submission in that band proceeds normally. Only measured output overflow (`SPEC_CAPACITY` with `kind` `recipe_bytes`, `string_bytes` or `list_count`) with valid bindings and matching scope/ledger digest becomes newly correctable — bare `SPEC_CAPACITY` is never added to the global `correctable` set in `validate.ts`. Denial, cancellation, ownership mismatch, permanent validation errors (`SPEC_AUTHORITY_CONFLICT`, `SPEC_SOURCE_AMBIGUOUS`, `SPEC_BINDING_STALE`, `SPEC_UNSUPPORTED_MODE`), prior format correction, uncertain or existing claim, and insufficient residual budget block before any provider send. The one durable claim uses the exact existing filename `spec-correction-<identity>` with `identity = runtimeDigest({runId, operationId, scope, implementationSpecVersion: 1})` (`openSync(..., 'wx', 0o600)` + fsync of file and directory) so format, semantic and size corrections share one allowance per logical planning decision (via `claimRecoveryCorrection` in `correction.ts` and the `capacity-claim` op of `scripts/spec-correction-claim.mjs`). `scope` is the frozen marked correction scope; claim eligibility recomputes `isMeasuredCapacityIssue` on every issue (never trusting a model `correctable` flag; `execution_budget` and `capacity-blocked` issues are never claimable). Immediately after the atomic claim file, a mode-0600 exclusive fsync'd sidecar `spec-recovery-<identity>.json` (<= 4 MiB) stores `claimId`, `runId`, `operationId`, `scope`, `policyDigest` (frozen recovery scope digest), `recoveryDigest` (frozen `specRecoveryPolicy.digest`), `proposalDigest = runtimeDigest(draft)` and the bounded `draft` (`RecoveryDraft`: `mode`, optional `sourceDigest`/`slicesCanonical`/`spansCanonical`/`recipeCount`, `unaffectedCanonical` mapping unaffected unit IDs (adaptive unit ID, or `r:<index>` recipe key for ordinary/v1 recipes) to validated canonical JSON strings, and `affectedUnitIds`). The draft lives host-side in `<graph home>/evidence/<runId>/` (cleaned on existing evidence prune, never sent to a guest or executable artifact); it contains only canonical unaffected units, never overflowing rejected strings. `EEXIST` with a matching valid sidecar blocks `SPEC_CORRECTION_EXHAUSTED` (`exhausted`); a bare pre-existing claim file without a matching sidecar (crash between claim and sidecar, concurrent racer, or restart replay) blocks `SPEC_CORRECTION_UNCERTAIN` (`uncertain`) with zero correction sends. Claim failure codes map to `spec.correction-exhausted` / `spec.correction-uncertain` / `spec.capacity` via `vm_diagnostic.settlement_code`. After a claim is granted on turn 1, turn 2 `Rejection('stop')`, `Rejection('validator-failure')`, `ProposalDeadline` and `subprocess.TimeoutExpired` raise `SPEC_CORRECTION_EXHAUSTED` (never transient `ProviderFailure`), unparseable proposal JSON raises `SPEC_CORRECTION_UNCERTAIN`, and bridge `verify` failure or timeout (`run_spec_bridge` float subprocess timeout `min(10.0, max(0.05, deadline - time.monotonic()))` (minimum 0.05 s timeout argument passed to `subprocess.run`; process startup, kill and reap overhead are not bounded by that argument), plus a post-verify `time.monotonic() >= deadline` check that rejects any verification returning with monotonic time at or after the deadline by raising `SPEC_CORRECTION_EXHAUSTED` even if verification returned `{ok:true}`, fallback `{ok:false, code:'SPEC_CORRECTION_EXHAUSTED'}`) raises the returned `SPEC_*` code (or `SPEC_CORRECTION_EXHAUSTED` if not a `SPEC_*` code), all permanent `specification-block` via `_SPEC_CODES` and `retry.ts`. The single correction turn issues one scoped request naming affected unit IDs, measured violations, unchanged unit IDs and the compact replacement shape while requiring unchanged units to be preserved byte-identically (the hint never embeds raw rejected text or draft bodies).

Repair shapes and post-claim verification (topology-compact only): ordinary marked step-detail overflows use bounded host-splice edit repair (`editMode: 'capacity-edits'` on the sidecar `RecoveryDraft`). `measureSpecProposal` selects `editMode: 'capacity-edits'` only when `mode === 'ordinary'`, every measured issue is `recipe_bytes` or `string_bytes` on a whitelisted `design.recipes[i].steps[j].detail` path (`i`, `j` in `0..31`), every overflowing recipe overflows only `overflowFields` within `{'steps'}`, each overflowing recipe's `allowedEdits` slots have `maxBytes >= 64` (computed from `SPEC_RECIPE_LIMITS.recipeBytes` minus canonical blanked-recipe bytes minus 64, divided across target slots and capped at `SPEC_RECIPE_LIMITS.stringBytes`), and canonical `affectedCanonical` (`r:<index>` -> canonical full recipe JSON) stays within 262,144 UTF-8 bytes. Otherwise compactable overflows limited to `steps`/`decisions` (or edit slots with `maxBytes < 64` budget) keep the base compact `RecoveryDraft` (full-plan compact replacement), and overflows of authority-pinned fields (`obligations`, `artifacts`, `collaborators`, `cases`, `exclusions`, `done.proofRefs` strings/lists) return `kind: 'capacity-blocked'` with `SPEC_CAPACITY` and `correctable: false` pre-claim (1 send, 0 claim, broker raises `ValueError('SPEC_CAPACITY')` mapped by `vm_diagnostic.py` `_SPEC_CODES` to `VM execution failed: spec.capacity` -> permanent `specification-block`). When `editMode` is `'capacity-edits'`, the broker reads `allowedEdits` from the mode-0600 sidecar on disk (never from model output), sets `policy['specRecoveryTurn'] = {'editMode': 'capacity-edits', 'editCount': len(edit_doc['allowedEdits'])}` at loop top inside `if edit_turn and edit_doc is not None:` (re-attached after the per-turn policy rebuild; never set on unmarked or non-edit turns), and `toolsFor` in `scripts/vm-tools.mjs` then exposes only a strict `submit_plan` schema requiring exactly `editCount` items of exact `{id, text}` (`additionalProperties: false`, integer `id`, string `text` with `maxLength` `maxBytes * 2`). `capacity_edit_hint(edit_doc)` instructs `{edits: [{id, text}]}` naming every listed `id` once without raw rejected text. On `turn_is_edit`, the broker parses `content['answer']` JSON and requires `edits` to be a non-empty list of dicts (else `SPEC_CORRECTION_EXHAUSTED`), then runs bridge `op='verify'` with `editMode: 'capacity-edits'` (refused with `SPEC_CORRECTION_EXHAUSTED` if `proposal` is also supplied; common bridge `claimId`/sidecar/digest checks are in the next paragraph). `verifyCapacityEdits` in `scripts/spec-correction-claim.mjs` checks sidecar shape (`draft.editMode === 'capacity-edits'`, `allowedEdits` array, plain-object `affectedCanonical` and `unaffectedCanonical`, array `affectedUnitIds`, integer `recipeCount`) and that `edits` is an array of length `draft.allowedEdits.length` of exact `{id, text}` objects (`Object.keys` sorted equals `'id,text'`, integer `id >= 0`, no duplicate ids, string `text`). It rebuilds all `recipeCount` recipes strictly from `draft.unaffectedCanonical['r:' + i]` or `draft.affectedCanonical['r:' + i]` (for `i` in `draft.affectedUnitIds`, rejecting missing, overlapping or out-of-range entries with `SPEC_CORRECTION_EXHAUSTED`), then validates every slot in `draft.allowedEdits` (integer `id`, integer `recipeIndex` in `[0, recipeCount)`, `field === 'detail'`, integer `stepIndex` present in `recipe.steps`, integer `maxBytes` in `[64, 1024]`, unique `recipeIndex:stepIndex` pair, `recipeIndex` listed in `draft.affectedUnitIds` and absent from `draft.unaffectedCanonical`) and each edit `text` (`/\S/.test(text)` non-blank, no control characters in `[\u0000-\u001F\u007F]` and no triple-backtick fences, `Buffer.byteLength(text, 'utf8') <= slot.maxBytes` and `Buffer.byteLength(JSON.stringify(text), 'utf8') - 2 <= slot.maxBytes`). It writes `text` only into `recipe.steps[slot.stepIndex].detail` of the rebuilt recipes and calls `verifyRecoveredProposal(record, { slices: JSON.parse(draft.slicesCanonical), design: { spans: JSON.parse(draft.spansCanonical), recipes } }, { allowPartition: false, policyDigest, recoveryDigest, source })` in `lib/implementation-spec/partition.ts` (preserving `SPEC_BINDING_STALE` from that call, mapping every other non-ok code to `SPEC_CORRECTION_EXHAUSTED` and catching all exceptions into `SPEC_CORRECTION_EXHAUSTED`); on success `verifyCapacityEdits` returns `{ ok: true, partitionChildCount: 0, canonical: canonical(rebuilt) }` and the broker sets `content = dict(content, answer=verified['canonical'])` (canonical JSON string rebuilt from disk draft plus verified edits; the model never supplies slices/spans/unaffected recipes on edit turns). `verifyRecoveredProposal` in `lib/implementation-spec/partition.ts` first checks `record.policyDigest === policyDigest` and `record.recoveryDigest === recoveryDigest` (`SPEC_BINDING_STALE`), then by `draft.mode`: adaptive requires `ledger`, `policy` and `units` array, fails closed with `SPEC_UNSUPPORTED_MODE` when `hasPartition` (`parentId` present or `units.length !== ledger.authority.units.length`), checks each `draft.unaffectedCanonical` unit via `canonicalUnit` equality (`SPEC_AUTHORITY_CONFLICT` on mismatch) and runs `compileSpecifications(ledger, proposal, policy)` (returning `{ ok: true, partitionChildCount: 0, planDigest }`); ordinary checks `slices`/`design.spans`/`design.recipes` arrays, `recipeCount`, `canonical(p.slices)`/`canonical(p.design.spans)` equality (`SPEC_AUTHORITY_CONFLICT`), each `unaffectedCanonical` `r:<index>` `canonical(recipe)` equality, `decodeRecipe` on every recipe (`SPEC_CAPACITY` on failure) and `compileSlices` against `input.source` (returns `SPEC_BINDING_STALE` if `input.source` is not a string, else `compileSlices` error `SPEC_*` code or `SPEC_FIELD_MISSING`); v1 checks `slices`/`recipes` arrays, `recipeCount`, `slicesCanonical` and `unaffectedCanonical` `r:<index>` equality, `decodeRecipe` on every recipe requiring `decoded.unitId` equal to the flattened slice step criteria id at that index and `ids.length === recipes.length`. On `!verified.ok` the broker raises `ValueError(vcode)` where `vcode` must start with `SPEC_` (else `SPEC_CORRECTION_EXHAUSTED`), mapped to lowercase dotted `spec.*` settlement/broker codes by `vm_diagnostic.py` `_SPEC_CODES` (e.g. `SPEC_CORRECTION_EXHAUSTED` -> `spec.correction-exhausted`) and classified permanent `specification-block` by `retry.ts`; it also checks `time.monotonic() >= deadline` after verify (`SPEC_CORRECTION_EXHAUSTED`), and checks `len((verified['canonical'] if turn_is_edit else content['answer']).encode('utf-8')) <= 131072` (covering both host-spliced `canonical` on edit turns and the model's exact `content['answer']` on non-edit turns); an oversized recovered answer fails closed with `SPEC_CORRECTION_EXHAUSTED` (`spec.correction-exhausted`, permanent `specification-block`, never a third send or partial retention). Bridge `verifyCapacityEdits` also refuses `Buffer.byteLength(canonical(rebuilt), 'utf8') > 131072` (`128 * 1024`) with `{ ok: false, code: 'SPEC_CORRECTION_EXHAUSTED' }` before returning `canonical`, and bridge non-edit `verify` likewise refuses a serialized `proposal` exceeding `131072` UTF-8 bytes with `SPEC_CORRECTION_EXHAUSTED` before `verifyRecoveredProposal` runs. Bridge stdout replies are written synchronously with a full-buffer `writeSync(1, buf, offset, ...)` loop and natural process exit (never `console.log` plus immediate `process.exit(0)`, which truncated pipe replies above the 64 KiB kernel pipe buffer at 65,536 bytes). Store `decisionBrief` (`previewOrdinary` / `previewV1` / `previewAutomaticPlan`) revalidates the returned full plan with real frozen bindings (`candidateId`, `baseline`, manifests, frozen policy) before any implement dispatch. Unmarked runs never set `specRecoveryTurn` and keep byte-identical tool schemas and prompts.

Partition verifier, post-repair validation and design-verification result (`lib/implementation-spec/partition.ts`): `verifyPartition` implements the FR-5 mechanical invariants against the authoritative frozen ledger: replacements bind to `parentId` and the original draft (`draft.unaffectedCanonical` keys and canonical values must match the returned unaffected units byte-for-byte, never the rejected text), child `id`s match `SPEC_UNIT_ID`, are unique, distinct from the parent and non-parent unit IDs, with `2 <= childCount <= MAX_SPLIT_PER_UNIT` and global unit count within `compilePlan`/`slice` envelope limits; required `obligations` assignments are compared as multisets across children per parent and `kind` is preserved; `artifacts`, `cases`, `collaborators`, required `decisions` and `exclusions` compare as canonical multisets equal to the parent's authorized values (no invented or missing facts); `done.proofRefs` equals `[parent.checkId]` (or unchanged original proofRefs per parent authority) and `done.predicate` stays `'all-authorized-proofs-match'` when proofs are present (weakened review/validation blocks); `unit.checks` stay bound to parent `checkId` without extra privileges, routes, services, inputs or rubric changes; when `draft` is supplied, its `draft.unaffectedCanonical` keys must cover every non-split original unit (`SPEC_BINDING_STALE` on missing pins) and match each returned non-split unit's canonical value (`SPEC_AUTHORITY_CONFLICT` on edited pins); child `paths` form a pairwise-disjoint union equal to parent `paths` (no overlapping writes, missing paths or cross-unit path transfer); child `after` references only `parent.after` or earlier siblings in topological order (no dangling/self/forward references or cycles) and non-parent successors' `after` stay valid. Step 5 (`compilePartitionedSpecifications` / `verifyPartition`) deterministically merges children in place of the parent and recompiles the complete plan with `compileSpecifications` against the original ledger and policy, computing a fresh plan digest (`planDigest`) that still requires the existing supervisor `op=decide` approval on that digest before any implement operation is dispatched. On ANY failed invariant or failed recompile it returns `{ok: false, code}` with no partial plan.

Design verification of which modes can prove an independent partition (PRD Open questions, verified empirically and in source): NONE of the current marked modes can compile a multi-child partition into a valid frozen plan today. Adaptive v2's frozen `compileSpecifications` (`lib/implementation-spec/compile.ts` -> `compilePlan` and `step-plan-validator.ts` check authority) binds every proof unit `u` to its single authorized `checkId` (`checks: [u.checkId]`), and `verifyPartition` correctly preserves `checks: [parent.checkId]` per FR-5.2/FR-5.3 — so `validatePlan` rejects derived sibling units that share the parent's `checkId`, and changing `checkId` to invent child proofs violates FR-5.2/FR-5.5 and frozen check manifests. Ordinary and explicit v1 envelopes likewise lack independent per-child check/ownership bindings that compile without weakening frozen checks. Decisively, downstream `compileRetained` (`lib/adaptive/automatic-graph.ts`) and accepted-plan retrieval in `store.ts` compile every retained automatic planner answer against `sealedLedger(decision.sealed)` — the original frozen ledger — via `compileSpecifications`, which requires `proposal.units.length === ledger.authority.units.length` and exact original `unit.id` per position (`lib/implementation-spec/compile.ts`); derived child IDs therefore cannot pass mandatory frozen-ledger plan compilation at `implement` retrieval even if an isolated derived-ledger compile succeeded. Consequently: (1) production repair is topology-compact only (never `parentId` splits): `capacity_correction_hint(issues, omitted, recovery_policy, draft)` in `vm_broker.py` offers the compact full-plan replacement shape (the hint names the exact strict `submit_plan` envelope per mode — `{slices, design:{spans, recipes}}` for ordinary, `{sourceDigest, units}` for adaptive, `{slices, recipes}` for v1 — and explicitly forbids nonexistent envelope keys such as top-level `units`/`design` on ordinary, `slices`/`design` on adaptive or `design`/`units` on v1; names the byte-identical keys `verifyRecoveredProposal` checks: `slices` and `design.spans` plus unchanged `design.recipes[i]` for ordinary, `sourceDigest` and whole unaffected `units` objects (`id`, `goal`, `paths`, `after`, `checks`, `recipe`) unchanged in their exact original array positions plus affected unit `id`/`paths`/`after`/`checks` unchanged for adaptive, and `slices` plus unchanged `recipes[i]` for v1, identifying unaffected entries by model-visible JSON paths or unit `id` rather than internal `r:<i>` canonical keys, and instructing only listed overflowing fields to shrink; because the broker's stateless turn-2 `request` carries the original pre-turn-1 `payload` rather than turn-1's proposal, compact hints also append a bounded `reference` JSON object (omitted when its compact JSON serialization exceeds 49,152 UTF-8 bytes) containing ONLY host-side validated canonical sidecar `draft` fields (ordinary: parsed `slices` from `slicesCanonical`, `designSpans` from `spansCanonical` and `unaffectedRecipes` mapping exact `design.recipes` array indices as decimal strings to parsed `unaffectedCanonical` recipes; v1: `slices` from `slicesCanonical` and `unaffectedRecipes` mapping exact `recipes` array indices; adaptive: `sourceDigest` and `unaffectedUnits` mapping unit `id` to whole parsed `unaffectedCanonical` unit objects to place at the `units` array index whose `id` matches), with explicit copy rules and never raw rejected response text or overflowing strings; retains measured-vs-limit per-issue values explicitly cancels earlier long-text instructions for the overflowing strings and tells the model to write brand-new short text rather than lightly editing its previous long strings, and adds a computed conservative byte target of ~32% of `stringBytes` (`max(64, int(stringBytes * 0.32))`, word estimate `max(5, byteTarget // 8)`) with ~70% of `recipeBytes` so shortened strings do not land marginally above the byte limit), and ordinary step-detail overflows use `capacity_edit_hint` plus `editMode: 'capacity-edits'` host splicing which preserves all original unit IDs and touches only listed step `detail` fields (with the same explicit override of earlier long-step-length instructions, fresh short text guidance, no-newline/no-code-fence rule, and per-slot concrete `targetUtf8Bytes = max(16, int(maxBytes * 0.32))` and `targetWords = max(4, targetUtf8Bytes // 8)` beside `maxBytes`), production planner `submit_plan` schemas are never relaxed to accept `parentId`, and `vm-tools.mjs` has no partition-only schema branch (strict `Value.Check` rejects unknown `parentId` keys via `additionalProperties: false`); (2) even if `parentId` reached the capacity bridge, `measureSpecProposal` classifies `hasParentIds` as non-capacity `SPEC_REFERENCE_INVALID` (never claimable as capacity), and `verifyRecoveredProposal` independently rejects any adaptive proposal with `parentId` or non-original unit count with `{ok:false, code:'SPEC_UNSUPPORTED_MODE'}`; (3) `verifyPartition` and `compilePartitionedSpecifications` remain pure mechanical verifier/test exports (`compilePartitionedSpecifications` has no production caller in `store.ts`, `compileRetained` or the broker); (4) when a model returns split-shaped output on a correction turn, strict schema `SPEC_FIELD_MISSING`/`SPEC_REFERENCE_INVALID` or bridge `verify` `SPEC_UNSUPPORTED_MODE` fails closed: `vm_diagnostic.py` `_SPEC_CODES` maps every `SPEC_*` ValueError to a `spec.*` code (`spec.field-missing`, `spec.reference-invalid`, `spec.unsupported-mode`, etc.) that `retry.ts` classifies permanent `specification-block`, with at most the 2 sends already spent (never a third send), never a partial candidate, and never a new graph operation. Two-phase compact verification: bridge `verify` (`verifyRecoveredProposal`) checks claim/sidecar/draft/policy/recovery digests, and for adaptive verifies `unaffectedCanonical` against canonicalized original `authority.units` plus `compileSpecifications` on the original ledger/policy; for ordinary checks `recipeCount`, canonical `slices`/`spans`/unaffected recipes, `decodeRecipe` on all recipes and structural `compileSlices` (frozen `source`, projection bounds for the broker pre-check), then `GraphStore.previewOrdinary` on `op=decide` revalidates with the real candidateId, baseline and `mode` before binding; for v1 checks `recipeCount`, canonical `slices`/unaffected recipes, `decodeRecipe` and positional `unitId` ↔ flattened `steps.criteria` alignment, then `GraphStore.previewV1` -> `compileInitialV1` with frozen manifests on `op=decide`).

Correction verification and durable bridge (`scripts/spec-correction-claim.mjs` `op='verify'` -> `verifyRecoveredProposal` in `partition.ts`): called by `vm_broker.py` after a capacity-claimed correction proposal before returning it to the supervisor. The bridge writes every JSON response (including large `canonical` edit verifications and the catch fallback) by looping synchronous `writeSync(1, buf, offset, remaining)` until the whole UTF-8 buffer is written and never calls `process.exit(0)`, so stdout over a pipe never truncates at the 65,536-byte pipe buffer (which previously caused valid >64 KiB edit recoveries to fail with `SPEC_CORRECTION_EXHAUSTED` while `console.log` + `process.exit(0)` cut output at 65,536 bytes). Bridge first checks `claimId === runtimeDigest({runId, operationId, scope, implementationSpecVersion: 1})`, that `spec-recovery-<claimId>.json` is a regular file <= 4 MiB, that record `version`/`claimId`/`runId`/`operationId`/`scope` match and `runtimeDigest(record.draft) === record.proposalDigest` (returns `SPEC_BINDING_STALE` otherwise); `verifyRecoveredProposal` checks `record.policyDigest === input.policyDigest` and `record.recoveryDigest === input.recoveryDigest` (`SPEC_BINDING_STALE` otherwise), runs the per-mode validation above, and returns `{ok: true, partitionChildCount, planDigest?}` or `{ok: false, code}`. Broker raises `ValueError(code)` on `!verified.ok` (mapped by `vm_diagnostic.settlement_code` to permanent `spec.*`), and ANY second rejection after a capacity claim raises `SPEC_CORRECTION_EXHAUSTED` (never falling into `marked_correction_claim` or spending format budget). Store `decisionBrief` (`previewAutomaticPlan` / `previewOrdinary` / `previewV1`) compiles the retained corrected design again with real frozen manifests/bindings before an accepted plan can dispatch implement.

Diagnostics and rollback (FR-6): broker `spec_diag` emits bounded records through `BrokerDiag.spec_recovery` (`scripts/diag_emit.py`, event kind `spec_recovery`, stage `spec-recovery`, actor `broker`) emitting `data` with `category: 'spec_recovery'`, `specRecoveryVersion: 1`, `phase` (from broker stage such as `admission`/`claim`/`verify`/`budget`/`policy`, sanitized to `[a-zA-Z0-9_.:-]` max 32 chars), `reason` (sanitized same charset max 48 chars, default `'unknown'`), `disposition` in `not-eligible` | `no-budget` | `claimed` | `corrected` | `exhausted` | `uncertain` (unknown values coerced to `'uncertain'`), `limit`/`actual` (non-negative safe integers or `null`), `remaining` (`remainingMs`/`remainingCalls` non-negative safe integers or `null`, `requestBytesRemaining` non-negative safe integer or `'unknown'`, `tokens: 'unknown'`), `outcome` (sanitized max 32 chars or `null`), `partitions` (clamped `0..128`) and `model`, with `severity: 'info'` for `claimed`/`corrected` else `'warn'`, wrapped in `try/except Exception: pass` — never raw capture or rejected strings. Broker `SPEC_*` codes map through `vm_diagnostic.py` `_SPEC_CODES` to lowercase dotted `spec.*` codes (e.g. `SPEC_CAPACITY` -> `spec.capacity`, `SPEC_CORRECTION_EXHAUSTED` -> `spec.correction-exhausted`); `retry.ts:61` (`/VM execution failed: spec\.[a-z-]+/` -> `{ kind: "permanent", reason: "specification-block" }`) and `lib/failure-diagnostic.ts` (`spec.capacity`, `spec.correction-exhausted`, `spec.correction-uncertain` labels) classify them as permanent so `op=retry`, transient replacement and model-chain failover never re-send a claimed or exhausted planner. Rollback affects new runs only: pass `implementationSpec: false` on new `init`/`preview` calls, or set `PI_WAVE_SPEC_RECOVERY=0` in the supervisor environment before new run initialization (checked only at preview/init in `store.ts`); `GraphStore.specRecoveryPolicy(runId)`, `validateSpecRecoveryPolicy`, `claimRecoveryCorrection` and bridge `verify` do NOT read that env var, so already-frozen runs keep readers and enforcement through resume/replacement. The incident run is never reinterpreted or resumed under new semantics, and legacy unmarked runs never receive `specRecoveryPolicy` or limits tool-description additions.

### Reliable progress for long VM attempts

`tasks/prd-vm-progress-reliability-remediation.md` governs corrections to the phases below. A capture binds one attempt, generation and instant: only current private data can diagnose work. Preserve call start across adaptive marks; distinguish a failed refresh from a fresh read of unchanged bytes. Join exact, bounded `vm-work.json` v1/v2 pairs only. V2 records actual returns and returns at advancement, effective availability, command exits, post-operation balances, adaptive acknowledgements and verified checkpoints. Compare resolved ranges or equivalent completed operations in a private 32-observation window; persist only aggregate counts and completion intervals. All terminal surfaces and the collection owner use the same projection, including uncertainty without a milestone. The owner alone confirms episodes, rechecks authority and result under collection serialization, and claims a durable generation before sending. Only explicit sink acceptance is delivery. No replay of ambiguous claims or live notice after termination. Alerts default off; certification requires the paired offline VM replay and independent audit specified in the remediation work order.

Fresh worker tabs cannot detect a regressing generation, changed same-sequence contents or a regressing same-call event from the current files alone. Under collection serialization the owner records the last validated observation boundary (`vm-progress-boundary.json`, version 1, private, ≤2,048 bytes, atomically replaced, bound to recorded owner and attempt, capture instant, base and optional event high water). Readers use it only to reject inconsistent evidence, never as the live sample or a delivery grant. An attempt without a prior observation uses its actual current files; an unsafe boundary suppresses diagnostics. Do not retain a history or recreate cleaned directories. An invalid boundary interrupts confirmation without implying recovery. A terminal fence prevents further live samples, but only a successful read of the matching terminal file supplies its display data. The owner persists even a terminal observation first seen by another view.

Notification delivery requires an explicitly acknowledging in-session port that can order acceptance with result publication. A normal return from a void callback is not acknowledgement. The current Pi void UI and independent worker rename supply no such guarantee: suppress this handoff even if opted in, rather than delaying a worker or racing terminal publication. Prove the positive case with a serialized, isolated recording sink. This limitation blocks live rollout.

Apply tasks/prd-vm-progress-reliability.md in phases. Phase A (US-001–002): the reader accepts safe-integer sequence (1..MAX_SAFE_INTEGER) and calls (0..MAX_SAFE_INTEGER) while keeping every other validation, the 1,024-byte base limit, identity binding and terminal/cached-sample rules; the producer replaces the 97-slot lifetime queue with a latest-value mailbox (offer/close/take, one pending snapshot, writer-only waiting, coalesced publishing at ≤4 batches/s, terminal bypass) and removes both sequence-96 guards with centralized sequence freezing. Observation only: no telemetry may drive dispatch, retry, acceptance or provider input. Shared golden fixture test/support/progress-golden/ (synthetic key run_fixture:op_fixture:implement:0:0:fixture/model:pi) is consumed by Python and TypeScript tests. Phases B (optional vm-work.json detail, bounded counters, balances, adaptive bridge) and C (pure projection, anomaly classification, one notification per episode) follow the PRD's contracts; ship reader before producer, detail before notifications.

### Local Pi gateway rehearsal

Register `/wave-web rehearse` through the shipping TUI command only. Exercise PublicGateway with a fixed HTTPS fixture, synthetic address and in-memory transport, including an explicit denied request before resolution. No user URL, DNS, HTTP, attachment, grant, persistent change or live fallback. Report fixture success only after verifying delivery and denial. Test the real extension in a disposable offline Pi profile. Public reads and provider trials require separate approvals.

### Phase 6: offline integration contracts

Apply US-014–016 of tasks/prd-agent-capability-platform.md. Trusted pinned tool adapters may request only a gateway read or prepare an ActionCoordinator preview; never expose a server transport to the caller. Release immutable public evidence only against current graph facts and declared recipients. Persist explicit per-capability switches and active format requirements separately from durable receipts. These are offline host contracts; no automatic enablement or live registration.

### Phase 5: offline rendering and actions

Apply US-011–013 and Actions and form submissions in tasks/prd-agent-capability-platform.md. Only a trusted isolated renderer behind the public gateway may supply bounded evidence; absent confinement means browser_unavailable. No live engine or submission adapter is registered. Exercise disposable sessions with deterministic ports. A host-only ActionCoordinator composes a sealed public-form plan and private transactional claim store. Render the sealed plan locally, require a separate Submit once decision and revalidate the exact binding before claim and send. No automatic retry; ambiguous or interrupted sends block further intents pending reconciliation. Keep actions disabled by default; no graph authority follows from receipts.

### Phase 4: public reads

Adopt the network and research pipeline of tasks/prd-agent-capability-platform.md US-008–010. Introduce a private gateway with injected resolution and pinned TLS transport ports. Only exact approved HTTPS routes; authorize before DNS, connect, send, redirects and delivery. Skip robots.txt entirely for approved public reads: no preflight request, parser, or decision. Enforce all budgets, including pacing between actual navigations, and default to unavailable when policy or grant cannot be established. Extract only bounded configured fields. Use deterministic offline fixtures only; no external service activation.

### Offline capability links

For explicitly granted scratch sessions with supervisor-supplied required checks and a private journal, seal the latest owned edits on interruption and report the head only over a trusted supervisor callback. Use GraphStore pin retention and registration checks to resume only a separately granted direct replacement. Verify in a clean VM and recheck eligibility before releasing scratch; no staging or candidate from recovery. Without those host arrangements leave ordinary dispatch unchanged. Exercise the links with a temporary graph and scripted provider; no live activation.

Compose offline collection with a host-authenticated attachment and durable shared charges before reading and reauthorization before delivery. Discovery requires separate trusted profile configuration, authorized search and destination readers, run-scoped handles and bounded citation evidence. No implicit provider, external connection or v1 grant reuse. Test only with injected offline adapters.

### Capability bridge: offline integration only

Explicit `workspaceTools: true` at manual dispatch may extend the readable-input v2 grant only for an ordinary writable projection build implement attempt with owned files. No inheritance on retry or automatic dispatch. The trusted launcher carries that boolean into the pinned VM specification, never from a proposal. Only then add workspaceRead, workspaceEdit and workspaceRun. Checkpoint retention must use a separate immutable supervisor pin keyed by source attempt, with lookup restricted to the registered workspaceRecoverySource; never infer eligibility before registration. Keep recovery inactive without independent retention and verification. For offline collection snapshot composition admit work within a shared deadline, retain only reauthorized partial results and discard revoked evidence immediately before delivery. Bind service-client charges to trusted run and attempt identities across replacement, retaining v1 and keeping external activation disabled.

### Capability integration: separate phase increments

Phase 2: bind workspace recovery only through the existing registered replacement check. Reserve capability usage atomically in private run storage before I/O, retaining charges across retries. Phase 4: keep authenticated wave-collection v1 envelopes and attachment checks. Only fetch exact approved HTML or JSON pages with current read-only web policy and current approval checked on each gateway stage. No policy writer in the child. Stop in-flight reads on revocation. Keep unsupported readers and absent policy as explicit gaps. Test packaged composition offline using injected ports only; no fixture switches in production.

### Web policy: phase 3

Adopt US-006–007 and the operator UX, persistence and concurrency section of tasks/prd-agent-capability-platform.md. Keep policy local to the operator, disabled on first use and fail closed. No network or provider grants. Serialize writes with SQLite immediate transactions. Pending prompts record their originating process; a second terminal must not expire a live origin's pending decisions. Expire orphaned prompts at startup and reject resolution after origin exit. A liveness error cannot confer consent.

### Agent capabilities: US-004/005 workspace protocol and verification (phase 2)

Only an explicitly granted offline implement workspace may use workspace_read, workspace_edit and workspace_run (v2, idempotent request IDs, shared inspection budgets). Keep ungranted sessions unchanged. Seal the owned delta against the trusted attempt, source, inputs, ownership, revision, toolchain and required argv checks. Require an independently pinned manifest digest. Reconstruct in a clean VM, rerun required checks offline, validate the stopped tree with existing validators. A verified checkpoint is private intermediate evidence, never authority, a candidate or publication. No provider enablement until graph recovery can revalidate the pin through an eligible transition. Use a single private, size-bounded adaptive journal record for a sealed workspace. Bind its head independently to the original attempt. Recovery requires the immediate interrupted predecessor identified by the store for a registered running replacement, rechecked before and after fresh verification. Reject any other source or changes beyond the attempt key; never import prior authority. A missing, ambiguous or oversize record blocks recovery.

### Agent capabilities: US-004 private workspace backend (phase 2)

Keep one serialized GuestWorkspace per eligible offline build implement attempt. Use the VM's validated flat source map as a virtual root, never a host path. Store only an in-memory owned delta, with exact unique text replacements conditional on SHA-256 or explicit absent creation; reject ambiguous paths, prefix collisions and binary edits. Read bounded UTF-8 pages. Run direct argv via a generated Python exec in a fresh check boot over a copy of the merged source, using the existing guest deadline and descendant cleanup. Never adopt command writes. Reauthorize under the queue lock before access and after checks; abort invalidates access, seal freezes edits. No provider exposure, new graph grants or checkpoint import until end-to-end gates pass.

### Agent capabilities: US-003 attempt authority (phase 2)

For each new readableInputs dispatch mint a private v2 manifest beside vm.json, pinned by digest in the launch command. Bind the exact request bytes, run, operation, attempt, graph, node, ownership, local inspection methods and a fresh random epoch to an absolute deadline (at most 3300 seconds). Validate before launch. The broker carries the trusted pin into the prompt child, requires matching active epoch and unexpired assignment before provider work and each inspection (including replay), and refuses missing or downgraded bindings. Cancellation revokes the epoch. Never send authority to a guest or provider. Existing non-v2 dispatches and explicitly attached v1 services keep their separate protocols. No external method is eligible; new tools require a new version or explicit profile.

### Agent capabilities: local inspection v2 (implementation target)

Adopt `tasks/prd-agent-capability-platform.md` US-001–002, tool protocol and budgets, and M01–04 for new ordinary offline VM attempts only. Freeze per-input `modelReadable` (absent means false); a positive opt-in selects v2. Exclude independent review, adaptive execution and attached services. Verify immutable bytes against frozen identities before exposing a separate inventory. Use strict native/JSON `read_input` proposals, opaque attempt-bound cursors, idempotent request IDs, UTF-8 pages and independent 128 KiB input and repository allowances in place of the legacy read count for v2. Respect tighter provider and deadline limits. Retain bounded head/tail check streams with explicit loss and expiry; reserve verification capacity. Preserve legacy transport, grants, tool correction, settlement and publication. Later phases require separate adoption.

### Automatic decomposition v2 (new builds only)

The exact legal-assistant timer request in the extension README selects a separate pinned pair. RED owns tests/architecture/test_hook_command_timer.py; in scratch run its pytest-compatible test_hook_command_timer(tmp_path) without site packages against a reference, a status mutant and an absent target. Require observed reference invocations, an assertion on the mutant and a missing-script failure. GREEN owns scripts/time-hook-command.py; rerun the test and independently verify literal child arguments, environment, cwd, stdin, stdout/stderr, status, monotonic nanoseconds, exclusive private JSON and refusal before child execution. Execute only in disposable guests. Neither step attests to baseline measurements, documentation or hook integration.

`tasks/prd-automatic-adaptive-task-decomposition.md` A01–A28 governs this staged change. Only v2 supersedes the v1 opt-in, initial-implementation-only and no-cross-attempt-reuse rules below. New compatible offline projection builds select auto after the offline matrix and package rehearsal, behind a reversible rollout switch. Explicit off, unsupported contexts, required mode, v1, historical unmarked definitions and in-flight frozen decisions remain distinct. All init paths use the same resolver. Store frozen decisions and operation bindings additively in the existing graph database, never deriving old state from new defaults.

1. Index unchanged selected source bytes and spans, preserving manual and live obligations. Before init, bind root, revision, scope, inputs, policy, environment and exact proof bytes to deterministic preparation. A read-only preview is not a grant. Only pinned parameterized templates or private, expiring, revocable per-check operator decisions authorize fixtures; reject changed bindings, post-freeze edits, ambiguous scope and absent capacity. Execute controls and proof programs only in isolated offline guests. Require exact structured results, discriminating controls, transitional RED in its intermediate state and lasting GREEN at the final state.
2. The existing Thinker partitions only sealed identifiers. Show a compiled digest before acceptance; recompile at decision and bind that digest and assignment transactionally. Merge overlapping and dependent work, cover every criterion exactly, preserve disjoint siblings, check worst-case split, replay and finalization costs on every frozen route. Reuse the v1 validator, scheduler, controller and dispatch envelope. Fail closed, never raise budgets, infer authority from a PRD, or start a separate planner or retry loop.
3. Append bounded verified owned edits and proofs under trusted attempt storage before a compare-and-swap head. Only a settled, fenced, clean prior attempt in the same run and logical operation with matching authority and explicit permission is eligible. Replay owned bytes, never commands, checkpoints, verdicts or sessions; recheck every intermediate state from clean source, charge cumulative costs and issue fresh receipts. Stop at invalid evidence or insufficient resources. A repair uses only the graph-authorized current base, invalidates affected descendants and rechecks unaffected obligations. Preserve graph counters, approvals, normal settlement, publication and evidence pruning.
4. Project safe mode, story, step, counts, pending authority and recovery from trusted state in preview, status, watch and worker views. When a valid attempt-matched adaptive sample exists, terminal failure notices (presentFailure display and automatic field, lifecycle diagnosis, auto-collect failure displayContent, parked-delivery session notice and operator displayContent) and terminal worker viewers also render this I line from the frozen automatic facts, filling step and verified/remaining counts from that sample (preferring retained evidence/<runId>/adaptive-<sha256(attemptKey)>/vm-progress.json, falling back to the attempt's own acpx sample before cleanup, never classifying it as live or borrowing another attempt's sample); failure notices omit the extra line when no valid sample exists to stay inside terminal layout budgets, while terminal worker viewers show step - and verified ?.  Model-facing failure reasons, recovery instructions and policy stay unchanged. Observations never change policy. Verify with synthetic timer and independent repository journeys including controls, interruption, repair, package rollback, temporary terminal captures and ordinary-vs-auto measurements. Never assume offline checks prove live compatibility.
5. Keep substantive descriptions and unassigned normative sections visible. Parse committed Markdown selections as explicit file and story lists, not ID mentions in prose; ask for clarification on ranges, exclusions or mixed scope. Compare lasting typed targets across both catalog and individually approved checks before sealing. Limit novel operator checks to a bounded, independently controlled JSON property verifier with exact per-criterion approval; never accept arbitrary verifier programs. Keep source requirements mandatory even when the Thinker suggests other goals. Trusted profile configuration can narrow or group but cannot raise existing ceilings. An authenticated unfinished provider call on v2 may settle as a candidate-free failure, not success; debit from before launch. Only conclusively unlaunched retries can omit the prior settlement. Check replacement admission inside the retry transaction before committing any supersession or budget change. A pinned head without a committed verification is not a replayable prefix. Keep full Python verification and dispatch-time revalidation independent of admission. Bound repair assignments and retain original reports independently. Admit the serialized repair document only if it can fit the shared read allowance and every frozen input window. Reserve a read batch and a submission for paged repairs. At dispatch, include serialized slices in workflow sizing and preflight the complete broker request (inventory, instructions, tools and all required report slices) before launch, then recheck before guest or provider work. Count actual reads and calls, not previews. A role description is not metadata. Preserve its source span even when the requested outcome repeats a heading. Story titles and structural labels are not obligations. Within a numbered story or acceptance section, preserve other nested headings as separate source spans; unclear headings require clarification. An acceptance label can be a hash heading, an underlined heading or a plain or emphasized field. Underlined labels use their heading level; fields apply within the enclosing story. Manual and live subheadings stay pending, and contradictory checks still block preparation. In all live projections count the broker’s verified proof units, not grouped activations. Match both group and fallback step IDs to the frozen story. For a postimage repair, match the retained findings to that operation’s bound assignment, even after later review rounds. Display only the selected atomic repair step and its story, never another lasting unit or the original RED and GREEN again.

### Adaptive build v1 (default off; staged verification)

Limit opt-in to offline projection builds. Refuse NAT at initialization and dispatch, including on feedback rounds. Use adaptive planning and implementation only in round 1, fix iteration 0; ordinary feedback repairs use the updated assignment without replaying the initial steps. Admit plans only when every implementation route can fit the primary sequence plus reserves.

Before opt-in, reserve one minute for startup separately from cleanup, bound guest launches by the remaining parent work interval, and admit the complete pending queue against calls, checks, activations, time and current snapshot context before activation or split. Recheck actual context on each call. Only a verified call reservation with no subsequent guest launch or result may preserve a matching terminal provider failure through ordinary classification; ambiguous guest and malformed evidence remain blocked. Require disposable graph parity through audit and independent approval before opening either public guard.

Stage the broker and collector behind a frozen implementation envelope carried by the private workflow file. Public activation remains gated through offline verification. Freeze a conservative monotonic watchdog deadline before launcher creation. A trusted invocation shares the existing proposal decoder, correction, skill and read allowances. Persist invocation reservations, refusal and proof records; mark a previously interrupted attempt recovery-only, never relaunch an ambiguous invocation. Only an independently reconstructed complete chain can settle. Keep private recovery data under run evidence until prune. Render bounded checkpoint state as observation only.

Rehearse the same disposable timer task offline and, separately, with the authorized provider. Live trials are not rollout: one adaptive and one disabled control on `alibaba/deepseek-v4.1-flash-1214`, each at most 12 calls, 180 seconds per call and 900 seconds total, no retries, fallback, or publication. Do not spend a trial on failed preparation. After those trials, a separate one-use authorization covers only the revised adaptive guidance on the same disposable fixture and route, with identical limits after offline rehearsal. Preserve the earlier markers; use `guidance-v2/live-adaptive` for this trial. A further single-use approval for the scoped-task change uses `scoped-task/live-adaptive` after fresh offline rehearsal, adaptive only with the same route, fixture and limits. Record only per-execution timer file digests for comparing intermediate and final edits, never raw provider programs.

For adaptive implementation requests only, set `task` to the current approved goal and send the unchanged parent prompt as `parentContext` for constraints. Distinguish pending criterion IDs outside this activation from verified criteria. Neither context nor a no-op program can satisfy an approved check.

Only new explicit opt-ins carry the frozen offlineProjection marker. Reject dispatch of earlier adaptive runs before preparation without disabling settlement or cancellation. Verification requests strip NAT and resolver settings. Require green evidence on the final activation of every adaptive slice, including every possible final fallback; expected-red checks alone are intermediate evidence only. Cap calls at the ordinary broker ceiling. On archival failure preserve the original attempt and refuse recursive run cleanup while its adaptive journal exists. Resume interrupted archival only with matching private request bytes and no competing destination.

Adopt sections A–I and M1–M11 of `tasks/prd-adaptive-build-steps.md` for offline implementation. At ordinary Git build init freeze `adaptiveBuild` separately from routing in the hashed graph. Resolve every implementer route using frozen windows, exact model then approved task overrides; use the strictest compatible limits across routes. Task keys select only supervisor-approved slice IDs. Absent or disabled policy leaves the graph unchanged. Reject unsupported modes and unknown settings. Block execution during rollout rather than silently falling back. No live migration.

Bound the native planner schema to depth 8, including task overrides. Each adaptive `thinker_plan` decision pairs `slices` with `manifests` keyed by slice ID. Each manifest maps `required` criterion IDs to check IDs and `checks` to a frozen named fixture and its digest, expected exit and structured assertions. Revalidate from the retained decision, without trusting worker-supplied executable checks. Serialize at most 48,000 bytes per slice and per manifest, and require the initial checks to fit the broker’s three-check allowance.

The current `vm-provider.mjs` stream call provides no verified per-step output enforcement on any adapter; reject mandatory token caps on all routes. Use monotonic time with unknown usage otherwise. `delegate_core.py` sets an outer 3600 s timeout and `vm_broker.py` a 3300 s proposal ceiling. They are not synchronized: do not infer available cleanup time from nominal limits. Freeze a 60 s reserve inside the earlier deadline and require actual remaining watchdog time before activation. Never extend the parent. Bind policy and plan digests independently through dispatch and collection. Rebuild from frozen source plus authenticated stopped deltas, preserving private claims, proofs and heads with run evidence until prune. Ambiguity blocks replay. No partial candidate, host checks, interactive services or graph bypass.

Native proposal compatibility (US-005): Qwen's mixed replies may contain a valid call. After excluding thinking, `vm_proposal.decode` accepts exactly one string-valued text block alongside exactly one native tool call in either order, on any native route. Ignore that text for execution, never parse it or fall back to it. Do not mutate the message. Apply all ordinary stream, raw argument, schema and authorization gates unchanged. Keep single-block handling, JSON-only transport, prompts, rejection history and correction budgets unchanged. T10 requires repeated valid pairs to pass without correction and invalid calls to fail identically to standalone calls; no other new shape may pass. Live improvement still requires matched evidence.

## Codex file-store renewal

Use `CODEX_HOME/auth.json` (default `~/.codex/auth.json`). Read JWT exp only for scheduling; it proves no authenticity. Keep opaque legacy access tokens compatible; reject malformed JWT expiry. At 60 seconds remaining or less, read-only preflight requires a refresh token. At dispatch acquire bounded `auth.lock`, reread, refresh once if still needed via the fixed Codex OAuth endpoint and public CLI client, validate fresh expiry and account continuity, preserve unrelated fields and any rotated tokens, and atomically replace an unchanged owner-only store with mode 0600. No automatic replay, redirect, CLI login, external override or API-key fallback. Fail closed with sanitized login guidance. Stage only the access token. Test offline using temporary homes, stub HTTP, racing writers and actual worker preparation. No live login or refresh as part of tests.

## Provider proposal evidence v1

Adopt [FR-1–FR-9, designs A–E and gates T1–T11](tasks/prd-provider-proposal-reliability.md) in order. Only matching terminal `vmFailure` establishes `proposal.invalid`; preserve guest detail, secondary settlement events and exact legacy rejection keys. No migration. Diagnostics are observational, never model input or authority for validation, deadlines, corrections, retries, launch, integration, recovery or decisions.

US-001: broker snapshots in attempt debug, failure bundle sibling `proposalDiagnostic`, and graph `evidence/<runId>/proposal-<binding>.json` for every VM attempt before removal. Sidecar envelope `{version:1,runId,operationId,binding,coverage,diagnostic}`; coverage complete only with final broker snapshot, partial on abort or missing final (nullable diagnostic). Private atomic publication, best effort. Binding is lowercase SHA-256 of exact attempt key. Require matching graph identity; route and node only from frozen graph. Both languages reject unknown keys, unsafe numbers, malformed relationships or oversized facts independently of primary evidence.

Diagnostic ≤4096 UTF-8 bytes: `{version:1,binding,calls,validatedReplies,rejectedReplies,events,correction}` with ordered counters 0..2147483647 (calls ≥ validated ≥ rejected). Last two events `{call,reason,detail?,kinds?,count?}` in increasing positive request order, closed broker reasons; only catalog validator-failure has null call. Only schema-policy permits missing-field/tool-unavailable detail. Blocks keep first three non-thinking text/toolCall/other kinds and exact count through 255 then `256+`; legacy +more means at least four. Snapshot misses retain originating call and share the correction budget but are downstream of validator acceptance. Catalog and transport failures are not rejected replies. Correction null or `{afterCall,hint,nextCall,result}` using triggering reason, next actual request and scheduled/sent/accepted/rejected/interrupted. Never infer delivery from budget or success from acceptance.

US-002/003: export only rebuilt allowlisted metadata before each cleanup; no prompts, text, arguments, exceptions, paths from messages, secrets, transcripts, guest output or raw bundles. Coverage independent of execution; suppress conflicts. Share display-only projection across measurement/matrix JSON and Markdown, status/watch/list/detail/tab and notifications including parked. Preserve model-facing bytes. Require strict native/JSON parity, offline privacy and lifecycle review, then separate consent per exact route and spend for DeepSeek V4.1 Flash 1214, Qwen 4 Max, Codex and Claude on one digest. Release mode (`--release` after the matrix action) requires `PI_WAVE_MATRIX_PI=alibaba/deepseek-v4.1-flash-1214` and `PI_WAVE_MATRIX_QWEN=alibaba/qwen4-max`. Use distinct evidence slots `pi`, `qwen`, `codex`, `claude`; both Pi certificates retain adapter `pi`. Replay requires all four exact slots and distinct identities. Existing three-adapter smoke checks never auto-expand or certify release. Missing coverage or failed lifecycle blocks rollout. Only reproduced classes allow predeclared guidance experiments with matched denominators, sample sizes and no regression. Revert guidance first, then paired readers/producers if needed, retaining coarse labels and evidence; repeat controls and matrix.

Repository paths: decode Git names strictly as UTF-8. Branch adoption, VM snapshots and stopped inventories preserve exact NFC Unicode letters and decimal digits alongside ASCII `_`, `.` and `-`. Refuse noncanonical spellings rather than rewriting keys. Bound paths to 256 UTF-8 bytes and segments to 255; retain reserved-name and traversal guards. Reject case-fold collisions before admitting an inventory.

## Autonomous workflow — implementation contract

Adaptive orchestration is the default supervisor policy, not a new graph. Before init select the authorized graph matching the deliverable and respect explicit route and staffing constraints. For ordinary builds and research the supervisor evaluates planner suggestions and chooses the smallest useful set of slices in the accepted plan. Explain the count and independence in the existing decision reason. Keep dependent work together; split only where independent deliverables or evidence justify coordination cost. Each slice creates one worker operation, not a quota for total attempts. Schedule independent offered siblings within capacity, wait for the join, and adapt to evidence only via existing transitions. Operations retain their declared commands and checkpoints. No change to graph topology, mandatory roles, frozen routes, permissions, retry budgets, independent review or legacy contracts.

Trial B safeguards: reject simultaneous explicit repository and home roots before capture. From a Git checkout, refuse a build targeting the entire home directory; name the repository retry and how to start a deliberate home build. Do not silently switch modes. For Alibaba native chat tool requests disable parallel tool calls; keep single-call validation and correction limits. Dispatch verification distinguishes a finished retained, undecided sibling from a live process; failed, missing and inconsistent attempts remain failures.

For reasoning-capable `openai-codex` models, map off or omitted reasoning to `low` at the VM request boundary to avoid unsupported `none` requests. Preserve explicit effort mappings, frozen routing and other providers’ defaults.

Phase 1 live follow-up: preserve Codex failure stage and allowlisted event category in the existing sanitized error path, never event payloads, headers or provider prose. Unknowns stay unknown. No change to retries. For ordinary repository builds, identify the actual VM input by base Git revision plus a deterministic digest of the supplied snapshot. Identify applied projection paths separately from branch history. Carry only the input identity and bounded check status/program/output hashes in immutable observations, linked by accepted attempt to its report. Expose the current snapshot and applied path scope to the worker. Check ordinals are attempt-local, not globally comparable. Missing proof is a gap, not a contradiction. Never infer output content, a semantic verdict or publication authority from hashes. Preserve historical observations and independent review.

FR-8: pin the selected routes’ declared context windows and output reservations in the hashed graph definition, outside the route digest. Use registered Codex/Claude capabilities or explicit catalog pairs, not inferred defaults. Missing, partial or invalid metadata blocks only the affected new workflow dispatch (`workflow_capabilities_missing`); changes require a fresh run. Compare serialized UTF-8 bytes conservatively with remaining tokens, check the actual request again before inference, and distinguish `workflow_context_too_large` from missing metadata. This is admission control, not a provider output cap. Broker-only history pages use exact snapshot slice reads; approved skills retain their separate `load_skill` authorization and budget.

The [autonomous workflows appendix](specification-autonomous-workflows.md) is part of this specification and is the maintained source for FR-1–15, the implementation blueprint, the phase gates in §6.1 and the trial protocol. Keep changes there, not in a disposable work order. At shared command/tool initialization freeze `autonomousWorkflow: {version: 1, skills: [...], windows: {...}}` in the hashed graph definition for every supported ordinary build (projection or branch), research and operations workspace, including supported home runs. Exclude independent review. Verify integrity before use; absent means legacy, never reload configuration on resume. Invalid contracts block dispatch without spending an attempt. Preserve VM pins, route digest, graph edges, ownership, retry, evidence and publication gates.

Phase 1 adds graph-aware supervisor and worker instructions, bounded lookup of frozen approved text and deterministic assignment capsules from durable records, never transcripts. Phase 2 adds graph-specific evidence and explicitly granted bounded public collection only through trusted services. [FR-10](specification-autonomous-workflows.md#e-public-website-and-api-collection) binds the optional `sourceGrant` digest and source keys in `autonomousWorkflow` to an exclusive run receipt. A compact action names the required service separately from dispatch arguments, even on retry. Only the operator's explicit `wave-collection` attachment enables the authenticated local service; a missing reader returns a gap. Phase 3 adds operator-approved durable scheduling with single occurrence claims and fail-closed recovery. Neither instructions nor scheduler confer authority. Preserve the pre-US-008 trial baseline and require per-file coverage, offline gates and separately authorized live evidence for each phase.

Candidate binding (`tasks/prd-candidate-id-hardening.md`): after run membership validation, before any effects (including audit publication retry, rollback and auto-dispatch), `integrate` and `decide` compare a supplied top-level `candidateId` exactly with the resolved attempt's non-null retained ID. Refuse mismatches and missing retained identity with `[candidate_id_mismatch]` and inspection guidance, without echoing caller IDs or spending retries. Omission preserves legacy behavior; matching bypasses no gates. `correct` still requires identity. Bind generated action suggestions to retained identity when available, including the audit ID for publication retries. When stale or missing gates require a fresh run, surface the refusal without a publication retry action. Document existing VM, review, authorization, ownership and retry boundaries without altering them.

Proposal failures (`tasks/handoff-proposal-failure-permanent-fix.md`): mark declared input names runtime-only before the first turn. For bare or guest-qualified input misses, direct workers to `run_check` when available. Keep exact inventory lookup, atomic batch charging, strict decoding and one shared correction. Retain up to two categorical rejection observations in private attempt-bound debug evidence (declared input, known source excluded from the text inventory, or unknown; bounded non-thinking block shape). Never infer tracking outside the frozen source. No key, argument, input bytes or commentary in those observations. Preserve diagnostic context on input-bearing requests. Before diffing or truncating, normalize stripped controls in keys and values before matching credentials, and mask overlapping six-character fragments of decoded and base64 inputs plus shorter complete values and words. If input decoding fails, omit guest-controlled fields. Match URL user information from the literal `://` delimiter without rescanning long scheme prefixes. This is bounded redaction, not a guarantee against arbitrary transformations or shorter substrings. An exhausted proposal deadline, including a subprocess reaching the shared proposal time limit, surfaces as `VM proposal deadline exceeded` without command arguments. Both retry lanes classify that terminal signal as transient `timeout` under the same frozen budgets; it grants no unattended launch. Other validator errors remain permanent. Both retry lanes recognize the broker's invalid-proposal envelope as `provider-proposal-invalid` after permanent guards, without changing budgets, model locks, or unlaunched-command handling.

Text-envelope proposal diagnostics (`tasks/handoff-vm-object-then-object.md`): JSON-only `pi` text envelopes keep exact `{"name": <string>, "arguments": <object>}` validation against the currently offered `vm-tools.mjs` schemas (`submit_changes` requires non-whitespace `answer` and `program` strings and no additional keys), with no substring salvage, no extra execution authority and the unchanged single shared format correction; native routes keep their single-call plus optional commentary rules. Each broker decode rejection recorded in private attempt-bound debug evidence (`proposalRejections`, at most two items, validated by `rejectionHistory` and never consulted for validation, retries or decisions) may additionally carry three closed categorical context fields beside `call`, `reason`, `detail` and `shape`: `offered` (`offered` when the attempted tool name is among the turn's offered schema names, `not-offered` when it is a known Wave tool name from a fixed allowlist but not currently offered, and `unknown` otherwise), `remaining` (`{reads: int 0..64, checks: int 0..3, services: int 0..3}` remaining read-slice, check and service-exchange budget slots for that turn), and `size` (`lt-4k` below 4096 raw provider stdout UTF-8 bytes, `4k-32k` below 32768, `32k-128k` below 131072, `128k+` at or above). `vm_evidence.record_rejection` omits `context` fields that fail validation while still recording the base reason observation; `rejectionHistory` rejects the whole history if any key or value is outside the allowlist and appends only fixed context tokens to the displayed rejection label. Tool names, arguments, source bytes, reply text and parser excerpts are never stored. Snapshot-miss rejection records and frozen `proposalDiagnostic` v1 shapes are unchanged. Indexed multi-file UI rehearsals assert exact candidate bytes for tiny and realistic TSX/CSS/JSON edits under the same policy, no unowned changes, invalid proposals never executing, both invalid→valid and invalid→invalid outcomes, and rendered-prompt schema parity with `vm-tools.mjs`. The historical US-006 cause remains explicitly unknown until its separately authorized live retry. Writable Python guidance (`vm_broker.SYSTEM`, shared by text-envelope and native writable workers) additionally instructs models to keep one backslash level in self-checks by building expected strings with `bs = chr(92)` rather than retyping backslash literals, to compare parsed values (`json.loads(text) == expected`) instead of raw JSON substrings with nested quotes, and to assert on in-memory strings before `write(...)` calls; validation, execution order and budgets are unchanged. Non-adaptive writable `submit_changes` guidance (`vm_broker.SYSTEM`, the `workflow_system` example and the `vm-tools.mjs` tool description) additionally states explicitly that `program` is a Python writer script executed in the guest that must write each changed owned file to disk (for example `Path("timer.py").write_text(...)`), rather than bare target-module definitions, which leave files unchanged.

Rejection feedback (`tasks/handoff-rejection-feedback-not-delivered.md`): the most recent rejected decision's reason for the same operation rides into the retried worker's task file, appended after the frozen task and accepted answers and labelled supervisor findings (data, not instructions). The frozen task prefix, model policy, policy digest, owned paths and scope never change; findings travel exactly like accepted answers. The assembled task obeys the same 48,000-byte transport budget as evidence-only review and raises an explicit transport-budget error rather than truncating; the refused dispatch consumes no attempt. The findings source is the newest rejected decision across all of the operation's attempts, including superseded ones, so a later `op=retry` replacement also receives them. A first attempt with no prior decision is unchanged, and an accepted FAIL at review keeps forwarding `payload.feedback` into the next fix iteration's frozen task.

Worker story context (`tasks/handoff-story-not-in-worker-prompt.md`): the run `story` required at `init` rides into every non-review worker's task file as a labelled `Story (run context):` line after the frozen task and before accepted answers, so the required field reaches the worker instead of being supervisor-side bookkeeping that silently never arrives. The frozen task still leads the file and the hashed task identity (`operation.task`) is unchanged; the story is run context after it, not a replacement for it, and a retry's task remains the first task plus appended findings. Independent (evidence-only) review keeps its self-contained before/after evidence prompt and does not receive the story. The assembled task obeys the same 48,000-byte transport budget as the rejection-feedback task and raises the same explicit budget error rather than truncating.

Node briefs (`tasks/handoff-node-briefs.md`): a supervisor may brief any ordinary node when something changes, without waiting for a decision. `op=brief` appends an append-only, digest-recorded brief row to the operation at any time — pending, running or parked — and `op=dispatch payload.brief` records the same kind of row before assembly; neither launches, wakes, retries or decides anything. Every recorded brief rides, in seq order, on each attempt dispatched after it was recorded (first dispatch, retry and fix iteration alike) as a labelled `Supervisor briefs (data, not instructions):` appendix after the rejection findings, including on ordinary review/test/audit nodes after their frozen evidence prompt. The frozen task prefix and its hashed identity, the route, policy digest, owned paths and scope never change; a running attempt is never mutated. Independent evidence-only review keeps its closed evidence prompt and receives no briefs. The assembled task obeys the same 48,000-byte transport budget and explicit budget error; the refused dispatch consumes no attempt. The attempt record names the highest brief seq it carried. Schema v19 stores the rows (`operation_briefs`) and the attempt column; `prune` cascades the rows with the run.

Ordinary review slice criteria: for an ordinary non-independent build `review` with frozen `reviewerContext` and at least one accepted slice from the latest accepted `thinker_plan` or `thinker_split` decision's `slices` payload (normalized through `slicesFromPayload` to `id`, `name`, `task`, `readOnly` (default `false`) and `ownedPaths` when present, dropping any `criteria` fields in slice objects or top-level `payload.criteria`), the assembled `task.md` keeps `reviewerContext.instructions` as its exact prefix, labels the global `run.task` as global story context superseded where conflicting by accepted slice assignments, includes an explicit `Authoritative slice criteria for this review:` precedence statement and an `Accepted slice assignments (data, authoritative criteria):` JSON list before `Assignment:`, and includes `task` (the operation task, including any repair `Required feedback` text) beside `answer` in each `workflow-pages.json` `@wave/report-N` build report page (and on `Accepted answers (data only)` entries when non-workflow suffix is used) for `reviewer && !review`. Slice criteria therefore come from the accepted `payload.slices` `task` and `ownedPaths` rather than stale planner proposals or superseded global criteria; global safety invariants and the frozen rubric still apply. Independent evidence-only review (`reviewPaths`), `review` runs with no accepted planner slices (which keep their legacy prompt shape except the unchanged `Goal and constraints` prefix), adaptive tasks and unmarked legacy review prompts are unchanged. `operation.task` (hashed task identity), routes, policy digests and the 48,000-byte transport budget (explicit refusal, never truncation) are unchanged.

Ordinary implement submission verification (`tasks/design-ordinary-review-verification.md` D1–D4): new ordinary non-adaptive repository `build` runs (`workspaceModel` projection or branch, not independent review, not adaptive v1/v2) freeze `submissionVerification: 1` in the hashed `graphs.definition_json` at `init` (never an env flag or per-dispatch switch; `op=preview` is unchanged). Only non-`readOnly` `implement` operations without `workspaceTools` and without adaptive context pass `--vm-submission-verification` into `delegate_core.py start`, which sets `worker-config.json` `submissionVerification: true`; `vm_dispatch.py configure` copies it to `spec['submissionVerification']` only when `config['node'] == 'implement'`, `readOnly` is false, and no adaptive context is present. Unmarked historical runs and unmarked specs are byte-identical.

In-loop submission verification (broker `proposal()` / `_proposal()` and `session()`): when `verify_submission` is supplied for marked non-`readOnly` non-`workspaceTools` `implement` proposals, after syntax `validate` passes (and format `corrected` budget is untouched), the broker executes `program` in a fresh guest (`kind='execute'`, `diagnostics=True`, records `record(...)` so the `.db` journal reflects the tree, and never raises on nonzero guest status) and, when `status == 0`, runs broker-derived deliverable checks on that tree: 1 `py_compile` command over up to 32 owned `.py` files fitting ≤2048 bytes plus up to 2 `unittest` commands over owned `test_*.py` files (dotted `-m unittest -v <module>` when package/import rules apply, fallback `python3 -B <quoted path>`; total `checks` length `0..3`). Check and program outputs pass `safe_sanitizer` (redaction before truncation), NUL stripping and ≤4096-byte UTF-8 truncation, and hashes are computed over those exact retained strings. A green round stores `submission` `{program, programSha256, status, output, outputSha256, checks}` and its `tree`, then breaks out of `proposal()` and returns `content` normally; `session()` writes `<attempt>.execution` with `submission` and recovers the already-verified tree from `launch` without a second `execute` boot (guest `execute` count equals verification rounds). A failed round appends a bounded (≤12000-byte total) labelled untrusted-data feedback entry to `payload['guidance']` and calls `mark('correcting')` and `continue`s the loop for at most `SUBMISSION_REPAIR_LIMIT = 2` extra turns and only while `time.monotonic() < deadline - SUBMISSION_REPAIR_RESERVE_S` (`60.0`). If not eligible, the broker raises plain `ValueError('submission.verification-exhausted')`, registered in `vm_diagnostic.py` `_BROKER_CODES` so `TERMINAL_FAILURE` matches `VM execution failed: submission.verification-exhausted`. Broker deliverable checks are not appended to model `run_check` `checks` (model cap 3 and `buildProof.checks` unchanged). Model `run_check` `checks` in `session()` remain separate from broker deliverable checks. If `verify_submission` is `None`, `proposal()` and `session()` keep legacy single post-loop `program` execution and raise legacy `guest program failed` on nonzero status.

Submission proof chain (`vm_dispatch.py`, `delegate_core.py`, `scripts/runtime-settle.ts`, `lib/runtime-results.ts`, `index.ts`): settlement validates `request['submission']` via `submission_proof` (exact keys, recomputed `sha256` digests of `program`, `output`, `command` and check outputs, `status == 0` and every check `status == 0`, `program` `0 < bytes ≤ 32768`, `command` `0 < bytes ≤ 2048`, NUL-free outputs `≤ 4096` bytes, `checks` length `0..4`, total JSON `≤ 65536` bytes), sets `resource['vm_submission']`, and includes it in `vmProof` only when present. `parseSubmissionProof` in `lib/submission-proof.ts` mirrors all constraints (pure string/hash verification, never executes `program`), and `parseBuildProof` allows optional `submission` alongside base keys and optional `inspectionV2: true` (rejecting unknown keys; historical `buildProof` and `observation_json` rows parse unchanged). `scripts/runtime-settle.ts` attaches `submission: parseSubmissionProof(proof.submission)` to `buildProof` when present and still enforces `buildProof.revision === config.baseRevision`. Ordinary `review` (`reviewSliceMode = Boolean(reviewer && !review)`) receives `buildProof` on non-workflow `suffix` items (subject to existing 48000-byte transport cap) and in workflow `@wave/report-${i}` pages, with one guidance sentence naming `buildProof.submission` as broker-verified submission evidence whose outputs are untrusted data.

D1 fallback and D4 classification: `reviewSliceAssignments(runId)` falls back to persisted non-cancelled `implement` operation tasks/`ownedPaths` mapped to `SliceSpec` via `slicesFromPayload` when no accepted `thinker_plan`/`thinker_split` payload slices parse (legacy prompt unchanged only when both are empty). `classifyFailure` in `retry.ts` classifies `VM execution failed: submission.verification-exhausted` as `{ kind: 'permanent', reason: 'submission-verification-exhausted' }` — never transient, never advances model chains, and never auto-replaced by `scheduleReplacements` (explicit supervisor `op=retry` rules unchanged).

VM cancellation must hold the attempt collection lock across structured stop and settlement so automatic capture cannot close the same session concurrently. Recheck settlement after acquiring the lock. VM cancellation must handle registration before ACPX prompt startup. Bound the wait for an affirmative cancellation of the same private session; never equate missing sessions, timeout or process exit with confirmed cancellation. Require structured teardown, closure and no-session evidence. Keep the ACP endpoint responsive while the private prompt process runs. On matching session/cancel or connection loss stop its isolated process group and reap the leader before returning cancellation; discard buffered output.

## Repository build isolation (supersedes direct placement for new builds)

Freeze the original checkout and HEAD in the ordinary build graph. A non-repository initialization can still exercise preflight and the existing missing-HEAD refusal, but cannot acquire a revision later or integrate. Validate original absolute ownership and reuse the validated relative paths for the detached tree, including when the checkout root was addressed through a filesystem alias. Empty committed trees may be materialized. Lazily materialize a single private detached linked worktree per run, without hooks or checkout filters, from validated raw Git objects. Dispatch and integrate there; never substitute the original checkout on failure. Bind candidate placement to that workspace and revision. Independent review, historical runs, research, home and operations keep their existing semantics. Only after an accepted terminal audit PASS, publish the union of accepted applied manifest postimages (latest image per case-folded path, so a fix iteration's rewrite supersedes the earlier one rather than overlapping it) through one idempotent VM-checked journal at the original checkout. Revalidate HEAD and ownership; never copy arbitrary worktree contents. Report publication separately from graph success. Retry via integrate on the accepted audit, not a second decision. Keep unpublished results through conflicts and prune; remove only identified private worktrees after publication or discarded run cleanup. No commits, merges or branch switches. A branch-owned target model that supersedes this paragraph for new branch-model runs — committed feature-branch history in place of the uncommitted worktree and projection — is recorded in §"Feature-branch workspaces (target contract)" and `tasks/handoff-feature-branch-workspaces.md`; it is implemented (2026-12-16) as the opt-in `workspaceModel:'branch'` at init; this paragraph remains the operative contract for projection-model runs, which stay the default until the branch model's live gates pass.

Regression migration: retire tests that require launching workers inside AgentFS, CLI configuration self-writes on new attempts, whole-home grants or Herdr execution. Keep historical record readers, ownership checks, failure retention, input delivery and credential isolation tests. Separate synthetic supervisor lifecycle tests from the real offline VM gate. Verify CLI detection remains confined to trusted locations without embedding a package-manager prefix. Phase 1 (`tasks/handoff-agentfs-test-retirement.md`) retires the nine dead launch/export/probe test declarations and deletes the fully-dead `require-agentfs.ts`. Phase 2 (2026-12-15) migrates the retained ownership/credential/staging/settlement fixtures off `agentfs run` to a test-only synthetic AgentFS schema-0.4 delta writer (`test/support/agentfs-delta.ts`, probe-verified, with a committed self-proof) that feeds the retained readers (`auditAgentFsChanges`, `agentFsChangeInventory`, `stageRuntimeAgentFs`) exactly as a real run did; the launch-time confinement proofs that no synthetic delta can witness (credential-symlink write refusal, copy-on-write host confinement) retire with the launch path and are recorded in the work order's proof-loss register, with VM credential isolation resting on the no-host-mount invariant. The dead launch/export symbols (`buildAgentFsInvocation`, `expectedAgentFsDb`, `exportOwnedAgentFsChanges`, `agentFsExportTarget`, `AgentFsExportPathError`, `assertAgentFsCleaned`) and the `test/support/agentfs-export.ts` harness are removed; the `agentfs` CLI remains a retained staging/fixture read dependency (`fs cat`) until a later final-removal stage, and the VM stopped-delta (`stageVmDelta`) is a separate contract that was not touched.

VM live transcript ([rolling transcript contract](tasks/handoff-rolling-transcript.md), continuous forwarding and idle partial-line update per `tasks/prd-continuous-live-transcript.md`, revising retention and viewing under `tasks/handoff-vm-full-transcript.md`, operator decision 2026-12-14): a private nonblocking descriptor carries typed display-only frames for every provider call. Frame protocol: JSON lines `[call, mode, chunk]`; call markers `[call, 'native'|'cli', '']` identify the route; ignore older calls and preserve output on duplicate markers. A higher call immediately clears entries, pending units, omission flags, draft time, fallback and pause state, even before content arrives; content modes are `request`, `reasoning`, `text`, `tool`, `proposal`, `check`, `check_return`, `service`, `service_return`; chunks are at most 64 characters and an empty chunk terminates that mode's entry. `vm-provider.mjs` streams `reasoning` from thinking deltas and closes that mode on `thinking_end`, streams `text` from text deltas and closes that mode on `text_end`, and `tool` at toolcall_end carrying the tool name and raw wire arguments; stream exit (including error stops and `length` stops) closes any still-open `reasoning`/`text` entry once in a `finally` block so its final unterminated line flushes before call end. Native preview forwarding has no cumulative per-call byte cutoff: `EAGAIN`/`EWOULDBLOCK` or a short nonblocking write drops only that frame and keeps preview enabled for later frames once the reader drains; only broken/closed descriptor errors (`EPIPE`, `EBADF`, `ENXIO`) disable preview for the remaining call. The broker publishes `request` (system prompt and payload) after the call marker and before the provider subprocess, `proposal` (the assistant message content) after stream decoding and before proposal validation so rejected replies remain visible, and `check`/`check_return`/`service`/`service_return` around guest checks and interactive exchanges. Writes are single-writer per phase; the child never waits for a reader. The Pi CLI route shows its request immediately and its proposal envelope at call end. Never invent intermediate text.

- **Framing and safety.** Track one unfinished logical entry per mode from first content through its empty terminator, which clears only that mode even after overflow. Process complete text/reasoning lines as they arrive and the final unterminated line on termination; buffer other envelopes through termination. On a real pipe descriptor only (never synthetic iterators or `BytesIO`), the listener waits on `select` with a 250 ms idle timeout and, on an idle tick when no frame arrived (never on synchronous frame arrival alone), publishes the safe partial prefix of a pending `reasoning`/`text` buffer when the current unflushed segment has no tab: cut after the last whitespace-delimited token and back past trailing spaces, `=`, `:`, quotes or backslashes, only when the prefix is longer than the raw scalars already published for this mode entry and `_unfinished` is false on it. Track already-published raw scalar length per active mode entry, advance it by the cut length on partial publication, and clear it on mode termination, entry rollover or call change so appended sanitized fragments coalesce under one writer-local identity without repeating text. Partial idle publication uses the same `_sanitize` path and `_RAW` overflow rule as newline lines. Resolve split delimiters and possible multiline continuations (private keys, folded credential headers, quoted assignments and known secrets) together. Normalize controls and bidi overrides before matching. Apply `sanitizer(target.parent)` to mask credentials, secret shapes, URL userinfo and host paths, then strip remaining unsafe controls before retention, slicing, caching or publication. Preserve safe structured surroundings. Never sanitize an isolated raw suffix. Limit each unfinished unit to 65536 raw Unicode scalars per kind. If no safe boundary fits, omit that unit and drain without buffering to a proven boundary or that mode’s terminator. Skip only the offending opaque envelope if oversized. Resume with the next safe unit.
- **Rolling retention.** Append safe fragments in display order, coalescing only adjacent fragments of the same writer-local entry ID. Across that entry’s fragments evict oldest first to fit 16384 UTF-16 code units for request/proposal/tool, 8192 for text/reasoning or 4096 for check/service and their returns. Then evict oldest globally to fit 48000 units and 256 fragments. Drop empty fragments and detach evicted references, including active modes. Preserve surviving labels and order. Reject or replace malformed scalars; never split a scalar. Prefer whole-line eviction that preserves the newest line; keep the largest safe suffix of an oversized sanitized line. Fit the entire `json.dumps(state).encode()` snapshot within 104000 bytes including escapes and final metadata: trim oldest scalars in bulk or evict oldest whole fragments and recheck, never slice encoded JSON. Capacity never stops consumption or blocks later entries.
- **Private snapshot.** Publish `vm-draft.json` atomically at mode 600 with `{attempt, call, sequence, entries: [{kind, text}], truncated}` and optional `visibleAt`, `rolled` (safe history evicted), `omitted` (unsafe or oversized unit withheld). Any loss sets `truncated`; loss flags stick until call change. Accept legacy snapshots without additions, including truncated prefixes; ignore invalid optional flags. Require a private regular non-symlink file, matching attempt digest and call, positive advancing sequence, known kinds and valid bounds. On transient read failure reuse only the last validated body for that attempt and call in a bounded cache. Never recover earlier calls or infer loss reasons from legacy data.
- **Independent clocks.** In both worker detail surfaces use the shared progress renderer for `stream` (`vm-activity.json` provider `lastEventAt`) and `milestone` (`vm-progress.json` workflow `at`). Recompute ages at render; distinguish unknown or unavailable from zero and show `stream n/a` outside applicable phases. Only the draft carries `live text` time: `visibleAt` starts null (`no live text yet`). Set UTC epoch milliseconds only when the final nonempty labelled body changes after trimming hidden trailing whitespace, before wrapping. Identical, empty or hidden updates, provider events alone, polling, scrolling and resizing do not advance it. Missing, future or invalid times (not positive safe integers) mean `live text unknown`; never infer time from sequence, file modification or refresh.
- **Viewing.** Share terminal-safe wrapping and labels for untrusted content, kind, call, incomplete/failed state, LIVE/PAUSED and loss (`older output omitted` for rolling, `some content omitted` for suppression, `truncated` for unspecified loss). Wrap narrow headers and reserve their actual height, keeping the newest live line visible where possible. Inline detail adds no global bindings. Tabs start LIVE at the tail. On a nonempty body ↑/k, ↓/j or g freezes one immutable validated snapshot and navigates from the tail (g: oldest retained row). Clamp navigation; reaching bottom stays PAUSED. Rewrap on resize preserving the top logical line and nearest valid character offset. Read live once per refresh; keep headers and clocks live, showing `live buffer advancing` only when a newer body differs from frozen content. No replay queue. G or End releases the snapshot and shows the latest retained tail on the next redraw without waiting for input. New attempts and calls start clean. Failure, result, dismissal, cleanup and expiry override pause and release frozen state. Preserve exit timers and authoritative result precedence; ignore stale or post-terminal writes.
- **Isolation.** Keep status/watch metadata-only. Never parse the draft as progress or send it or derived content to telemetry, ACP, graph decisions, provider input, logs, persistent history, settlement or candidate capture. Guest execution output stays in the authoritative result and retained evidence. A missing, slow or failed observer cannot backpressure or fail a worker or change provider behavior, deadlines, heartbeat, routes, retries, acceptance, graph state or capture.

Indexed read correction: charge the entire schema-valid batch before validating keys and offsets. Publish slices only for a valid batch. For an unknown key or invalid offset, spend the same single correction as proposal validation, identifying the one-based failing item and fixed reason without echoing model data. Use the original deadline, unchanged inventory and reduced tools; at exhaustion proceed without reads. Count rejected requests as spent, not repeats. A further invalid read fails with its specific broker code. No path normalization or host lookup.

VM settlement diagnostics: project exact known validation failures onto fixed request, journal, inventory and verification codes at the collection boundary. Keep safe provider diagnoses for missing execution evidence. Capture the broker traceback at the prompt boundary, separate from settlement. Prefer an allowlisted terminal broker error over missing execution or ambiguous-launch symptoms only; never override binding or integrity failures. Distinguish unknown indexed keys, offsets and exhausted budgets without exposing the requested key. Keep old generic ValueError events readable. Never interpolate arbitrary exception strings, output, or paths into the decision or progress channel. Separately retain an attempt-bound untrusted debugging record in private failure diagnostics and expose it to manual collection. Authenticate guest failures using the stopped transfer protocol, never accepting a failed tree for staging. Include bounded guest output, program, check history, and owned text diffs when available; mark omissions. Redact structured sensitive fields, patterns, host paths and known private provider values (including common encodings) before writing diagnostic records and before delivery. No raw configuration copies in VM failure bundles. Keep existing execution inputs and journal private and separate. Failure to build evidence must not authorize work or mask the original refusal. Record the first reason before abort cleanup, without modifying candidate validation, retry classification or graph state.

VM failure display contract (`tasks/handoff-vm-failure-diagnostics.md`). US-001 changes only the legacy category label. Structured detail below is planned, not required to read existing bundles.

| Host reader | Legacy guest | Detail-capable guest |
| --- | --- | --- |
| Legacy protocol | Reject on `WAVE_ERROR:` | Same prefix still rejects; ignore detail |
| Detail-capable | Coarse rejection only | Reject; refine only with verified detail |

- FR-1: Keep the originating broker category separate from settlement. Refine only `verification.guest-rejected`; never displace another authoritative failure. A claim without a stopped tree still blocks replay as ambiguous, not as the originating cause.
- FR-2: Private detail contains only fixed phase, reason, allowlisted exception family, elapsed time, program UTF-8 byte length and applicable counts. Unmeasured values are null. No free text, paths, argv, environment, traces, output, secrets, commands or generated files.
- FR-3: The host trusts detail only after exact stopped shutdown, one bounded authenticated error frame, no tree frame and strict version/schema validation. An error never supplies inventory.
- FR-4: Match run, operation and attempt exactly. Bind detail to the exact request, never a probe or previous retry.
- FR-5: Existing bundles and legacy markers remain coarse. Never infer timeout from duration, activity, worker text, exception family or missing data.
- FR-6: One renderer serves status/watch, worker tab and retained-failure notification. Without verified detail show `verification.guest-rejected: guest supervisor rejected execution; detail unavailable` for that category. Keep the private locator, not raw measurements.
- FR-7: Missing, malformed or oversized detail cannot suppress a known category. Unknown categories and mismatched records provide no diagnosis. Invalid transport still fails closed.
- FR-8: Diagnostics are display-only. No changes to execution, deadlines, scheduling, retry, fallback, model selection or prompts, candidate validation, permissions, cleanup, acceptance, journal transitions or recovery.

VM progress (`tasks/handoff-vm-progress-visibility.md`): the headless endpoint carries rendered output, not trusted progress. Beside it the broker publishes a private atomic latest snapshot in the registered attempt directory, bound by SHA-256 of the supervisor attempt key (including run and operation). A bounded asynchronous writer coalesces updates without waiting for readers. Only fixed phases, safe rejection codes, monotonic sequence, timestamps and bounded counters travel. Read-only views reconnect from this snapshot during the active attempt and derive age locally. Ignore stale sequences and superseded or terminal attempts; graph outcomes remain authoritative after cleanup. No ACP changes, new polling, persistence beyond the attempt, retry changes or new execution authority.

## Feature-branch workspaces (branch-model contract)

Approved design 2026-12-16 (whole-tree; `feature/`/`hotfix/` naming; one branch for all work, gates on the tip), implemented 2026-12-16 as the opt-in `workspaceModel:'branch'` at repository-build init; requirements, acceptance criteria and evidence in `tasks/handoff-feature-branch-workspaces.md`. Repository builds only; home, operations, independent revision-aware review, historical and research runs keep their existing semantics. The model replaces "many writers, one uncommitted worktree plus a journal projection" with a single committed feature branch, dissolving the dirty-applied dispatch wall and the projection. It deliberately supersedes, for branch-model runs, the dirty-file exclusion decision of `tasks/handoff-vm-unrelated-local-changes.md`: the operator chose whole-tree ownership, so safety rests on isolation, gated publication and a deliberate handoff rather than on excluding local edits.

One run branch per run, on the existing single private linked worktree placed on a branch rather than detached HEAD, named for its intent: `feature/<slug>` for a feature, `hotfix/<slug>` for a hotfix, where `<slug>` is a short kebab-case name from the task, disambiguated with the short run id when the name is already taken. At `init` the journal snapshots the operator's whole working tree — committed HEAD plus dirty and untracked-nonignored files — and commits it as the baseline (commit zero) on the run branch. Everything in the branch is owned by the run's agents, dirty files included; there is no exclusion of local edits, no attach-by-name for in-tree work, and no dirty-overlap refusal. Because the baseline is committed, the VM source is a clean commit that already contains the operator's in-progress work. Sequential attempts (replacement, review-fix) continue the run branch. Guests stay VM-confined and never see host Git or the worktree; ref updates serialize through the journal's existing lock.

There are no sub-branches. Parallel tasks — for example a frontend agent and a backend agent working the same feature — share the one run branch. This is safe because the isolation a human team gets from per-developer branches is already provided here: each worker runs in its own VM and never shares a filesystem; the journal is the single serialized writer that applies accepted deltas to the one worktree; and commit-on-acceptance means only gated work is ever on the branch another agent reads. The owned-path overlap gate refuses genuinely-overlapping parallel writes at dispatch (the orchestrator serializes them); disjoint parallel deltas apply cleanly in sequence. The accountability reason a human team uses sub-branches — proving which developer broke something — does not apply to agents, and per-commit trailers already attribute each change for the fix loop. An accepted change that supersedes another's region is not catastrophic because the gates re-run on the moved tip (revision staleness) and catch breakage before acceptance or publication. There is no sub-branch, per-branch worktree, join/merge step, or single-writer lease.

Each accepted integration is committed on acceptance, never left uncommitted, with permanent provenance trailers `Wave-Run`, `Wave-Candidate`, `Wave-Attempt`. Acceptance is a graph decision keyed by the commit hash and never rewrites the commit, so a mutable `[wip]` flag is forbidden. The next operation's base is the run-branch tip, a real commit; `acceptedVmFiles`/`appliedProjection`/`vm-applied.json` are not used for branch-model runs. Recovery is idempotent on the one ref: a commit carrying the candidate's trailer already exists on the run branch → applied; otherwise the accepted delta is (re)committed. There is no multi-ref `prevTip`/`intendedTip` transition.

Read-only successors read a frozen commit snapshot and record the examined revision; a reader that depends on a writer's result is scheduled after that writer's commit. Review/test/audit examine the run-branch tip; every verdict stores its examined revision and is marked stale, requiring re-run, when a fix iteration advances the tip past it. Publication fast-forwards main to the audited run-branch tip or parks; never force, never auto-resolve, and an unaccepted candidate cannot publish. Because the baseline adopted the operator's dirty state, publication reconciles it: the fast-forward target already contains those edits, so they become committed rather than remaining dirty. VM confinement and protected-path rules are unchanged.

The workspace model is frozen at `init` (`projection` | `branch`) and immutable for the run: existing runs finish under the projection, new runs use the branch once its gates pass. The journal is operator-local and never shared between developers; the Git artifact (commits, trailers, branch names) is the shared durable record and main is where work becomes project-visible. Wave branches default to operator-local and are not pushed; publication to main is the shared act, and pushing wave branches is opt-in with a fuller run identity. Orphaned branches from a dead operator's run are identifiable by trailer and disposable. Cleanup removes the run's identified private worktree and the run branch, and verifies them absent, while retained evidence and journal records survive per existing retention.

Implementation mechanics (2026-12-16, `lib/build-worktree.ts`, `store.ts`, schema v24): the baseline is one commit on the run branch carrying a `Wave-Run` trailer; each accepted integration commits with permanent `Wave-Run`, `Wave-Candidate` and `Wave-Attempt` trailers in one final paragraph, because Git's trailer parser reads only the last paragraph. Recovery is idempotent on that trailer block (a commit whose trailers name this run, candidate and attempt exists → applied; otherwise the accepted delta is re-committed); quoted text in a commit body is never authority. Branch-model dispatch pins the branch tip as the base revision and sends no `vm-applied.json` projection; the dirty-applied wall is inert because acceptance leaves nothing uncommitted. Gate attempts record the revision they examined in `runtime_attempts.examined_revision` (v20, immutable after settlement); a verdict is stale when the tip advances past it. Publication fast-forwards the frozen source ref (never the currently checked-out branch) to the audited tip only when every commit between baseline and tip, enumerated with `rev-list --reverse --parents` on pinned object IDs, is a linear acceptance chain whose own trailer block names this run and one accepted, applied, change-bearing candidate and its attempt — one commit per candidate, no duplicates, no merges, no missing or foreign entries. Local state is reconciled against the adopted baseline as well as the tip: a working file equal to either, in bytes and mode, is staged first and the two-way read uses the baseline as its old tree, so an operator edit the worker built on is preserved rather than refused. A later operator edit, a separately staged version, a mode-only change or any non-fast-forward parks for an operator decision — never force, never auto-resolve. Every path is preflighted before mutation; the ref is advanced with an expected-old-value guard after a late revalidation, and a failure restores the ref and only Wave's own index staging, naming the paths it staged when restoration is incomplete. Rollback of an applied branch acceptance moves the ref by compare-and-swap to the recorded parent and follows with `read-tree`; it never uses `reset --hard`, so unrelated operator work is untouched, and it refuses an acceptance that is not the tip before any mutation. Branch names are `feature/<story-slug>-<run8>` (`hotfix/` with the hotfix kind); wave branches are never pushed.

### Hardening of the branch model (2026-12-16, `tasks/prd-feature-branch-hardening.md`)

An adversarial review of the first branch-model implementation rejected it; the sixteen stories of the hardening PRD close every finding. The operative rules, all proven by store-level tests against real Git fixtures:

- **Baseline fidelity (US-001, US-002).** The private baseline index is seeded with `read-tree` from the pinned source commit, so a tracked file matching an ignore rule keeps its bytes and a genuinely deleted tracked file stays deleted. Sparse checkouts and ambiguous skip-worktree entries are refused by name before a baseline exists. Personal exclude files are read only through `core.excludesFile`/`$XDG_CONFIG_HOME`/`$HOME/.config/git/ignore` with a filter refusal, and an unset optional file is distinguished from an unreadable one. Effective filter attributes are checked for tracked and proposed paths before any command that could invoke a filter.
- **Acceptance commits carry exactly the approved manifest (US-007).** `commitBranchAcceptance(tree, run, candidateId, attemptKey, changes)` stages only approved paths into a private index seeded from the tip (`hash-object -w --no-filters` + `update-index --cacheinfo`), so ignored outputs are included and unrelated scratch is not. Every approved output is verified against the worktree before any Git write. Committing uses `commit-tree` with `commit.gpgsign=false` — no hooks, no signer — and the ref advances by compare-and-swap. An empty answer-only delta creates no commit; a verified nonempty no-op manifest keeps one provenance commit.
- **A recorded commit proof is mandatory (US-008, schema v22).** `branch_acceptances` binds integration, run, candidate, attempt, commit and manifest digest. Placement alone never authorizes acceptance: `decideRuntimeCandidate` requires a proof that still sits on the run branch, and publication rechecks it. Acceptance commits serialize under a private `wave-acceptance.lock` (never around VM dispatch); recovery collects every commit carrying the identity, refuses duplicates, and verifies the recovered delta against its own parent.
- **Rollback is ordered and recoverable (US-009, schema v23).** `planBranchRollback` validates before any mutation and refuses a non-tip acceptance. `branch_rollbacks` records the intent with the exact commit and parent; `recoverBranchRollbacks` on every open finishes only transitions whose placement is already undone, and parks anything else with its error.
- **Every required gate must cover the tip (US-010).** `gateStatus(runId)` reports review, test and audit as `fresh`, `stale` or `missing`, selecting the latest effective accepted decision on the graph path so a superseded verdict cannot veto a fresh passing chain. Publication requires all three fresh; status names the node, the examined revision or missing value, the current tip and the next safe action (`fresh run required`). No verdict is synthesized and no terminal graph is reopened.
- **Unsupported guest paths are refused at init (US-011).** `guestPathSupported` in `lib/runtime-staging.ts` is the single grammar; an unsupported tracked path yields a specific escaped-path diagnostic and leaks no branch, worktree or run row. Publication reads `git status --porcelain -z --untracked-files=all`, so unrelated operator files with spaces or Unicode survive by their real names and a staged rename publishes as the intended delete and add.
- **Publication proof survives the operator moving on (US-012, schema v24).** `branch_publications` records the frozen source ref, published tip and branch. `publicationProofValid` re-derives from Git that the run branch still names the tip, the source ref still *contains* it (the operator may commit on top) and the tip still descends from the frozen source revision. A valid proof makes a repeated publication a no-op rather than a second move; a failed lookup revokes the claim instead of confirming it.
- **Prune distinguishes proven from uncertain (US-013).** `branchRetentionReason` is the single predicate behind both `prune` and the read-only `pruneRetentionDiagnostics`; `/graph prune` reports each retained run with its reason. Unpublished accepted work, a revoked proof, a moved or missing ref and an unreadable repository are all retained; disposal is compare-and-delete on the identified branch only.
- **A colliding ref names both refs and the remedy (US-014).** `assertRunBranchAvailable` refuses an exact, parent or descendant collision before any ref, worktree or run exists, naming the blocking ref and the remedy.
- **The asynchronous listener test detects disappearing requests (US-015).** `latest_transcript_with` polls the latest nonempty snapshot, never a historical state, and the parity test asserts the request is still present at the proposal checkpoint. Negative controls prove a vanishing request fails and a never-delivered request times out.

The default remains `projection`; the branch model stays opt-in until its live gates pass. Cross-run orphan discovery and disposal across *other* operators' dead runs is deferred by operator choice and recorded as unticked in `tasks/handoff-feature-branch-workspaces.md`.

## Independent VM viewers

After registration and on owning TUI resume, reconcile running headless attempts by workspace and a stable digest of database and attempt identity. Use Herdr only for unfocused presentation. Each new Wave viewer reports its own pane to Herdr's Agents sidebar using a bounded role and attempt digest, never the task, model, transcript or raw key. Report `working` while running, `blocked` during failure dismissal and `unknown` for other open states. Report on change, release on exit, and keep the tab usable if sidebar reporting fails. These display states are never worker evidence. The standalone viewer reads SQLite read-only and the existing live endpoint, renders role, model, task, elapsed time and sanitized activity, exits on successful capture and cancellation, closes failure/interruption/rejected-without-candidate views after a default 120 s dismissal grace (`WAVE_VIEW_DISMISS_GRACE_MS`, immediately on Enter/`q`) and closes non-running unknown/awaiting-capture views after a default 600 s stale grace (`WAVE_VIEW_STALE_GRACE_MS`). Never pass task or model text to a shell. No worker control, settlement, credential or retry authority moves into the viewer. Presentation failure falls back to the inline list without changing dispatch. The list is on demand when a tab is available.

VM broker JSON: frame provider events on LF only. Derive TypeBox tool schemas from the trusted graph node, access and remaining budgets. Claude Code, Codex and catalog models declaring openai-completions receive native tools; other Pi CLI routes stay tool-disabled. Discover the effective model or provider API from the frozen attempt catalog, not a provider name list. Bind Pi AI openai-completions with an exact unique model, HTTPS endpoint (HTTP only for loopback), model compatibility settings and attempt-private API key. Never run catalog commands or fall back to another transport on misconfiguration. Use the same proposal validation and correction budget. Accept one native call or one strict JSON {name,arguments} fallback with the same schemas. No Markdown, coercion or extra fields. Only reads can batch. Count each requested slice against the eight-read budget even when repeated. Within and across batches, retain one slice per exact (path, offset); distinct offsets may overlap. On a repeat, remind the model on the next turn to use the slices already supplied. Remove read_files at exhaustion; keep final submission available. Do not spend a correction for a valid repeat or relax path, type or offset checks. Normalize typed plans to retained slice JSON and typed findings to the existing terminal verdict contract. Tool validation grants no authority; independently check paths, services, budgets and stopped trees. On correction exhaustion report the two validation reasons in order, even across successful intermediate actions. Allowlist syntax, duplicate-key, blocks, stop, envelope, argument-integrity, schema-policy and validator-failure; retain historical shape diagnostics for reading only. A recoverable rejection adds one category-specific hint alongside the currently offered schemas for the next turn only. Non-completed streams and internal validator faults fail immediately without asking the model to repair them. Never include exception text, tool names or rejected content in diagnostics. After confirmed headless VM worker exit on settlement failure, attempt verified session close before cancellation; never infer closure from exit alone. For malformed proposal JSON or tool schema violations, allow one format correction per proposal loop using the original payload, model and deadline, without replaying checks or services. Malformed event streams fail without correction. Propagate fixed error categories for provider events, proposal JSON and other execution JSON through missing-result settlement; never include raw reply data.

Resolve frozen Codex routes by exact ID in Pi AI or, when absent there, the operator’s Pi model catalog (`PI_MODEL_CATALOG`, default `models.json` in the Pi agent directory). Before worker launch, snapshot only the selected custom model’s validated identity and capabilities into the private host broker directory. Use the installed provider’s subscription transport and authenticated endpoint; never import catalog credentials, endpoints, headers or executable options. Reject ambiguous, unknown or incompatible entries, preserve requested reasoning effort, and never substitute a different model. No model-specific exceptions. Routing changes affect new runs only.

At Pi session startup and before a `claude-code/` graph dispatch, synchronize the saved version with `claude --version` when a trusted user or system installation is available. Never resolve a project-local CLI or pass provider secrets to this automatic check. Coalesce concurrent checks, atomically write only changed versions (including downgrades), preserve explicit request overrides and keep manual status/update. A missing CLI leaves configuration alone. Detection failure preserves the last good configuration with a sanitized warning; invalid or unsafe saved configuration blocks Claude dispatch pending manual repair. No automatic changes to beta flags, credential selection, retry budgets or model routes. Only explicit Pi subscription authentication is allowed. Report rejected requests by status and safe category, not raw server text.

Claude VM dispatch snapshots the saved Pi `claude-code-headers.json` schema and CLI version from the OAuth agent directory into the host broker’s private Pi directory. Use a mode-600 digest-checked snapshot, not a link or inherited host directory. Missing configuration uses the shared default; invalid or unsafe files block dispatch. The same provider constructs User-Agent and billing metadata in both paths. No raw request headers or extra configuration fields enter the snapshot.

VM validation: the measurement driver checks headless transport, local VM image prerequisites and the selected provider through the same offline credential inspection as doctor. Neither the retired AgentFS loopback check nor a separate Claude setup token is a prerequisite. Measurements use disposable synthetic workspaces and isolated graph stores; production dispatch still verifies pinned image digests. When VM inference fails, retain only the provider failure category and an optional HTTP status from the adapter in the ACP error event. Never forward provider stderr, payloads, headers or credential values. When no guest result exists, surface only a terminal broker ACP error matching the fixed provider failure vocabulary instead of the secondary missing-file error. Prefer the actual HTTP failure status when available (Codex response callback); distinguish unsupported models and rate limiting without copying provider text. This diagnostic does not authorize relaunch or changing a frozen route. New validation runs use `openai-codex/gpt-5.6-luna`.

## Revision-aware review (target contract)

`delegate_graph init` with `reviewPaths` selects a distinct single-node build definition at creation only. Freeze repository HEAD, explicit relative regular-file paths, base and working blobs (including absence and modes), task requirements and named input identities in a hashed graph definition using runtime content storage. Reject ambiguous paths. Deduplicate under the store writer transaction. Require `previousRunId` to replace a review in the same story and workspace; retain prior reports and require rerunning checks. A reviewer works on a disposable projection, not the live checkout. An evidence-only request omits terminal access. Require one revision line and a matching final review verdict in the retained report. Record attempt, candidate and verdict against that revision; recheck before and after the terminal transition and on reuse. Historical verdicts cannot authorize another revision or satisfy any build gate. Filesystem writers outside Wave do not take SQLite locks: approval is for the digest only, never a lease on a checkout.

Return paged, complete dispatch arguments from frozen routes and current attempt counters before diagnostics, validating echoed identities. Opt-in successor dispatch uses the existing next and dispatch paths with durable per-attempt claims; reconcile on session recovery and never relaunch an ambiguous claim. No automatic decision, retry, integration, host grant or commit. Preserve existing graphs and manual operation defaults.

This is the implementation-level specification of `@dpugliese/pi-agent-wave`, written from the
current source at revision `50f05b5`. It is detailed enough to reimplement the product in another
language or to run it as a standalone product. Every claim carries the file and symbol it was read
from. Where a component interacts with another, the mechanism that carries the interaction is named.

The package under discussion is `extensions/pi-agent-wave/`. All paths below are relative to that
directory unless they begin with the repository root. The only result contract is `runtime-v1`
(`lib/runtime-results.ts:parseResultContract`); `legacy-v1` was removed on 2026-09-12 and must not be
reintroduced.

## Disposable execution and host cleanup

For large profiles (at least 384 MiB of regular members), append deterministic gzip-compressed newc data at composition time to reduce boot memory pressure and leave room for guest builds. Keep the existing expanded limits and smoke gate.

Additional source-checkout profile builders consume digest-pinned Linux ARM64 archives as data only. Project selected regular members into profile ZIPs, resolve necessary aliases from verified data without extracting links, and preserve the existing profile limits, immutable core, network policy and guest-only smoke gate. Use separate JVM, native, Rust and Node tooling compositions. The general utilities profile projects pinned Debian executables and shared libraries, and exercises Git, Bash, curl, jq and ripgrep locally in offline guest scratch. Keep archive versions and hashes with each builder. Smoke tests run in scratch: compile and execute Java and Kotlin, check Maven and Gradle versions, build C and C++ with both compiler families, exercise Make and CMake, run Cargo build/test/run offline, and select the bundled Node via nvm before testing pnpm and tsx.

An optional uv pack uses only the pinned Linux ARM64 wheel's executables and licenses. Check the version and create and exercise an offline environment in disposable guest scratch using the core interpreter, without Python downloads.

An offline Go profile builder verifies the pinned upstream ARM64 archive before reading members, preserves licensing and executable modes, excludes test fixtures and never runs downloaded code. Its guest wrapper defaults to local toolchains, no proxy and CGO disabled. Require an offline module build, execution and test before publication. Test-only readiness probes may overlay an instrumented PID 1 on private clones to emit a fresh request-bound HMAC immediately before worker spawn. Measure host monotonic receipt, and guest memory using MemTotal minus MemAvailable (sampled, not host RSS). Keep benchmark data outside production progress and settlement.

First increment: launcher attempt removal and final `acpx` cleanup must descend from the supervisor's canonical run directory using directory descriptors, refusing links at each step, traversal, missing platform protection or deletion errors. An absent target is success. Do not retry failed validation with a path-based recursive delete. Test a parent replacement between validation and deletion against a disposable home. Apply the same descriptor-relative deletion primitive to supervisor run reclamation and prune of named evidence and failure children. Allow configured graph-home aliases but reject linked `runs`, `evidence` and `failures` subdirectories. Never treat a link to another run as a run. This protects these cleanup paths, not arbitrary worker commands.

Offline feasibility gate: exercise a local disposable Linux container on Docker Desktop with an explicit local image ID, no pull, no image volumes, mounts from the host, credentials or network, a non-root identity, read-only root, bounded temporary writable space and process/memory/CPU limits. Stream synthetic input and compare output; verify a host sentinel survives, and disposal. This is not a production worker adapter.

Extended VM workloads supersede earlier asset restrictions. Non-executable owned files may change as arbitrary bytes up to 4 MiB per file. Preserve UTF-8 text or encode bytes with a NUL-prefixed canonical base64 string across stopped deltas and accepted projections; independently validate at staging. Never interpret binary contents as model instructions. Offline by default. Only explicit operator opt-in may enable Internet egress, disposable guest package installation and interactive access to registered services; verification stays offline. No host share or guest credentials. Bind PI_WAVE_VM_NETWORK=nat and optional PI_WAVE_VM_DNS IPv4 to the run image marker. Apple VZ NAT includes reachable LAN and host services. Use guest DHCP, a host time sample for certificate verification, and optional pinned pip and npm from the image directory. Online programs have 120 seconds. The broker may POST up to three 4096-byte UTF-8 requests to attached WAVE_RPC_URL loopback /exchange services during proposal; bound responses identically. Never follow redirects or expose service registry arguments to the model. Skip interactive services for declared operations and independent review.

For Claude VM dispatch use only the supervisor’s Pi `claude-code` OAuth entry in `PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`). Inspect locally without refresh in doctor/preflight. At launch only, if expired, register the bundled Claude provider explicitly with Pi `ModelRuntime` in a host helper, refresh through Pi’s credential store, then require a matching fresh stored OAuth token. Do not rely on standalone CLI provider discovery. The helper returns status only. Never use API keys, CLI credentials or external setup files as fallback. Snapshot only the access token in the private host broker directory; never send credentials to the guest or include secret-bearing diagnostics.

VM provider and service expansion supersedes Pi-only/no-service restrictions below. Route claude-code and openai-codex through the package Claude stream and Pi AI Codex provider respectively, with exact catalog IDs, attempt-local OAuth (Codex copies only the access token, never refresh tokens or CLI configuration), broker proposal tools only, no CLI agent and no provider substitution. Validate complete native argument deltas against the SDK result, rejecting incomplete, duplicate-key or mismatched arguments. Use the short adapter model ID only on ACP. A registered service may opt into snapshot-only access with one WAVE_SNAPSHOT_URL=http://127.0.0.1:{port}/snapshot mapping. Run the trusted registered producer before guest launch, fetch a bounded nonredirecting response and stop it; expose bytes only as /inputs/service-<name>, never a socket or host environment. No services for evidence-only review or automatic replacements.

Nonrepository VM workers start with an empty workspace and frozen named inputs only. Home mode targets a dedicated non-hidden subdirectory of HOME, never HOME itself; use explicit slice ownership rather than whole-base writes. Operations source workers execute only the declared python3 or pinned node argv (inline or frozen input), with guest cwd /workspace; no host executable resolution, shell interpolation or model-substituted program. Bind the command at collection and provide bounded audited output to the selected model for the required DONE/BLOCKED answer. Never infer a verdict from exit status. Observe checkpoints only from staged outputs. Require absent destinations at VM staging for these new-file workflows. Read-only successors receive accepted answers and inputs, not a scan of the host directory.

VM expansion (supersedes tighter repository limits below): allow 4096 entries and 16 MiB raw source with blobs up to 4 MiB, including after projection. Allow up to 24 MiB serialized source for binary and JSON expansion, 25 MiB dispatch spec and 26 MiB VM fixture. Inventory and output limits are unchanged. Permit owned bytes including NUL and non-UTF8 files in edits and applied projections. Encode binary with a reserved NUL prefix and base64, compare raw bytes at admission and settlement, and omit binary bodies from model reads. Bound guest inventory to 20 MiB, 8192 entries, and 32 MiB authenticated output. Bound each staged file to 4 MiB decoded. The separate 256 KiB limit applies to combined declared inputs. Named inputs ending in .whl opt into offline per-boot extraction of pure Python py3-none-any dependencies into a private guest directory; reject traversal, duplicate paths, native or installer-specific payloads and excessive expansion. No setup hooks, external fetch, or host extraction.

VM-only migration: remove AgentFS as a runtime dependency in stages. VM collection passes the resolved stopped delta directly to runtime settlement, never through an AgentFS database, CLI or mount. Bind the native snapshot to attempt, base revision, original owned roots and verification record. Validate every edit again for containment, regular paths, aliases and UTF-8 before retaining content and the ordinary v1 manifest. No VM configuration can select legacy staging. Keep historical records readable. VM launch and extension preflight must not require AgentFS in this mode. Disable new legacy launches now, before general release. Resolve an absolute image directory in graph dispatch, direct start and preparation, using the default below unless overridden. Fail before host recipes, credentials or worker creation. Do not generate any AgentFS launcher. Retain historical settlement and cleanup compatibility only. For VM resources the legacy session/database fields identify the ACPX session and actual private vm.db replay journal, not a synthetic mount. Refuse missing VM request identity before settlement. The legacy AgentFS mount-release machinery (`release_agentfs_session`, `agentfs_mount_points`) and the four `agentFs*` cleanup-absence fields are sunset (2026-12-15); VM cleanup absence rests on `attemptDirectoryAbsent`, which subsumes the in-attempt broker-home and vm.db replay journal. Historical settlement and cleanup records remain readable. Reopening a worker launcher is for structured close only. Doctor always checks VM prerequisites; registration requires ACPX alone. These requirements override legacy launch instructions below.

Restricted production path: dispatch, launcher, doctor and measurement default to `~/.cache/pi-agent-wave` in the operator home, independent of the checkout and Pi configuration. `PI_WAVE_VM_IMAGES` overrides it with an absolute path; empty or relative overrides fail closed. When unset, require the cached kernel and root archive before launch. Keep per-run directory binding, digest checks and no host fallback. No automatic download during dispatch, retry, settlement or worker execution, and images are never bundled in npm or Git. For explicit first-run setup outside dispatch, `scripts/bootstrap_vm_images.py` (stdlib-only, Python 3.12+) is dry-run by default and downloads and derives the five pinned base artifacts (`Image`, `noble-server-cloudimg-arm64-root.tar.xz`, `node`, `node-v24.21.0-linux-arm64.tar.xz`, `pip.whl`) only with `--apply` into an absolute `--destination`, else absolute non-empty `PI_WAVE_VM_IMAGES`, else `~/.cache/pi-agent-wave` (mode 0700). All five upstream inputs (Ubuntu 24.04 kernel 6.8.0-147-generic deb and noble release-20261017 rootfs tarball from immutable release URLs, Node v24.21.0 linux-arm64 tarball, PyPI pip 26.2.2 sdist and flit_core 4.1.0 wheel) are fetched only over HTTPS and verified against immutable SHA-256 and exact byte-size pins before any derived work; `Image` is the gzip-decompressed `boot/vmlinuz-6.8.0-147-generic` from the kernel deb, `node` is extracted from the Node tarball, and `pip.whl` is built in an isolated `python3 -I -B` subprocess using only hash-verified local `flit_core` and `pip` sdist with fixed zip timestamp `(2026, 10, 25, 18, 24, 36)`, producing the exact pinned SHA-256. An already-valid destination file is never re-downloaded or overwritten; missing or mismatched regular files are replaced only after every needed output is derived and hash-verified in a private mode-0700 staging directory inside the destination, then published by same-filesystem atomic rename; symlinks at target paths are refused. Staging is removed on every exit, failure leaves pre-existing valid files untouched, scripts never install anything on the host or use `shell=True`, and `--apply` refuses root (`geteuid() == 0`). `scripts/test-vm.sh` resolves `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` independently when unset or empty to non-empty `PI_WAVE_VM_IMAGES` (if non-empty) else `~/.cache/pi-agent-wave` (absolute paths required), checks all five artifacts in preflight and never downloads by default. Only the explicit operator flag `scripts/test-vm.sh --prepare-images` runs `python3 -I -B scripts/bootstrap_vm_images.py --apply --destination "$WAVE_TEST_IMAGE_DIR"` before preflight, and refuses if `WAVE_TEST_RUNTIME_DIR` resolves to a different directory. This base-artifact bootstrap does not close `tasks/handoff-vm-golden-image.md` (toolchain generations and signed manifests remain separate). For headless Pi repository attempts only, require a clean supported snapshot; refuse attached services, oversized inputs, operational commands, terminal-disabled reviews, other transports and adapters rather than silently falling back. Pin VM selection on first VM dispatch with a private per-run marker under graph evidence; after restart require the same image directory and never downgrade. Skip host workspace preparation recipes entirely in VM mode; no host dependencies are mounted. Exception to the terminal-disabled restriction: allow independent review only for explicit evidenceOnly, read-only review with no inputs. Bind --vm-review-revision (64 lowercase hex) to --no-terminal, an empty VM tree and the retained before/after UTF-8 bytes with executable metadata and optional previous report inline in the private task (48,000 bytes maximum). Never query the checkout in this mode. Preserve revision and verdict requirements; do not authorize executable checks. Include accepted answers inline, not paths into the host. Run ACPX from an empty private directory with a fixed broker as its ACP agent. The broker feeds task and frozen source over stdin to the exact selected Pi model with tools, extensions, templates, skills and context discovery disabled. Accept only one matching final assistant response carrying JSON with an answer and a Python program (empty for read-only inspection). No provider output is a host command. Run proposed code only via private initramfs in the diskless guest. Authenticate shutdown and inventory before emitting the answer. Bind the journal to attempt, model, revision, ownership, program and source. Collector reopens the stopped result, only prepares a verifier when the full inventory contains an eligible cache change, independently reproduces its bytes in a fresh guest, and stages only audited edits directly into retained content for unchanged integration. Never authorize another launch from settlement. Keep unsupported AgentFS cache rejections fail-closed. Test with real ACPX, a synthetic provider, physical VM boot and no credentials.

Selected production boundary: a disposable Linux VM per worker with no host shares, and a separate fresh VM for verification. On Apple silicon use the native Virtualization framework. First validate a diskless Linux configuration (kernel and private initramfs, bounded CPU and RAM, serial pipes only, no network, storage, host directory, clipboard or socket devices). A configuration check is not a boot or shutdown proof. Rehearse transport offline with a bounded regular-file snapshot embedded as data in a private initramfs. A trusted guest supervisor runs an unprivileged child without serial access, stops and reaps descendants, then emits a bounded full tree. Reject unsupported entries, malformed frames, nonzero exits and missing independent VM stop confirmation. Compare against frozen input on the supervisor, never extract guest paths onto the host. Exercise bytecode comparison in a separate clean VM with supervisor metadata. Also exercise the package's actual ACPX worker and pinned ACPX CLI in a diskless guest with a local synthetic ACP responder, a disposable home and no provider credentials. Exercise interrupted and concurrent recovery in this offline harness: persist a digest-bound stopped tree before verification, bind it to a frozen request, serialize replay per attempt and publish the derived result exactly once. Reuse an existing result only after checking its digest and bindings. Simulate bounded recovery of a temporary verifier outage without relaunching the worker; ambiguous worker launches must block. These tests are not a production dispatch route or an authorization to stage a candidate. Keep credentials, authorization, launch claims, baseline hashes, lifecycle and audit outside the guest. Stream the frozen workspace into ephemeral storage, proxy only authorized services, and independently inspect a complete stopped filesystem delta. Do not silently downgrade an isolated run to AgentFS. Gate rollout on full worker compatibility, shutdown proof, host cleanup confinement including prune, recovery under restart, and operator authorization for deployment. Persist recovery decisions and coalesce technical events into status; surface unresolved safety, authorization, exhausted budget and product decisions. See Worker tool caches for the narrow replay policy.

Ordinary repository builds supersede the whole-checkout cleanliness rule below. Bind dispatch to HEAD, operation ownership and frozen run inputs. Reject unresolved index stages globally. Require exact index and no-follow checkout bytes/modes within ownership and at projected paths, including prefix conflicts, ignored local additions and unsafe ancestors. Exclude all unrelated edits without copying them or running filters. Repeat scoped admission under the integration transaction before placement, retaining normal journal recovery. Research and independent review keep their own gates. Test staged, unstaged, ignored and untracked entries, aliases, HEAD drift and preservation of local state.

Initial prepared-image slice: explicitly prepare only the existing pinned Python/Node/pip/npm payload on Darwin arm64. Use clonefile for verified private copies of a task-free initramfs, kernel and launcher. Append a separate assignment archive only inside disposable storage. Smoke-test offline before publishing by immutable manifest digest. Trust only a digest pinned independently by the operator, never a cache-provided launcher name. Recheck package, platform and contents on allocation. Keep automatic selection off until the full toolchain gates pass. Explicit `PI_WAVE_VM_GENERATION` opts new runs into the Python/Node profile only. Bind absolute image root and digest in the hashed graph definition, with a same-volume hard link to its manifest in run evidence until prune. Reject an absent lease or retirement race. Explicit retirement must exclude new leases, require a single manifest link and discard only verified generation files. Revalidate private clones before provider dispatch and each boot, including offline verification. No downgrade or lazy preparation of pinned runs. Measure complete authenticated command turnaround separately from readiness.

Automatic selection: absent explicit `PI_WAVE_VM_GENERATION`, optional operator environment `PI_WAVE_VM_GENERATIONS` holds a bounded JSON array of `{markers, pin}` rules. Match the exact set of configured marker basenames among regular committed HEAD blobs, ignoring replacements, untracked and working changes. Home, operations and absent workspaces use the empty set. Require an exact unique rule, no implicit subset or cache discovery. Doctor checks configured pins; resolve only at new run creation, never on resume.

Graph pin recovery: before acquiring a new manifest hard link, atomically publish a single per-database pending link record under the SQLite writer lock. Bind it to database, run, evidence directory and manifest inode. On open and before new initialization, reconcile under the same lock: keep committed runs, unlink only a proven orphan from a rolled-back initialization. Fail closed on ambiguous identity. Never scan other stores or release links by age.

Private allocation recovery: lock the private directory before marking it and before injecting work. Pass a shared lock to the launcher so a surviving launcher keeps the directory live. On allocation and `prepared.py --reap`, remove only marked, owner-private allocation directories under a trusted generation root after obtaining a nonblocking exclusive lock. Check identity and restrict descriptor-relative removal to the known private layout; skip unfamiliar entries, links and busy allocations. No generation retirement or graph lease release by this sweep.

Modular preparation: `prepared.py --compose CORE --profile SHA256` accepts repeated independently pinned ZIPs in `profiles/<sha256>.zip` under the image root. Validate the private core clone and refuse nested compositions. Confine regular profile data to `/opt/wave/<name>`; expose unique executable `bin` entries via `/opt/wave/bin` after core PATH. Bind strictly validated name, version and digest plus core digest in the output manifest. Bound count, compressed and expanded bytes, reject aliases, unsafe entries and collisions. Normalize task-free newc archive metadata for reproducible publication; never normalize populated assignment material into a shared image. Require offline core and individual profile smoke programs in fresh guests before publication and on reuse. No host pack scripts, live fetches, changes to graph authorization or automatic selection in this slice.

Prepared-image target (not a dispatch fallback): see tasks/handoff-vm-golden-image.md for versioned signed launcher and digest manifest, immutable read-only toolchain, per-assignment writable storage, authenticated request and response, offline smoke matrix and cold measurement gates. Never cache populated boot archives. No warm pool until cold measurements justify it.

For the restricted VM snapshot, read the exact pinned HEAD commit from local Git objects, without replacement objects, lazy network fetches, checkout filters or live worktree paths. Require a full commit identifier and verify each raw blob identity. Fail closed on non-regular entries, aliases, invalid paths, binary content and limits (1024 entries including directories, 256 KiB per file, 4 MiB total serialized source; reserve additional capacity for generated entries in the stopped inventory, bounded to 2048 entries, 8 MiB raw files and a 12 MiB authenticated frame; bound the encoded boot request to 5 MiB). Dispatch may include mode 100755 UTF-8 files as inert 0644 guest data only, checking the real executable bit against Git and binding their names to the frozen request. Reject attempted changes to those files even inside an owned directory, in probes, projections and final collection. Snapshot callers without this protected-path metadata must still refuse executable entries. This is a commit-only view, not authority to replace or include dirty files. Recheck HEAD before returning the snapshot. For ordinary VM dispatch, check cleanliness without git status, filters or fsmonitor: compare the stage-zero index against the pinned tree, reject untracked nonignored entries and compare tracked bytes and executable bits through bounded no-follow descriptor reads. Never send live checkout bytes to the model. For every ordinary build successor — read-only review/test/audit and a write fix iteration alike — allow the exact uncommitted outputs of this run’s accepted, active, applied integrations at the pinned HEAD. Construct the projection from digest-checked journal manifests and retained postimages in the private run directory, not checkout bytes. Require unchanged stage-zero index, matching no-follow checkout bytes, no unrelated nonignored untracked paths, and no duplicate or unsupported output. The admitted set is exactly the accepted projection, never arbitrary untracked files. Keep the writable-overlap and independent-review gates unchanged: a write successor whose owned paths overlap another active applied integration is still refused, and independent review keeps its frozen revision. Bind the resulting full source to the journal.

Second write pass (`tasks/handoff-second-write-pass.md`, `tasks/handoff-accepted-files-block-write-dispatch.md`): a build run’s later write iteration (review FAIL → implement, or a retried implement) starts from this run’s accepted, applied files. `lib/runtime-integration.ts:acceptedVmFiles` projects them for repository builds, and `index.ts` writes that projection to `vm-applied.json` for every repository build operation, not only read-only ones; `scripts/vm_snapshot.py:validate_build` admits exactly those accepted paths. For home builds the same projection is the guest source itself (`scripts/delegate_core.py` passes it to `scripts/vm_dispatch.py:configure`, which seeds the empty source with the accepted bytes), since a home workspace has no Git base. Settlement and integration allow a destination to exist only when it byte-for-byte equals this run’s accepted, digest-checked postimage for that path (`lib/runtime-staging.ts:stageVmDelta`, `lib/runtime-integration.ts:prepare`/`apply`, given the accepted projection); any other existing destination still fails closed. The scoped checkout validation (`lib/runtime-integration.ts:validateVmCheckout` → `scripts/vm_snapshot.py --owned`) receives the same accepted projection (`appliedProjection`), so a repository second write's preimage — the earlier applied output, uncommitted against the original HEAD — is admitted rather than refused as a local conflict; unrelated checkout state is still refused. Both projection builders (`acceptedVmFiles` for dispatch, `appliedProjection` for settlement) collapse to the latest applied postimage per case-folded path: a file rewritten across several fix iterations projects once, never once per integration, because the VM applied-base contract rejects duplicate projected paths. The single-correction proposal budget, ownership audit, model routing and review gates are unchanged. Test against a real temporary Git repository. For serialized sources over 48,000 bytes, send a path and character-count inventory to the tool-free provider instead of the full tree. Support up to eight bounded read requests by exact snapshot key and character offset, accumulating only returned slices (never host reads), under one shared provider deadline. Retain the single final program and normal ownership audit. Reject invalid or repeated reads and exhausted budgets without executing a program.

Before production dispatch, exercise the stopped guest result against an isolated real build graph. Freeze the fixture repository at the implementation attempt, bind replay to that attempt and revision, and restrict the bridge to the exact expected edit and verified exclusion. Use a private AgentFS database only to pass the edit through normal staging (no host worker execution). Prove rejection under different ownership, reopening before integration, the pre-integration acceptance fence, and advancement only to pending review. Never import fixture evidence into an operator graph.

Authenticate both offline guest responses with a one-use random key per boot, delivered privately to trusted PID 1 and removed before any worker starts. Bind the exact request and frame bytes; require independent stop confirmation, then verify before parsing. Refuse ambiguous, forged and replayed frames. Enforce the fixture's fixed directory/file permissions and ownership and reject extended attributes before signing. This authenticates the guest supervisor under a trusted kernel and init, not an independent disk scan or hardware attestation. Never reuse this key for provider access. Invalidate pre-authentication replay bindings. Exercise one verifier admission timeout before VM launch against an authenticated stopped worker tree and prove the worker runs only once. Never infer a stopped VM from a launcher timeout.

Production collection recovery: when a sweep finds the capture budget already spent (including after restart), take the normal cross-process lock before giving up. Recheck the live owner, active run and current unsettled attempt. Without another launcher call, recover only a uniquely published regular runtime settlement bound to that attempt with the matching successful cleanup absence audit and proved close. Only the clean settlement path with no outstanding post-settlement errors stamps the cleanup record with the attempt key and SHA-256 of the published settlement bytes. Require both bindings at expiry. Retain both records and any published capture tail before removing the run directory, settle through GraphStore and send only the ordinary decision brief. A later disposal error cannot turn that settlement into a capture failure. No extra collection attempts, provider calls, automatic acceptance or extension of the deadline. Missing or invalid proof follows bounded failure reporting, not a relaunch.

Unattended replacement is a separate step from collection. For a new, claimed headless repository dispatch in an identified owning session, without host services, commands or independent review, a candidate-less technical failure with retained matching settlement and clean close proof may spend the existing retry budget. Limit automatic classification to provider transport errors and empty answers; never infer authority from a violation, an uncertain close, worker diagnostic text alone, or a stale claim. Authorize the exact replacement in the same store transaction as ordinary retry. Re-read pending authorizations at each sweep including after restart, honor not-before, reuse the normal dispatch path and claim, and never retry a claimed launch automatically. A pre-dispatch failure stops automation for that identity. Do not send a failure wake for a superseded attempt. Keep exhaustion and unsafe or unresolved cases visible. This does not authorize relaunch of historical attempts. Recognize the runtime process's exact `worker timeout` result; do not treat incidental transport words in a startup error or arbitrary diagnostics as provider failures. Revalidate replacement authority and session at the atomic launch claim after asynchronous preparation.

## Interactive VM checks (supersedes static-only ordinary workers)

Ordinary repository Pi workers can request up to three Python check programs under the same provider deadline. PID 1 must set the unpacked initramfs root to root-owned mode 0755 before starting unprivileged code; do not rely on the kernel's initial directory permissions. Test that deleting every synthetic workspace file is rejected and the host sentinel survives. Start each check from the frozen source in a fresh diskless boot, permit subprocesses including BusyBox and the optional digest-pinned Linux ARM64 Node binary in the image directory. Return bounded combined output and exit status only after authenticated shutdown and complete inventory validation. A probe may exercise tentative owned edits but must not change unowned files. A writable non-protected probe that touches unowned files or leaves unverified bytecode caches is rejected as a failed (exit-status 1) probe observation with its guest changes discarded and its check budget still spent, never promoted into workspace state or staged; protected-asset and read-only probe mutations still fail closed, and final settlement still requires an exact owned-only delta. Read-only probes must leave the entire repository unchanged. Keep observations private to the attempt, bound to the final request, and retain only exit status and program/output SHA-256 digests per check in settlement proof. Never infer verdicts from exit codes and never promote a probe into a candidate. No probes or inputs for evidence-only review. Deliver ordinary named inputs as frozen data (up to 256 KiB combined), mounted nowhere, root-owned read-only in `/inputs` and addressable in provider context by name without host provenance. Reject unsupported inputs before launch. No host services, network or host fallback. Keep historical launcher tests visible separately from VM readiness checks. Provide a dedicated fail-closed VM gate requiring both image and Node fixtures, focused dispatch/recovery/staging/integration tests, type checking and real boots without live provider access; do not redefine or suppress the full suite.

## Worker tool caches

Start the diskless Python worker with `-B` so routine imports need no verifier boot. This is prevention only: if a program explicitly generates bytecode, the stopped-tree rules still require independent reproduction, with no change to ownership or tracked-file protection.

For writable attempts only, prepend private PATH wrappers for `lint-imports` and `coverage` found on the launch PATH. Disable implicit import caching; forward explicit cache options unchanged. Prepend a private `-o` default to `coverage xml` before forwarding arguments, so later explicit output wins and other subcommands pass through unchanged. Append `-p no:cacheprovider` to inherited `PYTEST_ADDOPTS` at launch without serializing the inherited options into the attempt record. Request intentional reports with an explicit output option. To cover absolute paths, module calls and replaced PATHs on coverage versions supporting `COVERAGE_FORCE_CONFIG`, provide an attempt-private config containing only the XML output default. Keep normal project configuration discovery and explicit CLI `-o` precedence. This internal coverage setting overrides project XML output configuration for disposable checks, not report destinations explicitly passed on the CLI. Keep the PATH wrapper for versions without this setting. For import-linter outside the launch PATH require explicit `--no-cache` or `--cache-dir` in the worker instructions; do not inject Python startup hooks, change project files or exempt generated paths from ownership. Keep the Python cache regressions in the ordinary isolated suite. For incremental TypeScript checks and Cargo checks, advise private disposable outputs and locked resolution; never silently redirect project build products or allowlist lockfiles.

Writable launches set `RUFF_NO_CACHE=true` and override inherited `MYPY_CACHE_DIR`, `IMPORT_LINTER_CACHE_DIR`, `COVERAGE_FILE` and `COVERAGE_XML` (distinct private paths under the existing attempt grant, XML outside the data shard glob). No shared scratch or extra mount. The cache variable is for cooperating wrappers; direct negative probes use `lint-imports --no-cache` and `grimp.build_graph(..., cache_dir=None)`. Require the actual module and edge and intended broken contract, not just a nonzero exit. Preserve complete gate output and separate prerequisite failures from a negative probe. Set `PYTHONDONTWRITEBYTECODE=1` for every attempt, read-only included, so a read-only review/test/audit check that imports a workspace module cannot write `__pycache__` into the tree and trip the read-only unchanged-tree invariant (`tasks/handoff-vm-projection-stale-order.md`). Override `PYTHONPYCACHEPREFIX` with a distinct directory under writable attempt scratch only. Subprocesses that discard these settings remain subject to the full audit. Do not ignore sidecars or caches. Retain the first redacted failure reason through abort and subsequent collection; cleanup errors are separate observations.

Planned recovery exception (repository implementation only, not a path exemption): after verified shutdown, bind the original snapshot, result, answer, baseline inventory, base revision, ownership and frozen route to the attempt with hashes. Publish privately and exclusively before cleanup; keep the complete structured audit separate from display tails. Reject stale, incomplete or mismatched evidence. Only a new untracked regular bytecode file independently reproduced byte-for-byte from the matching source with a trusted compiler, or equivalently attested by a trusted writer, and its exclusively generated new directories may be quarantined. Never load worker bytecode. Names, headers and ignore rules are insufficient. Reject links, traversal, tracked cache changes, deletions, mixed violations and audit errors. Record path, digest and reason for each exclusion. Re-audit a derived delta under unchanged ownership, base, result and evidence rules; require real owned edits. Never mutate the host or original snapshot. Publish one candidate for ordinary integration and review.

Stopped-tree policy: share one package helper between the diskless backend and its tests. For the restricted UTF-8 repository subset accept explicit relative ownership roots, multiple edits and new owned files, not standalone deletions. Exception: manual ordinary repository implement dispatch may pin disjoint `renames: [{from, to}]` in the private build assignment. Bind both owned paths to the attempt, require an existing unprotected source and absent destination, and require exactly those removals and matching new files in the stopped final inventory. Inspect every destination before staging. Journal removals as null postimages; project them as the reserved non-base64 string `\0!removed` (leading NUL) only in repository projections. Preserve checkout conflict checks, rollback and publication gates. Adaptive, automatic replacement, home and read-only attempts cannot request moves. Require a complete authenticated regular-file inventory after shutdown, including directories. Reject unsafe paths, case aliases, changed baseline caches, hidden cache entries and mixed violations even under broad ownership. Reproduce only new timestamp caches from unchanged source, validating the entire proof including both hashes. Bind ownership and the policy version into replay. The helper has no host write or integration authority; neither an AgentFS overlay nor incomplete baseline metadata is a substitute for this inventory.

First verification slice: a pure comparison inside a trusted, disposable verifier, not in the host collector. Take supervisor-supplied source bytes, guest filename and mtime from the frozen source view, never from a worker path or header. Compare the entire ordinary unoptimized CPython timestamp cache against freshly compiled bytes for the verifier's own interpreter. Return a path and SHA-256 evidence for both inputs only on equality. Unsupported formats (including pytest rewriting), compiler mismatches and invalid inputs provide no proof. This comparison alone neither authorizes a path nor proves shutdown or source custody. Exercise only synthetic inputs until the isolated verifier and trusted baseline are wired.

Persist recovery phase by attempt under the collection lock; resume idempotently after restart. Remove replay payloads only after durable resolution, retaining the audit under run evidence until prune. For a confirmed technical failure without replay (including missing generation proof), reconcile shutdown and reservations before a single claim for a more isolated launch through normal retry, frozen route, backoff, cancellation, authorization and budget checks. No extra grants. Never replay ambiguous launch claims. Escalate unsafe deltas, uncertain integrity or shutdown, and exhaustion with the primary reason and evidence reference. Ordinary repeated collection does not initiate a retry.

## Worker resources increment

`tasks/handoff-worker-host-inputs.md` records this increment and its acceptance proofs. Usability is the
primary goal: prepare resources before worker launch rather than making workers search the host.
Both initialization entry points share addressing lint and bounded input validation. `/delegate` hands
unprepared references to the supervisor with its chosen policy and workspace; direct initialization
returns structured diagnostics. Optional `dispatchWorkspaceRoot` carries the preparation workspace into
initialization without selecting home ownership mode. `lib/run-inputs.ts` owns bounded source capture
and retained-input parsing. Valid file declarations are snapshotted into `RuntimeContentStore`
and inherited by every node and replacement attempt. Limits are 32 files, 10 MiB per file and 32 MiB
in aggregate. Sources are opened no-follow/nonblocking, checked through the same descriptor and read
within an explicit bound before retention. Final symlinks, duplicate names/identities and observed
mutation are refused. New schema v14 adds `runs.inputs_json` and `runs.dispatch_workspace_root`
additively; older runs keep empty inputs and their previous cwd fallback. Home roots and operational
command working directories keep their existing meaning. New repository runs dispatch in their
recorded initialization workspace even when resumed elsewhere.

Operator ledgers expose input provenance; worker ledgers project input names, digests and sizes only.
Dispatch verifies retained bytes and writes attempt-local mode-0400 copies alongside evidence, naming
those copies in the prompt. Permissions deter accidental writes, not same-user replacement; fresh
attempts always materialize the retained source. Task addressing lint resolves existing-prefix symlinks
and exempts recognized command-position slash commands, URLs, the `/inputs/<name>` guest input namespace,
and HTTP API route paths: a `{placeholder}` template, a path immediately prefixed by an HTTP method word,
or a route-shaped prose path under a non-existent top-level namespace (absolute, two or more segments,
no file extension, no `..`, not a `--flag=` file argument, first segment not an existing host directory). Existing host paths, file-argument paths, single-segment names, home
references and relative escapes are still flagged. It is not filesystem confinement.
Worker instructions name supplied resources and report missing dependencies. Supervision instructions
preserve task-declared host-service attachments on relevant dispatches and retries. Input bytes survive
cancellation and prune in the shared content store; this increment adds no garbage collection.

## Automatic workspace preparation

The work order is `tasks/handoff-automatic-workspace-preparation.md`.
`lib/workspace-preparation.ts:prepareWorkspace` runs before launcher `init`/`start` for repository
build/research operations, on both transports and retries. Home/operational dispatch is unchanged.
The operator-owned private `<PI_CODING_AGENT_DIR>/workspace-preparation.jsonc` maps canonical
workspaces to explicit absolute executables and argv arrays: ordered `install`, `baseline`, one
read-only dependency-loading `readiness`, `dependencyInputs`, `scriptInputs`, `writePaths`, and
per-command `timeoutMs`. `scripts/workspace-preparation.ts:preparationCli` exposes operator-only
`status`, `approve --workspace <root> --host-access`, and `revoke`. Approval is separate private
state under the agent directory's `workspace-preparation-approvals/`, outside the workspace.

Approval identity hashes the normalized recipe, declared script/config bytes and root npm script
definitions separately from dependency versions. It is rechecked before/after each command;
changed commands or scripts require renewed approval. Repository executables (including extensionless
scripts) and direct repository script arguments require `scriptInputs`; completeness of arbitrary transitive script/config execution is operator-attested,
not automatically discoverable. Approval accepts arbitrary host access. Registry/approval files are
opened no-follow, bounded and checked for operator ownership/private permissions. Input paths are
workspace-contained and dependency/script inputs cannot be writable state. Dependency freshness is
a separate digest over bounded input contents, including absence; it changes preparation readiness
without changing command authority.

The workspace's real Git metadata contains private `pi-agent-wave-preparation/` state. A mkdir lock
covers preparation through worker registration even without a configured recipe. A live process's
lock is never reclaimed; exclusive stale-reclamation serialization prevents removing a replacement
lock. Launch references name operation IDs and graph databases. The reservation is retained before
`start`; a confirmed unsuccessful launcher exit clears it, but an exception or registration failure
keeps it for reconciliation. Read-only SQLite queries detect unsettled attempts across runs and
recorded databases. Missing databases or unregistered reservations block refresh conservatively.
A busy lock reports retry guidance, rather than queuing another installer.

Receipts bind workspace, run, approval and dependency inputs, retain successful command diagnostic
references and validate those records before reuse. Only completed preparation writes `ready:true`.
Successful installation checkpoints survive baseline failure when readiness still succeeds. New runs,
changed inputs, missing evidence or missing dependencies require preparation again; an active
workspace worker prohibits refresh/baseline. Every reuse executes the real readiness command.
`runCommand` uses shell-free spawn, captures a bounded output tail, retains phase/argv/outcome, and
terminates the process group on cancellation or per-command timeout. No runtime worker identity or
provider failover is synthesized. Diagnostics and receipts persist in workspace metadata, not the
run-pruned evidence tree.

Before/after each command, `sourceSnapshot` hashes tracked, untracked and ignored worktree files
outside declared dependency/scratch `writePaths`, plus HEAD and staged-index identities. Declaring
tracked source writable is refused. Unexpected changes invalidate readiness and remain in place;
no reset/stash/delete conceals them. This audits the worktree of an approved host process, not its
writes outside the workspace. Readiness is an operator-approved read-only check, not an installer.

Implementation dispatch first queries `RuntimeIntegration.dirtyAppliedPaths`: validated applied
journal manifests intersect canonical file/directory ownership, then literal Git status catches dirty
output, including deletions. For Git-checked entries, the path's latest commit at the integration base
must still match its latest HEAD commit: later operator dirt on a committed/superseded path is not
misattributed to that integration. Overlap blocks before preparation with affected paths and an authorized
commit/replacement-worker remedy; disjoint output and ordinary operator dirt are untouched.
Both new blockers leave pending operations and provider budgets unchanged, return named reasons and
phase diagnostics, and emit progress. The supervisor reports the blocker and redispatches after repair,
rather than retrying a nonexistent attempt. Settlement asks to discard the launched candidate before
repair; existing HEAD/preimage checks, sibling fences, topology and ownership defaults are unchanged.

## Automatic worker collection

The work order is `tasks/handoff-automatic-worker-collection.md`.

Four facts are separate and separately readable: **process completion** (the worker wrote its
`worker-result.json`, or its process is provably gone), **result capture**
(`runtime_attempts.outcome_json`), **supervisor notification**
(`runtime_attempts.collection_notified_at`), and the **candidate decision** (`runtime_decisions`, which
only `op=decide` ever writes). `op=status` renders all four and settles nothing.

A run records the supervisor session that initialized it (`runs.supervisor_session_id`, v16) and, at
init and dispatch, the extension adds the run to an in-process ownership set. The owning supervisor
reconciles its unsettled attempts on `session_start` and every `AUTO_COLLECT_INTERVAL_MS` (default
2000, bounded 250..60000) while at least one owned run has one, with no user message and no open
view. Runs the supervisor does not own are never read: ownership is the recorded session id or the
run having been created or dispatched in this process, which is what headless supervisors without a
session identity have.

Detection reads the worker's own `worker-result.json`, or a `workerLiveness` classification of
`orphaned` after the launch grace; the sweep never reads pane text, and `end_turn` on a terminal is
neither necessary nor sufficient. An absent result file settles nothing: a slow but live worker stays
`running`, and an unreadable process table stays `unknown` and untouched.

Collection is the existing path (`index.ts:collectRuntimeAttempt`, settlement from durable evidence,
retention before cleanup, then `finalizeRunDirectory`), driven by the run owner instead of the
operator. It is fenced per run, operation and attempt identity — the current, non-superseded attempt
of a `running` operation on an `active` run — and serialized per attempt key within the supervisor
process. Manual `op=collect`, the periodic sweep and restart reconciliation therefore converge on one
retained record, and `settleRuntimeAttempt` refuses a second, conflicting settlement.

A collection that throws is retried, bounded by `AUTO_COLLECT_MAX_ATTEMPTS` (5) and
`AUTO_COLLECT_DEADLINE_MS` (default 90 000) measured from the first observation of a completion
signal. A result file the launcher's own settlement evidence has not caught up with is not a
collection failure: capture reports the cause, the retry budget absorbs it, and the next sweep
returns. The wait a worker's mere absence makes necessary is the launch grace `workerLiveness`
already applies before it will call a missing process `orphaned`.
Past either bound the attempt is settled failed with a retained diagnostic naming the attempt, the
cause and the recovery action, and the supervisor receives that failure — never `running` and never an
empty success. Existing exit classification is untouched: a worker that exited nonzero still settles
as that exit, and a valid report still becomes a candidate whose verdict is not a collection error.

After durable capture the owning supervisor is woken with a Pi custom message (`pi.sendMessage`,
`customType: "delegate-graph"`; see the Delivery paragraph of the automatic-collection section): run, operation, node,
attempt key, candidate id and kind, `acceptance=pending`, and the `op=decide` template
`collectRuntimeAttempt` already returns. A wake-up decides nothing and creates no successor;
`op=collect` remains available for inspection and recovery. The delivery is recorded only after the
session started the message and a model turn completed without a provider error, so a crash between capture and delivery leaves it pending and it
is replayed on the next `session_start` or sweep. Replay repeats a signal and can never repeat work,
because capture is settled and idempotent. A superseded attempt or a cancelled run is marked notified
and named rather than woken.

---

## 1. Process model and IPC

### 1.1 Which process owns what

The product is a set of cooperating processes. The Pi supervisor session never executes a worker in
its own process; every worker is a separate OS process tree. Ownership is:

| Process | Started by | Owns | Source |
| --- | --- | --- | --- |
| Pi supervisor session (extension host) | Pi | the `delegate_graph` tool, the store handle, the interactive views, policy resolution | `index.ts:delegateGraphExtension`, `store.ts:GraphStore`, `index.ts:resolvePolicy` |
| `scripts/delegate.ts` wrapper | supervisor `pi.exec` (`index.ts:executor`) | transport selection, then `spawnSync` of the Python adapter | `scripts/delegate.ts:main`, `selectTransport`, `delegateInvocation` |
| `scripts/headless_delegate.py` / `scripts/herdr_delegate.py` | the wrapper | entry into the shared lifecycle with the transport fixed | `scripts/headless_delegate.py`, `scripts/herdr_delegate.py`; both call `delegate_core.main(transport)` |
| `scripts/delegate_core.py` (`init`/`start`/`wait`/`cleanup`) | the wrapper | private run directory, attempt materialization, launch, settlement orchestration | `scripts/delegate_core.py:command_init`, `command_start`, `command_wait`, `command_cleanup` |
| `scripts/headless_supervisor.py` (detached) | `command_start` via `subprocess.Popen(..., start_new_session=True)` | the worker's PTY, capture files, the loopback live stream | `scripts/delegate_core.py:launch_headless_worker`, `scripts/headless_supervisor.py:main` |
| `agentfs run` → `node scripts/acpx-worker.ts` (under the PTY) | the attempt's `launch-acpx.sh` | the worker's copy-on-write overlay and the ACPX child process | `scripts/delegate_core.py:prepare_acpx_attempt`, `scripts/acpx-worker.ts:runAcpxWorker` |
| the ACP agent CLI (`pi`, `codex`, `claude`) | `acpx` inside `acpx-worker.ts` | one model turn | `scripts/acpx-worker.ts:buildPromptArgv`, `lib/runtime-process.ts:runRuntimeProcess` |
| Herdr tab/pane (optional) | `delegate_core.py` | presentation of the worker stream | `scripts/delegate_core.py:tab_create_argv`, `herdr.ts` |
| `scripts/runtime-settle.ts` | `settle_runtime_attempt` via `subprocess.run([NODE, …RUNTIME_SETTLE])` | turning a finished worker into retained content + settlement evidence | `scripts/delegate_core.py:settle_runtime_attempt`, `scripts/runtime-settle.ts:settleRuntimeWorker` |
| `scripts/deferred-runner.ts` (launchd) | `launchctl bootstrap` (only the unwired `index.ts:resolveUserDecision` installs it) | one deferred resume | `scheduler.ts:writeDeferredJob`, `installDeferredJob`; `scripts/deferred-runner.ts:runDeferred` |

The supervisor drives the lifecycle through `pi.exec`: for `op=dispatch` it runs
`node --experimental-strip-types scripts/delegate.ts --transport <t> -- init <label>`, then
`-- start …`; for `op=collect` it runs `-- wait <run-dir> <agent>` (`index.ts`, dispatch and collect
branches). The extension's own `delegate_graph` tool is the only mutation surface (`index.ts`).
Before `init`, an `implement` dispatch runs `git -C <realpath(dispatch cwd)> rev-parse --verify
HEAD`; with no revision it is refused through `store.ts:retryRuntimeAttempt` with a
`[dispatch_precondition]` error naming that `base_dir` and the remedy, so the operation is
`failed`, the run `awaiting_user`, and no agent, attempt or run directory exists (`dispatched: false`,
`blocked: "precondition"`). Coding settlement needs the revision the launcher records there, so
without the check the worker's whole turn would be discarded at `collect`.

The same refusal covers declared ownership, for every node rather than only `implement`. A worker
writes only inside the copy-on-write overlay rooted at the dispatch working directory (§5.3), so
before `init` each entry of `owned_paths_json` is resolved against `realpath(dispatch cwd)` and
classified by `lib/agentfs-sandbox.ts:ownedRelativePaths` — the same function the settlement audit
uses, exported for this second call site so the two cannot disagree. An entry that escapes the base,
or one that covers the whole base, is refused with a `[dispatch_precondition]` message naming the
base directory, the offending paths and the remedy for each shape. An empty ownership list skips the
check, so read-only research searches are unaffected. Without it the slice still fails, but only
after a worker turn, as an `AgentFS audit error` carrying `[owned_path_escape]`, which §4.1 already
classifies permanent `unclassified`. The precondition saves that turn and replaces a diagnosis-free
reason with a named one and a remedy; it changes no retry budget.

The check guards the `delegate_graph` dispatch path, which is the only way a run dispatches in
production. `scripts/delegate_core.py`'s `start` subcommand remains reachable directly and is not
covered; today only test drivers invoke it that way.

### 1.2 The detached supervisor process

A headless worker is launched detached. `scripts/delegate_core.py:launch_headless_worker` calls
`probe_stream_endpoint()` before the launch, then
`subprocess.Popen([sys.executable, HEADLESS_SUPERVISOR, "--launcher", …, "--cwd", …, "--stdout", …,
"--stderr", …, "--status", …, "--stream-token", …, "--stream-endpoint", …], stdin=DEVNULL,
stdout=DEVNULL, stderr=DEVNULL, start_new_session=True)`. It therefore survives the
`delegate_core.py start` process and is reaped by the later `wait`/`cleanup` call. Its pid is
persisted into `state.json` through `command_start`'s `record_pid` callback, which re-acquires the
state lock with `mutate_state` and matches the resource by agent name.

`scripts/headless_supervisor.py:main` requires the private PTY executable `script`
(`shutil.which("script")`, error otherwise) and starts the worker under it. On Darwin the argv is
`[script, "-q", "/dev/null", launcher]`; on other supported systems it is
`[script, "-q", "-c", shlex.quote(launcher), "/dev/null"]`. It opens the stdout/stderr capture
files, starts one `drain` thread per stream, waits for the worker, joins the threads, closes the
publisher and removes the endpoint descriptor, then writes `status.json` (schema 1, `workerPid`,
`exitCode`) mode 600. The supervisor exits with the worker's exit code.

### 1.3 ACP over stdio

`scripts/acpx-worker.ts` runs two ACPX invocations:

- **Session ensure.** `buildEnsureArgv` produces
  `acpx --cwd <process.cwd()> --format json --json-strict --timeout <configured> --ttl 5 <agent>
  sessions ensure --name <sessionName>`; the result is read as JSON and the `session_ensured`
  action's `acpxSessionId` is required (`runAcpxWorker`). `ensureAcpxSession` retries exactly once
  after ~100 ms when the failure text contains `Cannot call write after a stream was destroyed`. If
  the ensure still fails, the worker writes the schema-2 worker result anyway, with a `failed` outcome
  whose error is `ACPX session ensure failed after <n> attempt(s): <acpx output>` and an empty capture
  (the ACPX output kept as `runtime-output/worker.stderr.txt`, beside an `environment.json` naming the
  working directory, the ACPX home, their lengths, and the environment given to ACPX with values kept
  only for `PATH`, `HOME`, `TMPDIR`, `NODE_*`, `npm_config_*` and `ACPX_*` names that are not
  secret-shaped), so `collect` settles the attempt at once; a missing `acpx` executable still throws
  without a result (`tasks/handoff-worker-startup-failure.md`). Before settlement removes the attempt,
  `delegate_core.py:write_failure_diagnostics` copies that stderr and environment, the prompt-time
  `worker-config.json`, the ACPX home's `.npm/_logs/*.log` (as `_logs/`) and `.acpx/` tree (as
  `acpx-state/`), and a `versions.json` (`agentfs`, `acpx`, `pi`, `node`, resolved `pi-acp`) into
  `<graph home>/evidence/<runId>/startup-failure-<operation>-<transient>-<model>/`, each file private
  and redacted, never a credential or `.claude.json`; the failure bundle names it as
  `startupFailureEvidence` (`tasks/handoff-worker-session-ensure-diagnostics.md`).
- **Prompt.** `buildPromptArgv` produces
  `acpx --cwd <process.cwd()> --format json --json-strict --timeout <configured> --ttl 5 --model
  <model> --permission-policy <json> --non-interactive-permissions fail [--no-terminal] <agent>
  --session <sessionName> --file <promptFile>`. The prompt is run through
  `lib/runtime-process.ts:runRuntimeProcess`, which spawns it with `shell: false`, pipes stdout and
  stderr into `lib/runtime-output.ts:RuntimeOutputFiles`, and feeds stdout to
  `lib/runtime-capture.ts:RuntimePublicCapture`. `--cwd` is `process.cwd()` and the model argument
  is `lib/acpx-select.ts:acpxModelArgument` (outer provider prefix stripped for Codex and Claude).
- **Close.** When `config.mode === "close"` the worker runs `acpx <agent> sessions close <name>`
  and `acpx <agent> status --session <name>`, and writes
  `{schemaVersion:1, mode:"close", processExitCode, sessionName, closed, noSession}`
  (`runAcpxWorker` close branch). `closed` comes from a `session_closed` action and `noSession`
  from a `status_snapshot` action with status `no-session`.

`lib/acpx-permissions.ts:acpxPermissionPolicy(readOnly)` can express two policies: a read-only policy
that auto-approves `read`/`search`/`execute` and auto-denies `edit`/`delete`/`move`, and an
owned-write policy that auto-approves all classes; both use `defaultAction: "deny"`. The prompt
invocation currently passes `acpxPermissionPolicy(false)`, i.e. it always requests the all-approve
policy; the actual preventative filesystem boundary is AgentFS, and read-only attempts are those
that never stage an owned-write snapshot (§5.4).

The ACP session identifier observed in the stream is not assumed to equal the ensured one: the
capture records the session the prompt actually ran in and its origin (`expected`, `loaded`,
`created`, `resumed`) (`lib/runtime-capture.ts:RuntimePublicCapture.bindSession`,
`RuntimeCaptureSummary.sessionOrigin`). Protocol interpretation never changes the recorded process
outcome: `runRuntimeProcess` derives `RuntimeOutcome` from cancellation/timeout/failure/signal/exit
code only (`lib/runtime-process.ts:runRuntimeProcess`).

### 1.4 The shared SQLite store as the coordination substrate

All durable coordination goes through one SQLite database. `sqlite.ts:Database` is a thin wrapper
over `node:sqlite`'s `DatabaseSync`, presenting `exec`/`query().run|get|all`/`close`.
`store.ts:GraphStore` opens (or creates) the database, runs
`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON`, runs migrations, and
chmods the file 600 in its constructor. Every state mutation runs inside `BEGIN IMMEDIATE` through
either the general `store.ts:transaction` helper or a migration body; the integration journal has
its own `lib/runtime-integration.ts:RuntimeIntegration.transaction`, also `BEGIN IMMEDIATE`. WAL plus
the busy timeout lets readers proceed during a write.

The single-active-attempt invariant is the partial unique index
`runtime_attempts_active ON runtime_attempts(operation_id) WHERE superseded_at IS NULL`, created in
v8 (`store.ts:migrateToV8`). The integration journal lives in the same database in
`runtime_integrations` with a partial unique index
`runtime_integration_owner ON runtime_integrations(workspace) WHERE state IN
('prepared','applying','needs_reconciliation')` and a manifest-immutability trigger
(`lib/runtime-integration.ts:RuntimeIntegration` constructor).

### 1.5 The per-attempt loopback live-stream endpoint and its bearer token

A headless worker has no pane, so its supervisor publishes its output live over loopback TCP
(`scripts/stream_endpoint.py`).

- **Resolver and probe.** `resolve_stream_backend(system)` returns `loopback-tcp` for the supported
  platforms `("Darwin", "Linux", "Windows")`, and raises `ValueError` elsewhere.
  `probe_stream_endpoint(host="127.0.0.1")` binds `127.0.0.1:0` and raises
  `live worker stream unavailable: cannot bind a loopback listener on 127.0.0.1 (<code>)` when the
  bind fails. `launch_headless_worker` calls the probe before dispatch, and
  `headless_supervisor.py:main` calls both `resolve_stream_backend()` and `probe_stream_endpoint()`
  before starting the publisher.
- **Publisher.** `stream_endpoint.py:StreamPublisher.__init__` binds `127.0.0.1:0`, calls
  `secrets.token_hex(TOKEN_BYTES)` with `TOKEN_BYTES = 32`, and writes the token mode 600 via
  `publish_private_file` to the path the launcher passes (in production
  `<run-dir>/headless-<slug>.stream-token`, from `command_start`). The descriptor
  `{"schemaVersion":1,"backend":"loopback-tcp","host":…,"port":…}` is written atomically by
  `headless_supervisor.py:main` to `<run-dir>/headless-<slug>.stream-endpoint.json`. `_greet` reads
  the first line as the bearer token and compares it with `secrets.compare_digest`; a mismatch gets
  `unauthorized\n` and is closed. A subscriber is then set non-blocking and handed the backlog.
- **Backlog.** The publisher keeps a bounded window of recent output:
  `STREAM_BACKLOG_CHUNKS = 200` and `STREAM_BACKLOG_BYTES = 64 * 1024`; `publish` trims from the
  oldest end while either bound is exceeded. The channel is a view, never a record; the file capture
  is the record.
- **Non-blocking delivery.** `_send` performs one `sendall` on the non-blocking socket; a
  `BlockingIOError`/`OSError` means the subscriber is dropped rather than waited for, so a slow
  viewer can never backpressure the drain thread, the capture file or the worker's PTY.
  `close()` closes the listener, drops subscribers and removes the token file.
- **Drain.** `headless_supervisor.py:drain` reads with `raw.read1(READ_CHUNK_BYTES)` (8192),
  decodes incrementally, normalizes `\r\n` and `\r` to `\n`, carries a trailing `\r` to the next
  read so a split `\r\n` is not mis-normalized, and writes each chunk to both the capture file and
  `publisher.publish`.
- **Consumer.** `lib/live-stream.ts:refreshLiveView` resolves the endpoint for an attempt key,
  connects, sends the token, and reads the backlog for at most `REFRESH_BUDGET_MS = 1200` ms with a
  `QUIET_MS = 150` ms quiet window and a `MAX_BYTES = 256 * 1024` cap. It strips ANSI with
  `stripAnsi`, splits/drops blank lines, truncates to `LINE_LIMIT = 160` characters and keeps the
  last `lineLimit` lines. `streamRunDirectory` finds the run directory by searching upward from the
  agent's cancel script (default 5 levels) for a `*.stream-endpoint.json` file; `streamEndpointIn`
  reads the descriptor and the sibling `*.stream-token`. The poll-and-disconnect model is deliberate
  (module comment): a long-lived subscriber that fell behind would be dropped and lose its view.

### 1.5a Read-time worker liveness (`lib/liveness.ts`)

`runLiveness(store, runId)` classifies each current `running` operation whose attempt is registered,
unsettled and not superseded, in this order: `worker-result.json` in the attempt directory
(`dirname(agents.acpx_cancel_script)`) → `awaiting-collect`; attempt directory absent → `orphaned`
(`attempt-directory-missing`); within `LAUNCH_GRACE_MS` (60 s) of `agents.last_activity_at` →
`alive`; `ps -Ao command=` unreadable → `unknown` (`process-table-unreadable`); no line containing
`agents.agentfs_session_id` or the attempt directory → `orphaned` (`worker-process-gone`); else
`alive`. `acpx_state` is not read. The table is read at most once per call and only when a worker
needs it. `op=next` overlays `status: "orphaned"`, `storedStatus`, `orphanReason`, `recovery`;
`renderStatus` shows `orphaned (<reason>)` and an `orphaned workers: <n>` line; `watchRun` shows it as
the process state. None of them writes the store. `collectRuntimeAttempt` settles an unsettled attempt
whose private run directory is gone as `failed` (`worker orphaned: private run directory … no longer
exists`) without invoking the launcher; `retry` then classifies it permanent (`unclassified`) and the
run parks for `resolve`; that orphan path also calls `herdr.ts:closeRunTabs` for the worker and retains
`evidence/<runId>/tab-cleanup-<operationId>.json`. `index.ts:closeEndedRunTabs` runs after `decide`,
`resolve`, `cancel` and `cancelRunWorkers` when the run is `cancelled` or `terminal`: it lists tabs once
(`herdr tab list`), and closes each `agents.tab_id` of a `herdr` agent of the run whose listed label
starts with `<runId>-`; a reused id under another label is `not-owned`, a missing one `absent`. It also closes open headless viewer tabs matching the exact `viewerLabel` computed from `dbPath`, `acpx_attempt_key` and `role` (`findViewerTabsToClose`), never closing `Wave ` labels with a wrong digest or extra suffix. Recorded tabs and viewers share one close per ID per cleanup call. The supervisor retains the report as `tab-cleanup-<status>.json`.

`reconcile-stale-wave-state.ts` plans read-only. Apply skips writable startup for refusals and empty plans. For eligible work it uses only an existing current-schema database without migrations, VM linking or rollback recovery. Recheck cancellation inside the write transaction. Before each viewer close, list tabs again and recheck the exact ID and label, current run status and attempt eligibility. Skip changed targets and report them; Herdr list and close are separate calls, not an atomic compare-and-close. Retain evidence only for affected runs.

No stall bound exists: `last_activity_at` is written only at registration
and settlement, so it serves only as the launch grace.

### 1.6 Herdr IPC

Herdr is driven only through its CLI with direct argv, never a shell. The commands used are:
`herdr tab create` and `herdr tab close` (`scripts/delegate_core.py:tab_create_argv`,
`close_created_tab`), `herdr pane run`, `herdr pane get`, `herdr pane report-agent`,
`herdr pane release-agent` (`scripts/delegate_core.py`), `herdr pane read`
(`lib/pane-read.ts:readPane`), `herdr agent get`, `herdr agent focus`
(`scripts/delegate_core.py:herdr_agent_registered`; `herdr.ts:focusHerdrAgent`), `herdr tab list` (also
`herdr.ts:closeRunTabs`, which closes with `herdr tab close`), `herdr integration status|install`
(`scripts/delegate_core.py:integration_status`, `ensure_pi_integration`). The pane reader runs
`herdr pane read <pane> --source recent --lines <n> --format text` with a 1000 ms timeout and
`SIGKILL` (`lib/pane-read.ts:PANE_READ_TIMEOUT_MS`, `readPane`). No settle decision reads a pane's agent
status: `wait_for_settled_agent` settles only on the worker's result file and refuses a resource
that has none; `herdr agent get <pane>` is an advisory liveness probe that can only end a wait early.
So is the process table: a pane outlives a worker that died early (its shell returns to the prompt
and Herdr keeps reporting the agent), so after `WORKER_LAUNCH_GRACE_S` (60 s, mirroring
`lib/liveness.ts:LAUNCH_GRACE_MS`) each liveness probe also runs `ps -axo command=`
(`worker_process_present`) and ends the wait with `Herdr worker process gone before result` when no
line carries the attempt's AgentFS session or attempt directory; an unreadable table keeps waiting.

### 1.7 The launchd deferred resume

`scheduler.ts:parseDeferredTime` parses either an ISO-8601 timestamp or a relative `+Nm`/`+Nh`. It
requires a future time. `scheduler.ts:writeDeferredJob` writes a self-removing launchd plist
(`se.pi.delegate-graph.<run>-<op>`, sanitized and truncated) mode 600 under
`<graph-home>/deferred/`, embeds a resume prompt naming the run, operation and frozen policy digest,
and returns the label, plist path, runner path and time. `scheduler.ts:installDeferredJob` runs
`plutil -lint` then `launchctl bootstrap gui/<uid>` with direct argv. `scripts/deferred-runner.ts:runDeferred`
parses its arguments, runs `pi -p <prompt>` once, then always `launchctl bootout gui/<uid>/<label>`
and removes the plist.

The only caller of `writeDeferredJob`/`installDeferredJob` is `index.ts:resolveUserDecision`
(`index.ts:836`–`837`), whose "Defer" choice calls
`store.resolveExhaustion(runId, operationId, "defer", …)`, `writeDeferredJob`, and
`installDeferredJob`. That function is exported but has no production caller — a full-tree search
finds only its definition and two direct test invocations (`test/commands.test.ts:201,236`) — so no
command and no `delegate_graph` operation installs a deferred job. The shipped README records this
(`extensions/pi-agent-wave/README.md`: "A terminal picker for that choice (`resolveUserDecision`)
exists in the code but is not wired to any command or tool path."). The reachable recovery paths for
a parked run are `delegate_graph op=resolve` and `/graph resume`, and neither writes a launchd plist;
the launchd job is present code that is not on a dispatchable path.

---

## 2. The store schema and its migrations

`store.ts:CURRENT_SCHEMA_VERSION = 13`. `GraphStore.migrate()` issues a base
`CREATE TABLE IF NOT EXISTS` block, seeds `schema_version(version)` to 1 when empty, then runs
`migrateToV2()` … `migrateToV14()` in order. Each migration inspects columns so an interrupted
migration repairs idempotently, and `migrate()` throws if the final `schema_version` is not
`CURRENT_SCHEMA_VERSION`. The base block is evolved with the build: it already contains some columns
that an older store received through a later migration (notably `operations.command_json`), so the
version migrations below must be read as the repairs and additions they perform, not as the literal
history of the base `CREATE`.

### 2.1 v1 — base tables

The base block creates:

- `schema_version(version INTEGER PRIMARY KEY)`.
- `runs(id TEXT PRIMARY KEY, story TEXT, graph_name CHECK(graph_name IN
  ('build','research','operations')), task TEXT, status CHECK(status IN
  ('active','terminal','blocked','awaiting_user','deferred','cancelled')), created_at, updated_at)`.
- `graphs(run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, name, definition_json,
  sha256)`.
- `agents(id TEXT PRIMARY KEY, run_id REFERENCES runs(id) ON DELETE CASCADE, name, node, role,
  transport, herdr_agent, tab_id, status CHECK(…'pending','running','completed','failed','blocked',
  'cancelled'), current_task, created_at, last_activity_at, UNIQUE(run_id,name))`.
- `operations(id TEXT PRIMARY KEY, run_id REFERENCES runs(id) ON DELETE CASCADE, node, slice_id,
  agent_id REFERENCES agents(id), status CHECK(…same six…), read_only CHECK(read_only IN (0,1)),
  owned_paths_json DEFAULT '[]', round, fix_iteration, transient_attempts DEFAULT 0, command_json,
  task, verdict, classifier_reason, last_error, retry_not_before, created_at, started_at,
  finished_at)`.
- `events(id INTEGER PRIMARY KEY AUTOINCREMENT, ts, run_id REFERENCES runs(id) ON DELETE CASCADE,
  operation_id REFERENCES operations(id), agent_id REFERENCES agents(id), type, node, from_agent,
  to_agent, reply_to, from_node, to_node, verdict, payload_json DEFAULT '{}')`.
- `state(run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, current_node, round,
  fix_iteration, status CHECK(…same six…), updated_at)`.
- Indexes `idx_operations_current(run_id,node,round,fix_iteration,status)`,
  `idx_events_run_ts(run_id,ts,id)` and `idx_agents_run(run_id,status)`.
- `schema_version` seeded to 1.

### 2.2 v2 — frozen policy and model observability

`store.ts:migrateToV2` runs inside `BEGIN IMMEDIATE` and uses `ensureColumn` to add
`runs.policy_json TEXT NOT NULL DEFAULT '{}'`, `runs.policy_digest TEXT NOT NULL DEFAULT ''`,
`operations.model_attempt INTEGER NOT NULL DEFAULT 0`, `operations.selected_model TEXT`,
`operations.retry_reason TEXT`, `operations.fallback_reason TEXT`, `agents.policy_digest TEXT`,
`agents.selected_model TEXT`, `agents.model_attempt INTEGER NOT NULL DEFAULT 0`.

It then backfills every `runs` row whose `policy_digest` is empty: if the existing `policy_json`
parses to a valid `ResolvedPolicy` it is re-canonicalized, otherwise the canonical
`DEFAULT_AUTO_POLICY` is stored; the digest is `sha256(stableStringify(policy))`
(`store.ts:stableStringify`, `policyDigest`). It writes `schema_version = 2` and commits. The policy
digest is re-verified whenever the run is read (`store.ts:policy` recomputes it and throws on
mismatch).

### 2.3 v3 — operations graph and structured commands

`store.ts:migrateToV3` first adds `operations.command_json` if missing (the column exists in the
current base block, so this is the repair path), then, with `PRAGMA foreign_keys = OFF`, opens one
`BEGIN IMMEDIATE`, creates `runs_v3` including the `operations` value in the `graph_name` CHECK and
the `policy_json`/`policy_digest` columns, copies from `runs`, drops `runs`, renames `runs_v3` to
`runs`, sets `schema_version = 3`, and commits. It re-enables foreign keys in `finally` and checks
`PRAGMA foreign_key_check` before returning, throwing on any violation.

### 2.4 v4 — ACPX provenance

`store.ts:migrateToV4` runs inside `BEGIN IMMEDIATE` and adds nullable columns to `agents`:
`acp_agent`, `acpx_record_id`, `acpx_session_id`, `acpx_state`, `acpx_attempt_key`,
`agentfs_session_id`, `agentfs_db_path`, `herdr_pane_id`, `acpx_cancel_script`. It counts rows with a
partial identity (some but not all of the ACPX/AgentFS set) and throws
`agents table contains inconsistent partial ACPX/AgentFS identity` if any exist. It then creates
`agents_acpx_identity_insert` and `agents_acpx_identity_update` triggers that abort unless the
provided provenance set is either entirely absent or entirely present. It writes
`schema_version = 4`.

### 2.5 v5 — transport-aware presentation

`store.ts:migrateToV5` runs inside `BEGIN IMMEDIATE`. It first rewrites retired labels: rows whose
`transport` is `delegate` or `opaque-delegate` become `herdr` only when they carry a complete Herdr
triple or carry no ACPX identity at all; any other retired-labelled row keeps failing closed below.
It then counts invalid presentation rows — a transport outside `('headless','herdr')`, a `herdr` row
with a partial or missing triple when it has an ACPX agent, or a `headless` row carrying any Herdr
identity — and throws `agents table contains invalid transport presentation identity` if any exist.
It drops the v4 triggers and recreates `agents_acpx_identity_insert`/`_update` requiring a valid
transport, a complete Herdr triple for `herdr`, no Herdr identity for `headless`, and a complete
ACPX set. It writes `schema_version = 5`, commits, and checks `PRAGMA foreign_key_check`.

### 2.6 v6 — `runtime_attempts`

`store.ts:migrateToV6` runs in `store.transaction`. While `schemaVersion() < 10` it adds
`runs.result_contract TEXT NOT NULL DEFAULT 'runtime-v1' CHECK(result_contract IN
('legacy-v1','runtime-v1'))` (the column exists only on v6–v9 databases). It creates
`runtime_attempts(attempt_key TEXT PRIMARY KEY, run_id REFERENCES runs(id) ON DELETE CASCADE,
operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE CASCADE, identity_json CHECK
json_valid, outcome_json CHECK, candidate_json CHECK, candidate_id TEXT UNIQUE, started_at,
finished_at)` with two settlement-completeness CHECKs: an outcome and `finished_at` are either both
present or both absent; a candidate and `candidate_id` are either both absent or both present with an
outcome. It creates `runtime_attempts_identity_immutable` (identity fields may never be updated) and
`runtime_attempts_settlement_immutable` (an attempt with an outcome may never have its settlement
rewritten). It writes `schema_version = 6`, and while `schemaVersion() < 10` creates
`runtime_attempts_identity_insert`, which requires a matching operation and a `runtime-v1` contract.

### 2.7 v7 — decisions and adapter evidence

`store.ts:migrateToV7` runs in `store.transaction`. It adds `runtime_attempts.observation_json` and
`runtime_attempts.agent_id REFERENCES agents(id)`. It creates
`runtime_decisions(attempt_key TEXT PRIMARY KEY REFERENCES runtime_attempts(attempt_key) ON DELETE
CASCADE, candidate_id, decision CHECK(decision IN ('accepted','rejected')), verdict, reason CHECK
length(trim(reason)) > 0, integration_id, payload_json CHECK, decided_at)` with an immutability
trigger `runtime_decisions_immutable` and a `runtime_decisions_candidate` trigger requiring the
attempt to carry the same candidate. It creates `runtime_adapters(agent TEXT PRIMARY KEY CHECK(agent
IN ('pi','codex','claude')), evidence CHECK nonempty, enabled_at)` (removed again in v11). It writes
`schema_version = 7`.

### 2.8 v8 — fenced replacement

`store.ts:migrateToV8` rebuilds `runtime_attempts` because SQLite cannot drop the v6
`operation_id UNIQUE` constraint in place. It sets `PRAGMA foreign_keys = OFF`, opens one
`BEGIN IMMEDIATE`, re-checks the version under the lock, drops `runtime_decisions_candidate`, creates
`runtime_attempts_v8` with the v6 columns plus `observation_json`, `agent_id`, `superseded_at`, and
the added `CHECK(superseded_at IS NULL OR outcome_json IS NOT NULL)`, copies the rows, drops the old
table, renames the new one, and creates the partial unique index
`runtime_attempts_active ON runtime_attempts(operation_id) WHERE superseded_at IS NULL`. It recreates
all triggers, including `runtime_attempts_superseded_immutable` and a corrected
`runtime_decisions_candidate` requiring the active (`superseded_at IS NULL`) settled candidate. It
writes `schema_version = 8`, validates `PRAGMA foreign_key_check`, and commits; foreign keys are
re-enabled in `finally`.

### 2.9 v9 — operations on runtime-v1

`store.ts:migrateToV9` runs in `store.transaction` and drops `runs_result_contract_graph` (the
trigger that enforced the operations graph's contract before operational runs were runtime-v1). It
sets `schema_version = 9`.

### 2.10 v10 — remove the report contract

`store.ts:migrateToV10` refuses to migrate a database that still contains a `legacy-v1` run: it
checks `hasColumn("runs","result_contract")` and counts `WHERE result_contract='legacy-v1'`, throwing
`v10 migration refused: … legacy-v1 run(s) remain` if any. It then, with foreign keys off and one
`BEGIN IMMEDIATE`, drops `runtime_attempts_identity_insert`, rebuilds `runs_v10` without
`result_contract`, rebuilds `operations_v10` without `report_path` (the omitted column), copies both,
drops and renames both, recreates `idx_operations_current`, and recreates
`runtime_attempts_identity_insert` without the contract check. It writes `schema_version = 10`,
validates `PRAGMA foreign_key_check`, and commits.

### 2.11 v11 — drop adapter enablement

`store.ts:migrateToV11` runs one `BEGIN IMMEDIATE` and executes
`DROP TABLE IF EXISTS runtime_adapters`, then writes `schema_version = 11`. There is no per-adapter
enablement gate: a worker runs on the adapter its frozen model selects.

### 2.12 v12 — story ledger

`store.ts:migrateToV12` runs one `BEGIN IMMEDIATE` and creates:

- `ledger_entries(id TEXT PRIMARY KEY, story, sequence CHECK(sequence > 0), topic, run_id, tier,
  model, outcome CHECK(outcome IN ('accepted','blocked','failed')), dispatched_at, task)` plus a
  unique index `ledger_entries_sequence(story, sequence)`.
- `ledger_claims(entry_id REFERENCES ledger_entries(id) ON DELETE CASCADE, position, claim,
  evidence, status CHECK(status IN ('verified','unverified','unverified-recall')), PRIMARY
  KEY(entry_id, position))`.
- `ledger_aggregates(entry_id REFERENCES ledger_entries(id) ON DELETE CASCADE, position, name,
  numerator REAL, denominator REAL, percentage REAL, PRIMARY KEY(entry_id, position))`.

The `ledger_*` tables deliberately hold **no foreign key to `runs`** (module comment and
`store.ts:migrateToV12`). The sequence is computed inside the inserting transaction
(`store.ts:recordLedgerEntry`, `SELECT COALESCE(MAX(sequence),0)+1 AS next FROM ledger_entries WHERE
story=?`); `BEGIN IMMEDIATE` serializes writers and the unique index refuses a duplicate rather than
allowing a gap. `store.ts:auditStoryLedger` recomputes `numerator/denominator*100` and reports
`AGGREGATE_MISMATCH` when the recorded percentage differs by more than `1e-9`, plus `LEDGER_EMPTY`
(no entries), `SEQUENCE_GAP` (an entry whose `sequence` is not its 1-based position), and
`AGGREGATE_INVALID` (a non-finite figure or a zero denominator). `scripts/story-ledger.mjs` is the
CLI over `recordLedgerEntry`, `auditStoryLedger` and `storyLedger`.

### 2.12a v13 — home workspace root

`migrateToV13` adds `runs.workspace_root TEXT` additively (`ensureColumn`, one immediate transaction,
`schema_version` 13). NULL for every existing run and every repository run; a home run records its
real working directory (§5.1a). No row is rewritten.

### 2.12b v14 — inputs and stable dispatch workspace

`store.ts:migrateToV14` adds `runs.inputs_json TEXT NOT NULL DEFAULT '[]'` and
`runs.dispatch_workspace_root TEXT` through `ensureColumn` in one immediate transaction. Existing
rows gain empty inputs and a null dispatch root without changes to their prior columns or dependent
rows. `index.ts:initializePreparedRun` validates graph arguments and task addressing before bounded
source capture and retention, then `store.ts:initRun` records the retained references and canonical
initialization cwd. `store.ts:runInputs` parses references on read; `workerRuntimeLedger` projects
input metadata without source provenance. The operator ledger and status retain source paths.

### 2.12c v15 — corrected runtime decisions

`store.ts:migrateToV15` creates `runtime_decision_corrections(id INTEGER PRIMARY KEY AUTOINCREMENT,
run_id, operation_id, attempt_key, candidate_id, original_decision, verdict, reason, created_at)` with
a unique index on `attempt_key` and `BEFORE UPDATE` / `BEFORE DELETE` triggers that refuse
(`runtime_decision_corrections are immutable`), exactly like `runtime_decisions`. The original
decision row is never updated: a correction is a second row that names the first through
`attempt_key` and `candidate_id`, so the audit history carries both and a later reader can tell which
verdict the supervisor originally recorded and which one the operator supplied afterwards. Additive
only; no earlier row is rewritten.

### 2.12d v16 — collection ownership and delivery

Additive, through `ensureColumn`: `runs.supervisor_session_id TEXT` (the session that initialized the
run; null when no session identity was available), and on `runtime_attempts`
`collection_first_seen_at TEXT`, `collection_attempts INTEGER NOT NULL DEFAULT 0` and
`collection_notified_at TEXT`. Historical rows keep null/zero, which reads as "never observed by the
automatic collector", so an upgraded store inherits no pending wake-up for work already finished. No
table is rebuilt and no row is rewritten; every earlier version migrates to v16 without touching
outcome, candidate, decision or ledger bytes.

### 2.12e v19 — node briefs

New append-only table `operation_briefs` (run id, operation id, per-operation seq, text, sha256,
created_at) plus one additive `runtime_attempts` column `briefs_through_seq` through `ensureColumn`
naming the highest brief seq the attempt carried (0 for historical rows, which carried none). Brief rows are never
edited or deleted except by the run's `prune` cascade; no existing row is rewritten and every earlier
version migrates to v19 without touching outcome, candidate, decision or ledger bytes.

### 2.12f v20 — examined revision for branch-model gates

One additive `runtime_attempts` column `examined_revision` through `ensureColumn`: the commit a
review/test/audit attempt examined, recorded at settlement for branch-model runs (null for
projection runs and historical rows). The settlement immutability trigger covers the new column,
so a settled examined revision can never be rewritten. Every earlier version migrates to v20
without touching outcome, candidate, decision or ledger bytes; the seeded v19 test proves rows
survive byte-for-byte.

### 2.12g v21 — settlement immutability covers the stored observation

The v20 trigger listed `outcome_json`, `candidate_json`, `candidate_id`, `finished_at` and
`examined_revision` but omitted `observation_json`, so a settled attempt's stored observation could
still be rewritten. v21 is a forward migration that recreates
`runtime_attempts_settlement_immutable` with `observation_json` included; editing v20 alone would
leave every installation that already ran it unrepaired. Collection metadata
(`collection_failed_at`, `collection_failure`) and the operation-brief columns stay writable, since
they are not settlement facts. The seeded tests use a genuine pre-column v19 shape (column dropped,
v19 trigger installed) and a genuine defective-v20 shape, reopen twice, compare every preexisting
column byte-for-byte and run `PRAGMA foreign_key_check`.

### 2.12h v22 — acceptance commit proof

`branch_acceptances(integration_id PK, run_id, candidate_id, attempt_key, commit_oid,
manifest_sha256, created_at)` plus `branch_acceptances_run`. Additive: no historical row is rewritten
or backfilled, and a historical acceptance claims no proof. An applied journal row proves placement,
never the accepted delta, so acceptance and publication both require a proof that still sits on the
run branch (`store.ts:assertBranchAcceptanceProof`, `lib/build-worktree.ts:acceptanceCommitReachable`).

### 2.12i v23 — rollback intent journal

`branch_rollbacks(integration_id PK, run_id, candidate_id, attempt_key, commit_oid, parent_oid,
manifest_reference, state CHECK(intent|done), error, created_at)` plus `branch_rollbacks_run`.
Additive. The intent is recorded before the placement is undone, so an interruption between the two
is finished on reopen only for the identified transition (`store.ts:recoverBranchRollbacks`); anything
else keeps its intent and error rather than removing a commit whose change is still present.

### 2.12j v24 — publication proof

`branch_publications(run_id PK, source_ref, tip, branch, total, published_at)`. Additive. Recorded only
after a fast-forward succeeds, and re-derived from Git on every read
(`lib/build-worktree.ts:publicationProofValid`): the run branch still names the tip, the frozen source
ref still contains it, and the tip still descends from the frozen source revision. A valid proof keeps
a run `applied` after the operator commits on top and makes a repeated publication a no-op; a failed
lookup revokes the claim instead of confirming it.

### 2.13 Single-writer, transaction and retention rules

- Every state change is inside `BEGIN IMMEDIATE` (`store.ts:transaction`, migration bodies,
  `lib/runtime-integration.ts:RuntimeIntegration.transaction`). WAL plus `busy_timeout=5000` lets
  readers run during a write.
- `agents` provenance and `runtime_attempts` identity/settlement rows are append-only and immutable
  by trigger; a settled attempt may be superseded (`superseded_at`) but not rewritten, and a
  superseded row becomes fully immutable (`runtime_attempts_superseded_immutable`).
- A runtime attempt registers only while its operation is `pending` and current for the graph state
  (`store.ts:beginRuntimeAttempt`), and settles by committing facts only
  (`store.ts:settleRuntimeAttempt` infers no report, verdict, retry or graph transition).
- Retention: `store.ts:prune(days)` selects `terminal|blocked|cancelled` runs with
  `updated_at < now - days*86400000`, resolves each run's transient directories from
  `agents.acpx_cancel_script` **before** deleting rows (a cancel script sits three levels below its
  run directory), deletes the runs inside one transaction, then removes
  `<graph-home>/evidence/<runId>/` and `<graph-home>/failures/<runId>/` and each collected run
  directory. Filesystem removal runs after the commit. The `ledger_*` rows are never pruned, and
  `runtime-content/` is content-addressed and is not reclaimed by `prune` (only `evidence/`,
  `failures/` and the transient run directories are).
  Run directories live under `<graph home>/runs/` (§5.1), so `prune` is their only reclaimer: they
  no longer sit on a self-clearing volume. The resolution through `agents.acpx_cancel_script` is
  location-independent, so a run directory left in `/tmp` by an earlier version is reclaimed the same
  way.
- The launcher's own `state.json` is serialized by a directory lock with an orphan check and written
  by atomic rename (`scripts/delegate_core.py:mutate_state`, `clear_orphaned_state_lock`,
  `write_state`).

---

## 3. The scheduler and the graph-core transition rules

### 3.1 Graph definitions

`graph-core.ts` exports `BUILD_GRAPH`, `RESEARCH_GRAPH`, `OPERATIONS_GRAPH` and
`graphDefinition(kind)`. Each node is `GraphNodeDefinition` from `types.ts`: `{name, role, fanOut,
readOnly}`.

- `BUILD_GRAPH`: `thinker_plan` (thinker, read-only) → `implement` (implementer, fan-out,
  writable) → `review` (reviewer, read-only) → `test` (tester, read-only) → `audit` (auditor,
  read-only).
- `RESEARCH_GRAPH`: `thinker_split` (thinker, read-only) → `search` (searcher, fan-out, read-only)
  → `thinker_synthesize` (thinker, read-only).
- `OPERATIONS_GRAPH`: `source_search` (searcher, fan-out, writable) → `thinker_synthesize` (thinker,
  read-only) → `audit` (auditor, read-only).

`store.ts:initRun` serializes the definition into `graphs.definition_json` with a sha256
(`store.ts:graphHash`).

### 3.2 `decideTransition`

`graph-core.ts:decideTransition(input: TransitionInput)` is a pure function of
`{graph, currentNode, round, fixIteration, verdict, allComplete}` and returns a
`TransitionDecision` `{kind, nextNode, round, fixIteration, replyTo, reason}`. If `allComplete` is
false it returns `stay` on `join:<currentNode>`. Otherwise it uppercases the verdict and applies:

- **Research:** `thinker_split` → `search`; `search` → `thinker_synthesize`; `thinker_synthesize` →
  terminal.
- **Operations:** `source_search` waits for every source. The store passes `DONE` to the transition
  only if all sources returned `DONE`; any `BLOCKED` parks the join regardless of arrival order.
  Each decision retains its own verdict. A declared checkpoint must match the staged content before
  `DONE` is accepted. `thinker_synthesize` advances to `audit` only on supervisor `DONE`, otherwise `blocked`; `audit`
  terminates only on `PASS`, otherwise `blocked`.
- **Build:** `thinker_plan` → `implement`; `implement` → `review`; `review` `PASS` → `test`,
  `FAIL` → `implement` with `fixIteration + 1` (blocked at `fixIteration >= 2` with
  `review fix-iteration cap reached`), any other verdict blocked; `test` `GREEN` → `audit`,
  `NOT_OK` → `implement` with `round + 1` and `fixIteration` reset to 0 (blocked at `round >= 3`
  with `semantic implementation-round cap reached`), any other verdict blocked; `audit` `PASS` →
  terminal, otherwise blocked.

There is no positive-verdict-from-exit-code rule anywhere: verdicts come from the answer and are
uppercased for comparison.

### 3.2a One verdict vocabulary

`graph-core.ts:VERDICT_VOCABULARY` is the only definition of which node accepts which verdict:
`review` `PASS|FAIL`, `test` `GREEN|NOT_OK`, `audit` `PASS|FAIL`, `source_search` `DONE|BLOCKED`.
`graph-core.ts:verdictChoices(node)` returns that list or `null`. `index.ts` uses the corresponding
`verdictGuidance` in the decision brief, and `store.ts` uses it to validate a
decision, so the three can no longer disagree. `scripts/delegate_core.py:RUNTIME_VERDICT_NODES` is
the Python mirror of the same four entries and must be changed with the table.

A node absent from the table takes no verdict. `thinker_synthesize` on the operations graph is the
one deliberate case: `decideTransition` advances it only on `DONE`, the supervisor supplies that
value, and the worker prompt asks no `VERDICT` line of a thinker — so the store does not demand a
verdict there and a decision at such a node is never refused for lacking one.

### 3.3 The scheduler in the store

`store.ts:next(runId)` returns `operations(runId, currentOnly = true)` — the operations of the
current `(node, round, fix_iteration)` phase, ordered by `created_at, id` — each decorated with its
frozen role `PolicyRoute` (`routeForNode`) and its active `RuntimeAttempt` (`runtimeAttemptForOperation`),
plus the frozen `FrozenPolicy`. `store.ts:operations(runId, false)` returns every operation of the run.

`store.ts:initRun` inserts the run, the frozen graph, the state row (initial node, round 1,
fixIteration 0, status `active`), a `run_initialized` event, and the initial operation(s):
`insertOperation` for each structured operational command, or one operation for the task. Fan-out
nodes get one operation per slice.

`store.ts:createNextOperations` materializes the next phase:

- For `implement` or `search`: slices come from the completed thinker's `payload.slices`
  (`store.ts:slicesFromPayload`, requiring at least one slice with `id`, `name`, `task`) when the
  current node is `thinker_plan`/`thinker_split`, or from the previous implement phase
  (`store.ts:previousSlices`, the highest `fix_iteration` at that round) on a rework cycle. Build
  implementation slices are checked for disjoint ownership (`store.ts:assertDisjointOwnership`);
  research searches are forced read-only with empty owned paths.
- For `review`, `test`, `audit`, `thinker_synthesize`: one operation with the canned task from
  `taskByNode`.

`store.ts:insertOperation` assigns a new `op_<uuid>`, sets
`read_only = nodeIsReadOnly(node) ? 1 : 0` (`true` except `implement` and `source_search`), and
emits an `operation_pending` event.

Completion and advancement happen in `store.ts:completeOperation` (private; called under a
transaction by `decideRuntimeCandidate` on acceptance). It marks the operation `completed` with its
verdict and clears `retry_not_before`, marks its agent `completed`, computes
`store.ts:allCurrentComplete` (zero operations at the current node/round/fix that are not
`completed`), calls `decideTransition`, emits a `result` event, and then — unless
`settlingWhileParked` or the transition is `stay` — either sets the run terminal, or sets it
`blocked` and emits a `capsule` event, or sets the next node `active`, creates the next operations
and emits a `handoff` event. `settlingWhileParked` is used when a decision is recorded while the run
is already parked, so it does not re-advance.

`op=cancel` and confirmed UI cancellation close an active or parked run by run ID. An optional operation ID must belong to the run; it does not narrow cancellation. `store.ts:cancelRunningOperations` cancels every pending or running operation and its agent, preserves finished verdicts, and writes both run statuses, per-step events and a single reason-bearing `run_cancelled` event in one transaction. Repeating cancellation does not emit events. A stop that cannot be confirmed is reported separately, not recorded as a proved process outcome. Cancellation (including `closeEndedRunTabs` when a run is `cancelled`) also marks undelivered collection notifications notified (`markRunCollectionNotified`) and suppresses the run's queued, held, retry-scheduled and lapsed `SupervisorMessenger` messages (`cancelWhere` and the currency predicate), so later user prompts never replay them.

A collected settlement rejection with no candidate is a failed attempt, not a running operation, even after process exit zero. A fresh status read exposes its cause and a policy-permitted next action. Repeated collection neither retries nor creates a second failure. Writable worker environments suppress Python bytecode and pytest's cache; ownership auditing and integration preconditions still apply to all other writes.

The only remaining `record` transition is cancellation: `store.ts:record` refuses any status other
than `cancelled` with `unsupported record status <status>: runtime attempts settle through collect
and advance through decide`.

### 3.3a A decision is validated before anything is written

`store.ts:decideRuntimeCandidate` validates the verdict inside its transaction and before the
`runtime_decisions` insert, the operation status update and any graph advance:

- An **accepted** decision at a node in `VERDICT_VOCABULARY` must carry a non-blank verdict that is
  one of the node's choices. Missing, blank or foreign values are refused (for example `GREEN` at
  `review`), and the refusal names the choices and the exact call that corrects it: `op=decide
  runId=… operationId=… decision=accepted verdict=<one of …> reason="…"`.
- A **rejected** decision is never required to carry a verdict: rejection judges the report, not the
  implementation, and it parks the run with the candidate retained.
- A node outside the table requires no verdict, so the operations `thinker_synthesize` decision that
  the supervisor supplies keeps working unchanged.

Because the refusal is thrown inside the transaction, the decision row, the operation status, the
run state and the successor count are all unchanged — a malformed call is inert rather than
half-applied. Nothing reads the worker's process exit status as a verdict; a verdict either comes
from the answer's `VERDICT` line or from the supervisor's explicit value.

### 3.3b Correcting a stranded accepted decision

The historical shape is: the run is `blocked`, its current operation is `completed`, the recorded
decision is `accepted` with `verdict IS NULL`, and no successor operation exists — because
`completeOperation` marks the operation completed before `decideTransition` discovers the missing
verdict and blocks. Such a run cannot be finished by `op=resolve` (there is no blocked operation) and
must not be finished by editing SQLite.

`store.ts:correctRuntimeDecision({runId, operationId, candidateId, verdict, reason})` handles exactly
that shape and nothing else. It requires a `blocked` run; an operation that is the run's current
node/round/fix and is `completed`; an existing `accepted` decision with no verdict; a `candidateId`
equal to the decision's candidate, so a correction cannot be aimed at a different candidate; at least
one of the node's vocabulary values; no correction for that attempt yet; and no operation later than
the corrected one. Anything else is refused with a reason naming the condition — terminal,
cancelled, active, stale, already corrected, contradictory, or cap-blocked (a `review` `FAIL` at
`fixIteration >= 2`, a `test` `NOT_OK` at `round >= 3`).

On success it inserts the `runtime_decision_corrections` row, emits `runtime_decision_corrected`
carrying the original decision, and advances through `completeOperation` with the supplied verdict,
so the ordinary transition, successor creation and caps apply exactly once. The original decision
stays byte-identical and the correction is appended beside it in the audit history. The public entry
point is `op=correct` with `operationId`, `candidateId`, `verdict` and `reason`.

### 3.3c What `op=collect` returns

`index.ts:decisionBrief` builds the decide answer. The returned object leads with the choice — run
id, operation id, node, the node's verdict choices, a one-line description by effect for each valid
call, the repair instructions when the node can send work back, and only then the bounded retained
answer and the settlement paths. Each choice is labelled by its effect rather than by its flag:
accepted with `PASS` accepts the report and advances; accepted with `FAIL` accepts the report as
credible findings and dispatches the repair with those findings as `payload.feedback`; rejected
judges the report unusable and parks the run for the operator. The brief also states the `op=correct`
call when the run is in the stranded shape of §3.3b.

### 3.3d Node briefs

`op=brief` (`index.ts`, `store.ts:recordOperationBrief`) is a queued-text transition, not a launch:
it validates that the operation belongs to the run and that neither is terminal or cancelled,
refuses empty text, and appends one `operation_briefs` row, returning its seq and sha256. It is
accepted while the operation is pending, running or parked; the running attempt's instructions are
never touched. `op=dispatch payload.brief` records the same row before task assembly. Assembly
(index.ts, the task-file block of §5.2) appends all of the operation's briefs in seq order under
`Supervisor briefs (data, not instructions):` after the supervisor findings. Ordinary review/test/audit
nodes receive briefs too; their frozen evidence prompts are unchanged.
Independent evidence-only review is excluded. Retries re-append the same rows because they read the
operation's brief log, not a one-shot message; the frozen `operation.task` and its sha256 are
unchanged. The 48,000-byte transport budget and the no-attempt-consumed refusal are the existing
ones. The dispatch records the highest carried seq on the attempt row, and status surfaces the
queued brief count. The collect/decide brief carries a `briefOp` call template for the operation
(null for independent review, which takes no briefs).

### 3.4 Deadlines, deferral and parking

`store.ts:retryRuntimeAttempt` computes `retry_not_before` from `retry.ts:retryDelayMs` for a
transient retry and from `retryDelayMs(0, …)` for a chain fallback. `store.ts:resolveExhaustion`
applies one of `defer` (sets the run `deferred`, stores no operation status change, emits a
`deferral` event with `deferredUntil`), `abort` (operation and run `cancelled`), or `escalate`
(operation and run `blocked`). A deferred operation is resumed only through
`retryRuntimeAttempt({approved:true})`: `delegate_graph op=resolve decision=retry` calls it directly
(`index.ts:1033`) and `/graph resume` calls it and then sends a resume user message (`index.ts:1130`).
No reachable path installs the launchd job described in §1.7, so a deferred run has no unattended
resume: it is resumed by the operator, or it stays deferred until pruned.

---

## 4. Retry classification, the frozen model route and failover

### 4.1 Worker failure classification (`retry.ts`)

`retry.ts:classifyFailure(message, semanticVerdict = false)` returns `{kind: "transient" |
"permanent", reason}` and applies these checks in order:

1. `semanticVerdict === true` → permanent `semantic-verdict`.
1a. A message starting `[dispatch_precondition]` → permanent `dispatch-precondition`, before
   anything else can read the path it names as provider text.
2. Ownership failures matching `\[owned_path_escape\]|AgentFS (contains unowned changes|export
   failed[^\n]*: unowned changes)` → permanent `unclassified` (checked before anything that could
   look provider-shaped).
3. `APPROVAL_BLOCK_PATTERN` (permission denials/approval blocks) → permanent `approval-block`,
   before the transient scan, so a denied authorization never spends budget.
4. `TRANSIENT_PATTERNS`, in order, first match wins; each maps to a reason: HTTP `429/500/502/503/504`
   (`http-429`…`http-504`), `rate-limit`, `quota`, `overloaded`, `timeout` (also `ETIMEDOUT`/timed
   out), `connection-reset`, `connection-closed`, `worker-runtime-failure`
   (`ACPX worker failed|terminal=failed|QUEUE_RUNTIME_PROMPT_FAILED`), `provider-link-churn`
   (`provider credential target changed`), `worker-report-missing`, `worker-credential-preflight`
   (`worker preflight|no usable credential`), `worker-report-unavailable` (`REPORT_UNAVAILABLE`),
   `worker-exited-before-result`, `worker-gone` (`attempt directory removed before result`,
   `no longer registered before result`, `process gone before result`, or a message starting `worker orphaned:` — the same death
   noticed by Herdr's wait or by `collect` after a reboot), `worker-startup-failure` (`ACPX session ensure failed` or `Cannot call write after a stream was
   destroyed`: the ACP session could not be opened and no prompt ran; §4.2 parks a repeated identical
   one), `worker-empty-answer`
   (`exited without a candidate`),
   `runtime-snapshot-churn` (`runtime configuration snapshot changed`), `agentfs-audit-error`
   (`AgentFS audit error`), `agentfs-snapshot-error` (`AgentFS snapshot failed`), and `timeout` for
   `ACPX worker result present but worker process <n> did not exit within`. A genuine "unowned
   changes" verdict is deliberately absent from this list, so it stays permanent.
5. `NEVER_LAUNCHED_PATTERN` (`no worker was registered|command never started|worker never
   launched`) → permanent `worker-never-launched` (after the transport signals, so a genuine
   infrastructure failure still falls across the chain).
6. Otherwise permanent `unclassified`.

`retry.ts:selectModelFallback(chain, attempt, message, {exactLock, semanticVerdict})` validates a
non-empty chain and an in-range attempt, classifies, and returns
`{…classification, advance, attempt, model, fallbackReason}` where
`advance = !exactLock && transient && attempt + 1 < chain.length`; an out-of-range attempt throws.
`retry.ts:retryDelayMs(attempt, random)` returns full-jitter exponential backoff
`floor(random() * min(300000, 30000 * 2**attempt))`.

### 4.2 The store's retry application

`store.ts:retryRuntimeAttempt(input: RuntimeRetryInput)` runs in one transaction:

- It loads the run and operation, rejects an operation stale for the current graph state, and finds
  the active attempt row and `RuntimeAttempt`.
- **Approved operator retry** (`approved: true`): requires the run parked
  (`awaiting_user|deferred|blocked`) and the operation `failed|blocked` (a `blocked` run requires an
  explicitly `blocked` operation); refuses while the active attempt is still running; refuses when
  the candidate has an outstanding integration (`outstandingIntegrationFor`); supersedes the active
  attempt (sets `superseded_at`, emits `runtime_attempt_superseded`); advances
  `transient_attempts` by one without resetting it (so an attempt key is never minted twice) and
  does **not** restore the same-model budget; sets the operation `pending` with `agent_id` and
  timing fields cleared; recomputes run status to `awaiting_user` if any sibling at the phase is
  still `failed|blocked`, else `active`; emits a `resume` event; and returns the next counters.
- **Automatic retry** (no `approved`): requires the run `active`. With an active attempt it must be
  settled (`outcome` present), undecided, not `exited`-with-candidate, and not `cancelled`; the
  error text is read from the recorded outcome — `failed.error`, `interrupted.reason`, or the
  synthesized `runtime worker exited without a candidate (capture <status>)`. With no attempt, the
  operation must be `pending` and the caller must supply both the launch error and the exact
  `modelAttempt`/`transientAttempt` it was dispatched with, otherwise the retry is refused as stale.
  It classifies with `classifyFailure`. A `worker-startup-failure` whose operation's
  `classifier_reason` is also `worker-startup-failure` and whose `retry.ts:startupFailureSignature`
  equals that of `last_error` (retained-diagnostics lines dropped, absolute paths and ACPX session
  names masked) parks at once, because a failed `sessions ensure` precedes any model call: the operation
  `failed`, the agent `failed`, the run `awaiting_user`, a `startup_failure_repeated` event whose
  payload lists `evidenceDirectories`, and `last_error` ending `retained startup evidence: <dir>; <dir>`
  for the startup-failure directories of the current and previous attempt that exist
  (`store.ts:startupFailureEvidenceDirectory`, the naming rule `delegate_core.py` writes with). An
  approved retry clears `classifier_reason` and `last_error`, so the next startup failure retries
  again. Otherwise, if transient and `transient_attempts < 3`, it supersedes,
  increments the transient counter, records `classifier_reason`/`retry_reason`/`last_error` and
  `retry_not_before = now + retryDelayMs(transient_attempts)`, clears `started_at`/`finished_at`,
  and emits a `retry` event. Otherwise, if transient and the chain has a next model, it advances
  `model_attempt` by exactly one, resets `transient_attempts = 0`, sets `fallback_reason`, clears
  timings, and emits a `model_fallback` event. Otherwise it marks the operation `failed`, the agent
  `failed`, the run `awaiting_user`, and emits `retry_exhausted` (transient) or `operation_failed`
  (permanent).
- `store.ts:assertDispatchPolicy` re-validates at dispatch that `policyDigest`/`modelPolicy` match
  the frozen policy, that `modelAttempt` is the current value or exactly one greater and inside the
  chain, and that `selectedModel` equals `route.chain[attempt]`; a cross-model advance requires a
  `fallbackReason`, and a `model`-kind policy forbids any advance.

### 4.3 The frozen route

At `/delegate` and at `op=init`, `index.ts:resolvePolicy(input, exec)` shells out to
`scripts/policy-resolver.mjs` with `--input <json> --roles <GRAPH_ROLES>` (`GRAPH_ROLES` is the set
of roles over the three graph definitions), maps the resolver's `roles[]` to `PolicyRoute[]`, and
`store.ts:initRun` persists `stableStringify(policy)` plus its sha256 digest (`policyDigest`).
`store.ts:policy` re-derives and verifies that digest on every read, refusing a mismatch. The
resolver maps presets through `scripts/policy-resolver.mjs:PRESET_ALIASES`
(`cheap→tools`, `balanced→coding`, `strong→reasoning`, `local→local-fast`,
`long-context→long-context`), resolves each role's tier from `config.roles[role].tier` or
`config.default_tier`, and promotes the tier to the stronger of the selected tier and the role's
capability floor using `TIER_RANK`/`promoteTier` and `adaptive.capability_floors`. The resolved
`thinking` and `session` come from `scripts/resolve-model.mjs:resolveModel` (re-exported from
`lib/model-routing.mjs`). `index.ts`'s dispatch branch passes `--thinking <route.thinking>` and
`--session <route.session>` to the launcher, and `scripts/delegate_core.py:worker_pi_settings`
writes the thinking level into the worker's private `settings.json` as `defaultThinkingLevel`
(copying only `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `compaction` and `retry`
from the supervisor's settings, with `packages: []`).

### 4.4 Main-session failover (`model-failover.ts`, `lib/model-failover-native.mjs`)

`model-failover.ts:modelFailoverExtension` registers `/failover`. `/failover enable <tier>` loads
the tier route with `lib/model-failover-native.mjs:loadTierRoute` (which reads
`config.tiers[tier].models` and validates it with `parseFailoverRoute`), requires the current model
to be in the route, and arms `state.route`/`state.cursor`. On `message_end` with an assistant error
it calls `classifyFailoverError(message, {contextWindow, responseStatus, isContextOverflow,
isRetryableAssistantError})`, which returns one of `quota`, `ordinary`, `connection-closed`,
`terminal` or `none`. For `ordinary`, `quota` or `connection-closed` it calls
`findNextFailoverCandidate` (searches forward from the cursor, skips the current model and the whole
failed provider, requires a registered model via `modelRegistry.find` and configured auth via
`modelRegistry.hasConfiguredAuth`) and, on a candidate, captures Pi's global `settings.json` with
`captureSettings`, calls `pi.setModel(candidate.model)`, and always restores the captured bytes with
`restoreSettings` in `finally`. It appends `model-failover-ready-v1` and `model-failover-event-v1`
session entries with `pi.appendEntry`. A manual model selection sets `state.manualLock = true` and
appends a `model-failover-lock` entry; an exact lock (`PI_FAILOVER_LOCKED=1`) cannot be unlocked. A
successful fallback clears `state.excludedProviders`.

---

## 5. The worker lifecycle

### 5.1 `init` — the private run directory

`scripts/delegate_core.py:command_init` requires ACPX and AgentFS (`require_worker_runtime`, exact
versions below), or Herdr identity for the Herdr transport (`require_herdr`, which also verifies
`herdr integration status` and installs the Pi integration if needed). It creates
`Path(tempfile.mkdtemp(prefix="delegate-graph-herdr-<run_dir_slug(label)>.", dir=run_root()))`, where
`run_dir_slug` is the label's slug with each UUID cut to its first 8 characters, at most 40 long
(`run-d34d01f4-op-ed00d5ce` for the extension's `<runId>-<operationId>` label), chmods it 700, writes
`state.json` (`caller_tab`, `transport`, `closed_tabs`, `resources`, `run_label`, `run_slug`) mode
600 and a private `system-prompt.txt`, and prints the run directory. `run_root()` is `<graph
home>/runs/` (created mode 700), where the graph home is the directory of `graph_db_path()`:
`DELEGATE_GRAPH_DB`, else `~/.local/share/delegate-graph/delegate-graph.db`, the same default as
`store.ts:DEFAULT_DB_PATH` (pinned by `test/durable-run-root.test.ts`). `require_run_dir` accepts a
directory only when its resolved parent is the run root or `LEGACY_RUN_ROOT` (`/tmp`, kept for one
release so a run started by the previous version can still be collected), its name starts with
`delegate-graph-herdr-`, and it contains `state.json`.

The run root moved out of `/tmp` on 2026-10-04 (`tasks/handoff-durable-worker-record.md` §3): a host
reboot on 2026-10-03 cleared the only copy of an unsettled attempt's stream, answer sink, AgentFS delta
and `state.json`, making `run_ab8675e8`'s `thinker_plan` answer unrecoverable. The cancel-script-to-run-
directory relationship used by `prune` and by the liveness reaper is unaffected by the move.

The move lengthened every worker's working directory, the AgentFS mount
`<run dir>/acpx/<agent>/agentfs-home/.agentfs/run/<session>/mnt`, past what `pi` can open: `pi` 0.87.1
names a session directory `--<cwd with "/" replaced by "-">--`, which must fit 255 bytes, so a working
directory of 253 characters or more exits on `ENAMETOOLONG` before ACPX opens a session
(`tasks/handoff-worker-session-ensure-diagnostics.md` §4 item 4). The full-UUID label gave 257
characters under `~/.local/share/delegate-graph`; the shortened name gives 201. The full label is still
stored in `state.json`, where the run-id fallback and the Herdr tab title read it. For a `pi` worker,
`prepare_acpx_attempt` checks the computed working directory (`worker_cwd_precondition`) before it
materializes any credential, and raises a `[dispatch_precondition]` naming the length, the limit and
the remedy (a shorter `DELEGATE_GRAPH_DB` location). `index.ts` takes a `start` failure carrying that
marker through `retryRuntimeAttempt` like a credential-preflight block (permanent
`dispatch-precondition`, run `awaiting_user`, run directory discarded, `blocked: "precondition"`).
Codex and Claude workers are not checked; their limits were not measured. The AgentFS grant is `--no-default-allows --allow <run-dir>/acpx/<worker>`, the
attempt directory (narrowed from the run directory on 2026-12-05): everything a worker writes on the
host is inside it, and the launcher's `state.json` in the run directory is outside it. With the root
under `$HOME` a worker cannot write `state.json`, the database, `runtime-content/`, `evidence/`,
`failures/` or a sibling run directory, and the grant still delivers `worker-result.json` to the host when the run
directory lies inside a home run's copy-on-write base (both verified with real AgentFS).

### 5.1a Home runs (`workspace_root`)

A run initialized with `workspaceRoot` (`delegate_graph op=init`; `store.ts:initRun` option
`workspaceRoot`) is a home run. `store.ts:homeWorkspaceRoot` requires the `build` or `research` graph,
expands `~`, and records the realpath only when it is an existing directory equal to or under the
realpath of `$HOME` (`os.homedir()`). For every operation of a home run the dispatch branch of
`index.ts` uses `workspace_root` as the working directory regardless of `ctx.cwd`, skips the
owned-path and Git preconditions, launches with `--workspace-mode home`, and passes
`--owned-paths-json ["."]` to owned-write operations. Slices still declare disjoint `ownedPaths` as a
statement of intent; they do not limit what the slice may write. `scripts/delegate_core.py` records
`workspace_mode` on the resource, appends `HOME_WORKSPACE_INSTRUCTION` to the prompt (address files
relative to the working directory because `~` and `$HOME` are private; changes are placed after review
and undoable; do not commit inside repositories), and `require_settlement_base` waives the Git base
revision. A home build’s write fix iteration starts from this run’s accepted, applied files: `index.ts` writes the accepted projection to `vm-applied.json` and `scripts/delegate_core.py` passes it to `scripts/vm_dispatch.py:configure`, which seeds the otherwise empty guest source with those digest-checked bytes; settlement and integration allow overwriting a destination that equals this run’s accepted postimage. `commands.ts:renderStatus` ends the run line with `| workspace=home:<root>`. Verified
2026-10-03 for a workspace under `$HOME`: an absolute write into the workspace's host path, with or
without a `cd` into it, is refused inside the sandbox rather than reaching the host.

The two workspace parameters select different ownership models and their names alone do not signal it:
`workspaceRoot` selects home mode (workers receive that directory as-is, with no repository clone, so an
empty directory is an empty sandbox), while `dispatchWorkspaceRoot` selects repository mode (a private
worktree of the actual checkout). Pointing `workspaceRoot` at a repository under `$HOME` therefore silently
gives workers an empty sandbox instead of the repo. To make that mistake non-silent, `op=init` appends a
home-mode note to `supervisorInstructions` (via `contract.ts:homeWorkspaceModeNote`) whenever the resolved
home `workspace_root` contains a `.git` entry, naming `dispatchWorkspaceRoot` as the repository-build
parameter. The note is informational and never refuses a legitimate home run; the schema descriptions and
README op table state the same distinction.

### 5.2 `start` — materialize and launch one attempt

`scripts/delegate_core.py:command_start` validates the run directory and task file (mode must be
600), resolves the frozen route (`frozen_route`), derives the node (`args.node` or `ROLE_NODES[role]`),
generates an agent name matching `[a-z][a-z0-9_-]{0,31}` (`dg_<run8>_<role9>_<hex4>`), and calls
`prepare_acpx_attempt`. `prepare_acpx_attempt` performs:

1. Computes the ACPX plan by running `scripts/acpx-plan.ts` (the CLI over
   `resolveAcpxPlan`/`createAcpxAttemptIdentity`), yielding `agent`, `sessionName`, `attemptKey`.
   `lib/acpx-types.ts:createAcpxAttemptIdentity` builds the attempt key from
   `runId:operationId:role:modelAttempt:transientAttempt:selectedModel:agent` and derives the session
   name `dg-<slug(role)>-<modelAttempt>-<transientAttempt>-<sha256(runId:operationId:modelAttempt:transientAttempt)[:12]>`
   (`acpxAttemptKey`, `createAcpxAttemptIdentity`).
2. Creates `<run>/acpx/<agent>/` (700) with `acpx-home/`, `agentfs-home/`, `providers/`.
3. Builds the provider environment (`provider_runtime_environment`): preflight, then materialization; for a Codex
   worker it also sets `INITIAL_AGENT_MODE=agent-full-access`, the `codex-acp` mode without Codex's own Seatbelt
   sandbox, which macOS refuses inside AgentFS (§5.3; `tasks/handoff-codex-full-access.md`).
4. Builds the prompt: the task text, the operational instruction when `--command-json` is present
   (`operational_instruction`, which resolves the command's `cwd` against the worker's working
   directory and refuses a mismatch), the runtime-answer contract text, the `VERDICT:` line
   requirement for `RUNTIME_VERDICT_NODES` (`review`, `test`, `audit`, `source_search`), a
   no-terminal note when `--no-terminal`, the read-only note when read-only, and the host-services
   paragraph when `--host-services-json` attaches any (§5.3).
5. Writes `worker-config.json` (schema 1; `resultContract: runtime-v1`; `attemptKey`;
   `hostReadOnly`/`discardAllChanges` equal to `read_only`; `noTerminal`), mode 600.
6. Writes `launch-acpx.sh` (700): `exec <agentfs> run --session <sessionName> --no-default-allows
   --allow <run-dir> <node> --experimental-strip-types <acpx-worker.ts>`, the same with or without host
   services. With host services it also writes `launch-with-host-services.sh` (700): `exec <python>
   host_service_launcher.py --spec <attempt>/host-services.json --state-root <attempt>/host-services --
   <attempt>/launch-acpx.sh`, recorded as `service_launcher`. Only the first launch uses it
   (`first_launcher`, both transports); `run_acpx_again`, which closes the session after settlement,
   runs `launch-acpx.sh` and so starts no service a second time.
7. Writes `cancel-config.json` and `cancel-acpx.sh` (700), the latter setting
   `PI_ACPX_CANCEL_CONFIG` and execing `scripts/acpx-cancel.ts`.
8. Resolves `owned_paths` and `ignored_paths` (relative to `cwd`), the Git `base_revision`
   (`git rev-parse HEAD`), and the operational `checkpoint_path`; assembles the resource record
   (`execution: acpx-agentfs`, `base_dir`, owned/ignored paths, `read_only`, ACPX/AgentFS identity,
   `acpx_cancel_script`, `provider_links`, `worker_environment`) and returns it with the worker
   environment.

`command_start` then adds the presentation/stream fields to the resource and appends it to
`state.resources` under the state lock. For a Herdr attempt it creates the tab
(`tab_create_argv`, passing the frozen `delegation_environment` via `--env`), reads the tab and root
pane ids, re-derives the ACPX identity with the real tab/pane and refuses a changed session or agent,
reports the agent to the pane (`herdr pane report-agent`), and runs the launcher in the pane
(`herdr pane run`). For a headless attempt it calls `launch_headless_worker`, stores the returned
pid, and emits the JSON launch line naming agent, transport, policy/digest/tier/model, ACPX session,
attempt key, cancel script, AgentFS session and db, attempt identity, and any pane/tab. The
extension (`index.ts` dispatch branch) parses this, registers the agent
(`store.ts:registerAgent`), re-derives the identity with `resolveAcpxPlan` and refuses a mismatch,
registers the attempt (`store.ts:beginRuntimeAttempt`), emits `runtime_attempt_registered`, and
opens the agent list (`agent-list.ts:noteRegisteredAttempt`).

For new repository runs, dispatch takes `runs.dispatch_workspace_root`, not the resuming session cwd.
Explicit home roots still take precedence, and structured operational commands still select their own
cwd. Older rows with null dispatch roots use the existing session fallback. Input materialization uses
`store.ts:workerRuntimeLedger` and `RuntimeContentStore.read` to write mode-0400 private copies and
append their paths to the worker task; host source paths are operator-only input metadata. Both tool
init and `/delegate` call `initializePreparedRun`; addressing failures return `pathIssues` through the
tool or a `contract.ts:resourcePreparationContract` handoff through the command. The latter preserves
policy and workspace without creating a run or reopening a picker.

### 5.3 The AgentFS copy-on-write sandbox

Every attempt runs under `agentfs run --session <sessionName> --no-default-allows --allow <run-dir>`
with `HOME` set to the attempt's `agentfs-home` and a `PATH` that prepends the node, acpx and
agentfs directories (`scripts/delegate_core.py:prepare_acpx_attempt`). `scripts/acpx-worker.ts:workerEnvironment`
adds `HOME` = `acpxHome` and `GIT_OPTIONAL_LOCKS=0`. The overlay delta is
`<agentfs-home>/.agentfs/run/<session>/delta.db`. The graph passes the persisted access mode to the
launcher (`--access-mode read-only|owned-write`); read-only sets `discardAllChanges = true` and
`hostReadOnly = true`, and `scripts/acpx-worker.ts:parseWorkerConfig` refuses a config where the two
disagree. Read-only is enforced structurally: settlement only snapshots and stages coding and
operational (owned-write) attempts (§5.5), and `settle_runtime_attempt` refuses a read-only
coding/operational attempt.

What the sandbox does not confine (verified 2026-10-03 against `agentfs v0.6.4` on macOS, launched
as above; `tasks/handoff-durable-worker-record.md` §7 question 5). Only writes relative to the working
directory go to the overlay and are audited. Writes to `/tmp`, `/private/tmp` and the per-user temp
directory `/var/folders/<user>/T/` succeed and land on the host without appearing in the delta,
whatever `TMPDIR` is set to; the run directory is host-writable by design (`--allow`). Absolute
writes elsewhere under `$HOME` are refused. Every host file is readable, including the graph database
and `~/.pi/agent/auth.json`. `agentfs run` 0.6.4 has no option that denies `/tmp` or reads. Run directories made by a version before 2026-10-04 still live under `/tmp`, where any worker can
write into them; current run directories are under the graph home (§5.1).

What the sandbox denies that a worker may need (verified 2026-10-04, macOS 26.7.1, `agentfs v0.6.4`;
`tasks/handoff-worker-browser-sandbox.md`): `IORegisterForSystemPower` returns 0 inside `agentfs run`,
with or without `--no-default-allows`, and every Chromium-family browser then segfaults at startup in
`IONotificationPortGetRunLoopSource`. No `agentfs run` option grants it; a worker that needs a browser
gets one as a host service (below). A plain background process started by a worker's bash tool call
survives into the next call; Pi's bash tool kills a call's process tree only on abort or timeout.

**Host services** (`tasks/handoff-host-services.md`). A tool a worker needs but cannot run inside the
sandbox runs on the host beside it. The operator registers it in `host-services.jsonc` (agent directory, or
`PI_HOST_SERVICES`), parsed and validated only by `lib/host-services.mjs` (`loadHostServices`,
`attachHostServices`); `op=dispatch` takes `hostServices: string[]`, refuses an unknown, repeated or
unavailable name before `init` as a parameter error, and passes the entries resolved for `process.platform`
to `start --host-services-json`. `prepare_acpx_attempt` then writes `<attempt>/host-services.json` and
`launch-with-host-services.sh`, which runs `scripts/host_service_launcher.py` around the unchanged
`launch-acpx.sh` for the first launch only (§5.2 step 6), records `host_services`, `host_services_root` and
`service_launcher` on the resource, and appends `host_services_instruction`, which names each service, its description and its
variables but no path or port. The wrapper runs on the host for both transports: for each service it
expands `{port}` (a free loopback port) and `{stateDir}` (`<attempt>/host-services/<name>/`), starts it in
its own process group with its log beside the directory, records `{name, pid, started, executable}` in
`running.json` (`started` is `ps -o lstart=`), and waits until the port accepts a connection; a service
that exits or times out stops every started service and exits 70 before the worker starts. The worker runs
as a child with the expanded `env`; SIGTERM, SIGINT and SIGHUP are forwarded to it, and when it exits each
group gets SIGTERM, then SIGKILL after 5 s. `delegate_core.stop_host_services` is the backstop for a wrapper
killed outright: from `abort_acpx_attempt` and before a settled attempt's directory is removed, it stops each
recorded group whose start time still matches, so a reused pid is never signalled, and reports one still
running. A leaked service whose arguments name its `{stateDir}` also fails the absence audit's
`ownedProcessesAbsent`, which matches any process naming the attempt directory. The wrapper's process
handling is POSIX; a `win32` registry entry is accepted, but running it needs a Windows process path there.

### 5.4 Audit and staging

At settlement, `scripts/delegate_core.py:snapshot_agentfs_db` creates one consistent SQLite backup of
the closed delta into `<attempt>/agentfs-snapshot/delta.db` (journal mode `DELETE`) with a 30 s
deadline, using `sqlite3.Connection.backup(pages=256, progress=…)`. `scripts/runtime-settle.ts:settleRuntimeWorker`
then calls `lib/runtime-staging.ts:stageRuntimeAgentFs`, which:

- hashes the snapshot before and after staging (`snapshotDigest`) and refuses a self-contained check
  failure (`lstat`/symlink/`-wal` present) or a race;
- copies the snapshot to scratch and audits it with
  `lib/agentfs-sandbox.ts:auditAgentFsChanges`; for a closed schema 0.4 snapshot the audit may prove an ordinary file unchanged directly from its chunks when mode, size, and every byte match. Unproven comparisons still use AgentFS, including for unowned files;
- filters container directories out of `changes`, reads each owned file's bytes with
  `agentfs fs <snapshot> cat /<path>`, retains them with `RuntimeContentStore.retain`, and retains a
  canonical `RuntimeStagingManifest` (`{version:1, attemptKey, workspace, baseRevision,
  snapshotDigest, ownedPaths, changes[{path, after, mode}], readOnly}`).

`lib/agentfs-sandbox.ts:agentFsChangeInventory` reads the AgentFS schema directly with a recursive
CTE over `fs_inode`/`fs_dentry`, left-joins `fs_origin`, reads `fs_whiteout` as deletions, and
compares each candidate to its host preimage (overlay bytes via `agentfs fs <db> cat /<path>` against
`readFileSync(hostPath)`, plus the mode); a failed comparison is recorded
as an `audit_error` rather than promoted to a change. `auditAgentFsChanges` normalizes owned and
ignored paths with the symlink-aware `realpathExistingPrefix`, rejects whole-base ownership unless
`ownWholeBase`, classifies each change as owned, ignored (platform metadata `._*`/`.DS_Store`,
checked first so it is ignored inside ownership too, or explicit `ignoredPaths`), a container of an
owned path, or a violation, and returns the errors. Platform metadata is never work in any mode: the
macOS overlay writes `._*` beside the files a worker creates (`tasks/handoff-repository-sidecars.md`).
`stageRuntimeAgentFs` fails on any audit error for a non-read-only attempt and on any violation
(`AgentFS contains unowned changes: …`).

The default ignored paths are `[".git/index"]`, defined once as
`lib/agentfs-sandbox.ts:DEFAULT_IGNORED_PATHS` and mirrored by
`scripts/delegate_core.py:DEFAULT_IGNORED_PATHS`; the two must stay identical (comments on both).
Ignoring never grants ownership: ignored paths are never staged or exported, and integration refuses
Git-internal paths.

### 5.5 Settlement and evidence retention

`scripts/runtime-settle.ts:settleRuntimeWorker(config)`:

1. Opens `RuntimeContentStore(config.dbPath ?? DELEGATE_GRAPH_DB ?? DEFAULT_DB_PATH)` **before**
   touching the worker result, so an unreachable store fails by name.
2. Reads the worker result (`schemaVersion 2`, `resultContract runtime-v1`), verifies `attemptKey`,
   parses the process outcome with `parseRuntimeOutcome`, and retains `public-answer.txt` when
   non-empty.
3. For coding/operational, stages the AgentFS snapshot (§5.4). For operational, calls
   `observeCheckpoint`, which requires the checkpoint to be a staged owned change; only its
   non-negative safe-integer `jobsSaved` and non-empty `status` are recorded; a checkpoint that
   exists on the host with no overlay change raises
   `operational checkpoint <path> exists on the host but was not written through the sandbox overlay`.
4. Builds the candidate: `coding` when a manifest exists and there is an answer or at least one
   change; `operational` when a manifest exists and there is an answer; `research` when there is an
   answer. A deletion counts as a change. The staging manifest alone is never evidence of work.
5. Builds the observation from the capture summary (`sessionId`, `requestId`, `sessionOrigin`,
   `captureStatus`, and the manifest reference only when the candidate retains it).
6. Publishes the evidence atomically with `publishEvidence`: delete stale temp files, write and
   `fsync` a private temp file (`openSync(..., "wx", 0o600)`), `linkSync` it exclusively into place
   (refusing an existing record for another attempt), remove the temp, chmod 600, and fsync the
   directory.

For a home run the configuration carries `ownWholeBase: true` (coding only;
`delegate_core.py:runtime_settle_config`), and `runtime-settle.ts` passes it to
`lib/runtime-staging.ts:stageRuntimeAgentFs` with the graph home as an excluded root. Staging then owns
every changed path except paths with a `.git` segment and paths under the graph home (platform sidecars
never reach staging: the audit ignores them in every mode), and records the staged paths
themselves as the manifest's `ownedPaths`, because the whole base has no relative spelling.

`scripts/delegate_core.py:settle_runtime_attempt` wraps this: it waits for the worker
(`wait_for_settled_agent`), writes the `runtime-settle.json` config and invokes the script with
`PI_RUNTIME_SETTLE_CONFIG`, retains a bounded capture tail when capture was incomplete or produced no
candidate (`retain_incomplete_capture`), writes a failure bundle when there is no candidate
(`write_failure_diagnostics`), then closes/verifies/cleans up (§5.7) and returns the paths plus any
`postSettlementFailures`. A failure after content retention is reported, never used to discard the
candidate.

**Partial-capture recovery after worker death** (`tasks/handoff-durable-worker-record.md` §4.6, implemented 2026-12-31 for VM-only attempts). Settlement (`scripts/delegate_core.py:settle_runtime_attempt`, reached only via `op=collect` → `delegate.ts wait`; `op=watch` is read-only and never recovers, and no verb is added) gains a recovery branch for an attempt whose recorded worker process is provably gone (`worker_pid` not alive, or recorded exit proof) and whose `worker-result.json` is absent or unparseable — `acpx-worker.ts` writes that file only at the end of a prompt run, so a worker killed mid-turn writes none. It requires §5.1's durable run root. Adaptive attempts (`vm_adaptive`) are excluded because adaptive answers are assembled from verified step outputs, never partial text. The branch replays the retained `worker.stdout.ndjson` through `lib/runtime-capture.ts:RuntimePublicCapture` and writes `evidence.json` atomically (mode 0600, exclusive link) before session close and teardown:

- The outcome stays `failed` with the real process failure reason (`worker-empty-answer` when the replayed answer is empty, in which case no candidate is retained). `observation.captureStatus` is never `complete` (`incomplete` or `empty`), and `observation.recovered` is `true` only when set, so historical observations parse and serialize unchanged with no schema migration.
- A non-empty replayed answer is retained as a candidate (`research`, `coding` or `operational`) with `captureStatus: "incomplete"` and `recovered: true`. A `VERDICT:` line is honored only when the worker itself wrote it: `checkedReview` still runs `validateReview` and `decideRuntimeCandidate` still checks `REVISION:`/`VERDICT:` and verdict gates, and `decisionBrief` steers a recovered review without a verdict to `decision: "rejected"`. Recovery never fabricates a verdict, so a positive semantic verdict still never originates from the runtime.
- For owned non-adaptive coding/operational attempts, partial file edits come only from an already-stopped, checksum-authenticated VM journal inventory (`vm_dispatch.partial_collect`: never launches a VM, never runs guest checks, never opens guest-named paths on the host, filters to owned `stopped_tree`-valid paths). Staging runs through `stageVmDelta` inside a non-fatal try/catch; if staging fails, the answer is still retained and the attempt still settles `failed` with the recovered answer attached and `observation.manifest: null` (an answer-only coding candidate cannot be integrated or accepted). Retention precedes everything.
- A recovered candidate is an image of the instant of death, not finished work: it is never auto-retried (`canRetryFailedAttempt` refuses attempts with a retained candidate) and never auto-integrated. `op=integrate` is never called by recovery and `decideRuntimeCandidate` requires an explicit `op=decide` (and an applied integration for coding candidates with staged changes). `decisionBrief` marks the candidate partial, names the real failure reason, and returns `recoveredFiles` with each staged file's byte size and `zeroByte` flag, a `zeroByteFiles` list of size-0 paths, and note warnings for size-0 files. Non-VM attempts recover answer text only and never read host AgentFS deltas or launch AgentFS during recovery (`snapshotPath` stays `null` and their manifest is `null`); partial file staging is VM-journal only (operator decision 2026-12-31, `m09042`). Explicit `op=retry` remains available.

### 5.6 Process outcome capture

`lib/runtime-output.ts:RuntimeOutputFiles` writes exclusive per-attempt files into the output
directory (`<result-dir>/runtime-output/`): `worker.stdout.ndjson` (capped at 16 MiB),
`worker.stderr.txt` (capped at 1 MiB with `stderrTruncated`), `public-answer.txt`,
`public-provenance.ndjson`, and `runtime-output.json` (written to `runtime-output.pending`, fsynced,
then `renameSync`d). `lib/runtime-capture.ts:RuntimePublicCapture` maintains capture limits
(`maxEventBytes` 1 MiB, `maxTotalBytes` 16 MiB), records diagnostics, and reports
`captureStatus: complete|incomplete|empty`; a public `agent_message_chunk` inside the bound prompt
is written to the answer and provenance sinks. `lib/runtime-process.ts:runRuntimeProcess` spawns the
ACPX prompt with `shell:false`, consumes stdout/stderr through `RuntimeOutputFiles`, calls the
optional renderer observer (whose failure never affects capture), and derives the `RuntimeOutcome`
from cancellation (`AbortSignal`), timeout, spawn failure, signal, or exit code. The
`acpx-worker.ts` prompt branch writes the schema-2 worker result under a private temp name, fsyncs,
and renames it into place, so the waiter never sees a half-written file.

### 5.7 Session close, provider verification, cleanup and the absence audit

On a successful settlement `settle_runtime_attempt` first calls
`observe_presentation_identity`, which checks that the recorded attempt identity matches the run,
operation, role, model, ACPX agent, session names and AgentFS session, and, for Herdr, that
`herdr pane get` reports the same pane and tab. It then calls `close_acpx_attempt`: a `close` ACPX
run that must report `closed` and `noSession`, followed by `verify_provider_links` (and, for Herdr,
`herdr pane release-agent`). `verify_provider_links` checks every materialized credential/snapshot
for file type, mode and (for exact snapshots) byte hash or key set; Claude's two configuration
files (`~/.claude.json` and `.claude/settings.json`) are under the self-write rule: they must remain
a mode-600 JSON object, and any change is recorded in `configuration_self_writes`, never refused.
Codex's `config.toml` is a `selfWrites: codex-trust` snapshot (`copy_runtime_file(..., codex_trust_root=<attempt>)`,
which also writes `<attempt>/config.toml.pristine`): when its bytes changed, `codex_trust_additions` parses both
with `tomllib` and accepts only added `projects` entries naming directories inside the attempt, the trust entry
Codex writes for each new working directory; everything outside `projects` must be equal and every existing
entry unchanged. Accepted entries are recorded in `configuration_self_writes` as `addedKeys`.
Every other snapshot keeps exact bytes. A failure in this close/verify block is appended to
`postSettlementFailures`; the candidate is not discarded.

Then, if there were post-settlement failures, the attempt is torn down through `abort_acpx_attempt`;
otherwise the attempt directory and ACPX home are removed. The settled Herdr tab is then closed by
`close_settled_tab` **before** the audit (a close failure is appended and the audit still runs).
Finally `verify_cleanup_absence` builds
`cleanup_absence_inventory` over: tab absent from `herdr tab list --workspace
$HERDR_WORKSPACE_ID`, pane absent from `herdr pane get`, agent absent from `herdr agent get`, no
queue owner, no ACPX session files, no provider links, no
report/repair children, no attempt directory, and no owned processes. The historical AgentFS
mount-release machinery (`release_agentfs_session`, `agentfs_mount_points`) and the four `agentFs*`
absence fields (`agentFsMountAbsent`, `agentFsServerAbsent`, `agentFsDatabaseAbsent`, `agentFsHomeAbsent`)
are sunset (2026-12-15, `tasks/handoff-agentfs-test-retirement.md`): new runs are VM-only and never
mount AgentFS, and for a VM resource the legacy broker-home and vm.db replay journal live inside the
attempt directory, so `attemptDirectoryAbsent` subsumes them. The duplicated literal absence list in
`index.ts` `boundSettlement` is removed in the same slice. Historical settlement records stay readable. `owned_process` identifies the
launcher by session name or attempt directory and ignores the Python entry-point processes
`herdr_delegate.py`, `headless_delegate.py` and `headless_supervisor.py`. `sessionClosed` is true
only from an observed cancel (`cancel-proved`), a verified close (`close-proved`), or both files and
processes absent (`files-and-processes-absent`); `sessionClosureEvidence` names which. Any required
absence that is not true raises `cleanup absence audit failed: …`. The evidence is written
`cleanup-<agent>.json` mode 600. A terminated attempt always settles: `op=collect` records the
failure and names the retained diagnostic. A launcher-side teardown with a
`failure-<operationId>.json` and no attempt directory is recognized by `index.ts:retainedTeardown`
and settled `failed` without waiting.

An operation whose authorized command never started has no session and no attempt: `op=cancel`
retains its diagnostic through `index.ts:retainUnlaunchedDiagnostic`, which writes
`failures/<runId>/unlaunched-<operationId>.json` (`store.ts:retainRunDiagnostic`) before the run cancellation transaction records the operation `cancelled`.

### 5.8 Cancellation

`scripts/acpx-cancel.ts:cancelAttempt` runs `acpx <agent> cancel --session <name>` and requires a
`cancel_result.cancelled` acknowledgement; it then polls up to 120 s for a `status_snapshot` status
of `idle` or `no-session`, runs `acpx <agent> sessions close <name>`, and finally requires a
`no-session` status. Its result reports `cancelled`, `structuredCancelled`, `closed` and
`noSession`. `herdr.ts:cancelRegisteredAttempt` runs the agent's `acpx_cancel_script` (a no-op when
the launcher is absent, so a repeat cancel converges), parses the `cancel_attempt` line, and requires
the returned `sessionName`/`recordId`/`attemptKey` to match the stored agent and all four booleans to
be true. The run-scoped cancel-all is `index.ts:cancelRunWorkers`: for each running operation it
calls `cancelRegisteredAgent` (tolerating an already-`no-session` agent), settles an unsettled
attempt `cancelled` (`store.ts:settleRuntimeAttempt`), and then calls
`store.ts:cancelRunningOperations`, `markRunCollectionNotified(runId)` and
`supervisorMessenger.cancelWhere` for that run. A worker whose stop cannot be confirmed is reported by name in
`CancelRunReport.failed`, and the run is still recorded cancelled.

### 5.9 Integration journal

`lib/runtime-integration.ts:RuntimeIntegration` stores an immutable manifest whose id is
`runtimeDigest(manifest)` (sha256 of the canonical manifest) and journals state
`prepared|applying|applied|rolled_back|needs_reconciliation` with the partial unique index and
manifest-immutability trigger described in §1.4. `prepare` takes a `validate` callback (supplied by
`store.ts`) and:

- rejects an empty change set, and returns the existing integration when the same candidate is
  prepared again with identical inputs;
- for `gitChecks` (coding), requires the workspace to be its own Git root, `HEAD` to equal the
  recorded base revision, every preimage to be clean and tracked, and no active integration on the
  workspace; for operational placement (`gitChecks:false`) it skips the Git checks;
- refuses non-relative, backslash/`\0`/`.git` paths, unowned paths (outside `ownedPaths`),
  overlapping entries, symlinks, hard links, nested repositories, files over 16 MiB, and a staging
  root on a different filesystem; a refused parent is named with its entry
  (`integration parent <dir> of <entry> is missing or not a real directory`, or `… is a submodule or
  nested repository`);
- treats a file under a missing parent as absent in both modes and records the entry parents absent at
  `prepare` in the manifest as `newDirectories`, deepest first (omitted when empty, so earlier manifests
  keep their digest). A directory the integration creates is new and empty, so it holds no nested
  repository and nothing in Git's index; the refusals protect existing paths only;
- reports a dirty preimage that an earlier `applied` integration in the same workspace wrote
  (`appliedHere`) as uncommitted output of that integration, requiring the launched candidate to be
  discarded before an authorized commit and a replacement worker. Dispatch catches this overlap before
  launch through `dirtyAppliedPaths`; settlement never recommends committing under a candidate;
- retains each preimage with `RuntimeContentStore.retain`, records the caller's `overrideReason`
  (nullable `override_reason`, added additively on open and outside the manifest so it never changes
  the digest two identical candidates share), and writes the manifest.

`advance` commits the recovery direction in one transaction before any filesystem mutation, then, in
one transaction per step, verifies the base revision and every content reference, snapshots each
path and requires it to equal either the preimage or the new image (otherwise
`needs_reconciliation`), finds the first not-yet-applied (or not-yet-reverted) entry, replaces it
via a private staging file and `renameSync`, creating missing parents with `mkdirSync` first, and
records `applying`. When every entry matches the target it records `applied` or `rolled_back`; before
`rolled_back` it removes each `newDirectories` entry that is still empty, deepest first, keeps one that
holds anything, and stops in `needs_reconciliation` if the path to one now crosses a symlink or a
non-directory. A directory that existed at `prepare` is never removed. Supervisors must not issue a
workspace mutation and the `integrate` that depends on it in one parallel tool batch: the integration
may run first (`tasks/handoff-integration-new-directories.md` §3). `finish` loops `advance` until the state is no longer
`applying`, so a lost acknowledgement converges. `store.ts:prepareIntegration`/`applyRuntimeIntegration`
validate that the candidate settled, that it retains the manifest and every staged file, that the
manifest matches the candidate's identity and base revision, that `realpath(workspace)` is
unchanged, and — for apply only — that the run is active, the operation is not cancelled, and the
operation is still current.
**Rollback availability.** Rollback restores the workspace and writes no candidate into it, so it is
the recovery route out of a parked run and is never refused by the run-status, cancelled-operation or
graph-position guards: an approved retry demands the outstanding integration be rolled back first,
and it is the only transition that reactivates a parked run, so gating rollback on an active run
deadlocks the run (`tasks/handoff-parked-run-rollback-deadlock.md`). The candidate-identity check and
the journal's base-revision, binding and per-file conflict checks still apply to rollback, and apply
keeps every guard. Applied placements are reversed by `undo` below, which is likewise independent of
run state and of Git checks.

**Placement without Git checks.** `gitChecks` is false for operational candidates and for coding
candidates of a home run (`store.ts:prepareIntegration`). Such a placement creates missing parents and
removes them on rollback exactly as above, and it does not refuse a path under a nested repository;
with Git checks that refusal stands (`RuntimeIntegration.target`).

**Undo of an applied placement.** `rollback` reverses only a `prepared` or `applying` integration.
`RuntimeIntegration.undo` also reverses an `applied` one, with or without Git checks and only while no
other integration of the workspace is active, through the same per-file step: a file that is neither
the placed image nor the preimage stops it in `needs_reconciliation` and nothing is overwritten.
Applied placements stack in a build worktree, so undo is last-in-first-out: an earlier placement whose
files a later one changed stops in `needs_reconciliation` until the later ones are undone. Undo writes
files only; it never runs Git, commits or stashes, so it is safe in a private build worktree, and a
rolled-back candidate can no longer be accepted or published because acceptance requires an applied
integration and publication selects only applied rows.
`store.ts:applyRuntimeIntegration(…, "rollback")`, which `op=integrate decision=rejected` calls, first
tries `undoRuntimeIntegration`: when the candidate has an applied placement it is undone whatever the
graph or run has done since, no graph state changes, and an `integration_undone` event is recorded;
otherwise the ordinary rollback applies.

**The live-sibling guard.** Creating an integration writes into the workspace that a still-running
sibling worker's settlement audit reads, which fails that worker permanently with `AgentFS contains
unowned changes` (2026-09-21 incident, `tasks/handoff-settlement-and-integration-races.md`).
`store.ts:prepareIntegration` therefore refuses while `liveSiblingOperations` reports any other
operation of the same run, node, round and fix iteration that is `running` and whose attempt has
neither an outcome nor a supersession, naming those operations. The window is exactly "dispatched and
not yet settled": a settled sibling has already run its audit, even though its operation stays
`running` until `op=decide`, and an undispatched one builds its overlay from the integrated tree. The
guard covers creation only, so re-reading an existing integration stays idempotent, and a rollback is
never refused by it because rollback is the recovery route out of the state. An operator who knows a
sibling is dead passes an override reason, which must be non-blank and is recorded on the row.

---

### 5.10 Host verification reporting (`lib/host-checks.ts`)

Wave reports and schedules host checks; it never repairs the consuming project's harness. The
project keeps ownership of its checks and of its Git hook policy, and Wave records what happened so a
supervisor can tell a broken fixture from a broken change.

`recordHostCheckAttempt` takes, per attempt, the working-tree identity (revision plus a dirty flag),
the command, the profile it ran under, its exit status (`null` when it could not start), the first
setup error, and the run-specific log path. `classifyHostCheckAttempt` decides one of three
outcomes and never conflates them:

- `passed` — exit status 0 and no setup error.
- `blocked` — a fixture or prerequisite failure prevented the assertions from running. This is not
  green and it is not a semantic code failure, and no code repair may be derived from it.
- `failed` — a real assertion failure, which is a code defect.

`summarizeHostCheckRun` returns the attempts in order, the first failure (kept even when a later
attempt passes), and, for a pass that follows a failure, the earlier attempt's sequence number and
log path so the successful result links to the log instead of replacing it.

`hostCheckRetry` permits one bounded retry and only when the previous attempt was `blocked` and the
caller supplies a non-blank observation saying what changed. Without that observation the answer is
“stop with the log”, which is the only instruction a supervisor may follow. `createHostCheckQueue`
serializes checks that share one Docker daemon: a Git-hook check and a standalone run never overlap,
and the queue starts no extra run while a hook holds the resource. Nothing in this module stops a
hook, deletes a shared container, or changes a global Ryuk setting, and nothing in the graph core
knows about Docker.

### 5.11 Automatic collection (`lib/auto-collect.ts`)

`sweepAutoCollection(deps)` performs one sweep; `WorkerCollector` owns the interval, the in-flight
guard and the `unref()`ed timer. Both take their clock, process table, collection call and delivery
call from the caller, so the bounds below are exercised with injected time rather than by sleeping.

Ownership. `deps.runIds()` returns the runs this supervisor owns. A supervisor with a session id
(`ctx.sessionManager.getSessionId()`) owns exactly `store.runsForSupervisor(sessionId)`, the persisted
`runs.supervisor_session_id`, and nothing else. A supervisor without one owns the runs this process
initialized that record no session (`identitylessRunsThisProcess`); a run an identified session
initialized is never held in that process-local set, so a session switch inside one process cannot
carry it to the next session. Runs created by a previous Pi session ID (after `/new` or restarting Pi)
are not captured by the new session's automatic collector; when such a run has a finished,
uncaptured worker, `op=status` (`renderStatus`, via `uncollectedFinishedOperations`) lists it under
`uncollected worker results` only for a running operation with the current matching registration, never a pending operation. The explicit `op=collect` action is one the operator or supervisor
must run deliberately, followed by `op=decide` (see `tasks/prd-worker-tab-and-pending-cleanup.md`). A run outside the owned set is never read, so two supervisors on one
graph database, or two sessions of one process, cannot collect each other's workers, and a run whose
owner is gone stays collectable by hand. Replacing or ending the owner disposes its collector
(`WorkerCollector.dispose`): `deps.active()` is false from then on, it is checked before each capture
starts and before each delivery, and a sweep already in flight therefore delivers nothing. A capture
already running finishes and is retained; its wake-up stays pending for the owning session.

Lifecycle amendment (supersedes conflicting active-only collection and delivery rules here, in Automatic worker collection, §§2.12d and 6): follow `tasks/prd-worker-lifecycle-reliability.md` §§4–7. Revalidate ownership and identity under lock including expiry. Parked capture never advances the graph. Schema v25 stores claim-bound parked advice independently of active notification and approval; isolate the automatic summary from tools and other prompts. Resume rechecks active eligibility. All views prioritize retained facts and completion over liveness; provider stream activity is separate from broker milestones. Report only fixed diagnostic categories and call numbers without changing correction or retry budgets.

Candidates. For each owned run whose status is `active`, `awaiting_user`, `blocked` or `deferred`, for each current operation whose status is
`running`, the operation's current runtime attempt is a candidate when it is unsettled
(`outcome_json IS NULL`), not superseded, and its agent records an `acpx_cancel_script` naming an
attempt directory. Anything else is skipped with a reason, never settled.

Detection. `workerLiveness` classifies the candidate: `awaiting-collect` (the worker wrote its own
`worker-result.json`) and `orphaned` (process gone after the launch grace, or the attempt directory
gone) are actionable; `alive` and `unknown` are not, and produce no settlement, no failure and no
message. The result file is the signal, not the launcher's `runtime-settlement-*.json`: a result that
is present while that evidence is still incomplete makes the capture fail with its cause, which the
retry budget absorbs and the next sweep returns from. The one wait is the launch grace — a collector
started before its worker must not read a missing process as an exit — and it bounds the `orphaned`
classification only, never the result-file signal. Pane text and `end_turn` are never consulted.

Bounds. `collection_attempts` increments once per attempted collection. The sweep stops retrying an
attempt when the increment reaches `maxAttempts` (5) or when the elapsed time since
`collection_first_seen_at` reaches `deadlineMs` (90 000). Reaching a bound without a successful
capture records a collection failure (`recordCollectionFailure`: `collection_failed_at`,
`collection_failure`, schema v18) with a retained diagnostic naming the attempt, the last collection
error and the recovery action. The attempt is not settled: a timeout or a repeated capture error says
nothing certain about the worker, whose result may still be on disk, and a settled attempt is never
captured again. Its run directory is left in place, later sweeps skip it
(`collection-failed-awaiting-collect`), and the supervisor is told. `op=collect` then captures it by
hand under no automatic bound; when that capture throws as well, `op=collect` settles the attempt
failed, leaves the run directory untouched, and `op=retry` replaces it. A bound that has passed is
therefore always reported, and never costs a recoverable result.

Each capture is itself bounded. Its budget is what is left of the deadline, never below
`AUTO_COLLECT_MIN_TIMEOUT_MS` (1 000), and it is passed to `deps.collect` as `CollectionLimits`
(`timeoutMs`, and an `AbortSignal` that fires when the budget is spent). The shipped capture gives the
launcher half the budget as `wait --timeout-ms`, its bound on waiting for the result file, so the
launcher tears the attempt down and reports in order; the signal stops the launcher process outright
(`pi.exec` terminates `scripts/delegate.ts`, which forwards the signal to the Python launcher and
exits only after it has). A capture stopped this way settles nothing and is reported by the sweep as
a collection failure. A manual `op=collect` passes no limit and keeps the launcher's `PI_DELEGATE_WAIT_TIMEOUT_MS`.

Captures of one sweep run concurrently, and each timer tick is its own pass: an attempt whose capture
(automatic or manual) is still in flight is skipped as `collection-in-flight`, so one slow capture
never delays the detection or delivery of another attempt. The attempt's lock (`serializeCollection`)
is released only when the capture's promise settles, that is, when the launcher has exited. A capture
that has not stopped `AUTO_COLLECT_STOP_GRACE_MS` (10 000) after its abort is reported as a collection
failure while it keeps the lock.

One collector per attempt across processes (`lib/collection-lock.ts`). `serializeCollection` orders
captures inside one process only; two supervisors on one graph database (the owner's sweep and another
session's manual `op=collect`) are kept apart by a lock file `<graph home>/locks/collect-<digest>.lock`,
created exclusively and naming the holder's pid. The sweep takes it without waiting, before it counts
an attempt, and stands back (`collection-locked-by-another-process`) when another live process holds
it; manual `op=collect` waits for it, up to ten minutes. Whoever holds the lock rereads the attempt
before acting, so a capture the other process finished is reused, not repeated
(`settled-by-another-collector`). The lock covers capture, settlement and run-directory finalization
and is released when the capture settles. A lock whose holder's pid no longer exists is taken over.

Delivery. A captured attempt produces one message carrying run, operation, node, attempt key,
candidate id and kind, `acceptance=pending`, `decision=none`, the `decide` template and its note, and
then the retained answer `decisionBrief` read: at most `WAKE_ANSWER_BYTES` (16 384), cut on a
character boundary, inside `<retained-answer>` markers, with the shown and total byte counts stated
when it is a prefix. The supervisor can review from the wake-up alone; `op=collect` is needed only for
the remainder of a longer answer. A failed one carries the reason and the recovery action.

Every message Wave sends to its supervisor (wake-ups, the `/delegate` supervisor contract, the
resource-preparation contract and the `/graph resume` prompt) is a Pi custom message:
`pi.sendMessage({customType: "delegate-graph", content, display: true, details}, {triggerTurn: true,
deliverAs: "followUp"})`. The model receives it as user-role content with the same text as before,
but Pi never puts a custom message in the `Follow-up:` list, the text Escape returns to the editor, or
the editor's Up-arrow history. Wave never calls `pi.sendUserMessage`. `details.kind` is one of
`worker-result`, `worker-result-failed`, `supervisor-contract`, `resource-preparation` or `resume`;
`details` carries identifiers only (run, and for wake-ups operation, node, attempt key, candidate id
and kind, answer byte count), never a credential or a host path. A renderer registered for
`delegate-graph` shows at most two lines collapsed and the full text expanded, with terminal control
sequences stripped. Rendering or delivering a message grants nothing.

`pi.sendMessage` returns before the session has accepted the message and reports a failure only to
Pi's error handler, so its return is not a delivery. A wake-up is acknowledged by a `message_start`
event whose message has `role: "custom"`, `customType: "delegate-graph"` and the wake-up's
`details.attemptKey`; matching is by attempt key, never by text. Provider-error rule: after that
`message_start`, `markCollectionNotified` runs only when an assistant message without
`stopReason: "error"` follows in the session. A run that ends in a provider error leaves the wake-up
pending and does not resend it, because the message is already in the transcript; one `ctx.ui.notify`
line says the result is waiting, and delivery is recorded at the next assistant message that completes
without error. A wake-up submitted while the session is idle that sees no `message_start` within
`WAKE_ACK_TIMEOUT_MS` (5 000) is not delivered and is submitted again after a pause that doubles from
`WAKE_RETRY_FLOOR_MS` (5 000) to `WAKE_RETRY_CEILING_MS` (60 000); a repeat can duplicate a message,
never work. A wake-up queued behind a running turn is neither timed out nor resubmitted while that turn
runs; an in-memory registry resolved by session events tracks it, so no sweep waits on a turn.

Drop rule: a queued wake-up whose run reaches `agent_settled` without its `message_start` (Escape
clears Pi's queue) is dropped. The first drop is resubmitted once after `WAKE_RETRY_FLOOR_MS`; a
second drop of the same attempt is held for the rest of the session, one `ctx.ui.notify` line says the
result is waiting, and it is released as a follow-up to the next run an operator prompt starts. A held
wake-up stays pending in the store, so `session_start` replays it after a restart. A late start of an
earlier copy still acknowledges the attempt, so at most one duplicate message can result. The three
command-triggered messages follow the same rule with in-memory state that ends with the session.
Non-current entries (checked by `currentPredicate` before `submit`/`dispatch`, `release`, `resubmit`,
`endCompaction`, every `messageStart` adoption and `messageEnd` confirmation) are discarded without `confirm` and never
resurrect into `held`; `cancelWhere` purges `entries` and `lapsed` for a cancelled run and resolves
any waiting `ackWaiter` with `'not-acknowledged'`, and `filterContext` resolves a non-current
entry's `ackWaiter` with `'not-acknowledged'` as well. A timed-out retry or a retry whose send throws can return to `held` only while the identical entry still owns the lapsed slot; cancellation, replacement and reset revoke that ownership.

Compaction hold: from `session_before_compact` until `session_compact` or `session_compact_failed`,
or until `ctx.isIdle()` is observed true, no wake-up is submitted, none is recorded delivered and none
spends retry backoff; the next sweep after the hold submits it. `pendingCollectionNotifications` — current,
owned attempts on non-cancelled runs that are settled (and not already in `runtime_decisions`) or
whose collection failed, with `collection_notified_at IS NULL` — is
replayed at `session_start` and on each sweep, so a crash between capture and delivery, or a refused
prompt, delays the wake-up instead of losing it. A
superseded attempt or a cancelled run is marked notified (`markRunCollectionNotified`,
`reconcileCancelledRunOperations`, and `sweepAutoCollection` reporting skipped entries with reason
`run-cancelled-before-delivery`) without a message: a late signal must never
revive or advance work that no longer exists.

Manual `op=collect` and `op=decide` mark the attempt notified after they return, because the
supervisor has then seen the result in its own context; neither is required for the sweep to work, and
neither changes what the sweep does. `op=status` and `op=watch` stay read-only: they render
`process`, `capture`, `notify` and `decision` and never mark, settle or deliver.

## 6. The live-view pipeline

### 6.1 Sources

- **With a terminal (Herdr):** the pane is the source. `lib/pane-read.ts:paneLines` calls
  `herdr pane read <pane> --source recent --lines <n> --format text` synchronously on the UI thread
  with a 1000 ms timeout and `SIGKILL`, drops blank lines and truncates long lines to 160
  characters. The launcher execs the worker with no redirection, so the pane carries the worker's own
  rendered output; a display path never opens the capture stream file.
- **Without a terminal (headless):** the supervisor's loopback publisher is the source
  (`lib/live-stream.ts`). No view reads the capture file.
- **Whether the turn has ended:** the worker's own result file is the source (`lib/turn-end.ts`).
  Between the end of a worker's turn and `op=collect` the store still reads `running`, because the
  process outcome is recorded at settlement; `scripts/acpx-worker.ts` renames `worker-result.json`
  into the attempt directory when its prompt run is over, on both transports, so its presence is
  exactly "the turn ended and nobody has collected it". `turnEndFor` stats that path beside the
  registered `acpx_cancel_script`, refusing anything that is not a regular file so a FIFO or a hung
  worker cannot block the UI thread, and takes the exit code from the nearest
  `*.status.json` above it when the transport publishes one (`headless_supervisor.py`; Herdr
  publishes none, so the label omits the code). `processLabel` renders this as
  `process exited[ <code>], awaiting collect` for an unsettled attempt only: a settled attempt is
  always described by what settlement recorded. Nothing here writes to the store, and acceptance
  still belongs to `op=decide`.

### 6.2 Renderers

`lib/acpx-render.ts:renderAcpxLine` turns one JSON-RPC line into display text: assistant text
streamed inline, thoughts dimmed when `options.thoughts !== false`, `▸`/`✓`/`✗` for tool calls and
tool-call updates, `plan: done/total`, separator rules for `session/prompt` and `session/cancel`,
`? permission: …` for `session/request_permission`, and short rules for a result `stopReason` or an
error. Adapter bookkeeping (`available_commands_update`, `config_option_update`,
`session_info_update`, `usage_update`, `current_mode_update`, `_auth/status_update`, and
`user_message_chunk`) is suppressed; a non-JSON line passes through prefixed `| `.
`AcpxRenderer.push` buffers a partial trailing line in `state.carry` until its newline and `end`
flushes it. `lib/live-stream.ts:toLines` strips ANSI (`stripAnsi`), splits, drops blank lines,
truncates to `LINE_LIMIT = 160` and takes the last `limit` lines.

### 6.3 Consumers and caching

The views are:

- `index.ts:watchRun`/`renderWatch` and `index.ts:refreshWatchLiveViews`, used by `op=watch` and the
  `/graph watch` one-shot path. `op=watch` awaits `refreshWatchLiveViews` and emits a `watch`
  progress event so ACP clients see the same summary.
- `index.ts:startFollow`/`renderFollow`, the run-scoped persistent form of `/graph watch --follow`;
  its redraw timer runs at `watchIntervalMs()` and stops when the run leaves `active`.
- `agent-list.ts:listRows`/`attemptDetail` through `liveViewForAgent`, which uses `paneLines` for a
  Herdr agent and `liveViewFor` for a headless one.

`refreshWatchLiveViews` and `refreshAgentListLiveViews` skip agents with a `herdr_pane_id` (the pane
already shows the worker) and await `refreshLiveView(attempt.attemptKey,
streamRunDirectory(agent.acpx_cancel_script), …)` for the rest. `lib/live-stream.ts` caches a
`LiveView` per attempt key; `LIVE_VIEW_PENDING`, `LIVE_VIEW_QUIET` and `LIVE_VIEW_UNAVAILABLE` are
the distinct "nothing to show" notes, and a failed refresh leaves the last view in place.
`agent-list.ts:ensureTimer` and `index.ts:startFollow` each own a redraw timer that exists only while
the view is open and something listed is running, and each `unref`s it; the renderers stay
synchronous so a worker, socket or `herdr` process cannot block the terminal.

---

## 7. Configuration and environment variables

The following environment variables are read. The `read by` column names the entry point and
symbol; `PI_CODING_AGENT_DIR`, `PI_MODEL_ROUTING`, `PI_MODEL_CATALOG` and `PI_HOST_SERVICES` are the documented
configuration overrides and tests use temporary agent directories.

| Variable | Read by | Meaning | Source |
| --- | --- | --- | --- |
| `PI_CODING_AGENT_DIR` | extension, scripts, provider | Pi agent directory; default `~/.pi/agent` | `route-picker.ts:resolveAgentDir`, `lib/agent-paths.mjs:resolveAgentDir`, `lib/claude-auth-config.ts:claudeAgentDir`, `model-failover.ts:agentDirectory`, `scripts/policy-resolver.mjs:AGENT_DIR` |
| `PI_MODEL_ROUTING` | resolver, doctor, picker, failover | explicit `model-routing.jsonc` path | `route-picker.ts:resolveRoutingPath`, `lib/agent-paths.mjs:resolveRoutingPath`, `scripts/policy-resolver.mjs`, `model-failover.ts:routingPath` |
| `PI_MODEL_CATALOG` | resolver, doctor, picker | explicit `models.json` path | `route-picker.ts:resolveCatalogPath`, `lib/agent-paths.mjs:resolveCatalogPath`, `scripts/policy-resolver.mjs` |
| `PI_HOST_SERVICES` | extension, doctor | explicit `host-services.jsonc` path; default `<agent dir>/host-services.jsonc` | `lib/host-services.mjs:resolveHostServicesPath` |
| `DELEGATE_GRAPH_DB` | store, settlement | graph DB path; default `~/.local/share/delegate-graph/delegate-graph.db` | `store.ts:DEFAULT_DB_PATH` (and `GraphStore` constructor), `scripts/runtime-settle.ts:settleRuntimeWorker` |
| `PI_CLAUDE_OAUTH_TOKEN_FILE` | legacy matrix only | not a VM credential | `scripts/delegate_core.py:preflight_agent_credentials`, `provider_runtime_environment` |
| `CODEX_HOME` | launcher, doctor | Codex credential/config home | `scripts/delegate_core.py:preflight_agent_credentials`, `provider_runtime_environment` |
| `HERDR_ENV`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID` | extension, launcher | a complete identity selects Herdr under `auto` | `scripts/delegate.ts:completeHerdrIdentity`, `scripts/delegate_core.py:require_herdr`, `verify_cleanup_absence` |
| `PI_DELEGATE_WAIT_TIMEOUT_MS` | launcher | worker wait bound; default `3600000` | `scripts/delegate_core.py:WAIT_TIMEOUT_MS` |
| `PI_DELEGATE_HERDR_LIVENESS_INTERVAL_S` | launcher | Herdr liveness probe interval; default `5` | `scripts/delegate_core.py:HERDR_LIVENESS_INTERVAL_S` |
| `PI_DELEGATE_WORKER_EXIT_TIMEOUT_MS` | launcher | wait for process exit after the result; default `30000` | `scripts/delegate_core.py:WORKER_EXIT_TIMEOUT_MS` |
| `PI_GRAPH_WATCH_INTERVAL_MS` | extension | redraw interval; default 2000, floor 50 | `index.ts:watchIntervalMs` |
| `PI_AUTO_COLLECT_INTERVAL_MS` | extension | automatic collection sweep interval; default 2000, bounded 250..60000 | `lib/auto-collect.ts:collectIntervalMs` |
| `PI_AUTO_COLLECT_DEADLINE_MS` | extension | bound on retrying one attempt's collection; default 90000 | `lib/auto-collect.ts:collectDeadlineMs` |
| `PI_ACPX_CONFIG` | worker | private per-attempt worker config path | `scripts/acpx-worker.ts:main` |
| `PI_ACPX_CANCEL_CONFIG` | cancel script | private per-attempt cancel config path | `scripts/acpx-cancel.ts:main` |
| `PI_RUNTIME_SETTLE_CONFIG` | settlement | private per-attempt settle config path | `scripts/runtime-settle.ts:main` |
| `ANTHROPIC_CLI_VERSION`, `ANTHROPIC_USER_AGENT` | Claude provider | request-header overrides | `lib/claude-auth-config.ts:registerClaudeHeadersCommand`, `lib/claude-auth-headers.ts:buildClaudeRequestMetadata` |
| `CLAUDE_CODE_ENTRYPOINT` | Claude provider | billing/entrypoint metadata; default `sdk-cli` | `lib/claude-auth-headers.ts:buildClaudeRequestMetadata` |
| `PI_FAILOVER_LOCKED`, `PI_FAILOVER_ROUTE`, `PI_FAILOVER_TIER`, `PI_FAILOVER_ROLE`, `PI_DELEGATION_KIND` | model-failover | worker failover arming | `model-failover.ts` (`session_start`, `/failover`) |
| `PI_DELEGATION_LABEL`, `PI_DELEGATION_MODEL`, `PI_DELEGATION_POLICY`, `PI_DELEGATION_POLICY_DIGEST`, `PI_DELEGATION_ROLE`, `PI_FAILOVER_LOCKED` | worker's Pi session | frozen delegation identity written by the launcher | `scripts/delegate_core.py:delegation_environment`, consumed by `model-failover.ts` |

`DELEGATE_GRAPH_DB` also determines the private run root, `<graph home>/runs/` (§5.1;
`scripts/delegate_core.py:run_root`, `scripts/production-audit.ts:readCleanup`). No separate variable
exists: deriving the root from the database path gives the tests and measurement drivers, which
already set it to a temporary path, their isolation for free.

`PI_FAILOVER_ROUTE` etc. are set by `scripts/delegate_core.py:delegation_environment` when a Herdr tab
is created (`tab_create_argv` passes them as `--env KEY=VALUE`), and the same values are set in the
worker environment for the headless transport.

Pinned external runtimes: ACPX `0.13.2` (`require-acpx.ts:REQUIRED_ACPX_VERSION`), AgentFS `0.6.4`
(`require-agentfs.ts:REQUIRED_AGENTFS_VERSION`); `require-runtime.ts:requireRuntime` runs both and
stops package registration on a mismatch. `pi-acp` `0.0.31`, Pi `1.8.0` (Node `>=22.19.0`), and JetBrains
Air `262.834.44`/`262.579.44` (each on the Pi version its rehearsal used, as the READMEs state) are
the tested matrix.

Routing config format (`lib/routing-template.mjs:generateRoutingTemplate`): a `tiers` object with
one entry per tier (`label`, `models[]`, `thinking`, `session`), a `roles` object mapping each graph
role to `{tier, capability_floor}`, an `adaptive` object with `enabled_by_default` and
`capability_floors`, and a `default_tier`. The required tiers are
`lib/routing-template.mjs:REQUIRED_TIERS = ["tools","coding","test","review","reasoning","long-context"]`
with the optional `local-fast`; the roles are `DELEGATE_GRAPH_ROLES =
["thinker","implementer","reviewer","tester","auditor","searcher"]`
(`route-picker.ts:DELEGATE_GRAPH_ROLES`, mirrored by `lib/routing-template.mjs`).

---

## 8. Packaging layout and exactly what ships

`extensions/pi-agent-wave/package.json` declares:

- `"name": "@dpugliese/pi-agent-wave"`, `"version": "0.2.0"`, `"type": "module"`,
  `"license": "MIT"`.
- `"files": ["*.ts", "lib", "scripts/*.ts", "scripts/*.mjs", "scripts/*.py",
  "scripts/delegate-ledger", "README.md", "LICENSE"]`.
- `"pi".extensions`: `["index.ts","questionnaire.ts","cmux-session.ts","model-failover.ts",
  "claude-code-auth.ts"]` (the graph extension plus the questionnaire, cmux-session, model-failover
  and claude-code-auth entry points).
- `"bin"`: `pi-agent-wave-migrate → scripts/migrate.mjs`, `pi-agent-wave-init → scripts/init.mjs`,
  `pi-agent-wave-doctor → scripts/doctor.mjs`, `pi-agent-wave-install-ledger →
  scripts/install-ledger.mjs` (installs `<agent dir>/scripts/delegate-ledger`, a launcher that `exec`s
  the shipped `scripts/delegate-ledger`; dry-run default, backups through `lib/safe-write.mjs`, whose
  restore allowlist is `model-routing.jsonc`, `fzf.json` and `scripts/delegate-ledger`).
- `"dependencies"`: `@anthropic-ai/sdk@0.91.1` and `@cgaravitoq/claude-code-core@0.1.0`;
  `"peerDependencies"`: `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-tui`, `typebox`; `"devDependencies"` pin Pi `1.8.0` for typechecking.
  Under pi-ai `1.8.0` a provider stream function reads the prompt and tools only from a leading
  system message, so `scripts/vm-provider.mjs` passes its request through `normalizeContext()`;
  a raw `Context` would silently drop the VM proposal tools.

Shipped: the root `*.ts` entry points and helpers (including `agent-list.ts`, `commands.ts`,
`contract.ts`, `delegation-identity.ts`, `graph-core.ts`, `herdr.ts`, `index.ts`, `model-failover.ts`,
`questionnaire.ts`, `cmux-session.ts`, `claude-code-auth.ts`, `require-acpx.ts`,
`require-agentfs.ts`, `require-runtime.ts`, `retry.ts`, `route-picker.ts`, `scheduler.ts`,
`claude-code-auth.ts`, `sqlite.ts`, `store.ts`, `types.ts`), the whole `lib/` directory (TypeScript
and `.mjs`/`.d.mts` helpers), `scripts/*.ts|mjs|py`, `README.md` and `LICENSE`.

Not shipped: `test/` at any depth, `node_modules/`, tarballs, generated evidence, databases, caches
and `agent-output/`. The package-artifact test pins this by checking the `npm pack`/`npm publish`
file list against required entries and by rejecting `test/`, `node_modules/`, `__pycache__`,
`*.pyc`, `herdr-agent-state` and any `agentfs*.db` (`test/package-artifact.test.ts`). Herdr
executables, Herdr-managed files, credentials, databases and generated evidence never enter the npm
artifact.

The Claude auth provider is an adaptation of `@cgaravitoq/pi-claude-code-auth` 2.2.2; its MIT license
is preserved at `lib/claude-auth-LICENSE` (`claude-code-auth.ts` header; package-artifact test
requires the file) and the package README documents it rather than copying the upstream README.

The supervisor provider must retain prompts and executable tool declarations on both the legacy
Pi context API and the Pi 0.87 transcript API. When transcript replay helpers are available,
resolve system prompt sections and tool additions/removals through those helpers before
constructing the Anthropic request and mapping returned tool names. Preserve legacy top-level
fields on older Pi releases. Verify this with the installed Pi loader in a temporary agent home,
a synthetic token, captured HTTP responses, and a real harmless Bash execution; no paid request
or live credentials are required. The focused regression reproduced missing Bash before the fix
and passed after it on Pi 0.87.1; all 12 provider checks and package type checking passed
on the working tree based on `67ea969e796d8f6d35b3439c73359db326b56c13`. Broader package
release checks were not run for this focused tool-access repair.

---

## 9. Test surfaces

Automated verification lives entirely under `extensions/pi-agent-wave/test/`. The completion gate
from the repository root is:

```bash
node --experimental-strip-types --test extensions/pi-agent-wave/test/*.test.ts
git diff --check
```

Package-focused Bun checks (single files, because several tests import `node:sqlite`, which Bun
cannot load in the whole-directory glob): `package-manifest.test.ts`,
`package-portability.test.ts`, `package-artifact.test.ts`, `package-docs.test.ts`,
`package-migration.test.ts`, `questionnaire.test.ts`, `cmux-session.test.ts`,
`model-failover.test.ts`. The Node-only installation rehearsal is
`package-install-rehearsal.test.ts`. Package checks run from `extensions/pi-agent-wave/`:
`npm run typecheck`, `npm pack --dry-run --json --ignore-scripts`,
`npm publish --dry-run --json --ignore-scripts`.

### Offline VM gate parallel execution and rootfs template cache

`extensions/pi-agent-wave/scripts/test-vm.sh` keeps `npm run typecheck` and its 42-file Node
phase (41 previous files plus `test/vm-image-bootstrap.test.ts`) through `scripts/test-isolated.sh`, verifies manifest coverage and runner
contracts with `test/support/vm/test_parallel_runner.py` (about 4s, VM-free), and then runs
its Python suites through `test/support/vm/run_parallel.py` and `parallel_runner.py` (stdlib
`ThreadPoolExecutor` driving separate `subprocess.Popen(..., start_new_session=True)` children
with `-I -B` per unit, never threads inside a single Python test process because
`test_dispatch.py` mutates `os.chdir`). `WAVE_TEST_VM_JOBS` selects the worker count (default
`4`; `< 1` or non-integer values fail with exit code 2); `WAVE_TEST_VM_JOBS=1` runs the exact
same unit manifest sequentially in fixed order. Unit boundaries preserve class-level shared
state (`AutomaticBoot`, `Journey.test_replay_and_repair`, `test_bootcache.py` and the non-`Dispatch`
suites run as fixed file/class groups; `test_dispatch.py`'s `Dispatch` class has no
`setUpClass` and is sharded one method per unit alongside one grouped unit for
`MandatoryVM`, `ProviderPreparation` and `StoppedCollection`). Every unit's test IDs are
collectively identical, without omission or duplication, to the tests run by the previous
serial `test-vm.sh`. Each unit writes to its own log file, completion lines stream with
`PASS`/`FAIL` and elapsed seconds, a per-unit timeout (1800s default) kills only that unit's
process group on expiry, and the runner exits non-zero if any unit fails or times out after
all units settle.

`lib/vm/transfer.py` `prepare()` materializes its rootfs payload from a content-verified
template cache under `bootcache.cache_directory() / 'rootfs-templates' / <key>` (so
`PI_WAVE_VM_BOOT_CACHE` relocates it and the cache root stays mode `0700`), where `<key>` is the
SHA-256 over `ROOTFS` and, when `runtime` is given, `NODE` and `NODE_ARCHIVE`. The template
holds only deterministic archive-derived data (`ram-base` plus a `manifest.json` of regular
file SHA-256 hashes and symlink targets): the rootfs-extracted libraries, busybox, `python3.12`
`.py`/`.so` payload and CA bundle, their `lib/` symlinks, and for `runtime` the hash-checked
`usr/bin/node` and hash-checked npm files. `runtime` must be `None` or `node_runtime(images)`
(all repository callers satisfy this); `prepare()` uses `bool(runtime)` to select the template
variant and never invokes the caller closure on a cache hit. Every `prepare()` call, including
hits, hash-verifies `Image`, the rootfs archive and (when `with_node`) `node` and npm archive via
`checked()` first, so a tampered source image always raises `ValueError('image digest mismatch')`
even on a warm cache. Cache hits are accepted only when `manifest.json` parses and every listed
regular file hash and symlink target matches on disk with no extra regular files; otherwise the
template is rebuilt from the verified archive into a private temp directory and published
atomically (concurrent misses tolerate a racing winner). `root/ram` is cloned from the verified
template with `/bin/cp -cR` (copy-on-write clones with distinct inodes, symlinks preserved), and
`dev`/`proc`/`tmp`, `pip.whl`, `bin/sh` and `usr/bin/python3` symlinks, `dhcp`, `guest.py`,
`bytecode_proof.py`, `init`, directory `0755` modes and `compiled_boot` are materialized fresh on
every call so package source edits never serve stale guest code. `prepared.identity()` hashes
`transfer.py` source bytes: an already-sealed pinned generation remains valid and is never
rebuilt on dispatch; the next fresh `prepared.prepare()` seals one new generation pin.

The test tree (top-level `test/*.test.ts`) covers, by area:

- **Graph and store:** `graph-core.test.ts`, `store.test.ts`, `graph-home.test.ts`,
  `acpx-store-migration.test.ts`, `runtime-results.test.ts`, `runtime-operations.test.ts`,
  `runtime-settle.test.ts`, `runtime-staging.test.ts`, `runtime-capture.test.ts`,
  `runtime-output.test.ts`, `runtime-process.test.ts`, `runtime-candidate-integration.test.ts`,
  `runtime-integration.test.ts`, `story-ledger.test.ts`, `commands.test.ts`,
  `supervisor-contract.test.ts`, `runtime-contract-command.test.ts`.
- **Lifecycle and transport:** `cleanup-containment.test.ts` (cleanup removes only inside the run directory),
  `delegate-stop-forwarding.test.ts`, `auto-collect.test.ts` (ownership, the interval and deadline bounds,
detection, delivery and its replay, races and failure reporting), `acpx-headless-lifecycle.test.ts`,
`runtime-lifecycle-python.test.ts`,
  `acpx-worker-launch.test.ts`, `acpx-cancellation.test.ts`, `acpx-cleanup.test.ts`,
  `runtime-tool-lifecycle.test.ts`, `runtime-dispatch-evidence.test.ts`,
  `run-directory-finalization.test.ts`, `unlaunched-settlement.test.ts`,
  `acpx-collect-convergence.test.ts`, `delegate-script-rehearsal.test.ts`,
  `worker-transport.test.ts`, `headless-pi-stdio.test.ts`.
- **Credential and configuration:** `credential-preflight.test.ts`,
  `provider-credential-snapshot.test.ts`, `provider-runtime-config.test.ts`, `codex-trust-selfwrite.test.ts`,
  `approval-block-routing.test.ts`, `owned-path-normalization.test.ts`, `agentfs-sandbox.test.ts`,
  `claude-code-auth.test.ts`, `acpx-permissions.test.ts`, `acpx-routing.test.ts`,
  `acpx-requirement.test.ts`, `agentfs-requirement.test.ts`, `herdr-requirement.test.ts`,
  `headless-requirement.test.ts`, `host-services.test.ts` (registry, dispatch refusal, launch
  preparation, doctor), `host-service-launcher.test.ts` (the wrapper around real `agentfs run`, the
  backstop, and a browser driven over CDP from inside the sandbox).
- **Failure and recovery:** `retry.test.ts`, `acpx-failover.test.ts`, `model-failover.test.ts`,
  `acpx-event-mapping.test.ts`, `acpx-events.test.ts`.
- **Views:** `live-view.test.ts`, `runtime-watch.test.ts` (TUI agent-list and follow view,
  `agent-list.ts`), `stream-endpoint.test.ts`, `acpx-render.test.ts`.
- **Herdr:** `herdr-transport.test.ts`, `herdr-worker-liveness.test.ts`,
  `acpx-herdr-presentation.test.ts`, `acpx-focus-cancellation.test.ts`,
  `herdr-state-concurrency.test.ts`.
- **Install and packaging:** `initial-config*.test.ts` (`initial-config.test.ts`,
  `initial-config-core.test.ts`, `initial-config-doctor.test.ts`, `initial-config-safety.test.ts`),
  `doctor.test.ts`, `acpx-doctor.test.ts`, `package-*.test.ts`, `production-audit.test.ts`,
  `production-review-gate.test.ts`.
- **Opt-in live:** `npm run test:acpx` replaces the three legacy matrices with a single VM-only gate outside test discovery. Require explicit `--execute` and exact operator-selected Pi, Codex and Claude routes; `--dry-run` never probes credentials and `--preflight` never dispatches. Preflight every route before spending. Exercise cancellation verified by reopening the temporary store, then a fresh headless research graph via `runtime-measure.ts` per route. Require exact-model completed candidates, no retries, fallback, skips or cleanup errors. The production audit CLI requires explicit `--execute` and consumes fresh private source-bound VM reports, not old transport reports or manual token files. Include nested VM sources in the binding. Keep `credential-preflight-live.test.ts`, `failure-bundle-live.test.ts` and `runtime-probe-gate.test.ts` separate.

`test/support/` holds the fake ACPX and shims (`acpx-fixture.mjs`, `fake-acpx.mjs`,
`acpx-shim/`, `herdr-shim/`), the cleanup driver (`acpx-cleanup-driver.py`), the live probe (`runtime-result-probe.py`, `runtime-result-probe.ts`),
the measurement driver (`runtime-measure.ts`), the Herdr settle-mutation proof
(`herdr-settle-mutation-proof.sh`), the partial-line driver (`partial-line-driver.py`), the
stream-endpoint and backpressure drivers (`stream-endpoint-driver.py`,
`stream-backpressure-driver.py`), the live-view driver (`live-view-driver.py`), and the test-only
AgentFS export harness (`agentfs-export.ts`, never shipped). Because `test/` is not in the package
`files` list, none of these enter the npm artifact.

Fixtures never stand in for installed Pi, npm, Git, SQLite or the package loader: tests use
temporary Pi homes, temporary Git repositories, real SQLite and real AgentFS where the host permits
(the repository contract). `@dpugliese/pi-agent-wave` remains the MIT-licensed package described
here.
