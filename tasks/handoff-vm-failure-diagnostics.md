# PRD / implementation handoff: preserve the first VM execution failure

**Status:** implemented and verified offline in the uncommitted working tree.

Evidence under `agent-output/vm-diagnostics/`: `gates.sh` and matching logs record commands, named tests and exits (0 for python, types, focused, full, vm and diff). Full isolated suite: 1188 passed, 0 failed, live credential and real Herdr probes skipped. Offline VM gate: network opt-in skipped. See `us4-terminal.log` for synthetic summaries, `t9-final-green.log` for policy parity (durable dispatch claims, not process counts), `t10.md` for generation and inventory proof, and `audit.out` for independent review. The synthetic inventory rejection showed `workspace inventory rejected file metadata` before `secondary: recovery refused an ambiguous launch`; `vmFailure` and `vmDiagnostic` remain private bundle fields. No live or production-generation certification.

 Repository: `pi-agent-wave-new-design`. Independent of `tasks/handoff-rolling-transcript.md`. Code paths below are relative to `extensions/pi-agent-wave/`; `AGENTS.md`, `product.md`, `specification.md` and `tasks/` are at repository root. Locations refer to the inspected working tree based on `ae59ce3490202f1bcbccc5c6b85825d194cb8d46`; locate by symbol if lines have moved.

## Introduction

A worker completed preliminary probes but produced no candidate. The failure notification said `cause unknown`. Its private bundle actually contained `vmFailure: verification.guest-rejected`. The broker traceback ended at `lib/vm/transfer.py:179` with `guest supervisor rejected execution`. A later settlement traceback ended at `lib/vm/replay.py:41` with `ambiguous worker launch`.

These are different events. `recover()` records a claim **before** calling `launch()` and records a stopped tree only **after** it returns. A failed launch can leave a claim without a stopped tree. Recovery correctly refuses to repeat an ambiguous launch. That refusal does not explain why execution failed. Do not repair the journal, relaunch the worker or call this a model timeout.

Two information losses are confirmed: `guest.py` emits only an exception class and `transfer.py` discards even that; `lib/failure-diagnostic.ts` lacks a label for the retained category. The historical trigger is unknown. This change cannot reconstruct it.

## Goals and operator decisions

- Show the same concise, safe primary reason in status/watch, worker tab and retained-failure notification, even after the attempt directory disappears.
- Keep structured details private: only allowlisted codes, phase, timing, sizes and counts. No new excerpts, program text or raw errors.
- Distinguish the primary failure from the later recovery refusal. Unknown means unknown, not zero or timeout.
- Preserve execution, acceptance, cleanup, permissions, retry eligibility, deadlines, model selection and replay behavior exactly.

## User stories — implement in order

Start each behavior with a failing test. Record test name, failure, fix and passing result. Do not dispatch a real model to reproduce this incident.

### US-001: Explain existing failures without a protocol change

As an operator, I want Wave to display a known rejection rather than a generic unknown cause.

- [x] First update the VM settlement diagnostics section of `specification.md` and the worker failure experience in `product.md`. Include the compatibility matrix, trust boundary, FR-1–FR-8 and unchanged recovery policy below. Keep this handoff separate from the rolling transcript work.
- [x] Add `verification.guest-rejected` to the existing `causes` map in `lib/failure-diagnostic.ts`. A valid legacy bundle shows `verification.guest-rejected: guest supervisor rejected execution; detail unavailable` on all three surfaces. No new guest required.
- [x] T1 passes. Preserve current unknown, stale identity and other known-category behavior. This story is independently shippable.

### US-002: Identify the failing guest phase

As a maintainer, I want to distinguish program launch, child timeout, cleanup and invalid workspace output without retaining private data.

- [x] Implement the bounded guest record, explicit inventory reason codes and authenticated error frame in A–C. Only the guest supervisor can produce a verified detail. T2–T5 pass.
- [x] Old guest failures still fail. New guest failures still fail with the original category and cannot be decoded as a tree, verification success or candidate. No command is run a second time.

### US-003: Preserve cause across settlement and cleanup

As a maintainer, I want the first cause and later refusal to remain separately inspectable after cleanup.

- [x] Carry validated metadata through broker evidence into the existing private failure bundle before cleanup. Preserve the existing `vmFailure` field. T6–T7 pass.
- [x] Missing or malformed optional detail cannot prevent settlement, notification or cleanup. No new persistent raw evidence, replay attempts or schema migration.

### US-004: Explain verified details consistently

As an operator, I want the same diagnosis wherever I monitor a failed worker.

- [x] Extend the shared display projection per E. T8 passes for status/watch, tab and notification. Verify the actual terminal layout with synthetic records; primary reason remains visible before long identifiers or private-evidence references. This is a terminal UI, not a browser component.
- [x] No private counters or arbitrary strings appear in those summaries. The notification's recovery text and existing decision gates are unchanged.

### US-005: Prove safety, compatibility and rollout

As a maintainer, I want evidence that better observability cannot grant execution authority.

- [x] T9–T10 and the quality gates pass. Record commands, exit codes, test names, synthetic public summaries and verified private field names. Record unavailable checks as blocked, never passed.
- [x] Update both repository and package README guidance on interpreting the labels, limits of historical evidence, generation compatibility and rollback. Have a separate reviewer check trust boundaries and policy parity.

## Functional requirements

1. **FR-1 — First cause.** Preserve the trusted originating broker category separately from settlement. A matching verified guest reason refines only `verification.guest-rejected`. Never replace an unrelated authoritative category.
2. **FR-2 — Evidence.** Record failure phase, fixed reason, allowlisted exception family, elapsed time, program UTF-8 bytes and applicable counts when actually measured. Missing values are null. No error messages, filenames, argument vectors, environment, stack text, stdout, stderr, credentials, command fragments or generated files in the new fields.
3. **FR-3 — Authenticity.** Accept detailed guest metadata only after the existing shutdown, frame uniqueness, request authentication and strict schema checks. A guest error is never a successful stopped inventory.
4. **FR-4 — Identity.** Bind to the current attempt and exact request. Never borrow detail from a successful probe, previous retry, stale bundle, another operation or another run.
5. **FR-5 — Compatibility.** Existing bundles and legacy `WAVE_ERROR:` signals remain readable as coarse failures. Never infer timeouts from elapsed time, model activity, worker text, a generic exception family or missing data.
6. **FR-6 — Consistency.** Project the same fixed reason from one renderer in status/watch, worker tab and notification. Preserve the current private-evidence locator. Keep raw counters private.
7. **FR-7 — Failure isolation.** Malformed, oversized or unavailable diagnostics degrade to a safe coarse label. Invalid transport still fails closed. Observer failure cannot change the execution outcome or suppress the original category.
8. **FR-8 — Policy neutrality.** The new data is display-only, never an input to scheduling, retry, fallback, candidate validation, model prompts, permissions, cleanup, acceptance or journal transitions.

## Technical design and implementation

### Change map

| Location | Responsibility |
|---|---|
| `lib/vm/guest.py` `execute`, `checked_metadata`, `inventory`, PID 1 exception handler | Track phase and explicit failure sites. Produce bounded authenticated error metadata. |
| `lib/vm/transfer.py` `launch`, `decode` | Identify error-only responses before decoding success. Validate provenance and metadata. Raise the same failure as today. |
| `scripts/vm_broker.py` `session.run`, `serve`; `scripts/vm_diagnostic.py` `broker_code`, `settlement_code` | Preserve exact exception mapping. Carry optional detail without changing provider-facing strings. |
| `scripts/vm_evidence.py` `record_broker_failure`, `load`, `_publish` | Reuse private attempt-bound evidence. Keep new metadata separate from free-form traces. |
| `scripts/delegate_core.py` `settle_runtime_attempt`, `vm_failure_category`, `write_failure_diagnostics` | Retain primary and secondary categories before cleanup. No change to thrown control-flow error. |
| `lib/failure-diagnostic.ts` `failureDiagnostic`, `readPublishedRecord` | Validate optional detail again and map enums to fixed English labels. |
| `lib/worker-lifecycle.ts`, `scripts/worker-view.ts`, `lib/auto-collect.ts` | Existing consumers; test first. Do not duplicate parsing or introduce another notification path. |
| `lib/vm/replay.py` `recover`, `scripts/vm_dispatch.py` `collect` | Read for context and test invariants. **Do not change replay behavior.** |

### A. Proposed private schema

Keep existing bundle identity, version and `vmFailure` unchanged. Add optional sibling `vmDiagnostic` only for matching failed attempts. Example below is synthetic, not a finding about the incident.

```json
{
  "vmFailure": "verification.guest-rejected",
  "vmDiagnostic": {
    "version": 1,
    "guest": {
      "kind": "execute",
      "phase": "inventory",
      "reason": "inventory.metadata",
      "exception": "ValueError",
      "elapsedMs": 310,
      "programBytes": 7600,
      "timeoutMs": null,
      "entriesVisited": 42,
      "observedBytes": null,
      "limitBytes": null
    },
    "secondary": "journal.ambiguous-launch"
  }
}
```

`guest` may be null if no verified detail survived. `secondary` is null or exactly `journal.ambiguous-launch` from the actual settlement classifier, never a parsed traceback. Omit the extension if neither exists. The wire payload is **only** `{version: 1, guest: <non-null object>}`. Host supplies `secondary`, never the guest. Do not add a competing primary field.

Validation rules in Python and TypeScript:

- Require exact keys, plain objects, version integer 1, no arrays or extra fields. Reject duplicate JSON keys at the guest wire decoder. Reject booleans as integers, negative numbers, floats, nonfinite and unsafe integers. Use 0 through 9007199254740991 inclusive for present counters. Missing measurements are explicit null, not omitted keys. An actual measured zero is valid.
- `kind`: `execute`, `check`, `verify`. `exception`: `ValueError`, `TypeError`, `KeyError`, `TimeoutExpired`, `OSError`, `SubprocessError`, or `other`. Map subclasses locally; never send arbitrary class names. Enforce the phase/reason table below; require timeout reason with `TimeoutExpired` and launch argument overflow with `OSError`.
- `elapsedMs`: monotonic guest elapsed time from request dispatch to first failure, not provider or total run time. `programBytes`: length of the exact request command encoded as UTF-8, excluding terminator; null for verify. Host recomputes from its request and rejects a mismatch. `timeoutMs`: configured child wait budget only for confirmed child timeout. `entriesVisited`: count of inventory entries examined including the rejected entry; null outside inventory. `observedBytes` and `limitBytes`: paired values only for an observed file/tree byte violation; otherwise null. Never estimate an OS argument limit.
- Optional metadata validation failure drops detail, not the existing failure. Preserve a valid independently established secondary when possible. Keep a single fixture table of valid and invalid objects exercised by both language implementations.

### B. Classification at the failure site

Use a request-local tracker, not process-global mutable state. Set phase immediately before each operation. Mark a reason at its exact branch, not by testing exception strings. Reuse existing limits and exception paths; do not introduce new rejection criteria.

| Phase | Allowed reasons | Detection |
|---|---|---|
| `setup` | `setup.failed` | Valid decoded request; workspace, input, wheel or network preparation failed. |
| `spawn` | `spawn.argument-too-long`, `spawn.failed` | Only `OSError` with `errno.E2BIG` from the child `Popen` gets the first code. Other spawn errors use the second. |
| `wait` | `wait.timeout`, `wait.failed` | Only `subprocess.TimeoutExpired` from `child.wait` is a child timeout. Use the actual selected budget, not a copied constant. |
| `cleanup` | `cleanup.failed` | Guest child cleanup failed without an earlier failure. |
| `inventory` | `inventory.metadata`, `inventory.entry-count`, `inventory.path-length`, `inventory.file-size`, `inventory.tree-size`, `inventory.file-type`, `inventory.link-count`, `inventory.failed` | Split existing combined predicates without weakening them. Distinguish mode/owner/xattr, entry count, path length, nonregular type, link count, per-file size, remaining tree allowance and other failures. |
| `verify` | `verify.failed` | Guest verification raised; false verification results retain their current meaning. |
| `encode` | `encode.failed` | Existing caught exception during result serialization. Do not reclassify missing frames or change frame-size policy. |

Implementation sequence:

1. In `guest.py`, start tracking after decoding a valid request. No usable key or request → legacy coarse failure only. Keep the existing protected supervisor/child descriptor boundary. Never send the key to the child.
2. On error, snapshot the first failure **before** `finally` can switch phase to cleanup. Preserve normal cleanup and exception propagation. A child nonzero status returned in an existing diagnostic frame remains `guest.program-failed`; it is not a supervisor error. A handled inventory error on a failed child must not become the primary reason. Only emit detail on the existing supervisor error path.
3. Thread the tracker through recursive inventory calls. Preserve the existing ordering and bounds: entry count, path length, directory recursion, regular-file and single-link checks, file and total byte limits. If both byte limits would reject a file, report file-size first. For tree-size report cumulative bytes including the rejected file versus the original tree budget. Do not read a rejected file to measure it. Never retain paths.
4. Map errors to constant enums and integers only. Keep specific exception checks before broader base classes. No traceback inspection or string matching. If detail construction fails, retain the old coarse failure and normal shutdown.

### C. Error transport — fail closed

Preserve `WAVE_TREE:` and `decode()` success semantics. Reuse the current per-boot key, exact request bytes, authentication primitive and constant-time comparison already in `transfer.py`. Do not change the key lifecycle or implement a second authentication algorithm.

- Proposed record: `WAVE_ERROR:v1:<tag>:<body>` on the existing supervisor channel. Body is compact ASCII JSON, single line, at most **2048 bytes**. Authenticate the exact bytes with a distinct error-frame domain label in the existing authenticated framing scheme. Use the identical label and byte order on both sides; specify the authenticated input as `request_bytes + b'\0WAVE_ERROR:v1\0' + body_bytes`. Never reserialize before verification. Never print or retain the key, tag or raw frame in diagnostics.
- In `launch`, inspect failure markers **before** the success decoder. If any error marker exists, never return a tree. Accept details only with exactly one error marker, no tree marker, exact `VZ_STOPPED true\n` shutdown, supported version, bounded body, valid tag, matching request kind/program size and valid schema. Check bounds before parsing. Duplicate, mixed, malformed, legacy or unauthenticated error markers → original coarse rejection, no trusted fields. Unrelated console output must not become evidence.
- Keep the existing `ValueError('guest supervisor rejected execution')` **exact type and arguments**. `scripts/vm_diagnostic.py` checks `type(error)`; a subclass or extra argument can silently change classification. Attach a validated private attribute to that exact exception instance, e.g. `error.vm_guest_detail`, only at this transport boundary. No raw detail in `str(error)`. If no error marker exists, use the existing success decoder unchanged. Host boot timeout is distinct; do not relabel it as child timeout.
- Old host + new guest: old prefix check still rejects. New host + old guest: coarse rejection only. Never treat a legacy exception name as verified phase evidence.

### D. Retention and precedence

```text
broker catches exception
  existing broker_code(error) → existing terminal cause (unchanged)
  if exact guest rejection and validated detail exists:
      save first detail to attempt-bound private evidence via existing writer
settlement catches collection failure
  run existing category and retry classification unchanged
  preserve actual journal.ambiguous-launch as optional secondary metadata
failure bundle written before cleanup
  copy only validated, attempt-matched detail if vmFailure matches
  store vmDiagnostic separately from untrustedDebugEvidence
renderer reads published bundle → identity check → fixed label table
```

- Use `record_broker_failure` and the current attempt binding. Validate metadata on write and on load. Do not derive a trusted field from `untrustedDebugEvidence` text, worker output or transcript. Keep the new machine record distinct from trace fields; extract it before constructing the public-facing projection and exclude it from the generic debug copy. Existing unrelated evidence policy stays unchanged; **no additional raw retention**. A structured record is diagnostic only, never authorization.
- `settle_runtime_attempt` already computes `code` and `cause` and stores `vm_failure_category`. Keep that control flow, including priority of existing inventory and timeout outcomes. Save the secondary enum separately on the same attempt resource when the actual `code` matches. Never replace a recorded first failure with a later journal error. No primary available → report unknown primary; describe the refusal only as a secondary fact if independently verified.
- In `write_failure_diagnostics`, publish the optional object with the existing private bundle, using existing atomic publication, permissions, identity and size constraints. Do not add a database migration, persistent sidecar or dependency. Diagnostic read/write failure must not mask the original exception. No raw exception fallback in new fields. Do not extend the lifetime of `vm.execution`, the VM disk or the attempt directory.

### E. Shared operator projection

Implement once in `lib/failure-diagnostic.ts`. Keep `readPublishedRecord` and exact run/operation/attempt checks. Validate the optional object independently of legacy fields. Never interpolate unchecked strings. Map enum pairs to fixed phrases; examples:

| Evidence | Primary summary |
|---|---|
| Legacy rejection, no detail | `verification.guest-rejected: guest supervisor rejected execution; detail unavailable` |
| Verified `spawn.argument-too-long` | `verification.guest-rejected: guest could not start program; argument list too long` |
| Verified `wait.timeout` | `verification.guest-rejected: guest child exceeded its execution deadline` |
| Verified `inventory.metadata` | `verification.guest-rejected: workspace inventory rejected file metadata` |
| Other valid pairs | Fixed specific label per table row and reason, e.g. `workspace inventory exceeded file size limit`. Test exhaustive coverage. |
| Missing, unsafe or wrong-attempt bundle | Existing unknown-cause fallback; no details from the mismatched file. |

When independently present append `; secondary: recovery refused an ambiguous launch`. Put this after the primary and before the existing evidence locator. Keep reported application timeouts explicitly unverified and separate. Preserve notification delivery keys, recovery wording and viewer lifecycle. Never print exception family, timing, byte counts, paths or stack traces in the new public summary.

## Regression matrix and success metrics

Start with `test/support/vm/test_failure.py` (`FailureCause`) and `test/support/vm/test_dispatch.py` (`MandatoryVM`, `StoppedCollection`), driven by `test/vm-snapshot.test.ts`. Use `test/runtime-watch.test.ts`, `test/auto-collect.test.ts`, `test/auto-collect-e2e.test.ts`, `test/worker-view.test.ts` and `test/run-directory-finalization.test.ts` for projection and cleanup. Use only disposable, isolated fixtures and synthetic data. **Never invoke guest PID 1 logic or child cleanup against the host.** Test pure classification with fakes; exercise the real supervisor only in the supported offline VM.

| ID | Arrange / act | Assert |
|---|---|---|
| T1 | Synthetic incident-shaped legacy bundle, then wrong identity and unknown category | Exact generic rejection for matching category; unknown for invalid identity; no guessed timeout. |
| T2 | Simulate E2BIG, other spawn error, child wait timeout, host timeout, nonzero child and cleanup after timeout | Distinct correct classifications; original wait failure survives; nonzero child and host behavior unchanged. |
| T3 | Parameterize all inventory branches, exact limits and just beyond; include simultaneous file/tree violation | Correct code, boundary and counts, no pathname; successful inventory byte-for-byte unchanged. |
| T4 | Valid error, wrong request/key, malformed JSON, duplicate keys/frames, mixed tree/error, invalid shutdown, oversize, unknown version, legacy marker | Only verified unique error provides detail; every error case fails without a tree. Valid success still decodes. |
| T5 | Synthetic secret canaries in command, path, exception and output; non-ASCII command | UTF-8 byte count correct. No canary in new fields or public message. Booleans, unknown keys, invalid pairs and unbounded numbers rejected. |
| T6 | Broker rejection, then claimed journal without stopped tree, then cleanup | Primary and secondary survive separately after attempt directory removal. Launch counter unchanged during collection. No candidate or successful settlement. |
| T7 | Successful preliminary probe then failed execution, stale retry binding, missing or broken optional evidence writer | No contamination; original control-flow error and exit behavior unchanged. |
| T8 | Feed same fixture through real status/watch, terminal viewer and auto-collection notification | Identical primary label, one secondary, no private counters; legacy delivery and dismissal still work. |
| T9 | Compare diagnostics present/absent for failed, interrupted, provider, ownership, timeout and accepted control fixtures | Identical graph state, retry eligibility, model route, deadlines, decisions, launch count and accepted result. |
| T10 | Offline VM: disposable synthetic successful worker and controlled rejected inventory; exercise previous guest format with fixtures | Actual new guest → host → retained bundle → display verified; no credential/live provider use; old formats fail safely. |

Success means every applicable matrix row passes, all declared phase/reason pairs have tests, no new private content leaks and no policy differences. A synthetic replay does not establish the historical guest's exact error.

## Quality Gates

Execute from Wave repository root. First command is the focused loop. Run the full isolated suite separately. For the offline VM gate supply existing absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` per `AGENTS.md`. Verify the named Python cases actually execute. Report offline VM results separately from unit tests. Do not run live provider checks or use operator credentials.

```sh
sh extensions/pi-agent-wave/scripts/test-isolated.sh test/vm-snapshot.test.ts test/runtime-watch.test.ts test/worker-view.test.ts test/auto-collect.test.ts test/auto-collect-e2e.test.ts test/run-directory-finalization.test.ts
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
git diff --check
```

## Rollout, rollback and non-goals

- Land the legacy label first. Then implement the producer/consumer contract and evidence path together, followed by verified detail rendering. Do not enable a new guest format without the compatible host tests.
- `lib/vm/prepared.py` includes `guest.py` and `transfer.py` in generation inputs. Verify a fresh disposable generation and existing generation compatibility through the supported workflow. Never mutate a pinned image, relax digest checks, silently repin an active run or restart production workers.
- Rollback: restore the preceding guest/host pair and optional detail reader together. Keep the backward-compatible category label. Existing bundles remain readable; no data migration or deletion. Repeat T1, T4 and T9.
- Out of scope: preflight rejection, changing command transport or size limits, timeout increases, retry grants, automatic replay, journal repair, bulk evidence retention, transcript changes, legal-assistant edits, commits, publication and live runs.

## Open questions

None required for implementation. If authenticated detail is unavailable, ship the coarse category rather than guessing. If a new reason requires more private data or a policy change, stop and request a separate decision.
