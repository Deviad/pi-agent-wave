# Handoff: prevent tool caches from invalidating worker edits

**Isolation follow-up (working tree based on `788f399`).** The 24 failures in `suite-final.log` are resolved. View, doctor and command tests supply temporary routing and model files; the fake Herdr launcher exercises credential preflight against synthetic credentials in its own home. No operator routing or login required for these cases. `agent-output/ruff/fix.log`: 61 passed, none failed or skipped. `agent-output/ruff/suite-routing-fixed.log` (isolated suite with scratch outside `/tmp`): 818 tests, 806 passed, 0 failed, 12 skipped. Typecheck and `git diff --check` passed.

**Scope:** reproduce the cache bug and check for similar defects in Wave’s launch, isolation, settlement and cleanup paths. The review and replanning history below is context, not part of this fix.

**Cache audit (working tree based on `e144d60`).** Running `mypy sample` reproduced rejection of an owned edit because `.mypy_cache/` contained unowned databases. Writable launches now override inherited `MYPY_CACHE_DIR` with private attempt storage. Cold and warm launches, including a replacement, retain the edit. The wrapper variable alone does not control direct import-linter or Grimp calls.

Evidence under `agent-output/ruff/`: `mypy-red.log` (before), `mypy-focused.log` (50 passed, 0 failed, 0 skipped with inherited cache settings), `suite-mypy.log` (814 tests, 776 passed, 25 failed, 13 skipped). With routing and catalog supplied, `routing-check.log` records 60 passed and one Herdr launcher test blocked at Codex credential preflight in the isolated home. The AgentFS boundary test passed with `PI_TEST_SCRATCH` outside `/tmp` (`boundary-private.log`). No live provider run.

## Module and virtual-environment checks (base `e144d60`)

`agent-output/ruff/module-red.log` reproduced the coverage XML bypass. Writable attempts now supply a private `[xml]` overlay via `COVERAGE_FORCE_CONFIG` on versions that support it. An explicit `-o` still wins. Import-linter invoked outside the supplied PATH still needs `--no-cache` or `--cache-dir`; the worker instructions say so. No generated path is exempt from ownership checks.

`suite-final.log` (scratch outside `/tmp`): 818 tests, 782 passed, 24 failed, 12 skipped. The cold and warm cases passed with module, absolute executable and replaced PATH coverage invocations, as did deliberate-write controls and installation rehearsal. The fixture now logs inside the granted attempt instead of relying on `/tmp` pass-through. `routing-final.log`: with catalog and routing supplied, 60 passed and the Herdr launcher case remained blocked by missing isolated Codex credentials. `bun.log`: 50 passed, 0 failed. Typecheck and package dry runs passed. Not a clean full-suite result.

## Follow-up: direct commands and other toolchains

On the working tree based on `e144d60`, direct `lint-imports` and `coverage xml` wrote `.import_linter_cache/` and `coverage.xml` despite the supplied environment. The writable launch PATH now defaults import-linter to no caching and redirects coverage XML even with `-q` or `--fail-under`; explicit `-o` still wins. The launch script retains inherited pytest options while disabling the cache provider. Absolute paths, module calls and PATH replacement can bypass this. The regression cases no longer need an opt-in flag.

`agent-output/ruff/direct-red.log` records missing private XML before the change. `direct.log` records 14 passed, 0 failed, 0 skipped with real AgentFS and a local ACPX double. `suite-direct.log`: 814 tests, 776 passed, 25 failed, 13 skipped. `direct-routing.log`: 60 passed and one missing Codex credential in the isolated home. `direct-boundary.log`: the credential boundary passed outside `/tmp`. No paid adapter proof.

Disposable project probes outside AgentFS: incremental `tsc --noEmit` created `tsconfig.tsbuildinfo`; `cargo check --offline` created `target/` and `Cargo.lock`. `--tsBuildInfoFile` and `--locked --target-dir` respectively kept the second workspaces clean with an existing lockfile. These are check-time options, not blanket changes to builds. Minimal npm test, Go test (no test files) and Ruby script probes showed no extra top-level files. These samples do not cover arbitrary project scripts.

Independent review follow-up (`agent-output/ruff/`, same base): `flags-red.log` reproduced the flagged command writing `coverage.xml` before settlement. After the fix `flags.log` records 32 passed, no failures or skips. A separate disposable coverage run below threshold still returned 2 and wrote only private XML. `suite-flags.log`: 814 tests, 776 passed, 25 failed, 13 skipped, including a passing installation rehearsal. With routing supplied (`flags-routing.log`, 60 passed, one blocked by missing isolated Codex credentials) and scratch outside `/tmp` (`flags-boundary.log`, one passed), only credential preflight remained blocked. This is not a clean full-suite pass.

## Where the feature actually stalled

All examples refer to legal-assistant build `run_cef4119a-3268-4ee9-bd79-8f2c2006823f`. Use these as regression scenarios, not commands to replay against the live run.

| Observed blocker | Intervention and outcome | Required Wave behavior |
| --- | --- | --- |
| Ruff, then import-linter, wrote unowned cache files. Collection retained no candidate; cleanup also failed to confirm closure. | Manual collection, retry, operator decision and a local script edit. See evidence below. | Prevent generated writes before dispatch. Preserve the first failure separately from cleanup. Recover a known tooling failure without treating arbitrary unowned writes as safe. |
| Review `op_e4f2ad5a-424e-4bd5-829f-ba1d11350008` returned `FAIL`. Dispatch of class-rule repairs refused overlap with Wave’s own applied, uncommitted `tests/architecture/test_class_rules.py`. | The operator authorized local checkpoint `cc113e0`. All commit hooks passed. Replacement then ran; the host reran the class rules with an exported Git index and all 10 tests passed. | Continue from a verified run-owned snapshot without requiring a user-branch commit. Passing hooks alone did not resolve the review. |
| The architecture retry settled, but the original task required behavior contradicted by review and limited ownership to `.importlinter` and `scripts/check-architecture.sh`. | Candidate `a2ad36167c86bfa0b3b6fdc58af895af6c853367dfa255e8974e2b70651d23cf` reported comment-only contract changes and restored the old cache default. I rejected it **before integration**. The graph entered `awaiting_user`. | Detect unsatisfiable instructions and missing ownership before dispatch. Replan affected work from the review, not the original prompt alone. Preserve the verified no-cache fix. |

The host independently listed only `legal_assistant.search` in Grimp’s graph. The worker could demonstrate the missing submodules but could not edit their package markers. The script still returned success without the solution profile. Repeating the same task cannot establish coverage of the missing implementation. The review also called for intra-feature cycle checks, a shell-compatible Docker wrapper and changed-line coverage against outgoing revisions rather than a clean `HEAD` comparison. These obligations remain open; the class-rule repair must not be lost.

## Historical recovery proposal (outside the cache fix)

1. **Keep a durable list of unresolved findings.** On accepted review `FAIL` or a failed test gate, record each finding with its reproduction, expected behavior, affected paths, evidence and required regression check. Compare it with the original user objective, effective slice instructions, current verified edits and ownership. Carry forward successful unrelated slices. Never turn a finding into a pass merely because it was outside a worker’s scope.
2. **Plan repairs, not identical retries.** Before relaunch, detect contradictions such as “keep profile absence successful” versus “fail when absent”. Have the planner produce a versioned amendment linked to the original plan, verdict and base hashes. Supersede stale implementation instructions explicitly. Split discovery, cycle enforcement and hook repairs where needed. Reassign only the minimum non-overlapping paths inside the authorized feature; serialize shared-file changes and refresh dependent docs last. Validate new ownership, preserve frozen model policy, inputs, service permissions and budgets. Never grant the whole repository. An implementation choice can change; user constraints cannot.
3. **Provide a safe base for successive edits.** Prefer an isolated run workspace with journaled snapshots of accepted integrations. Before replacement, verify the recorded base, index and file hashes, distinguish run-owned edits from user changes, and include supervisor fixes only with recorded provenance and matching bytes. Bind each attempt to its snapshot. Reject stale candidates and protect concurrent edits. Reconcile back through verified integration with rollback; never auto-commit, stash, reset or overwrite the user’s work. A private snapshot is not permission to commit or push.
4. **Recover by failure type.** A preparation blocker spends no provider retry. A capture failure with a retained candidate resumes decision, not execution. Without a candidate, preserve diagnostics and verify cleanup or isolation before replacement. A recognized tool-cache failure may trigger a bounded, policy-approved environment correction and a fresh attempt through the graph; never integrate an invalid overlay. An exited candidate that reverses an accepted fix needs rejection and replanning, not model failover. Record what changed before each retry. A retry reason alone does not change the environment or prompt.
5. **Resume durably and finish.** After a worker result or supervisor restart, reconcile the recorded operation and candidate once, honor retry timing and joins, and advance through the supported graph transitions. Detect repeated failure fingerprints; split or simplify instead of looping or resetting counters in a new run. Re-run each negative reproduction and the normal gates on the final integrated bytes, including authorized host-only checks. Require independent review and the graph’s test verdict. Report remaining blockers explicitly; never infer completion from green checks that omitted the failing path.

**Escalation boundary:** ask only for a real user decision (conflicting user requirements, new authority, unavailable credentials/resources, or irreconcilable user edits). If safe recovery is exhausted, park with the evidence, preserved work and smallest needed decision. Do not silently relax isolation, grant host access, increase budgets or manufacture operator approval. Routine recovery should not display a retry picker.

## Original Ruff incident

**Earlier cache test results.** On the working tree based on `e144d60`, `agent-output/ruff/red.log` records both cache trees rejected before the launcher change. `agent-output/ruff/suite.log` records the isolated suite with Python tooling enabled (814 tests, 776 passed, 25 failed, 13 skipped). Failures: acpx-doctor, agentfs-sandbox, commands, live-view, runtime-watch and turn-end-visibility; the isolated home lacked model routing; not all failures diagnosed. After adding a synthetic transient predecessor for the warm worker and replaying successful collection, `agent-output/ruff/focused.log` records 50 passed, 0 failed, 0 skipped. The launched worker uses a local ACPX double, real AgentFS and Python tools, a sample wrapper and a synthetic package, not the live application. The warm replacement tests inherited protection, not automatic recovery from an unowned write. No paid provider proof.

**Historical incident.** A legal-assistant worker lost its entire candidate because Ruff wrote outside the slice’s owned paths. The audit was right to refuse the changes. Prevent the writes at launch rather than weakening settlement. The replacement succeeded without a launcher change. This does not establish a permanent fix.

## Incident and evidence

- Build `run_cef4119a-3268-4ee9-bd79-8f2c2006823f`, implementation `op_b65c52df-eb64-4bac-98e6-6c5d9ac6335b` (`quality-settings`), attempt suffix `implementer:0:0:alibaba/deepseek-v4.1-flash:pi`, Herdr.
- The original graph notification reported `runtime settlement failed: AgentFS contains unowned changes: .ruff_cache/0.17.6/10346005167663824387, .ruff_cache/0.17.6/10355186526697899554, …`. It also reported `cancel-acpx.sh` exit 1, with neither cancellation nor close confirmed. Treat cleanup as a separate observation, not the cause of the writes.
- The notification named `~/.local/share/delegate-graph/evidence/run_cef4119a-3268-4ee9-bd79-8f2c2006823f/failure-op_b65c52df-eb64-4bac-98e6-6c5d9ac6335b.json`. On inspection its `reason` was `attempt aborted before cleanup`; it did **not** contain the Ruff paths. Keep the notification excerpt above. Investigate whether the original settlement reason survives cleanup and repeated collection. Do not edit the live store or evidence.

## How I tackled it

1. The original task already required a per-command environment prefix including `RUFF_CACHE_DIR="$C/ruff"`, with `C="${TMPDIR:-/tmp}/legal-assistant-checks"`. It did not prevent the incident. I could not establish which command wrote the cache or whether it inherited the prefix. This shared temp location is not an isolation boundary.
2. I retried capture with `op=collect`. It returned `processState: failed`, `candidateId: null`, `acceptance: unavailable`. Nothing from that attempt was integrated.
3. I requested `op=retry`, mentioning `RUFF_NO_CACHE=true` and cache redirection in the reason. The result was `exhausted: true`, `awaiting_user`. A reason is **not** an environment change.
4. After explicit operator approval I used `op=resolve decision=retry`, then `op=next` and `op=dispatch` with the same frozen policy and model, model attempt 0, transient attempt 1, `operator-approved-retry`. Dispatch confirmed `running`. No launcher change was made. Do not replay these operations as a reproduction.
5. The replacement retained candidate `edc6d996f4fd32cd1b8054ee5885745c1782fc6caa17334d6907aaeb9338329e`. I integrated it, reran `uv run --offline --locked pytest -q tests/test_quality.py -p no:cacheprovider` with `RUFF_NO_CACHE=true` on the host (3 passed), and accepted the slice. The worker reported using the cache prefix; the successful capture does not prove which environment the failed attempt used.

## What I verified separately

With legal-assistant’s Ruff 0.17.6, I used three fresh disposable directories, each containing only `a.py` with `x = 1`. I ran `ruff check .` and `ruff format --check .` in each, exporting the indicated setting for both commands. All checks exited 0.

| Environment | Files observed after both commands |
| --- | --- |
| Default | `.ruff_cache/` appeared beside `a.py`, including a versioned cache file. |
| `RUFF_NO_CACHE=true` | Only `a.py` remained. |
| `RUFF_CACHE_DIR` pointing to a separate disposable directory | Only `a.py` remained; cache files appeared in the designated directory. |

This proves a local mitigation for this version, **not** propagation through ACPX, AgentFS, pytest or a retry. Test actual writes, not just the help text or exit status.

## Recurrence: import-linter, not Ruff

The same build lost `import-boundaries` operation `op_6b080757-bca7-41e9-8f03-174fb89234bb` during the review fix. AgentFS reported unowned `.import_linter_cache/` files, including `243d504289c8bd990272684c2be58afd919750de.data.json` and its `.meta.json` companion. Cancellation and close were again unconfirmed. Manual collection retained no candidate; retry returned `exhausted: true`, `awaiting_user`.

Before mitigation, host `scripts/check-architecture.sh:19` passed `--cache-dir "${IMPORT_LINTER_CACHE_DIR:-.import_linter_cache}"`. The installed `lint-imports --help` also lists `--no-cache`. The exact writer is unknown. A Ruff-only fix will not cover this case. Extend the disposable-worker tests below to run both the script with private external scratch and direct `lint-imports --no-cache`. Do not assume the script’s environment variable controls direct calls. Verify no overlay writes and retain the deliberate unowned-write negative control.

Local mitigation: I reproduced cache creation in a disposable copy of `cc113e0`, then changed the legal-assistant script to default to `--no-cache` unless a nonempty `IMPORT_LINTER_CACHE_DIR` is provided. In disposable copies the default created no cache, an existing cache retained only its sentinel, and an explicit external directory received JSON. Host architecture checks passed. The replacement worker launched without another checkpoint. This is not a Wave runtime fix or proof of successful settlement.

## Proposed fix and acceptance checks

At checkout `e144d60`, [delegate_core.py](../extensions/pi-agent-wave/scripts/delegate_core.py#L1035) already sets `PYTHONDONTWRITEBYTECODE` and `PYTEST_ADDOPTS` for writable workers. See the [earlier Python cache handoff](handoff-cancellation-settlement-and-python-caches.md). Record the agreed behavior in [specification.md](../specification.md) before implementation and [product.md](../product.md) if operator policy changes.

Start with `RUFF_NO_CACHE=true` in that writable launch environment. Trace inheritance through the actual worker and test subprocesses. Prefer suppression to shared host scratch. If redirection is necessary, require private, attempt-scoped, non-exported storage and verify cleanup. Keep [runtime staging](../extensions/pi-agent-wave/lib/runtime-staging.ts#L82), ownership, ignored paths and [permanent failure classification](../extensions/pi-agent-wave/test/retry.test.ts#L56) strict. Do not allowlist `.ruff_cache`, all Git-ignored files or arbitrary tool output.

- [x] Reproduce before patching in a disposable graph store and repository: a writable worker owns one file, makes a valid edit, runs Ruff directly and via a pytest subprocess. Record the overlay and settlement result, not just the process exit.
- [x] After patching, repeat on a cold workspace and one with a pre-existing cache. Verify the owned edit is retained, no cache is created or modified in the workspace or candidate, and the host cache is unchanged. Check a fresh replacement attempt too.
- [x] Negative controls: separately write an unowned source file and a file under `.ruff_cache/` deliberately. Each must still reject settlement, identify the offending path and retain no candidate.
- [x] Verify a simultaneous close failure cannot obscure the original rejection in retained diagnostics. Repeated collection must not trigger a retry or claim successful cleanup.
- [x] Record the real worker evidence and run the repository’s isolated suite per [AGENTS.md](../AGENTS.md). See the isolated results above; the full suite is not green.

Live build `run_1a0beb41-a631-48bb-83ce-6f9e6895df8e` (base `e144d60`, modified measurement fixture): the implementer reported `WAVE_CACHE_CHECK_PASS` after Ruff, mypy, lint-imports and module coverage checks. Only `src/import.ts` changed in the disposable repository. I also ran the same verification script separately with the private tool settings and observed that marker. Review PASS, test GREEN, audit PASS; all five operations completed, zero retries, failures or post-settlement failures. The copied measurement driver exited 1 **after** terminal settlement because its local `store.ts` link was missing. Restoring that link and invoking `GraphStore.runtimeLedger` against the same temporary database recovered `agent-output/ruff/live/ledger-recovered.json`. Original driver result: `agent-output/ruff/live/run-runtime-v1-1.json`.
