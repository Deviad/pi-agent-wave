# PRD: Preserve source across languages, validate submissions and offer scoped checker installation

**Status:** Implemented and committed on `main` in `a2a19af` (source preservation, pre-launch validation and one bounded correction, generated-file checks, scoped checker installation and host manual checks). `product.md` and `specification.md` remain authoritative. The checklists below were re-verified against code and executed offline tests on 2026-12-30: **all 38 of 38 boxes checked** (the US-008 and US-009 test-coverage gaps were closed with dedicated tests on 2026-12-31 — see [Checklist verification](#checklist-verification--2026-12-30)). The checklists are not grants for live trials or installation: live comparison approval was spent and its results are in [source-comparison.md](source-comparison.md).

## Checklist verification — 2026-12-30

Re-verified on `main` at `bf5c037` with pinned offline VM images and no live model or network calls:
- Focused execution of 21 tests in `extensions/pi-agent-wave/test/support/vm/test_dispatch.py` with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` both set to `$HOME/.cache/pi-agent-wave` (real guest image, no skips): **21 ran, 0 failures, 0 errors, 0 skips**. Covered cases: `test_source_boundary`, `test_source_rejection_never_launches`, `test_source_competing_corrections`, `test_source_permit_and_durable_debit`, `test_preflight_once_before_execution_claim`, `test_source_roundtrip_and_correction`, `test_compile_only_guest`, `test_generated_sources`, `test_checker_consent_and_destinations`, `test_checker_catalog_extension`, `test_checker_discovery_and_manual_revision`, `test_checker_permission_and_concurrent_registration`, `test_checker_refuses_redirected_install`, `test_scoped_checker`, `test_checker_setup_real_generation`, `test_edited_rename`, `test_move_leaves_only_original_empty_parents`, `test_detached_edited_rename`, `test_detached_source_correction`, `test_detached_invalid_output`, `test_detached_invalid_typescript`. Case list and runner output retained locally in gitignored `agent-output/source/checklist-verification-summary.log` and `agent-output/source/checklist-verification.log`.
- Offline scorer dry-run: `python3 -IB extensions/pi-agent-wave/test/support/source-comparison.py` exited 0 (`syntheticOnly: true`; task labels `literal`, `nested`, `multiline`, `one-line`; reports per-model counts/denominators for first-pass syntax failure, transport change, correction, exact success, runtime failure, provider failure, inconclusive, `latency_ms` and `credit_micros`; exact-output check compares final bytes, not mere parseability). Live subscription pilot results (both models 4/4 exact, approval spent) are in [source-comparison.md](source-comparison.md).
- Historical full offline gates at `a2a19af` (1,809 pass / 5 opt-in skips, `npm run typecheck`, Bun 54 pass, install rehearsal, pack/publish dry runs, `test-vm.sh` exit 0) are recorded in the acceptance record below; the full suites were **not** re-run for this documentation-only checklist update. `npm run typecheck` and `git diff --check` were re-run clean today.

Evidence per user story:
- **US-001–US-003:** `test_source_roundtrip_and_correction`, `test_source_boundary`, `test_compile_only_guest` (sentinel never fires during compile-only Python 3.12 guest preflight; syntax/encoding cases), `test_source_rejection_never_launches` (refusal before launch/execution claim; timeout/unavailable validator fails safe), `test_preflight_once_before_execution_claim` (binding to exact source and assignment), `test_source_competing_corrections` and `test_source_permit_and_durable_debit` (single shared correction allowance, durable debit before correction, competing consumers, no replay of post-launch/assertion/journal-ambiguity failures). Historical CR-loss attribution is reported honestly as reproduced in debug rendering rather than execution; historical provider attribution remains inconclusive.
- **US-004:** Public failure projections distinguish preflight/validator/guest/provider phases (`test_source_boundary`, `vm_diagnostic` code mappings) and preserve `journal.ambiguous-launch`; rejection history is retained beside a corrected success (`test_detached_source_correction`), and public diagnostics carry allowlisted metadata rather than raw source or exception strings.
- **US-005:** Offline matrix runs deterministic local doubles through the real broker, pinned guest execution, journal, settlement and store gates (`test_source_roundtrip_and_correction`, `test_detached_*` above), asserting observed launch/delta effects (`test_preflight_once_before_execution_claim`, `test_source_rejection_never_launches`) and that a corrected build still passes normal integration/review/test/audit (offline automatic journey recorded in the acceptance record). Both READMEs and `AGENTS.md` document the source preflight, single correction, generated-file checks and scoped checker workflow (`README.md:3-5`, `extensions/pi-agent-wave/README.md`, `AGENTS.md` Source reliability).
- **US-006:** Experiment plan, frozen manifest, AB/BA pairing and scoring script are delivered and tested offline (`test/support/source-comparison.py` + `source-comparison.md`); production routing was never modified. Separate operator approval was requested and given for the 2-model × 4-trial pilot; it completed with 0 corrections on both models and its approval is spent. Any further live run requires fresh approval.
- **US-007:** `test_generated_sources`, `test_checker_catalog_extension` (synthetic `example` checker adapter produces `valid`/`invalid`/`unchecked` without orchestration changes), `test_detached_invalid_output`, `test_detached_invalid_typescript` and `test_detached_edited_rename` verify mixed-language generated checks (Python 3.12, Node JS/TS, BusyBox ash plus synthetic adapter), binding to revision/file/content/dialect, `unchecked` for unknown/binary without treating them as pass, symlink/plugin/lifecycle safety, and repair gates without consuming pre-launch correction budget.
- **US-008 (all boxes verified):** Verified by `test_checker_consent_and_destinations`, `test_scoped_checker`, `test_checker_permission_and_concurrent_registration` and `test_checker_refuses_redirected_install`: project/global scopes, wave/host/both destinations, non-interactive and denied consent making no change, operator-trusted absolute package + SHA-256 verification outside the repository, no elevation/offline Wave profile pinning (`PI_WAVE_VM_GENERATION` required on a fresh run, never a rebuild on dispatch), concurrent registration and permission checks, unavailable package handling, and `lookup` scope inheritance (project overrides global; host installation never grants Wave/VM access).
  - **Cancellation and partial-failure gap closed on 2026-12-31** by `MandatoryVM.test_checker_partial_failure_cancellation_and_offline` (all homes/projects/packages disposable under one temporary `HOME`; `socket.socket.connect` and `urllib.request.urlopen` patched to raise so offline mode is asserted, never assumed): `choice='both'` partial failure in both directions (`wave` `OSError` with `host` installed, and `host` `ValueError` SHA-256 mismatch with `wave` pinned) asserts per-destination stdout lines, per-destination persisted `Store` records and that exit code 0 never claims the failed destination installed; cross-project isolation, global-vs-project precedence, idempotent reuse, conflicting-package refusal, `list` and `remove` CLI behavior; in-process `KeyboardInterrupt` at confirmation and mid-loop during `prepare` leaving zero `wave`/`host`/`manual` records; and a **real CLI subprocess on a real `pty.openpty()` interrupted by real `SIGINT` at the confirmation prompt**, asserting non-zero exit code, zero stored registrations, no managed CLI file, and `checker_setup.py list python` returning all-null.
- **US-009 (all boxes verified):** Verified by `test_checker_discovery_and_manual_revision`, `test_manual_cli_matches_real_checkout` and `test_scoped_checker`: safely quoted `shlex` commands for paths with spaces and leading `-` (`-test file.py`), expected version/dialect/options, project-local vs host CLI selection, `--revision` comparison refusing mismatch with `revision mismatch` instead of running or mutating checkout, and `checker_setup.py` storing `manual` records with `origin: 'operator-reported'`. Manual commands executed in disposable environments for Python/Node/ash per the acceptance record.
  - **Manual-vs-mandatory-gate gap closed on 2026-12-31** by `MandatoryVM.test_manual_report_never_satisfies_mandatory_source_checks` (drives real `vm_dispatch.collected_delta` and real `source_checks.inspect_delta` with only the guest boot entry point stubbed, plus a real `Store` `manual` record persisted with `origin: 'operator-reported'`): an automated `'invalid'` result raises `generated source invalid` and `'unavailable'` (declined Wave profile via `source_checks.boot` failure, pending/unavailable generation via `vm.prepared.boot_generation` failure, malformed frame `'not-a-list'`/`'maybe'`, or boot timeout) raises `generated checker unavailable` **despite a stored `'valid'` manual result**; unknown/optional `notes.json` stays `status: 'unchecked'` with `reason: 'unidentified'` and never blocks or enters checker VM files; `vm_source_checks` tampering and `readOnly` assignment changes raise `source assignment changed`; and authenticated automated reports carry `revision`/`attempt`/`sha256` (never `origin: 'operator-reported'`) and pass `collected_delta` only when the guest check returns `'valid'`. Changing the stored manual result to `'invalid'` never blocks a genuinely `'valid'` automated result.
  - **Fresh verification on 2026-12-31 (2026-12-31 clock verified):** both new cases passed under `python3 -I -B test/support/vm/test_dispatch.py` (0.82 s combined); full `test_dispatch.py` `MandatoryVM` batches and `(ProviderPreparation, StoppedCollection)` via `node --experimental-strip-types --test --test-name-pattern="test_dispatch" test/vm-snapshot.test.ts` passed **2/2 subtests (0 fail)**; `npm run typecheck` and `git diff --check` exited 0. No real host changes (`HOME` patched or `env` pointed to disposable temp dirs throughout).

## Acceptance record — 2026-12-30

Tested on Darwin, working tree based on `f61f30a77cd84ad6a68bb3d7abae23c1be527c5a`, including concurrent deadline edits. Private logs: `agent-output/source/acceptance/`. Test paths below are relative to `extensions/pi-agent-wave/`.

- US-001–003: `test/support/vm/test_dispatch.py` (`MandatoryVM` and `Dispatch`) covers decoding, changed-source refusal, compile-only sentinels, competing correction consumers, durable debit and real guest round trips. Valid native and JSON fixtures retained CRLF and literal escapes. The malformed input was already malformed before transport. The reproduced CR loss was in debug rendering, not execution. See the incident follow-up below for the earliest observed failure boundary.
- US-004–005: detached builds exercised fresh-process settlement, rejection history and invalid Python and TypeScript postimages. The offline automatic journey separately covers repair, review, test, audit and publication. These are complementary proofs, not a live graph comparison. `scripts/test-vm.sh` with both documented image variables set to `$HOME/.cache/pi-agent-wave` exited 0 (`vm`): 529 Node tests passed; the dispatch suite ran 100 with one explicit network skip. The other Python suites also passed.
- US-006: [Completed live comparison and scoring instructions](source-comparison.md). Both approved models returned the exact target in all four trials without correction. The offline scoring script itself remains synthetic. No further live spend authorized.
- US-007–009: mixed-language guest checks, real generation setup, consent and scope fixtures, concurrent registration, and manual commands executed inside disposable Linux. Host setup pins operator-verified local binaries, not arbitrary package downloads. PATH discovery is not version verification. The follow-up supports explicitly assigned edited moves on manual ordinary repository implementations. Other missing baseline files remain a stopped-inventory refusal. Unknown files are unchecked. Shell support is ash only.
- Quality gates below: `types2`, `isolated-rerun` and `root-final` exited 0. Both full Node runs: 1,814 tests, 1,809 passed, 5 skips (two recovery tests, live credentials, Herdr and packaged Coder). An earlier isolated run failed the retry timing assertion in `test/rejection-feedback.test.ts`; the unchanged rerun passed. Bun package checks: 54 passed (`bun-only` after interrupted first run). Node installation rehearsal, pack and publish dry runs passed. No actual publication.

## Edited rename follow-up

On the working tree based on `f61f30a`, `scripts/test-isolated.sh` passed 1,811 of 1,816 tests, 0 failed, 5 opt-in skips (two recovery, credentials, Herdr, packaged Coder). Typecheck and `git diff --check` passed. `test/dispatch-workspace-preparation.test.ts` checks dispatch scoping; `test/runtime-integration.test.ts` exercises staging, projection, checkout conflicts, publication and undo with real Git and SQLite using seeded decisions. Separate offline guest tests passed with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` set to the pinned image directory: `python3 -IB test/support/vm/test_dispatch.py MandatoryVM.test_edited_rename Dispatch.test_detached_edited_rename Dispatch.test_detached_invalid_rename -v`. The valid move retained an old-path removal and checked TypeScript postimage; the invalid one blocked settlement without replay. The first run timed out during setup, and an intermediate test reused a deleted working directory; the final separate cases passed. Logs: `agent-output/source/moves/` (`full`, `final-types`, `focused`, `guest3`, `audit`). This targeted VM check is not a new full VM release gate.

## Incident follow-up — attribution by boundary

Read-only comparison of the decoded, redacted `untrustedDebugEvidence.execution.program` and `output` fields, not the enclosing JSON. These are private diagnostics, not authenticated launch evidence. All selected failures were on `alibaba/deepseek-v4.1-flash-1214`. Each retained execution program had zero physical line breaks. The table reports literal backslash–n pairs and longest shared contiguous text in characters; no source is reproduced.

| Run | Literal pairs | Shared / program length | Diagnostic |
|---|---:|---:|---|
| `run_4d1bcde9` | 241 | 8689 / 8689 | continuation syntax error |
| `run_f505178b` | 1174 | 44225 / 44225 | continuation syntax error |
| `run_f39f794f` | 826 | 28424 / 28424 | continuation syntax error |
| `run_0b3ed3b4` | 448 | 14294 / 14294 | continuation syntax error |
| `run_b11e2b3e` | 881 | 52718 / 52729 | masked, probable only |

The first four diagnostics echo the complete retained command. A display-only JSON escape does not explain the errors. Earlier checks in those attempts preserved physical line breaks. The fifth also had a failed single-line check with 491 literal pairs. In the inspected baseline `f61f30a`, `scripts/vm_proposal.py` checks the decoded arguments for equality, `scripts/vm-tools.mjs` returns the submission arguments unchanged, `scripts/vm_broker.py` assigns the program directly to the execution command, and `lib/vm/guest.py` passes it to Python. `scripts/vm_evidence.py` redacts the request command, not the raw model output. This favors an already escaped submission over a guest transformation, but does not establish which producer introduced it or prove the historical installed version. Proposal validation checked format, not Python syntax.

No original raw arguments were found in the selected retained evidence, graph events or matching Legal Assistant session records. Attempt directories were gone. Distinguishing provider generation from adapter encoding would require original pre-decoding evidence. Do not infer replay safety, recover a launch or blame a model from these traces.

## Overview

A worker may submit Python that looks like several lines of code but contains literal backslash–n pairs instead of line breaks. Python rejects it before it can perform the task. Today the operator can see a generic guest failure followed by an ambiguous launch rather than the actionable syntax error. Increasing the timeout cannot fix malformed source.

The goal is to preserve valid code exactly, find and fix the first boundary that introduces malformed source, and let the same worker correct a bad submission once **before launch**. Never solve this by replacing every `\n`: the same characters are valid and intentional inside many Python strings.

### Scope: worker programs versus project files

Source fidelity applies to every language. Wave currently runs Python 3.12 worker programs even when they produce other languages. Check the executable submission before launch and separately validate the resulting changed source files before accepting a candidate. A valid Python worker can generate invalid TypeScript. That second failure is **after execution**: repair the candidate through the normal workflow, never replay the worker as a preflight correction.

Wave performs automatic checks in isolation. Operators may also install and run checkers manually on the host. Installation scope (this project or global) and destination (Wave, host, or both) are independent choices. No install or host check is authorized by this document.

### Incident evidence and limits

The following are selected Legal Assistant incidents, not an overall failure rate. Identifiers are run prefixes. The evidence is private; build synthetic regression fixtures, not copies of user source or raw provider transcripts.

| Run prefix | Retained observation |
| --- | --- |
| `run_4d1bcde9`, `run_f505178b`, `run_f39f794f`, `run_0b3ed3b4` | No physical newlines in the retained program; `SyntaxError: unexpected character after line continuation character`. |
| `run_b11e2b3e` | Redacted program with no physical newlines and 881 literal backslash–n pairs; partially redacted syntax diagnostic. Likely the same pattern, not proven. |
| `run_615c9279` | `AssertionError` at execution time. Not a syntax failure. |
| `run_b31f81f9` | Reviewer provider stream failure. Not a Python failure. |

All selected guest failures also showed ambiguous launch during settlement. `extensions/pi-agent-wave/scripts/vm_broker.py` records the execution result then raises on nonzero status; `extensions/pi-agent-wave/lib/vm/replay.py` can report an ambiguous launch when collection cannot recover a completed tree. **Unknown:** whether the provider, adapter, Wave transport or evidence rendering introduced the escaping. A displayed JSON escape is not proof of corrupted source. A syntax diagnostic after launch is not proof that replay is safe.

## Goals

- Identify the first divergence using the actual provider-to-guest path. Fix Wave-owned transformations there, not downstream symptoms.
- Reject malformed executable source before launch and check changed project source before acceptance. Preserve valid bytes for all languages, including those without validators.
- Demonstrate Python, JavaScript, TypeScript and shell in the first release. Support additional languages through the same checker contract without granting new worker execution rights.
- Offer at most one automatic correction within the existing allowance, without widening authority or hiding the original cause.
- Prove the fix offline. Plan a separate, optional comparison of two coding models, subject to future approval.

## User stories

### US-001: Locate and fix the first faulty boundary

**Description:** As a maintainer, I want to distinguish invalid model output from transport damage so that the fix addresses the real cause.

**Acceptance criteria:**

- [x] Start with a failing offline regression for each reproduced defect. Replay synthetic native tool calls and JSON proposals through actual proposal parsing, broker handling, request serialization, guest decoding and evidence rendering. Compare `run_check` with `submit_changes`.
- [x] For each fixture record the expected logical source and first divergent stage, or explicitly record no divergence. Compare decoded values, not the printable representation of an enclosing JSON string. Include an intentionally malformed proposal and an intentionally corrupted transport control.
- [x] Fix any proven Wave corruption at its first boundary. If the decoded provider submission is already malformed, improve the source-format instructions and use US-002/003; do not claim a provider defect from synthetic data. If only display is faulty, fix the display separately. Report unresolved historical attribution honestly.
- [x] Prove that the same logical source arrives unchanged across supported paths, including valid literal escapes. Run typecheck and applicable lint.

### US-002: Validate executable source before dispatch

**Description:** As an operator, I want malformed source rejected before Wave records a launch, so that a routine syntax mistake cannot strand the run.

**Acceptance criteria:**

- [x] Validate authorized check and final program fields using the execution contract’s declared language after schema and permission checks and before their execution claim. Use bounded, isolated, parse-only or compile-only validation matching the target runtime (currently Python 3.12). Never infer the worker language from files being edited. Never run model code on the host. No user statements, imports from the submitted program, workspace writes, service calls or execution journal claims during validation.
- [x] Bind validation to the exact source and current assignment. If the source changes after validation, refuse execution. Test a valid program containing a side-effect sentinel and an invalid program with a valid-looking prefix; neither sentinel fires during preflight.
- [x] Accept single-line source, multiline source, CRLF, Unicode, escaped quotes, raw strings, regexes, embedded JSON and strings containing literal `\n`. Reject invalid indentation, malformed escapes outside strings, incomplete syntax and compile-time errors. Newline counts alone never decide validity.
- [x] Validator timeout, resource exhaustion, missing compatible validator or an unverifiable result blocks safely as infrastructure failure, not model syntax failure. Do not reinterpret read-only empty programs or non-source operations. Run typecheck and applicable lint.

### US-003: Correct once without replaying work

**Description:** As a developer, I want the original worker to fix a rejected submission automatically when Wave knows that submission never ran.

**Acceptance criteria:**

- [x] Only an authenticated preflight syntax rejection with positive evidence of no execution claim for that submission may request correction. Use the existing single correction allowance shared with proposal-format corrections; honor all narrower frozen policies, deadlines, cancellation and check budgets.
- [x] Send a bounded diagnostic with category, safe line/column when available and guidance to submit complete Python source using the tool’s encoding exactly once. Request a full replacement for the rejected field through the same proposal path. Retain the same model, attempt, task, ownership and permissions.
- [x] Reapply schema, authorization and preflight to the replacement. Invalid → valid executes only the corrected submission, once. Invalid → invalid or already-spent allowance terminates with the cause visible, no execution and no candidate. Do not repeat previous checks, commands or services.
- [x] Prove durable debit before correction, including competing consumers, interruption and restart. Missing or ambiguous evidence cannot authorize a second correction. A post-launch error, assertion, provider disconnect or journal ambiguity never qualifies via this path. Run typecheck and applicable lint.

### US-004: Preserve primary failure and safe recovery state

**Description:** As a supervisor, I want to see what broke and what Wave can safely do next without opening private logs.

**Acceptance criteria:**

- [x] Compact and expanded status, retained failure evidence and completion notifications distinguish preflight rejection, validator failure, executed guest failure and provider failure. Show the primary cause, phase, correction use and permitted next action consistently.
- [x] For preflight rejection, show “not executed” only when proven. For executed failures, retain any verified failure category alongside separate settlement uncertainty. Never suppress genuine `journal.ambiguous-launch`, fabricate a tree or allow retry because a traceback resembles a syntax error.
- [x] Demonstrate that a corrected success retains the initial rejection as history, not as the terminal failure. A failed correction reports the last failure and preserves the first cause. Legacy records without proof remain unknown.
- [x] Test redaction with planted secrets, source excerpts, filenames, malicious exception strings and provider commentary. Public diagnostics contain only allowlisted metadata; no raw source, prompt or exception text. Run typecheck and applicable lint.

### US-005: Prove the complete workflow offline

**Description:** As a release owner, I want repeatable tests demonstrating that recovery improves without weakening isolation or decision gates.

**Acceptance criteria:**

- [x] Run the matrix below using temporary Pi homes, repositories and real run storage. Exercise actual supported adapters with deterministic offline inputs, the broker, pinned isolated guest path, journal, settlement and operator projection. Label parser-only checks separately; do not claim live provider compatibility.
- [x] Assert launch counts from independently observed execution evidence, not just worker summaries. Verify no duplicate candidate, unexpected file changes, budget resets or automatic graph acceptance. Prove a valid corrected build still requires normal integration, review, test and audit.
- [x] Update both READMEs and `AGENTS.md` with the workflow, limitations and safe recovery examples. Record reproducible commands, revisions, environment, outcomes and unsupported cases. Run all quality gates.

### US-006: Prepare a separately authorized two-model comparison

**Description:** As an operator, I want to know whether changing coding models would reduce malformed submissions after the transport is fixed.

**Acceptance criteria:**

- [x] Deliver an offline-tested experiment plan and scoring sheet. Compare the incident coding model `alibaba/deepseek-v4.1-flash-1214`, if available, with a second operator-approved coding model. Do not change production routing. Record model availability and any adapter differences before requesting approval.
- [x] Freeze identical synthetic tasks, expected outcomes, prompt, source fixtures, Wave revision, guest image, tools, correction limits, time limits and repetitions. Balance run order and separate first submissions from corrected results. Include literal escapes, nested JSON, multiline edits and a valid one-line control.
- [x] Dry-run the scoring process with fake responses. Report raw counts and denominators per model for first-pass syntax failures, transport changes, corrections, successful tasks, runtime failures, provider failures and inconclusive runs. Record latency and credit cost separately. Do not confuse syntactically valid code with correct code.
- [x] **Stop before live calls.** Present both exact model IDs, data sent, task and repetition counts, estimated cost, hard spend cap and stop conditions for explicit approval. Live execution is a later decision, not a prerequisite for shipping the fix. No automatic provider substitution.

### US-007: Check generated files across languages before acceptance

**Description:** As a maintainer, I want Wave to catch malformed output even when the program generating it succeeded.

**Acceptance criteria:**

- [x] Define a common checker contract: language, dialect, supported extensions and file markers, pinned version and provenance, compatible runtime, safe syntax-only invocation, resource limits and normalized result. Use trusted configuration, not commands supplied by the diff. Resolve ambiguous dialects explicitly; never guess an executable from a filename or run a shebang.
- [x] Check the exact final bytes of added, modified and renamed source files in the authorized candidate delta before acceptance. Do not follow symlinks, execute project startup files, load untrusted plugins or run package lifecycle hooks. Account for deletions, binary data and unidentified files separately. Do not treat unknown source as passed.
- [x] Exercise valid and invalid Python, JavaScript, TypeScript and shell fixtures in a single mixed-language change. Include module versus script syntax, TypeScript-only constructs, shell dialects, nested quoting and embedded source. Demonstrate another language via a synthetic adapter without changing the orchestration logic.
- [x] Bind results to candidate revision, file identity, content, checker version, options and dialect. Recheck after changes. Invalid output blocks acceptance and identifies the file and safe location; use existing repair gates. Checker infrastructure errors are not source defects. Never consume a preflight correction for these failures.
- [x] Preserve independent review restrictions and existing project gates. Syntax success does not imply a successful typecheck, build or test. Run typecheck and applicable lint.

### US-008: Ask before installing a checker and remember its scope

**Description:** As an operator, I want to choose where a missing checker is installed and whether it is available only in this project or globally.

**Acceptance criteria:**

- [x] Detect compatible installed tools separately for Wave and the host. Reuse an approved compatible installation without reinstalling. If a checker is missing, show affected files, language, reason, trusted package source, exact version, destination paths, network or privilege needs and proposed changes. Do not execute discovered host binaries merely to detect them.
- [x] Ask **“Install for this project only, install globally, or not now?”** and **“Where: Wave only, host only for manual use, or both?”** Show the combined effect before consent. Allow use of an existing host checker or manual setup without installation. Batch duplicate requests; never treat silence or headless operation as consent.
- [x] On approval automatically install exactly the approved checker and scope using a trusted operator-side installer. Project scope persists only for that repository; global scope persists across projects for that user. Host-global must make the CLI available outside Wave. Display any machine-wide changes separately and require explicit authorization; never silently elevate privileges, edit shell startup files or modify tracked manifests.
- [x] Use verified pinned packages, not repository-provided installers. Keep VM tools in approved isolated profiles and host tools in the selected host toolchain. A host installation does not grant VM access. Do not mutate frozen runs or rebuild on dispatch: if a new profile is required, explain and request a fresh run. Respect offline policy and existing installation safety rules.
- [x] Persist the verified installation and scope. Project settings take precedence over global defaults. Reconfirm version, source, permission or scope changes. Support listing and removing Wave-managed installations without removing pre-existing tools or breaking other projects. Report partial success separately for each destination; never claim installation from an exit code alone.
- [x] Test both scopes and all destinations, cross-project isolation, reuse, denial, unavailable package, offline mode, concurrent requests, partial failure and cancellation in disposable environments. No real host changes in automated tests. Run typecheck and applicable lint.

### US-009: Support manual checks on the host

**Description:** As a developer, I want to run the same syntax check myself from a terminal, including when I already have the tool installed.

**Acceptance criteria:**

- [x] Display a copyable, safely quoted host command, working directory, expected version, dialect, options and target files. Use the project-local executable when selected and the host CLI for global scope. Show how to verify the installation manually. Test paths with spaces and filenames beginning with a dash.
- [x] When the reviewed revision differs from the host working tree, identify the mismatch and explain how to check the correct revision. Do not silently run the command, change the checkout or claim equivalence between different versions or files.
- [x] Record manual results separately as operator-reported, not authenticated VM evidence. A manual result cannot replace mandatory automated gates. If installation is declined, unavailable or pending, show which checks are missing; block required checks, retain optional checks as unchecked and continue to enforce existing project gates.
- [x] Demonstrate manual commands for every initial language in a disposable host-like environment, including reuse of an existing checker without installation. Run typecheck and applicable lint.

**Delivery order:** Define the shared language contract before implementing validators. Include US-007 through US-009 in the US-005 end-to-end proof. US-006 remains a separately approved experiment plan.

## Functional requirements

1. **FR-1 — Source fidelity.** Treat source in every language as opaque bytes after decoding each documented transport layer once. No global unescaping, newline substitution, quote repair, heuristic re-decoding or execution of a guessed alternative.
2. **FR-2 — Evidence.** In controlled fixtures compare exact logical source bytes at each boundary. In real runs retain only policy-approved bounded metadata, respecting redaction and private evidence boundaries. Never use worker prose as launch proof.
3. **FR-3 — Validation.** Parse or compile the exact submitted source under the declared grammar and resource limits. Separately validate generated source against its own language and dialect. Validation is not a security sandbox, a behavioral test or authorization to execute.
4. **FR-4 — Correction.** The single automatic correction is an in-attempt proposal correction, not a new graph attempt, model fallback or additional budget. When an earlier correction has consumed the allowance, stop. Retain existing check accounting and stricter mode-specific limits.
5. **FR-5 — Launch safety.** Preserve the existing journal’s at-most-once protection. Absence of a completed tree is never proof of non-execution. Do not replay old ambiguous runs or treat a failed guest as a successful candidate.
6. **FR-6 — Diagnostics.** Keep the earliest verified primary cause distinct from secondary settlement errors and historical events. Show actionable safe information without requiring access to raw code.
7. **FR-7 — Experiment isolation.** Offline tests must work without credits. Live comparison requires separate approval and cannot silently affect default model selection.

8. **FR-8 — Extensibility.** Keep transport, budget accounting and reporting language-neutral. New checkers must declare supported syntax, safe invocation and version compatibility. Adding a checker never adds a new executable worker language.
9. **FR-9 — Installation consent.** Ask for project versus global scope and Wave versus host destination. Install automatically only after explicit, scoped approval. Never fall back to a different destination, package or scope on failure.
10. **FR-10 — Manual operation.** Support host CLI use independently of Wave automation. Distinguish unchecked, manually reported, automatically verified, invalid and infrastructure failure in status and handoff evidence.

## Offline acceptance matrix

Counts below refer to execution of the submitted program, not isolated validation or earlier unrelated checks.

| Scenario | Required outcome |
| --- | --- |
| Valid source including intentional escapes | Exact source preserved; normal single execution, no correction |
| Malformed source, eligible replacement valid | Original never launched; one correction and one corrected execution |
| Malformed twice or allowance exhausted | No execution, no candidate; terminal syntax diagnostic |
| Validator unavailable or deadline expired | No execution or new correction; explicit infrastructure or deadline status |
| Authorized source differs after validation | Refuse changed submission; report integrity failure |
| Runtime assertion or nested compilation fails after launch | Execution failure; no preflight correction or replay |
| Crash after launch claim, missing completion proof | Preserve ambiguity; no automatic replay |
| Provider disconnect | Provider failure remains distinct; no syntax correction |
| Restart after correction debit | No duplicate correction or launch; respect retained state |
| Read-only review or non-source operation | Existing behavior and permissions unchanged |
| Valid worker generates invalid TypeScript | Worker ran once; candidate blocked, no preflight replay |
| Mixed-language edits with valid literal escapes | Exact bytes preserved; checker and result recorded per file |
| Missing checker, approval for host only | Host CLI available at chosen scope; no VM pass inferred |
| Missing checker, approval for both destinations | Verify each independently; reuse only at approved scope |
| Declined or unavailable checker | Explicit unchecked status; mandatory checks remain blocking |

## Non-goals

No timeout increase, model switch, general retry redesign, automatic correction of runtime bugs, weakening of VM isolation, worker access to host tools, automatic execution of submitted code on the host, blanket journal reset, unrelated provider-stream fix or recovery of previously cancelled runs. No live model calls in this work order.

## Technical considerations

Trace `extensions/pi-agent-wave/scripts/vm-tools.mjs`, `extensions/pi-agent-wave/scripts/vm_proposal.py` and `extensions/pi-agent-wave/scripts/vm_broker.py` through `extensions/pi-agent-wave/lib/vm/guest.py` and `extensions/pi-agent-wave/lib/vm/replay.py`. Reuse existing proposal correction accounting, authorization and status projections. Check `extensions/pi-agent-wave/test/proposal-replay.test.ts` and `extensions/pi-agent-wave/test/support/vm/test_replay.py` before adding fixtures. Avoid parallel parsers with different semantics. Keep the first-boundary fix, correction policy and operator diagnostics independently reviewable.

## Success metrics

Every valid fixture preserves source exactly. Every invalid preflight fixture has zero original execution launches. No fixture exceeds the single shared correction allowance. No post-launch or uncertain case receives automatic syntax recovery. Every failure fixture reports its verified primary cause or explicitly states that it is unknown. Every initial language has valid and invalid output fixtures. No unapproved installs, scope leaks or manual-to-automatic verdict conversions occur. The comparison plan is reproducible without live spend.

## Quality Gates

For implementation, from the repository root with the documented prerequisites:

```sh
npm --prefix extensions/pi-agent-wave run typecheck
extensions/pi-agent-wave/scripts/test-isolated.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/*.test.ts
git diff --check
```

## Open questions

- Which boundary first changes the logical source, if any? US-001 must answer for reproduced fixtures; historical evidence may remain inconclusive.
- Which second model, repetitions and spend cap should be approved? Decide only after the offline plan is available. This does not block the Wave fix.
