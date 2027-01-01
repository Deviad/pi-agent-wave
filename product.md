# pi-agent-wave — Product Description

Manual ordinary repository implement dispatches may explicitly authorize edited renames with `renames: [{from, to}]`. Require both paths owned and a new destination. Validate destination bytes under the destination grammar. No general deletion, implicit move detection or carry-over grant.

## Run history, incident summaries and diagnostic replay

Every VM attempt keeps a chronological, redacted incident history by default so a developer or supervising agent can reconstruct what the worker was asked, what it tried, where it first had trouble, what feedback it received, what changed and what remains unknown — after success, failure, interruption, cancellation or before any final answer exists. Live and historical views share one projection and the same event IDs.

- Full attempt history, not last error: records assignment, model calls (including empty/failed/disconnected ones), responses, tool requests and outcomes, failed and successful checks, syntax validation outcomes with line/column, correction budgets and delivery, program boundary hashes, execution claims, settlement and cleanup. Earlier failures stay visible after recovery; a truncated or lossy record is explicitly marked incomplete with loss markers. Worker statements and operator reports are labelled as reported, distinct from observed actions; proposed writes are never shown as performed unless separately observed. Reasons never inferred from timing; unknown motives state "reason unknown".
- Source and submission identity: each program version (original, replacement, check, final) has its own logical submission ID, byte and physical-vs-literal newline counts and hashes at decoding, validation and execution boundaries. An earlier executed check is never shown as the failed final submission; first verified divergence (if any) and first trouble are reported separately from terminal failure.
- Reading history: human CLI (`scripts/wave-diagnostics.ts`) and read-only `delegate_graph op="diagnostics"` (`summary`, `events`, `event`, `diff`, `report`, `replay`, `replay-result`, `stats`) expose the same event IDs. Operators can filter by stage/severity/operation/attempt, follow live with stable cursors that stop cleanly, expand summary claims to event IDs, and inspect terminal failure links. Supervising agents on their own workspace's runs get only safe structured projections (no raw transcripts, credentials or private source). A separate Pi agent investigating another project's run in the Wave repository requires an explicit operator grant (expiry, optional workspace binding, scope, revocable) — a run ID alone grants no access, and unrelated, expired or revoked grants are denied on every page. Trace content is always treated as untrusted data, never instructions; the investigating agent (using the PRD skill) drafts `tasks/handoff-*.md` in its own checkout, never the failing worker and never the source checkout.
- Optional private traces and bounded retention: per-run private traces (`init` `diagnostics: { privateTraces: true }` with explicit operator authorization after seeing capture scope) retain redacted source versions and trace excerpts; summaries never contain source code excerpts. Both summaries and private traces default to 7-day retention from attempt termination and a finite default global storage cap of 256 MiB (per-attempt summary cap 4 MiB, private trace cap 16 MiB), all configurable and shown with usage and expiry. Under pressure, overdue data expires first, then oldest completed private traces, then oldest completed summaries; active streams are bounded with explicit loss markers. All files are owner-only outside the checkout, redacted before persistence and across chunk boundaries, and logging errors (including full disk) never affect worker success or retries. Deletion previews first and purges history, traces and derived replay copies while leaving mandatory graph evidence untouched and preventing active writers from recreating deleted data; tombstones survive restart. Old runs without captured history report `never-recorded` or `unavailable` honestly, never retroactive completeness.
- Replay isolation: offline replay (`wave replay ... --offline`) re-runs only AST compile-only syntax checks with recorded responses standing in for provider calls — no model calls, network, credentials, VM boots, code execution, budget consumption, graph mutation or candidate creation. Versions that are redacted, missing, expired or hash-mismatched return metadata-only inspection rather than guesses. Execution replay in a fresh offline VM requires separate per-execution interactive approval bound to exact attempt, preflight-verified program, snapshot, inputs, pinned image and limits — refuses denial, stale/changed identities, incomplete or merely untrusted debug evidence, and runs with no network, credentials, services or publication in a new disposable VM with cleanup verified. Reproduction results are stored separately and never alter verdicts, gates or retries.

## Worker read budget policy

New workers read frozen source under a per-run byte budget (default 128 KiB = 131072 bytes per attempt) instead of an arbitrary 8-slice total cap. Exact replays are cached and cost no extra budget; already-supplied slices in legacy snapshots are reused from prompt context at zero cost; budget and context-window limits return non-fatal budget feedback with remaining balances rather than crashing the worker; repeated no-new-information read requests warn first and then report a bounded repeat limit. Operators can override the budget at `init`/`preview` (`readPolicy: { repositoryBytes }`) or opt out (`readPolicy: false`); the value is frozen into the run definition at initialization. Independent `evidenceOnly` reviews and legacy unmarked runs keep the legacy 8-slice cap, and per-call batches remain at most 8 slices.

## Source reliability

Preserve decoded program text and candidate bytes without escape repair. Validate executable Python in isolation before launch. Only a proven unlaunched syntax rejection can spend the shared single correction; runtime and uncertain failures never qualify. Check generated source separately before acceptance, keeping manual host results distinct from mandatory isolated checks. Missing checkers require explicit project/global and Wave/host consent. No installation, model comparison or routing change is authorized by this policy. See `tasks/handoff-source-reliability.md` for delivery and verification requirements.

## Adversarial review by default

Every new build review, independent review and repair review challenges the solution against the original goal as well as its implementation. Reviewers use only authorized evidence. A complete, substantiated review may pass with minor notes; missing required evidence or any High or Medium finding requires FAIL. Invalid reports earn no verdict. The supervisor still decides, and testing and audit remain separate. Existing runs retain their legacy contract.

New adaptive builds allow three hours per implementation step, not per run. Steps share a bounded attempt budget. Earlier cancellation, provider failures and other resource limits still apply. Existing runs retain their frozen limits.

Adaptive implementation calls can also opt in to per-call deadlines (`adaptiveBuild.callPolicy`, contract in [tasks/prd-wave-call-deadlines.md](tasks/prd-wave-call-deadlines.md)). Each model request gets its own bounded lease inside the step clock, not a replacement for step or attempt budgets. When an ordinary call reaches its lease cutoff and cleanup is confirmed, Wave allows one bounded final submission with exploratory reads, checks and further corrections disabled; a late, invalid or extra-tool final reply stops the attempt with its typed cause instead of `validation.unknown`. Healthy coding responses measured above 90 seconds must not be cut off by trial defaults. Ordinary workers, other role families, progress side channels and clean-restart flows are outside this contract and remain unchanged (progress projection and alerts stay governed solely by the progress reliability contracts). `callPolicy` remains opt-in; existing and unmarked runs keep exact frozen behavior.

## Implementation-ready specifications

[Work order](tasks/prd-implementation-specifications.md): review the complete source and design together, but give each coding step only its own objective and applicable constraints. Specifications are enabled by default for supported new repository coding builds (automatic v2 projection on catalog-backed criteria, ordinary projection and branch builds, and explicit adaptive v1 builds). Operators opt out per run with `implementationSpec: false` at `init`, or require support with `implementationSpec: true`. Unmarked historical runs and non-repository/noncoding flows (research, operations, home mode, independent review) keep their existing protocol unchanged. One bounded correction per planning decision is shared between format and recipe errors and recorded durably under the run's evidence. On a marked review/test failure, repair binds to the retained report, selects affected units conservatively (never failing a gate decision on report phrasing), and directs the repair step to read the full report via `read_files`. No latency benefit is assumed; live latency experiments require separate approval.

Long-running workers keep accurate progress: status no longer disappears after call 16 or sequence 96, and telemetry never blocks or fails the worker. Status, watch, the agent list and worker tabs distinguish missing or historical evidence from current progress. They report observed completions, tool outcomes, remaining budgets and adaptive guidance without changing control. Anomaly notices are off by default; only the owning session may send a confirmed opening once per episode. A receipt means notifier acceptance, not that anyone read it. Without a notifier that orders acceptance with terminal publication, suppress notices even when opted in; the current Pi UI lacks this guarantee. Release and enabling notices are separate decisions (`tasks/prd-vm-progress-reliability-remediation.md`).

Approved public website reads skip robots.txt entirely. This preference does not grant access to new domains or override site access controls.

### Staged Pi integration

The operator can rehearse the public gateway locally with `/wave-web rehearse` without enabling web access or changing policy. The fixture proves local wiring, not live access or permission to submit.

### Offline integration rehearsal

Only selected pinned integrations can use the existing read and preview paths. Sharing is limited to accepted, released public evidence for named downstream operations. Upgrades confer no consent and disabling a capability must preserve receipts.

### Offline browser and submission rehearsal

Rendering requires demonstrable isolation. For supported public forms, operators preview the exact proposed effect and may deny it or approve one attempt. Lost confirmation requires manual reconciliation. Offline fixtures do not authorize a real browser, destination or submission.

### Phase 4: public reads

A public read requires both an explicit attachment and current operator policy. Gaps never imply zero matches. No discovery, browser or action is enabled implicitly.

### Capability integration

A replacement never receives fresh run capacity. An attached source may return public records only within the operator's approval and current policy; failed reads are gaps, not evidence that no results exist. Keep workspace and collection activation independent.

### Web policy: phase 3

Operators manage a persistent disabled-by-default web policy and exact host approvals through /wave-web. Only trusted operator interaction can grant access. No network activation in this phase.

### Agent capabilities: phase 2 (implementation target)

Workspace tools are opt-in. Preserve verified progress only after clean reconstruction and required checks. A checkpoint cannot advance a graph or authorize a worker.

US-004: An opted-in coding attempt can inspect and edit its own private file layer across checks. Command writes are disposable, even on failure. Until guest execution, sealing and recovery are proven together, keep this internal backend unavailable to providers.

Bind v2 inspection to the current assignment before launch and before each tool call. Replacement attempts receive fresh sessions, not inherited authority. No new external access, independent review tools or publication rights. Private workspace editing and verified checkpoint recovery require separate enablement and proof.

### Agent capabilities: phase 1 (implementation target)

As specified in `tasks/prd-agent-capability-platform.md` US-001–002, explicit `modelReadable: true` on named UTF-8 inputs opts new ordinary offline attempts into local v2 inspection. Workers can page approved inputs without spending guest checks and inspect retained output without rerunning checks. Unmarked files stay runtime-only. No web, workspace mutation, service or approval authority is added. Legacy attempts retain their limits.

### Automatic task decomposition (v2, staged activation)

Support a separate legal-assistant hook timer microtask with offline red/green proofs. Keep the generic timer unchanged. Never treat passing timer probes as a performance result or completion of US-001.

For `tasks/prd-automatic-adaptive-task-decomposition.md`, supersede opt-in, initial-implementation-only and no cross-attempt reuse **only for v2**. After offline qualification, a new compatible offline projection build defaults to automatic preparation. Operators can opt out or require it. Unsupported contexts get ordinary execution with a reason unless required. Missing proof, permission, scope or capacity blocks; it never grants an ordinary fallback. Keep the rollout switch closed until the matrix and package rehearsal pass. Rollback affects new preparations only. Historical runs and explicit v1 retain their contracts.

Use Markdown or prose unchanged. Account for each selected obligation by source location and approved proof, or report pending human evidence. Show the compiled plan before a supervisor accepts it. Simple work stays one step. Preserve dependent edits together, existing controller limits, graph joins, review, test, audit and publication. Only an operator may approve novel checks. Only authorized replacements with explicit replay permission may reconstruct verified private edits and must recheck them in clean offline guests. Repairs start on their own authorized base. Display decisions, progress and remaining work without granting authority, increasing spend or treating telemetry as proof. Offline results do not authorize a live pilot.

### Adaptive build steps v1 (explicit opt-in; default off)

New offline projection repository builds may opt in at initialization to sequential, independently checked steps inside writable `implement` slices only. No change to historical runs, other workers, independent fan-out or review/test/audit. A live stream is not recoverable progress. Default thresholds are 70% warning, 85% checkpoint request, 95% immediate handoff and 100% hard stop. Only an approved smaller partition of unfinished criteria can activate, within the original time, ownership, model and resource limits. Private verified checkpoints survive stalls until evidence pruning; they grant no authority and cannot be published. Only complete work with a valid final answer can enter ordinary candidate settlement. Apply only to initial implementations. Repairs use ordinary dispatch. Global activation is not approved.

Native VM replies can pair one tool call with one text block. Only the validated call can act; commentary is never a second proposal. Parallel calls remain invalid. JSON-only replies still require one text envelope.

Ordinary build review slice criteria: after the supervisor narrows or overrides a slice task with `op=decide payload.slices`, an ordinary review audits each slice against that accepted slice `task` and `ownedPaths` (superseding conflicting global or planner-proposed criteria that were narrowed away), instead of re-applying the raw global goal or unaccepted planner `criteria` to a narrower slice. On new marked ordinary repository builds, `implement` submission programs are also executed and checked (`py_compile` and owned `test_*.py` unit tests) inside the worker's own model session with up to 2 bounded repair turns before any candidate is produced, and the reviewer receives that verified `buildProof.submission` evidence; exhaustion (`submission.verification-exhausted`) is a permanent failure never auto-retried, never a fabricated candidate. Legacy unmarked, adaptive, `workspaceTools` and independent review runs are unchanged.

Verified submission loop: design in `tasks/design-ordinary-review-verification.md`, requirements and acceptance evidence in `tasks/prd-verified-submission.md` (implemented for marked ordinary non-adaptive builds; independent review, adaptive and `workspaceTools` runs and unmarked legacy runs keep their previous contracts).

Marked review proposal reports (`tasks/handoff-marked-review-report-proposal.md`): when a review run is bound to the frozen adversarial rubric, `submit_review` takes `report` as a typed JSON object with the 12 named keys (`binding`, `scope`, `goal`, `criteria`, `claims`, `areas`, `High`, `Medium`, `Low`, `risks`, `complete`, `recommendation`, each with its own schema type and description, no newlines/tabs in strings) and `verdict` (`PASS`/`FAIL`), not as a serialized string and not as an untyped array. Trusted broker code maps the named keys into the frozen 12-slot order and writes line 1 via compact `JSON.stringify`, line 2 `REVISION: <revision>` from the frozen attempt binding and line 3 `VERDICT: <verdict>`, then checks the result with the same `validateReview` that `op=decide` uses. The model never hand-builds a one-line JSON tuple inside a string or retypes the revision line. Failures give one targeted correction (`detail: review-report`) and record only closed, allowlisted `validateReview` field labels (`field`) in safe rejection history so a failing check is diagnosable without retaining reply text. Exhausted corrections report `proposal.invalid`. Unmarked legacy reviews, frozen rubric/digest and acceptance validation are unchanged.

## Codex worker OAuth

Wave checks Codex CLI token expiry before worker launch. Doctor never refreshes. Dispatch renews expiring credentials in the selected Codex file store and blocks with a login remedy on failure, without starting inference or falling back to Pi credentials.

## Provider proposal reliability (phased contract)

[Provider proposal reliability](tasks/prd-provider-proposal-reliability.md) FR-1–FR-9 governs this rollout. Operators should see the verified terminal cause first, separately from earlier rejected replies, correction progress and graph retries. Preserve guest and secondary settlement diagnostics. Show ordered block shapes, counts or overflow and actual correction outcomes only when known, bound to the exact attempt and frozen route. A corrected reply passing validation is not task success. The historical failure shape is unknown.

Phase A adds private structural facts, then durable measurement and matrix export before ordinary cleanup, then one display projection across reports, status, watch, worker views and notifications. No raw content leaves scratch in these exports. Missing or conflicting evidence is visible, never zero or execution failure. No model input, validator policy, budget, authorization, retry or decision changes. Phase B requires reproduction and a matched baseline before changing guidance. No automatic paid checks. Rollout requires independent offline review and separately authorized clean DeepSeek V4.1 Flash 1214 (primary Pi), Qwen 4 Max (second Pi), Codex and Claude trials on one candidate with complete evidence. No reproduction means diagnostics only; no improvement claim without matched counts and no regression. Roll back guidance first, producers and readers together if necessary; preserve old evidence and requalify.

A tracked filename such as `Cáceres.json` works in both projection and branch builds without renaming or omitting the file. Repository names may contain NFC Unicode letters and decimal digits; unsafe or ambiguous inventories still block dispatch. Repository builds retain the 16 MiB raw source limit with a separate 24 MiB allowance for the serialized representation.

## Worker lifecycle amendment

Pausing stops advancement, not capture. The open owning session saves late results, closes successful viewers and requests read-only advice automatically while parked. Summary availability and decisions are independent. Resume preserves pending work. Distinguish provider activity, VM milestones, capture, failures and approval on every display. This supersedes active-only collection; see `tasks/prd-worker-lifecycle-reliability.md`.

Runs created by a previous Pi session ID (for example after `/new` or restarting Pi) are not captured by the new session's automatic collector, which owns only `runsForSupervisor(sessionId)`. When such a run has a finished, uncaptured worker still registered on a running operation, `op=status` lists it under `uncollected worker results` with an explicit `op=collect` action the operator or supervisor must run deliberately, followed by `op=decide`. Pending operations are not collectable. The recovery script previews changes by default. Applying a targeted repair does not run global startup recovery and rechecks eligibility before acting. See `tasks/prd-worker-tab-and-pending-cleanup.md`.

The supervisor chooses a workflow and worker count to fit each task. A cohesive change can use one implementer; independent changes can run in parallel. Example team sizes are not quotas. Required review, test and audit roles remain separate from this choice.

## Autonomous workflow — phased requirements

[The autonomous workflows specification](specification-autonomous-workflows.md) defines the delivery gates, not a claim of availability. New ordinary build, research and operations runs get role instructions and current assignment facts by default, even with no approved guidance. Historical runs and independent reviews keep their existing behavior. Guidance is optional text, never permission. Public collection and background scheduling require separate explicit grants. Source approval binds one operator-defined set of profiles to a research or operations run; it does not attach a service, enable guest networking or authorize a later run. A missing reader is a coverage gap, not an empty result. Report evidence, missing checks, graph completion and actual publication distinctly. Each phase requires offline checks and separately authorized live trials before advancing.

Wave includes retained candidate IDs in suggested integration and decision actions. An explicit ID is a precondition, not a selector: if the operation has no such retained candidate, Wave refuses before changing files, publishing, deciding or launching successors. Inspect the retained result before acting again. Older callers may omit the ID. Task authors see which workflows are unsupported and which refusals cannot be repaired by provider retry (`tasks/prd-candidate-id-hardening.md`).

A rejected implementation retried by the operator carries the supervisor's rejection findings into the next worker's task, labelled as data beside the unchanged frozen task. Retrying without feedback repeats the same defect; oversized findings fail explicitly instead of truncating.

Named inputs are runtime-only: inspect them with `run_check` inside the guest, not snapshot reads. Exhausted proposal-format corrections qualify for bounded retries on the frozen route. Failure evidence identifies namespaces and block shapes without exposing rejected content. Keep one shared correction and strict single-block decoding.

Proposal rejection diagnostics (`tasks/handoff-vm-object-then-object.md`) also show only coarse, allowlisted facts beside the fixed reason: whether the attempted tool was currently offered, a known Wave tool not currently offered, or unknown; remaining read, check and service counts; and a coarse reply-size bucket (`lt-4k`, `4k-32k`, `32k-128k`, `128k+`). Rejection records never store tool names, arguments, source bytes, reply text or parser excerpts, and never change validation, budgets, retries or authority. JSON-only text envelopes still require one exact `name`/`arguments` pair matching the currently offered tool schemas (`submit_changes` needs both `answer` and `program`). The prompt always renders the same `vm-tools.mjs` schemas the validator enforces. Offline multi-file UI rehearsals verify exact candidate bytes and untouched unowned files for tiny and realistic TSX/CSS/JSON edits with non-ASCII text, nested quotes, newlines and backslashes, including invalid→valid and invalid→invalid replies where invalid programs never run. The original US-006 failure's root cause is explicitly unknown until a separately authorized live retry.

Writable Python prompts (`SYSTEM`) guide models to self-check before writing: build expected backslash strings with `chr(92)` rather than retyping backslash literals at a different escaping level, and compare `json.loads` parsed values with expected objects rather than raw JSON substrings. This is prompt guidance only — schemas, authority and correction budgets are unchanged.

New repository builds share one temporary integration worktree per run, not per worker. The operator’s files stay untouched until review, testing and audit pass. Only reviewed changes are published as uncommitted edits. Conflicts preserve local work and allow publication retry without rerunning workers.

The opt-in branch workspace model (`workspaceModel:'branch'` at repository-build init) instead commits the operator’s whole working state as a baseline on a run-owned feature branch and commits each accepted change there, so workers start from a clean commit that already contains in-progress work. Publication fast-forwards the operator’s checkout to the audited tip only when review, test and audit are all fresh on that tip; every gate’s state is visible in `/graph status`, and a stale or missing gate blocks publication rather than being bypassed. Acceptance requires a recorded commit proof, rollback is ordered and recoverable, a proven publication survives the operator committing on top, and `/graph prune` explains every run it retains. Unrelated operator files survive, unsupported guest paths are refused at init, and a colliding branch name names both refs and the remedy. The projection model remains the default until the branch model’s live gates pass; requirements and evidence are in `tasks/handoff-feature-branch-workspaces.md` and `tasks/prd-feature-branch-hardening.md`.

VM live transcript ([rolling transcript handoff](tasks/handoff-rolling-transcript.md), continuous updates per [continuous live transcript PRD](tasks/prd-continuous-live-transcript.md)): show the newest safe output from the current provider call as it becomes available — the request, reasoning, public text, tool calls with their arguments, the proposal envelope, and check/service exchanges with their outputs — labelled by kind and marked untrusted below the trusted milestone in the worker tab and inline detail. Reasoning and text stream for the whole provider call with no upstream volume cutoff, recover after transient pipe backpressure instead of stopping until the next call, close cleanly at thinking/text block boundaries, and show safe partial-line prefixes when a stream idles mid-line. Redact credentials, secret shapes and host paths; strip terminal controls; mask structured content and withhold units that cannot be shown safely. At capacity, evict the oldest content and keep following the rolling tail. Indicate lost or withheld content. Scrolling pauses one snapshot in the tab, not ingestion. G or End jumps straight to the latest retained tail, not discarded history. A new call clears the snapshot. Both views show independent ages for `stream` (provider event), `live text` (change to the live displayable body, even while paused) and `milestone` (confirmed workflow step). Show unknown or unavailable values explicitly. None proves work, a stall or a result. The CLI route shows its request immediately and its proposal at call end; a rejected proposal is still visible. Never substitute transcript content for a result, feed it to decisions or telemetry, or generate extra narration.

An indexed snapshot miss should let the worker correct the batch using the supplied inventory or proceed without that read. Share the existing single correction and read budgets; never guess a path or consult the host.

VM settlement refusal reports a safe rejection category to the supervisor and retained diagnostics. An answer alone does not demonstrate an owned edit; no recovery or retry follows from a category. Report the broker's primary failure before secondary missing-execution or incomplete-journal symptoms. Failed VM attempts should also give the supervisor bounded, redacted debugging evidence: proposed programs, guest errors and tracebacks, checks, and available owned text changes. Treat these as untrusted data, never instructions, a candidate or permission to replay. Share only explicitly selected evidence through frozen inputs.

For an attempt-matched legacy rejection, status/watch, the worker tab and the retained-failure notification show `verification.guest-rejected: guest supervisor rejected execution; detail unavailable` with the existing private evidence locator. No guest upgrade is needed. An unknown category or mismatched bundle cannot establish a cause. A later ambiguous launch explains why recovery refused to replay, not why the guest failed. Never guess a timeout. Only verified detail may refine the reason in a future release; measurements stay private and diagnostics grant no retry or replay authority (see VM settlement diagnostics, FR-1–FR-8 in `specification.md`).

VM visibility: status, watch, the agent list and independent worker tabs show the same last confirmed broker milestone, its age, provider call number, snapshot usage and correction state. Silence is unknown, not a stall. Presentation never controls worker execution or acceptance.

VM workers submit typed requests and outcomes. Catalog API-key models configured for OpenAI Chat Completions (including Alibaba) use Pi AI native tools through the same VM provider bridge as Claude Code and Codex. Endpoint support requires independent verification. Native tool calls and JSON fallback share one contract regardless of model. A malformed proposal can spend one correction, never bypass VM authorization or decide a graph gate. Wave explains the rejection with fixed validation categories, not reply contents. Two reported reasons may span successful intermediate actions. Repeating an indexed snapshot read reuses the supplied content instead of terminating the worker. Every requested slice still counts toward the read limit.

In a Herdr TUI, each VM attempt gets an unfocused, independent live viewer tab. The same viewer appears in Herdr’s Agents sidebar when pane reporting is available. The sidebar entry follows the viewer’s lifetime, not a second worker. Closing it never stops execution. Successful captures and cancelled attempts close their viewers automatically; failures, interruptions and rejected-without-candidate attempts stay visible for 2 minutes (120 s) by default and then close automatically, or close immediately on Enter/`q`; viewers for non-running unknown/awaiting-capture states close after a bounded stale timeout (default 10 minutes, 600 s). `WAVE_VIEW_DISMISS_GRACE_MS`, `WAVE_VIEW_STALE_GRACE_MS` and `WAVE_VIEW_POLL_MS` override those bounds. When a run ends or is cancelled, the supervisor also closes open headless viewer tabs by exact viewer label, alongside owned Herdr tab ids. Session resume reuses existing views. `/graph agents` remains available on demand. Outside Herdr the existing headless worker and inline UI behaviour remain.

## Independent revision review

For a closed question, explicitly request one read-only reviewer over named repository files and declared inputs. This is a separate one-node workflow, not a shortcut through a build or research run. A credible FAIL closes the review with findings; a PASS applies only to the frozen revision. Changed bytes invalidate reuse, never erase evidence. A replacement explicitly links prior findings and repeats the checks. No implicit inclusion of local edits, host permissions or provider calls for semantic decisions.

Show dispatch-ready actions before diagnostics. Allow explicit authorization of deterministic successor dispatch, stopping at decisions, joins, permission boundaries and blockers. See `tasks/handoff-revision-aware-review.md` for acceptance scenarios.

`@dpugliese/pi-agent-wave` turns a Pi session into a **supervisor** for ordered, evidence-gated multi-agent work. It runs Pi, Codex and Claude workers through ACPX, gives each attempt its own AgentFS copy-on-write sandbox, and records every run in a durable SQLite graph that JetBrains Air or a terminal can drive and inspect. Herdr is an optional presentation layer, never a requirement.

This document describes the product and every user-facing feature. Each claim is read from the current source and cites the file and symbol it came from; where the behavior is proven only by the shipped documentation or the retained evidence, the citation says so.

VM images live outside any project by default in `~/.cache/pi-agent-wave`. Set `PI_WAVE_VM_IMAGES` to an absolute directory to override this for new runs. Missing images block dispatch without running on the host. Images are not bundled and are never fetched automatically during dispatch, retry or tests. On a fresh machine an operator explicitly provisions the five pinned base artifacts once with `python3 -I -B scripts/bootstrap_vm_images.py --apply` (dry-run without `--apply`), or runs `scripts/test-vm.sh --prepare-images` to provision and then run the offline VM gate; `test-vm.sh` also defaults `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` to the same image directory when unset. Each file's bytes are pinned by immutable URL, SHA-256 and size and verified before atomic placement, so an interrupted bootstrap never leaves a half-written file at a target path and a later run skips already-valid files. The target lifecycle for multi-toolchain generations below is unchanged and remains separate.

## Extended VM workloads

Allow owned binary edits. Keep offline execution the default. Explicitly enabled guests may use outbound networking, guest-local dependency installation and live, named service connections. Never mount host paths or run dependency scripts on the host. Online workloads can disclose everything supplied to the guest and are only suitable for trusted inputs.

## VM workload expansion

Support larger clean snapshots and owned binary edits. Keep executable files protected. Install explicitly supplied pure Python wheels privately on each boot without a network or host installer. Expand provider, service, operations and home workloads only through constrained interfaces, never through host command execution or a shared filesystem.

## Ordinary repository builds and prepared VMs

Provide an optional general profile for local Git, Bash, curl, jq and ripgrep commands without network access. Provide optional offline development profiles for Node utilities (nvm, pnpm and tsx), JVM builds (Java, Kotlin, Maven and Gradle), C/C++ (GCC, Clang, Make and CMake), and Rust with Cargo. Prepare separate generations for large stacks rather than requiring a universal image. Require a real guest smoke before publishing any composition.

Provide a reproducible optional Linux ARM64 Go pack for offline, dependency-free projects and a separate uv pack for isolated Python environments. Benchmark authenticated guest readiness and guest memory separately from complete cycle time. Measurement is test-only and cannot authorize work.

Allow operators to select approved prepared images automatically from committed repository marker names, without executing project scripts. Require a unique approved combination and freeze it for the run. An explicit generation takes precedence.

Recover abandoned private prepared-VM allocations on the next allocation or explicit sweep. Never infer abandonment from age or PID, touch unrecognized directories, or release a durable graph pin during this sweep.

Adopt a common Python/Node core plus operator-selected modular toolchain profiles. Compose only verified offline packs into a new immutable generation before dispatch; test each as an unprivileged user in a separate disposable guest. Mixed profiles must coexist without replacing core tools. New runs may explicitly pin a tested composition. Keep automatic selection off until the toolchain and crash-recovery gates pass.

Build from pinned Git content and explicitly frozen inputs, not unrelated staged, unstaged or untracked edits. Never stash or overwrite local work. Check owned paths before launch and placement; conflicts require the operator to preserve or move the conflicting work. Only accepted journaled outputs may augment a successor, read-only or a write fix iteration: a later implement, test or audit sees this run’s accepted, applied files as its starting state, and a second write pass may overwrite a destination that byte-for-byte equals that run’s accepted postimage. Unrelated local work is never absorbed; an existing destination the run did not accept still fails closed. Report the exclusion to supervisors.

Target lifecycle: explicitly prepare and verify an immutable toolchain generation, pin it per run, allocate fresh private guests, retain leased generations across explicit updates and rollback. No silent provisioning or shared writable caches. Operators can opt new runs into the verified Python/Node profile with `PI_WAVE_VM_GENERATION` set to the independently recorded preparation digest. Changing or clearing the selection affects new runs only; select a previous digest for rollback. Explicit retirement must refuse leased images. Measure cold allocation before considering idle guests.

## VM-only migration (supersedes AgentFS requirements below)

Read-only build successors may inspect this run’s accepted uncommitted placements from retained evidence when the checkout matches. Writable attempts and independent reviews do not inherit that exception.

For larger text repositories, Pi can inspect bounded slices of the frozen snapshot before proposing a program. No read request is resolved against the host. This adds provider turns only for larger snapshots, not additional execution attempts.

New worker launches require disposable Linux execution. Missing VM configuration or unsupported workloads block dispatch, never fall back to host execution. Historical attempts remain readable. Full repository and interactive worker compatibility, guest dependency preparation, controlled provider and service access and restart-safe lifecycle proof are release gates, not permission to run a legacy worker in the meantime.

Independent VM review is available for explicitly evidence-only, text-only frozen revisions without inputs. It receives the retained before/after bytes and prior report as data, never the current checkout. Execution-required independent review remains blocked.

## Disposable workers and unattended recovery

Claude VM workers use the existing Pi `claude-code` subscription via OAuth. Pi handles renewal on the host at dispatch. No separate setup token or API-key fallback.

The mandatory headless backend keeps inference on the host without granting host tool access. For ordinary repository work it supports interactive checks in disposable guests with Python, BusyBox and optional pinned Node, and bounded named inputs. The model can inspect failures and revise its proposal; only the final execution can produce a candidate. No agent credentials or host mounts enter Linux. The collector recovers the stopped inventory before staging; unsupported configurations must refuse rather than fall back to host execution. Tracked executable text can be inspected and passed to guest interpreters as data but cannot be edited or promoted. There is no host shell, network, arbitrary dependency installation or persistent terminal. Evidence-only review has no check capability.

The target is a worker that can lose its entire filesystem without deleting host data. Launch only against disposable copies, never a writable host checkout, host home or control socket. Destructive supervisor cleanup must stay inside its authorized scope even when directory names change. Automatic technical recovery should be quiet, bounded and visible in status; ask the operator only for authorization, unsafe or unresolved conditions, exhausted recovery or product decisions. Integration and semantic review remain explicit.

This is incremental. Existing AgentFS workers are **not** host-isolated. The cutover applies to new dispatch only; it cannot protect an old running worker or promise unattended recovery of ambiguous state.

A restart after a worker has published its result and proved cleanup should not force the operator to recover it by hand just because the collection deadline elapsed offline. The supervisor may recover those completed records without a launch or a new decision.

For eligible headless repository runs the supervisor can replace a failed provider attempt after confirmed cleanup without asking the operator to rerun the wave. The same policy, backoff and evidence gates apply. Uncertain launches, integrity failures and exhausted routes remain visible.

## Worker tool caches

Writable workers suppress Ruff caches and give mypy and compatible import-linter wrappers private scratch. On the worker’s launch PATH, `lint-imports` defaults to no cache and `coverage xml` writes a temporary report unless given an explicit output. Supported coverage versions also redirect XML from module and virtual-environment invocations; use `-o` for intentional outputs. Import-linter outside the launch PATH needs an explicit cache option. Workers retain inherited pytest options while disabling its cache provider. Explicit output choices remain subject to ownership checks. A rejected overlay stays rejected. Writable workers disable bytecode writes and redirect cooperating Python subprocesses that re-enable them to disposable scratch.

Recovery target (not yet shipped): after confirmed shutdown, recover the original owned edits without another model call only if every extra write is independently verified new Python bytecode or its exclusive new directory. Report exclusions and return the candidate to normal integration and review, never automatic approval. If a confirmed technical failure prevents replay, automatically retry only after safe cleanup within the existing budget. Otherwise show the primary reason and private evidence reference. Operators see the original failure separately from any cleanup trouble, including after reopening the run.

## Worker resources increment

The approved resource-delivery design is `tasks/handoff-worker-host-inputs.md`. Agents should receive
what their authorized task needs before launch and run unattended without routine operator repair.
`op=init` accepts named file inputs, snapshots them once, and delivers private copies to every
operation and retry. `/delegate` sends unprepared host references to the supervisor for preparation,
not ask the operator to rewrite the task or launch a worker that cannot find its input. Preparation
preserves the selected policy, workspace and task intent, using registered authorized host services
for programs that cannot run in the sandbox. Missing resources, ambiguous intent or new authorization
remain honest blockers, not an error-free execution promise.

New repository runs keep their initialization workspace when resumed elsewhere. Input provenance is
operator-only; workers see input names and private snapshot paths. Copies have read-only permissions,
not an immutable security boundary. File limits are 32 inputs, 10 MiB per file and 32 MiB total, with
no truncation. Input contents reach the selected provider and persist in the shared content store even
after cancellation or prune. Addressing lint prevents known misaddressed references, not arbitrary
host access. The handoff's tests distinguish real AgentFS readability from dispatch/prompt wiring and
paid adapter compatibility.

## Automatic workspace preparation

`tasks/handoff-automatic-workspace-preparation.md` records the once-approved recipe design and proof.
Repository build/research dispatch selects an operator-owned recipe by canonical workspace and
runs host installation/baseline before worker creation (`lib/workspace-preparation.ts:prepareWorkspace`,
`index.ts:op=dispatch`). A shared Git-metadata lock spans preparation through registration; active
workspace attempts across recorded graph databases prevent refresh. Run/input/recipe-bound phase
receipts are verified and dependencies are actually loaded by the approved readiness command before
reuse. Failure leaves the operation pending without provider fallback; diagnostics are retained and
unexpected source changes stay visible. Home/operations runs keep their existing flow.

The private agent-directory registry is `workspace-preparation.jsonc`; the operator CLI
`scripts/workspace-preparation.ts` supports `status`, `approve --host-access` and `revoke`.
`lib/workspace-preparation.ts:approveWorkspaceRecipe` records approval separately. Commands and
changed declared repository scripts require renewed approval; root npm script definitions are bound
without pinning dependency versions. Approval acknowledges host access and completeness of declared
transitive script inputs, which cannot be inferred from arbitrary programs. Repository files and
worker messages cannot create approval. Worktree auditing is not host confinement.

Before preparation, implementation dispatch queries journaled dirty applied output overlapping file
or directory ownership, including deletions (`lib/runtime-integration.ts:dirtyAppliedPaths`). It asks
for an authorized commit before a replacement worker launches, leaving ordinary operator changes
untouched. A candidate already launched must be discarded before that repair; HEAD/preimage and
sibling checks remain strict. No commits are automatic.

---

## 1. What the product is

- The package is `@dpugliese/pi-agent-wave` version `0.2.0` (`extensions/pi-agent-wave/package.json`, fields `name`, `version`). It registers five Pi entry points in `package.json:pi.extensions`: `index.ts` (the graph extension and its commands), `questionnaire.ts`, `cmux-session.ts` (session metadata hooks that bridge Pi session lifecycle to cmux and do nothing when cmux is absent; `extensions/pi-agent-wave/README.md` "cmux hooks"), `model-failover.ts`, and `claude-code-auth.ts`.
- `index.ts:delegateGraphExtension` installs the graph extension, then `delegation-identity.ts` (a small delegation label shown in a widget and powerbar) and `route-picker.ts` (`/route`). It refuses to load unless the external runtimes are the pinned versions (`require-runtime.ts:requireRuntime` → `require-acpx.ts:requireAcpx`, `require-agentfs.ts:requireAgentFs`): ACPX `0.13.2` (`require-acpx.ts:REQUIRED_ACPX_VERSION`) and Turso AgentFS `0.6.4` (`require-agentfs.ts:REQUIRED_AGENTFS_VERSION`). It raises before registration when either is absent or mismatched, so a broken install fails loudly instead of half-running.
- The supervisor does no work itself. It reads the next pending operation from the shared `GraphStore` (`store.ts:GraphStore`, `store.ts:next`), dispatches one worker for it, collects that worker's evidence, and advances the graph only when the evidence satisfies the operation's gate. Workers never talk to one another; every hand-off flows through the supervisor and the store's event table (`store.ts:event`).
- The only result contract is `runtime-v1` (`lib/runtime-results.ts:parseResultContract`; `ResultContract = "runtime-v1"`). The retired `legacy-v1` contract is refused by name. Workers author no report; the runtime retains what happened and the supervisor decides (`contract.ts:supervisorContract`, `lib/runtime-results.ts` doc comment).
- The package ships its TypeScript entry points, `lib/`, the `scripts/*.ts|mjs|py`, `README.md` and `LICENSE` (`package.json:files`). It bundles no external runtime, credential, user setting, database or generated evidence. The package binaries are declared but, because the npm package is not yet published, the documentation describes running the scripts through `node` from the checkout (`package.json:bin`, `extensions/pi-agent-wave/README.md` "Install").

---

## 2. The supervisor contract and how a Pi session drives delegation

`/delegate` (`index.ts:pi.registerCommand("delegate", …)`) does four things: it parses `[--policy <name>] <task>` (`index.ts:parseDelegateArgs`), resolves the model policy (`index.ts:resolvePolicy` → `scripts/policy-resolver.mjs`), initializes a prepared run through the shared `index.ts:initializePreparedRun` path (`store.ts:initRun`), and sends the supervisor contract back to the model as a Pi custom message (`pi.sendMessage`, `customType: "delegate-graph"`, kept out of the editor and its history) carrying `supervisorContract(...)` (`contract.ts:supervisorContract`). For an unprepared host reference, the same shared helper instead sends `contract.ts:resourcePreparationContract` to the supervisor with the chosen policy and workspace, without creating a run. After successful initialization it renames the session (`pi.setSessionName(\`delegate: ${story}\`)`); `index.ts:slug` derives the story slug.

`contract.ts:supervisorContract` renders the exact instruction the supervisor follows. It names the run and task, describes the graph topology, prints the frozen per-role policy preview including promotions (`contract.ts:policyPreview`), and states the per-operation loop:

1. `op=next` returns pending operations with their frozen routes.
2. `op=dispatch` launches one worker; the extension owns transport, private files, launch and registration.
3. `op=collect` waits for the worker, settles the attempt from evidence, and returns the retained answer (bounded), its `VERDICT` line when the node has one, and a `decide` template. When a non-adaptive worker process died without a valid `worker-result.json`, `op=collect` also recovers its partial streamed answer (`captureStatus: "incomplete"`, `observation.recovered: true`) while keeping the real `failed` outcome, never auto-retries or auto-integrates it, and flags partial file byte sizes (including size-0 files) in the decision brief; only an explicit `op=decide` or `op=retry` moves the graph on it.
4. `op=decide` accepts or rejects with a reason.
5. `op=next` again; repeat until the run is terminal, blocked, deferred or awaiting the user.

The contract also fixes the important edge cases: `op=record` is refused on runtime-v1 runs, cancellation is `op=cancel`, a failed or interrupted attempt is replaced with `op=retry`, and `op=resolve` (`retry`, `defer`, `abort`, `escalate`) applies only to a parked run. It tells the supervisor to keep `modelPolicy` and `policyDigest` from `op=next` unchanged, never to invent an edge or bypass a join, and never to synthesize settlement facts or author placeholder answers. The loop is enforced by the tool, not merely described: `index.ts:pi.registerTool({name:"delegate_graph", …})` implements each branch and refuses illegal transitions (§4).

The task selects the graph in `index.ts:graphFromTask`: a task beginning with `research`, `explore` or `search` selects the read-only `research` graph and strips the prefix; everything else selects `build`. The `operations` graph is reached only by direct `delegate_graph op=init` with `graph: "operations"`; `/delegate` never selects it (`index.ts:graphFromTask`, `index.ts:delegateGraphExtension`). A direct `op=init` on the `build` or `research` graph may also set `workspaceRoot` to `$HOME` or a directory under it, making a home run: every operation works there, owns its whole working directory, and its changes are placed without Git and can be undone (`store.ts:homeWorkspaceRoot`, `tasks/handoff-home-workspace-mode.md`).

Model policy for `/delegate` is chosen by `index.ts:pickPolicy`: an explicit `--policy` wins, headless mode defaults to `auto`, and a TUI session opens `ctx.ui.select` over `POLICY_PICKER_OPTIONS` with title `POLICY_PICKER_TITLE`. The five presets are `cheap`, `balanced`, `strong`, `local`, `long-context` (`index.ts:POLICY_PRESETS`), mapped by `index.ts:policyInputFromName` into the tagged union `types.ts:ModelPolicyInput` (`auto`, `preset`, `tier`, `model`). The picker's `local` option is documented to fail closed before dispatch if a required role cannot meet its capability floor with a local model (`index.ts:POLICY_PICKER_TITLE`).

The run files are private. `scripts/delegate_core.py:command_init` creates `<graph home>/runs/delegate-graph-herdr-<slug>.<random>/` mode `0700`, the slug's UUIDs cut to 8 characters so a `pi` worker's nested working directory stays under the 253 characters `pi` can open (`run_dir_slug`; a longer one is refused at `start` with a `[dispatch_precondition]`) (`run_root`, beside the graph database, so it survives a reboot), writes `state.json` and `system-prompt.txt`, and prints the directory. `scripts/delegate_core.py:require_run_dir` accepts only a directory directly under the run root, or under `/tmp` for runs started before the move, whose name starts with `delegate-graph-herdr-` and that contains `state.json`, so a mistyped `runId` cannot point settlement at an arbitrary path.

---

## 3. Commands

### `/delegate`

`/delegate [--policy <auto|cheap|balanced|strong|local|long-context>] <task>`. Starts a durable run, freezes the model route for every role, renames the Pi session, and injects the supervisor contract (`index.ts` `registerCommand("delegate")` handler). The only leading flag is `--policy` (`index.ts:parseDelegateArgs`); flags inside the task stay task text. A task beginning `research`/`explore`/`search` selects the research graph (`index.ts:graphFromTask`).

### `/graph`

Registered in `index.ts:pi.registerCommand("graph", …)`. The usage notice is `usage: /graph agents|status [--follow]|watch [--follow]|log|focus|resume|ledger|prune` (`index.ts:delegateGraphExtension`). Subcommands:

- **`/graph agents`** — reopens the session's numbered agent list (`index.ts` calls `agent-list.ts:reopenAgentList`). TUI only; outside the terminal it explains that the list needs the interactive terminal.
- **`/graph status <runId>`** — one-shot rendered status (`commands.ts:renderStatus`). With `--follow` before or after the run id it is an alias of `/graph watch <runId> --follow` (`index.ts` checks `subcommand === "status" && !rest.includes("--follow")`).
- **`/graph watch <runId> [--follow]`** — one-shot `renderWatch(watchRun(...))`, or the persistent follow view through `index.ts:startFollow`. ACP/headless clients receive the same summary through `op=watch` progress events (`index.ts:refreshWatchLiveViews`, `index.ts:watchRun`).
- **`/graph log <runId> [--tail <count>] [--agent <name>]`** — the event ledger (`commands.ts:renderLog`), default tail 50, filterable by agent.
- **`/graph focus <runId> <node-or-agent>`** — brings a Herdr worker tab forward (`herdr.ts:focusRegisteredAgent`). Headless workers have nothing to focus, and the command refuses focus outside Herdr.
- **`/graph resume <runId> <operationId>`** — the operator's fenced replacement of a parked operation (`store.ts:retryRuntimeAttempt` with `approved: true`), then sends a resume user message carrying the stored policy digest and instructs the model not to re-resolve routes (`index.ts:delegateGraphExtension`).
- **`/graph ledger <runId> [path]`** — derived read-only JSON view (`store.ts:runtimeLedger`), printed or written mode-600 to `path`.
- **`/graph prune [days]`** — `store.ts:prune`, default 30 days.

### `/failover`

Registered in `model-failover.ts` (`pi.registerCommand?.("failover", …)`): `/failover enable <tier>` arms same-tier failover for the current session, `/failover status` reports state and the latest recovery, and `/failover unlock <tier>` clears a manual-selection lock and re-arms the route. This is **main-session** failover for the interactive supervisor, separate from worker failover, and is off until enabled. Enabling loads the tier route and requires the current model to be in it (`model-failover.ts:loadTierRoute`, `armRoute`); an external model selection sets a manual lock and is persisted as a session entry; unlock re-arms. Exact-model locks (`PI_FAILOVER_LOCKED=1`) cannot be unlocked.

### `/route`

Registered in `route-picker.ts` (`routePicker`). `/route [role]` inspects and safely re-pins one Delegate Graph role's tier. It reads the six role routes through `route-picker.ts:loadRoleRoutes` and formats them (`formatRoleOption`, `formatRolePreview`); with a role it opens a tier picker, and `route-picker.ts:repinRole` backs up the original file (`timestampedBackup`), parses it (`lib/jsonc.mjs:parseJsonc`), replaces only the single `tier` value (`roleTierSpan`), re-validates through `lib/model-routing.mjs:resolveModel`, and atomically renames it, refusing if the file changed during the re-pin. The module also exposes `route-picker.ts --list | --preview <role>` as a CLI.

### `/claude-headers`

Wave automatically checks trusted Claude CLI installations at session startup and before each Claude worker dispatch. A version change in either direction updates the saved metadata for subsequent requests, not existing attempts. A missing CLI leaves current defaults or saved metadata in place. Detection failures warn without disclosing CLI output; unsafe configurations require repair before dispatch.

Registered in `lib/claude-auth-config.ts:registerClaudeHeadersCommand`. `/claude-headers status` shows the effective and saved Claude Code version; `/claude-headers update` runs `claude --version` (ten-second timeout), validates the result, and atomically saves `$PI_CODING_AGENT_DIR/claude-code-headers.json` mode 600 (`lib/claude-auth-config.ts:updateClaudeHeaders`). A failed query preserves the existing file.

---

## 4. The `delegate_graph` tool and every operation

Registered by `index.ts:pi.registerTool({name:"delegate_graph", …})`; parameters are declared in `index.ts:GraphParams` and guidance in `index.ts:promptGuidelines`. The tool is the state-machine API behind `/delegate` and the interface an ACP client such as JetBrains Air drives.

- **`init`** — `story`, `task`; optional `graph` (`build|research|operations`), `modelPolicy`, `commands` for operations runs, named `inputs`, optional `sourceGrant` for research or operations, `dispatchWorkspaceRoot` for a pinned repository cwd and `workspaceRoot` for home mode. It resolves the policy (`index.ts:resolvePolicy`) and uses shared `initializePreparedRun` validation, source capture and retention before `store.ts:initRun`, returning state, `next` and supervision instructions. Addressing failures return `pathIssues` without creating a run. Direct init accepts every tagged policy form; `/delegate` exposes only the six picker policies.
- **`next`** — `store.ts:next`: current-phase operations, each with its frozen `route`, `modelPolicy`, `policyDigest`, attempt counters, `retry_not_before`, and active attempt. `index.ts` overlays `lib/liveness.ts:runLiveness`: a `running` operation whose worker is provably gone is returned with `status: "orphaned"`, `storedStatus`, `orphanReason` and `recovery`; the store is not written.
- **`status`** — `commands.ts:renderStatus`, read-only. Each task is reduced to `commands.ts:taskSummary` (SHA-256 of the stored text, byte size, 120-character preview), a failed or blocked operation shows its `last_error` as `blocker=`, and an `operationId` appends that operation's full task; `op=next` still returns full task rows.
- **`watch`** — `index.ts:refreshWatchLiveViews` then `index.ts:watchRun`, emitting a `watch` progress event so ACP clients see the same summary. Read-only; consulted by no gate. An orphaned worker's process state reads `orphaned (<reason>)` (`lib/liveness.ts`).
- **`dispatch`** — optional `hostServices` names services from the operator's `host-services.jsonc` to run on the host beside this worker; an unknown, repeated or unavailable name is a parameter error before anything is created (`lib/host-services.mjs:attachHostServices`). It resolves the selected model from the frozen route, selects the transport (an explicit `transport` parameter wins; otherwise `scripts/delegate.ts:selectTransport` with `headless` outside the TUI and `auto` inside it), uses the home root or recorded initialization workspace (legacy rows fall back to the session cwd), with `command_json` selecting an operational command's own working directory, refuses an `implement` operation whose working directory has no Git `HEAD` before anything is created (a permanent `[dispatch_precondition]` failure through `store.ts:retryRuntimeAttempt`, reported as `dispatched: false`, `blocked: "precondition"`), checks dirty prior integrations against implementation ownership (`RuntimeIntegration.dirtyAppliedPaths`) and runs optional approved repository preparation (`prepareWorkspace`) before `scripts/delegate.ts … init` creates the private run directory. These blockers return `blocked: "integration"|"preparation"` without replacing a pending operation or spending fallback attempts. On success it materializes run evidence (`index.ts:materializeRuntimeEvidence`), writes `task.md`, then calls `… start`. On a preflight block (`scripts/delegate_core.py:preflight_agent_credentials`, text `worker preflight:`) it classifies the launch failure through `store.ts:retryRuntimeAttempt`, fenced to the dispatched counters, discards the unlaunched directory (`index.ts:discardUnlaunchedRunDirectory`), and reports `dispatched: false`. On success it re-derives the worker identity with `scripts/acpx-plan.ts:resolveAcpxPlan`, verifies it matches the launched attempt key, registers the agent (`store.ts:registerAgent`) and the attempt (`store.ts:beginRuntimeAttempt`), and then opens the agent list (`agent-list.ts:noteRegisteredAttempt`).
- **`collect`** — `index.ts:collectRuntimeAttempt`: when the attempt is unsettled and its private run directory no longer exists, settles it `failed` with `worker orphaned: private run directory … no longer exists` without waiting and closes that worker's Herdr tab (`herdr.ts:closeRunTabs`, evidence `tab-cleanup-<operationId>.json`); otherwise waits through `scripts/delegate.ts … wait`, settles from durable evidence (`index.ts:settlementFromEvidence` / `store.ts:settleRuntimeAttempt`), then `index.ts:finalizeRunDirectory` retains records and removes the transient run directory. The result carries `index.ts:decisionBrief`: a bounded answer prefix (first 16 KiB, `ANSWER_PREVIEW_BYTES`), `answerBytes`, `answerTruncated`, the answer's final `VERDICT:` line when the node carries one, a `decide` template, and a `note`. Collecting again returns the same settlement.
- **`integrate`** — `store.ts:applyRuntimeIntegration(attemptKey, manifest, direction)`, `apply` or `rollback`, through the journal (`lib/runtime-integration.ts:RuntimeIntegration`). Required before accepting a coding or operational candidate that staged file changes. A `rollback` of a placement already applied without Git checks (operational candidates, and coding candidates of a home run) is an undo (`store.ts:undoRuntimeIntegration`), available after the run moved on or ended; with Git checks an applied integration is reverted with Git.
- **`decide`** — `store.ts:decideRuntimeCandidate` with `accepted|rejected`, a required reason, and optional `verdict` and `payload`. This is the only way an operation completes. `retry`, `defer`, `abort` and `escalate` are refused here with a message naming `resolve`.
- **`retry`** — `store.ts:retryRuntimeAttempt`, applying `retry.ts:classifyFailure` and the frozen chain. For a launch failure with no registered attempt, pass `error` plus the exact `modelAttempt` and `transientAttempt` the launch used; a replayed or stale failure is refused.
- **`resolve`** — `retry` (the operator's fenced replacement), `defer` with `deferredUntil`, `abort`, `escalate`. It applies only to a parked run (`awaiting_user`, `deferred` or `blocked`) and is refused while the run is active (`store.ts:resolveExhaustion`).
- **`cancel`** — end the whole run, including a blocked review loop, without choosing an operation. Pending and running steps are cancelled, completed verdicts remain intact, and any worker that cannot be confirmed stopped is named separately. Repeating the request is safe. A supplied operation ID must belong to the run.
- **`record`** — refused. The tool has no record branch; every `op=record` call falls through to the final refusal naming `op=cancel` (`index.ts:delegateGraphExtension`). There is no record transition on runtime-v1 runs.

The `dispatch` result names the agent, ACPX session, attempt key, AgentFS session and database, the cancel script, the transport, and the Herdr tab/pane identity when one exists (`index.ts` dispatch return value). The tool and the interactive views (§7) use the same run-scoped cancellation.

---

## 5. The three graphs

Graph definitions live in `graph-core.ts` (`BUILD_GRAPH`, `RESEARCH_GRAPH`, `OPERATIONS_GRAPH`, `graphDefinition`). Each node is `{name, role, fanOut, readOnly}` (`types.ts:GraphNodeDefinition`, `types.ts:NodeName`). The chosen definition is frozen into the run by `store.ts:initRun` as `graphs.definition_json` with a sha256 (`store.ts:graphHash`), and transitions are computed by the pure function `graph-core.ts:decideTransition`.

### Build — `graph-core.ts:BUILD_GRAPH`

`thinker_plan` (thinker, read-only) → `implement` (implementer, fan-out, writable) → `review` (reviewer, read-only) → `test` (tester, read-only) → `audit` (auditor, read-only) → terminal. `graph-core.ts:decideTransition`:

- `thinker_plan` → `implement` ("plan accepted").
- `implement` → `review` when every implementer at the current round/fix has completed, gated by the join check `store.ts:allCurrentComplete`.
- `review` `PASS` → `test`; `FAIL` → back to `implement` with `fixIteration + 1`, capped at `fixIteration >= 2` (blocked, "review fix-iteration cap reached"); any other verdict → blocked.
- `test` `GREEN` → `audit`; `NOT_OK` → back to `implement` with `round + 1` and `fixIteration` reset to 0, capped at `round >= 3` (blocked, "semantic implementation-round cap reached").
- `audit` `PASS` → terminal; otherwise blocked.

So the build graph allows at most two review fix-iterations per round and at most three implementation rounds, and those limits are graph edges, never ad hoc retries. The topology is restated for the supervisor in `contract.ts:supervisorContract`.

### Research — `graph-core.ts:RESEARCH_GRAPH`

`thinker_split` (thinker, read-only) → `search` (searcher, fan-out, read-only) → `thinker_synthesize` (thinker, read-only) → terminal. Transitions: split → search; search → synthesize once all searchers complete; synthesize → terminal. `store.ts:createNextOperations` forces search slices read-only with empty owned paths (`slices.map((slice) => ({ ...slice, readOnly: true, ownedPaths: [] }))`).

Ordinary searches cite a repository revision and path or a frozen input key. Synthesis receives accepted reports labelled by question and slice, separate from the bounded decision history. It reconciles coverage, disagreements and gaps without a verdict. A missing observation means unknown, not agreement or complete coverage.

### Operations — `graph-core.ts:OPERATIONS_GRAPH`

`source_search` (searcher, fan-out, writable) → `thinker_synthesize` (thinker, read-only) → `audit` (auditor, read-only) → terminal. The join waits for every source and advances only if all are `DONE`. Any `BLOCKED` parks it, even if a successful sibling finishes last. A declared checkpoint must match the staged file before accepting `DONE`. The supervisor checks completeness and supplies `DONE` to advance synthesis to audit. `index.ts:decisionBrief` offers that template without treating quoted verdicts as the thinker's decision. Only audit `PASS` completes the run.

The operations graph requires at least one structured command and complete, disjoint ownership: `store.ts:validateOperationalCommands` requires `id`, `name`, `executable`, string `args`, and `cwd`, and `store.ts:assertDisjointOwnership` refuses overlapping writable paths. A declared `checkpoint` must lie under one of the command's owned paths (`store.ts:validateOperationalCommands`; `scripts/delegate_core.py:operational_checkpoint_path`), and the command's `cwd` must equal the worker's working directory (`scripts/delegate_core.py:operational_instruction`).

Roles map to nodes in `store.ts:roleForNode` (`thinker`, `implementer`, `reviewer`, `tester`, `auditor`, `searcher`; `route-picker.ts:DELEGATE_GRAPH_ROLES`). Fan-out slices come from a thinker's `payload.slices` (`store.ts:slicesFromPayload`) or, on a rework cycle, from the previous implementation's slices (`store.ts:previousSlices`). `thinker_plan` and `thinker_split` decisions must carry `payload.slices`, and build slices must have disjoint `ownedPaths` (`store.ts:createNextOperations`, `index.ts:decisionBrief`).

`RUNTIME_VERDICT_NODES` in `scripts/delegate_core.py` and `VERDICT_VOCABULARY` in `graph-core.ts` state that `review`, `test`, `audit` and `source_search` answers must end in one `VERDICT:` line (`PASS`/`FAIL`, `GREEN`/`NOT_OK`, `PASS`/`FAIL`, `DONE`/`BLOCKED`). A positive verdict is never inferred from an exit code: it is read from the answer's final line, or rejected when absent (`index.ts:decisionBrief`, `scripts/delegate_core.py:RUNTIME_VERDICT_NODES`).

---

## 6. Questions and answers through the questionnaire tool

`questionnaire.ts` registers the `questionnaire` tool (`questionnaire.ts:pi.registerTool`). It accepts one or more questions, each `{id, label?, prompt, options[], allowOther?}` (`questionnaire.ts:QuestionnaireParams`), normalizes missing labels to `Q1`, `Q2`, … and `allowOther` to true, and renders through three paths:

- **TUI (`ctx.mode === "tui"`)**: a custom `ctx.ui.custom` component with a tab bar for multiple questions, arrow navigation, `Space` to select the highlighted option, a `Type something.` editor, and a `Submit` tab; `Escape` cancels. On a single question, selecting an option submits immediately; with several questions, selecting advances and the final Submit tab requires `Enter`.
- **Non-TUI with a dialog UI (`ctx.hasUI`)**: `questionnaire.ts:runAcpPicker` presents each question through `ctx.ui.select`, appending `← Back` after the first question and ` Cancel questionnaire` to every picker; after all questions it shows a review picker requiring `✓ Submit answers`, so nothing is sent before confirmation. Free-form answers are typed in chat because input dialogs are cancelled in ACP.
- **Non-TUI without a dialog UI**: returns an `awaiting_user` details state with a Markdown table (`questionnaire.ts:renderAwaitingUser`), numbered so the user can reply with a number, or letter-plus-number for multiple questions.

The tool exists so a supervisor can ask structured questions instead of printing numbered prose (`questionnaire.ts` tool description), and it is what renders as native pickers in JetBrains Air (`questionnaire.ts:runAcpPicker`).

---

## 7. Cancellation from the agent list and the follow view

Cancellation is the only mutation either interactive view may trigger, and it is always confirmed.

- **Agent list** (`agent-list.ts`): `Escape` asks to cancel every running worker of the run in view (`agent-list.ts:handleInput`, `agent-list.ts:runningWorkerNames`); `Enter` confirms (`agent-list.ts:confirmCancellation`); `q`/`Escape` aborts. Keys reach the list only while the editor is empty (`ctx.ui.getEditorText?.()`), key releases are ignored (`isKeyRelease` imported by `agent-list.ts:handleInput` from `@earendil-works/pi-tui`), and non-arrow key repeats are consumed (`agent-list.ts:isKeyRepeat`).
- **Follow view** (`index.ts:startFollow`): the same `Escape`-then-`Enter` confirmation, rendered by `agent-list.ts:renderCancelConfirmation`, and the same editor-empty guard and key-release handling.

Both run `index.ts:cancelRunWorkers`: for each running operation it cancels through the structured cancel script (`herdr.ts:cancelRegisteredAgent`), settles the attempt as cancelled (`store.ts:settleRuntimeAttempt` with `{kind:"cancelled"}`), then calls `store.ts:cancelRunningOperations`, which marks the running operations and the run `cancelled` in one transaction. Cancelling a run (including `op=cancel` and `closeEndedRunTabs` for a `cancelled` run) also suppresses its queued, held, retry-scheduled and lapsed Wave messenger messages (`SupervisorMessenger.cancelWhere` and the currency predicate, none of which confirm a discarded message) and marks its undelivered collection notifications notified (`markRunCollectionNotified`), so later user prompts do not replay them. `pendingCollectionNotifications` excludes cancelled runs and attempts already present in `runtime_decisions`. A worker whose stop cannot be confirmed is named in the returned `CancelRunReport.failed` and in the in-session notice; the run is still recorded cancelled because that is what the operator asked for. An unconfirmed stop is never assumed. The tool takes the same action without an interactive confirmation (§4). A rejected settlement is reported as failed with its reason and next action, never as a live worker. Writable Python workers may run pytest without exporting interpreter or pytest caches; this grants no additional file ownership.

---

## 8. Retry, model-chain fallback and parking

Worker retry is `store.ts:retryRuntimeAttempt`, using `retry.ts:classifyFailure`, `retry.ts:selectModelFallback` and `retry.ts:retryDelayMs`.

- A **transient** failure (`retry.ts:TRANSIENT_PATTERNS`: 429/500/502/503/504, rate-limit, quota, overload, timeout, connection reset/close, `ACPX worker failed`, `terminal=failed`, `QUEUE_RUNTIME_PROMPT_FAILED`, provider credential target churn, report-missing, worker preflight/no usable credential, `REPORT_UNAVAILABLE`, exited before result, a worker gone before its result (Herdr attempt directory removed, agent no longer registered or worker process gone, or `worker orphaned:` at `collect`), an ACP session that could not be opened (`ACPX session ensure failed`; a second consecutive one with the identical message parks the operation instead, with its retained startup evidence named), exited without a candidate, runtime snapshot churn, AgentFS audit or snapshot errors, result-present-but-process-did-not-exit) spends the three-attempt same-model budget (`operation.transient_attempts < 3`) with full-jitter exponential backoff up to 300 s (`retry.ts:retryDelayMs`), recorded as `retry_not_before`.
- When the budget is spent and the frozen chain has another entry, `retry.ts:selectModelFallback` advances `model_attempt` by exactly one and records a `fallback_reason`; the store logs a `model_fallback` event (`store.ts:retryRuntimeAttempt`). An **exact-model lock** never advances (`options.exactLock`, `store.ts:modelFallbackFor`).
- When the budget is spent and there is no further model, the run parks in `awaiting_user` and emits a `retry_exhausted` event (`store.ts:retryRuntimeAttempt`).
- A **permanent** failure parks immediately. `retry.ts:APPROVAL_BLOCK_PATTERN` is checked before the transient scan, so a denied authorization is permanent and never spends the budget. `retry.ts:NEVER_LAUNCHED_PATTERN` is checked after the transient patterns, so a genuine infrastructure failure still falls across the chain. An ownership failure (`[owned_path_escape]`, unowned AgentFS changes) is permanent.
- An `exited` attempt **with** a candidate must be decided, not retried; an `exited` attempt **without** a candidate is a transient `worker-empty-answer` failure and its raw stream is retained (`store.ts:retryRuntimeAttempt`, `scripts/delegate_core.py:retain_incomplete_capture`).
- A cancelled attempt cannot be retried, and a failed coding/operational attempt with an outstanding integration cannot be replaced until the integration is rolled back (`store.ts:outstandingIntegrationFor`).
- Dispatch preflight failures with no registered attempt are fenced to the exact counters that were dispatched, so one failure can never spend the budget twice (`index.ts` dispatch preflight branch, `store.ts:retryRuntimeAttempt`).

Parking and recovery: `store.ts:resolveExhaustion` applies `defer` (records `deferred` and the requested `deferredUntil`), `abort` (operation and run cancelled) or `escalate` (operation and run `blocked`). An operator-approved `retry` or `/graph resume` supersedes the parked attempt and advances the transient counter so the new identity is fresh, without restoring the same-model budget (`store.ts:retryRuntimeAttempt` approved branch). The `delegate_graph` tool exposes these as `op=resolve` and `op=retry`; `/graph resume` is the terminal command. A launchd job that resumes a deferred operation exactly once exists in `scheduler.ts:writeDeferredJob` / `installDeferredJob`, but the interactive picker that would install it (`index.ts:resolveUserDecision`) is not wired to a command or tool path.

Main-session failover is `model-failover.ts`, backed by `lib/model-failover-native.mjs` (`classifyFailoverError`, `findNextFailoverCandidate`, `parseFailoverRoute`, `loadTierRoute`, `sanitizeAssistantError`). It switches model on ordinary, quota and connection-closed failures within a tier route, excludes the whole failed provider, skips candidates with no registered model or configured auth, captures Pi's global `settings.json` and always restores the exact bytes after `pi.setModel` (`model-failover.ts:captureSettings`, `restoreSettings`), and records receipts and events as session entries (`model-failover-ready-v1`, `model-failover-event-v1`). Semantic, terminal, exact-lock and manual-lock conditions stop it; a successful fallback clears exclusions and keeps the replacement.

---

## 9. The numbered agent list and worker detail views

The session-local numbered agent list is `agent-list.ts`. It opens by itself when the first worker of the Pi session registers (`agent-list.ts:noteRegisteredAttempt`, called from `op=dispatch` after `store.ts:beginRuntimeAttempt` succeeded with a `runtime_attempt_registered` progress event), and later registrations append with stable numbers. Numbers are session-local presentation state, never persisted (`agent-list.ts:agentListState` exposes them read-only). Nothing in the list dispatches, settles, retries or decides work, and nothing depends on a Herdr tab.

`agent-list.ts:listRows` renders one row per entry: number, agent name, node, process/acceptance label (`agent-list.ts:processLabel`), short model, and last activity. Settled or superseded workers fold into one summary line (`agent-list.ts:renderSettledSummary`); `s` toggles showing them, their numbers never change, and a folded number still opens details.

`agent-list.ts:attemptDetail` and `renderAgentDetail` show run and status, operation, node, role, transport, model, process state, acceptance, task, the rendered tail of the live output, and the retained answer after settlement (bounded to the first 4 KiB, `ANSWER_LIMIT_BYTES`). Live output comes from the worker's terminal (`lib/pane-read.ts:paneLines`) or its published stream (`lib/live-stream.ts:liveViewFor`); a missing pane or stream is stated, never faked (`agent-list.ts:liveViewForAgent`).

Keyboard model (shared with the follow view): `Enter` alone opens the only running worker or focuses the list for the arrows (the header says `focused` and the marked row is the cursor); up/down move over the visible rows including the folded summary; a number followed by `Enter` opens that attempt directly; `r` refreshes; `q` clears a pending number, returns from details to the list, and closes; `s` toggles settled rows. The redraw timer exists only while the view is open and something listed is running, and it unrefs so it cannot hold the process open (`agent-list.ts:ensureTimer`, `draw`).

The **follow view** (`index.ts:startFollow` / `renderFollow`) is the run-scoped persistent form of `/graph watch --follow`. It redraws every `PI_GRAPH_WATCH_INTERVAL_MS` (default 2000, floor 50, `index.ts:watchIntervalMs`), stops when the run leaves `active`, and accepts the same number-plus-Enter detail opening, arrow navigation and Escape cancellation. `index.ts:refreshWatchLiveViews` is the place the tool waits to read the live views; the renderers stay synchronous so a worker, socket or `herdr` process cannot stall the terminal.

---

## 10. Worker transports

Execution is transport-neutral and ACPX-only. `scripts/delegate.ts:selectTransport` picks `headless` by default and `herdr` only when `HERDR_ENV=1`, `HERDR_WORKSPACE_ID` and `HERDR_TAB_ID` are present and the `herdr` executable exists (`scripts/delegate.ts:completeHerdrIdentity`). An explicit `herdr` fails closed outside a complete workspace; an explicit `headless` never creates a tab. `lib/worker-transport.ts` defines the transport kind and the presentation identity, and `store.ts:registerAgent` rejects a Herdr row without agent/tab/pane identity and a headless row that carries Herdr identity.

- **Headless** (the default, and what any caller gets unless it passes an explicit transport): `scripts/headless_delegate.py` enters `scripts/delegate_core.py:main("headless")`. The worker runs under `scripts/headless_supervisor.py`, a detached process that owns the worker's PTY, its capture files and its loopback live stream (`scripts/delegate_core.py:launch_headless_worker`). The worker is launched as `agentfs run --session <sessionName> --no-default-allows --allow <run-dir> … node --experimental-strip-types scripts/acpx-worker.ts` (`scripts/delegate_core.py:prepare_acpx_attempt`), where `<sessionName>` is the ACPX/AgentFS session minted for the attempt, so the copy-on-write overlay exists before ACPX starts and the agent CLI never runs outside it.
- **Herdr** (optional presentation): `scripts/herdr_delegate.py` enters `main("herdr")`. It creates one Herdr tab per worker (`scripts/delegate_core.py:tab_create_argv`, `herdr tab create`), runs the worker launcher in the tab's pane, and the pane shows the rendered worker stream (`lib/acpx-render.ts:AcpxRenderer`, used by `scripts/acpx-worker.ts`). It requires `HERDR_ENV=1`, `HERDR_WORKSPACE_ID`, `HERDR_TAB_ID` and the `herdr` command (`scripts/delegate_core.py:require_herdr`). The tab is named after the story and role (`herdr.ts:herdrAgentName`, `herdrTabLabel`). `herdr.ts:focusRegisteredAgent` brings a tab forward and verifies the pane identity first; a settled Herdr worker's tab is closed after its ACPX session closes and before the cleanup absence audit (`scripts/delegate_core.py:close_settled_tab`).

Both transports share planning, launch, audit, cancellation, settlement and cleanup in `scripts/delegate_core.py`. Every attempt gets one ACPX session and one AgentFS session keyed by run, operation, model attempt and transient attempt (`lib/acpx-types.ts:createAcpxAttemptIdentity`, `acpxAttemptKey`); a retry or fallback mints a new identity rather than reusing a closed session (`store.ts:beginRuntimeAttempt`). The frozen model selects the adapter: `openai-codex/*` → Codex, `claude-code/*` → Claude, everything else → Pi (`lib/acpx-select.ts:selectAcpAgent`).

The worker's provider environment is private: the credential store of the agent that will execute the model is preflighted (`scripts/delegate_core.py:preflight_agent_credentials`), a mode-600 credential is materialized for the selected provider (`materialize_pi_credentials`, `copy_credential_file`), and only the executing agent's configuration is copied in as mode-600 regular-file snapshots (`copy_runtime_file`). The private Pi settings carry zero packages and the frozen route's thinking level as `defaultThinkingLevel` (`scripts/delegate_core.py:worker_pi_settings`).

---

## 11. JetBrains Air integration through `pi-acp`

Air drives Pi as an ACP agent via `pi-acp`: Air owns a `pi-acp` session whose command is an absolute `npx` path and whose args are `["-y","pi-acp@0.0.31"]` (root `README.md` "Add Pi to JetBrains Air"). There is no Herdr process, workspace, tab, pane or environment variable in this path, and no Herdr resource is created (root `README.md` "Compatibility"). `pi-acp` `0.0.31` and Air `262.834.44` / `262.579.44` are the rehearsed versions (`extensions/pi-agent-wave/README.md` "Requirements and compatibility").

The extension emits structured tool progress through `onUpdate` (`index.ts` `progress`) for each phase: `run_created`, `operations_ready`, `status`, `watch`, `runtime_evidence_materialized`, `runtime_attempt_registered`, `runtime_attempt_settled`, `runtime_candidate_decided`, `runtime_retry_exhausted`, `runtime_attempt_replaced`, `runtime_integration`, `recovery_resolved`, `dispatch_blocked_by_preflight`, `dispatch_refused_by_precondition`, `unlaunched_operation_settled`, `runtime_attempt_failed`, `cancel_of_dead_attempt`, and `cancelled`. Air receives the same run state as the terminal. Because not every ACP client exposes Pi slash commands, Air workflows use the equivalent `delegate_graph` operations (`op=init`, `op=status`, `op=watch`, `op=cancel`, `op=retry`, `op=resolve`, `op=next`) directly (root `README.md` "Run from Air"). The `questionnaire` tool renders as native pickers in Air (`questionnaire.ts:runAcpPicker`, gated on `ctx.hasUI`). Outside a TUI the default dispatch transport is `headless`, so Air needs no Herdr (`index.ts` dispatch branch).

---

## 12. The Claude provider and header handling

`claude-code-auth.ts` registers the `claude-code` provider (`pi.registerProvider`) using `@cgaravitoq/claude-code-core` for credential discovery and refresh (`readClaudeCodeCreds`, `refreshClaudeCodeCreds`) and `lib/claude-auth-stream.ts:streamClaudeCodeAnthropic` for streaming. It also registers `/claude-headers` (`lib/claude-auth-config.ts:registerClaudeHeadersCommand`). Loading the extension does not read credentials or refresh tokens; login and refresh happen on demand.

Request metadata is built by `lib/claude-auth-headers.ts:buildClaudeRequestMetadata`: the version comes from `ANTHROPIC_CLI_VERSION` or the saved config, `CLAUDE_CODE_ENTRYPOINT` defaults to `sdk-cli`, beta flags come from `computeBetas`, and the `user-agent` is `claude-cli/<version> (external, <entrypoint>)` unless `ANTHROPIC_USER_AGENT` overrides it. `lib/claude-auth-headers.ts:transformClaudeRequest` computes the billing block with `buildBillingHeaderValue` before `applyClaudeCodeTransforms` can move system text, and rewrites the `x-anthropic-billing-header` block.

The saved file is `$PI_CODING_AGENT_DIR/claude-code-headers.json` (schemaVersion 1, `claudeCodeVersion`; default `2.1.268` at `lib/claude-auth-config.ts:CLAUDE_CODE_VERSION`), so a successful `/claude-headers update` takes effect on the next request without a restart. `update` only queries `claude --version`; it does not discover new beta flags, billing algorithms or identity changes (`lib/claude-auth-config.ts:updateClaudeHeaders`). Graph workers named `claude-code/*` still execute the actual Claude Code CLI through ACPX; this provider is for the Pi supervisor.

---

## 13. Install, initializer, doctor, migration and uninstall

- **Install** (`extensions/pi-agent-wave/README.md` "Install"): install ACPX `0.13.2` and AgentFS `0.6.4`, then `pi install <source path>` for the retained checkout; after npm publication it will be `pi install npm:@dpugliese/pi-agent-wave`. Restart Pi after installing. There is no enablement step: a worker runs on the adapter its frozen model selects. Herdr is optional. The package binaries declared in `package.json:bin` are `pi-agent-wave-init`, `pi-agent-wave-doctor` and `pi-agent-wave-migrate`; for a checkout they are run through `node`.
- **Initializer** (`scripts/init.mjs:runInit`): writes a valid `model-routing.jsonc` from the models already in the catalog. It defaults to dry-run and `apply` is the only write mode (`scripts/init.mjs:parseArgs`). It reads `models.json` (`lib/catalog.mjs:loadCatalog`), offers only ids found under `providers.<provider>.models[].id`, and never creates providers, credentials or `models.json`. Interactive mode prompts per required tier (`tools`, `coding`, `test`, `review`, `reasoning`, `long-context`) plus the optional `local-fast` tier; `--non-interactive` requires explicit tier flags. Apply validates the generated routing through the real `policy-resolver.mjs` and `route-picker.ts` before committing, backs conflicting originals up under `migration-backups/`, and `rollback --manifest` restores them byte-for-byte (`scripts/init.mjs:runInit`, `runRollback`, `validateViaResolver`, `validateViaRoutePicker`).
- **Ledger installer** (`scripts/install-ledger.mjs:runInstallLedger`, bin `pi-agent-wave-install-ledger`): installs `<agent dir>/scripts/delegate-ledger`, a mode-755 launcher (`launcherText`) that `exec`s the shipped `scripts/delegate-ledger`, which runs `scripts/story-ledger.mjs` beside it. Dry-run by default; `apply` creates, reports `no-change` for identical bytes and mode, refuses a differing file without `--force`, and records a `lib/safe-write.mjs` backup before every write; `rollback --manifest` restores the previous file or removes a created launcher. Separate from the initializer because the initializer's `--force` also rewrites `model-routing.jsonc`.
- **Doctor** (`scripts/doctor.mjs:runDoctor`): read-only. It checks agent-directory resolution, catalog readability, routing JSONC, the six required tiers and roles, non-empty chains, catalog membership, local-model loopback validity, pi-fzf targets, package entry points, and real `policy-resolver` / `route-picker` execution. Its `route-credentials` section names the executing agent for every routed model and whether that agent's credential store is structurally usable (`scripts/doctor.mjs:agentForModel`, `inspectRouteCredential`). It exits nonzero only on a required failure; absent pi-fzf is a warning. Output redacts credential-bearing fields.
- **Migration from a loose install** (`scripts/migrate.mjs:runMigration`): defaults to dry-run and moves conflicting loose extensions to `migration-backups/pi-agent-wave/`, records a manifest, enables the package source in `settings.json` (`scripts/migrate.mjs:settingsWithPackage`), and repairs the pi-fzf `route` / `delegate-model` commands to the installed `route-picker.ts` (`scripts/migrate.mjs:rewriteFzf`). Rollback restores byte-for-byte (`validateRollbackManifest`, `rollback`). The Herdr-managed file `extensions/herdr-agent-state.ts` is deliberately excluded from the conflict set (`scripts/migrate.mjs:HERDR_MANAGED_PATH`).
- **Uninstall** (`extensions/pi-agent-wave/README.md` "Uninstall"): `pi remove <source>`. Removing the package does not remove Herdr, routing configuration, migration backups, or stored Delegate Graph runs. If a loose-install migration was applied, run its rollback first.

---

## 14. Storage and retention

`store.ts:DEFAULT_GRAPH_HOME` / `DEFAULT_DB_PATH` place the store at `~/.local/share/delegate-graph/delegate-graph.db`; `DELEGATE_GRAPH_DB` overrides it. The home is deliberately not a cache directory (`store.ts` comment): the store is the single source of truth for a story's execution record while `prune` cascades, so a reclamable location would make the trail deletable as scratch. The store is created mode 600 with WAL and a busy timeout (`store.ts:GraphStore` constructor, `ensurePrivatePath`), and `CURRENT_SCHEMA_VERSION` is 12 (`store.ts:CURRENT_SCHEMA_VERSION`).

- `runtime-content/` beside the database holds content-addressed input snapshots, retained answers, staged files and manifests (`lib/runtime-content.ts:RuntimeContentStore`). It is not reclaimed by `prune` (`store.ts:prune` deliberately leaves it).
- `evidence/<runId>/` holds the records `collect` retains before removing the transient run directory: settlement evidence, cleanup evidence, the capture stream, and a failure bundle found during collection (`store.ts:retainRunEvidence`, `index.ts:finalizeRunDirectory`); `delegate_core.py` also writes a `startup-failure-<operation>-<transient>-<model>/` directory there for an attempt whose ACPX session could not be opened. The reported paths resolve while the run exists.
- `failures/<runId>/` holds `unlaunched-<operationId>.json` diagnostics for operations that were never dispatched (`store.ts:retainRunDiagnostic`, `index.ts:settleUnlaunchedOperation`).
- `<graph home>/runs/delegate-graph-herdr-run-<run8>-op-<op8>.*/` is one operation's private run directory, mode 700, removed when that operation settles (`index.ts:finalizeRunDirectory`). A dispatch that never registers a worker removes the directory it created (`index.ts:discardUnlaunchedRunDirectory`). Private run directories live beside the graph database so they survive a reboot, and never use `TMPDIR`.
- `runtime-integration-staging/` holds journal staging on the same filesystem as the workspace (`lib/runtime-integration.ts:RuntimeIntegration`).

`/graph prune <days>` (`store.ts:prune`) deletes `terminal`, `blocked` and `cancelled` runs older than the cutoff and reclaims their evidence, never-dispatched diagnostics, and the transient run directory of every operation that registered a worker (resolved exactly from `agents.acpx_cancel_script`, before the rows are deleted). The story ledger tables (`ledger_entries`, `ledger_claims`, `ledger_aggregates`) hold **no foreign key to `runs`**, so the story's record survives the run; a settled outcome in the database may name a path that stops resolving once its run is pruned. `store.ts:recordLedgerEntry` computes the sequence inside the insert transaction and the unique index refuses a duplicate rather than allowing a gap; `store.ts:auditStoryLedger` recomputes each aggregate's percentage and reports `AGGREGATE_MISMATCH` (plus `LEDGER_EMPTY`, `SEQUENCE_GAP`, `AGGREGATE_INVALID`). `/graph ledger` is a derived read-only view of one run (`store.ts:runtimeLedger`) and is consulted by no gate.

---

## 15. Security and credential handling

Pi extensions run with the user's full system access (`extensions/pi-agent-wave/README.md` "Security"; root `README.md` "Security"). The package bundles no external runtimes, credentials, user settings, databases or generated evidence (`package.json:files`).

- **Credential preflight** (`scripts/delegate_core.py:preflight_agent_credentials`) checks the store of the agent that will execute the model, never another agent's. The three copies of that mapping must agree: `scripts/delegate_core.py:agent_for_model`, `scripts/doctor.mjs:agentForModel` and `lib/acpx-select.ts:selectAcpAgent`. Pi providers are checked with `pi auth check --provider <p> --json --no-refresh`; Codex with `CODEX_HOME/auth.json` (`tokens.access_token`); Claude with Pi’s private `claude-code` OAuth entry.
- **Materialization**: `scripts/delegate_core.py:materialize_pi_credentials` writes an attempt-private mode-600 `auth.json` holding only the selected provider's entry (`materialize_credential_file`, `write_private_bytes`). The live `~/.pi/agent/auth.json` is never linked into an attempt; Codex and Claude receive only access tokens in private host files. Only the executing agent's configuration is delivered, as mode-600 regular-file snapshots (`copy_runtime_file`); Pi's `models-store.json` is a mutable catalog copy, and nothing is delivered as a symlink.
- **Claude self-writes**: Claude's attempt copies of `settings.json` and `.claude.json` are tolerated self-writes; `scripts/delegate_core.py:verify_provider_links` requires them still to be a mode-600 JSON object and records every change as `configurationSelfWrites`, never a boundary failure. Codex's attempt copy of `config.toml` may gain `[projects."<dir>"]` trust entries for directories inside the attempt, which Codex writes for every new working directory (each attempt runs in a fresh AgentFS mount): compared as TOML against a pristine copy kept in the attempt directory, anything else changed, a changed or removed existing entry, an entry outside the attempt, or a file that no longer parses still fails, and each accepted entry is recorded in `configurationSelfWrites` (2026-10-04, `tasks/handoff-codex-trust-selfwrite.md`). Every other snapshot keeps exact bytes.
- **Codex full access**: macOS refuses a sandbox inside the AgentFS sandbox, so Codex's own Seatbelt wrapper failed every command (`sandbox_apply: Operation not permitted`). `scripts/delegate_core.py:provider_runtime_environment` sets `INITIAL_AGENT_MODE=agent-full-access` for Codex workers only, the `codex-acp` mode without Codex's sandbox and with approval policy `never`; Codex commands are confined by AgentFS like Pi and Claude workers, network included (`tasks/handoff-codex-full-access.md`). The variable is internal to `codex-acp` 1.10.0.
- **Host services**: a service in `host-services.jsonc` runs on the host, outside the sandbox and its audit, only when the supervisor attaches it at `op=dispatch` (`lib/host-services.mjs`, `scripts/host_service_launcher.py`). Its loopback port has no authentication. Only tools whose writes are disposable belong there (`tasks/handoff-host-services.md`).
- **Platform metadata**: macOS `._*` and `.DS_Store` files are never staged or placed, inside an owned path too (`lib/agentfs-sandbox.ts:auditAgentFsChanges`); the macOS overlay writes `._*` beside the files a worker creates (`tasks/handoff-repository-sidecars.md`).
- **Failure redaction**: `scripts/delegate_core.py:redact_failure_text` masks credential-shaped material in failure bundles, and `without_target_paths` reduces absolute paths to basenames. The doctor's `route-credentials` output names the agent and remedy, never a token value.
- **Private files**: settlement evidence, results, captures, tokens and run directories are created mode 600/700 (`write_private_bytes`, `lib/runtime-content.ts:RuntimeContentStore`, `scripts/runtime-settle.ts:publishEvidence`). `publishEvidence` writes a private temporary file, fsyncs it, and links it into place exclusively, so a crash leaves a replayable absence rather than a truncated record.
- **Headless notifications**: user notification is in-session only (`ctx.ui.notify`); no modal dialogs, speech or sounds. `index.ts:notifyExhausted` returns early outside the TUI, and a retry-exhausted run parks for an operator decision instead of blocking on a desktop prompt.

---

## 16. Known limitations

These are recorded in `extensions/pi-agent-wave/README.md` "Known limitations" and reproducible from the code:

- **Absolute host paths escape the sandbox.** Inside `agentfs run` on this host, a process that changes into an absolute host path writes to the host outside the overlay, invisible to the ownership audit (`scripts/delegate_core.py:operational_instruction` doc comment; `AGENTS.md`). Workers are told to stay in `.`; a declared checkpoint that exists on the host with no overlay change fails settlement (`scripts/runtime-settle.ts:observeCheckpoint`). Initialization addressing lint (`lib/task-host-paths.ts`) and declared snapshots (`lib/run-inputs.ts`) prevent known unprepared task references, not arbitrary worker access; general confinement remains open.
- **Adapter provenance.** Pi is proven end to end on the build, research and operations graphs; Codex is proven on the research, build and operations graphs; Claude has passed the adapter probe and settled single live operations (2026-10-04, `tasks/handoff-host-services.md` §6) but has not run a whole graph (`extensions/pi-agent-wave/README.md` "Adapters"). Codex without a terminal has no file access, which only the evidence-only review gate removes (`AGENTS.md`).
- **Quality is not measured.** The measurement driver accepts candidates automatically; independent review of a candidate remains the caller's decision (`extensions/pi-agent-wave/README.md` "Verification tooling", "Known limitations").
- **Empty captures.** A worker that exits without a candidate is a transient `worker-empty-answer` failure replaced by `op=retry`, and its raw stream is retained for diagnosis (`retry.ts:TRANSIENT_PATTERNS`; `scripts/delegate_core.py:retain_incomplete_capture`). The underlying cause is not always known.
- **Dispatch identity is reserved at registration, not before launch.** A crash between the launcher's start and the attempt's registration leaves a launched worker with no attempt row, settled through `cancel` (`store.ts:beginRuntimeAttempt`; `extensions/pi-agent-wave/README.md` "Known limitations").
- **No browser inside a worker on macOS.** `agentfs run` denies `IORegisterForSystemPower`, and every Chromium-family browser crashes at startup inside it (`tasks/handoff-worker-browser-sandbox.md`). A worker gets a browser as a host service instead (§15).
- **Live proofs need a capable host**: AgentFS loopback binding and mounting, process inspection, provider credentials, and explicit authorization to spend credits (`extensions/pi-agent-wave/README.md` "Known limitations").
- **Windows is unsupported.** `scripts/headless_supervisor.py` requires the private PTY executable `script`; `scripts/doctor.mjs` fails `agentfs-platform-sandbox` outside `darwin`/`linux` (`scripts/doctor.mjs` platform check); and AgentFS `0.6.4`, a hard requirement, needs FUSE and Linux mount namespaces (`extensions/pi-agent-wave/README.md` "Watching a worker"). Windows support is a later goal (operator, 2026-10-04): new designs keep per-platform configuration where a platform differs and must not rule Windows out; host services (`tasks/handoff-host-services.md`) accept a `win32` start entry today, though their process handling is POSIX only.

---

## How this document was sourced

The baseline description was sourced from git `50f05b5` and cites the corresponding file and symbol. Later increments above cite their implementation and work orders. The primary sources read in full or in the cited regions were `types.ts`, `graph-core.ts`, `retry.ts`, `contract.ts`, `commands.ts`, `index.ts`, `store.ts`, `agent-list.ts`, `questionnaire.ts`, `herdr.ts`, `model-failover.ts`, `claude-code-auth.ts`, `route-picker.ts`, `scheduler.ts`, `delegation-identity.ts`, `cmux-session.ts`, the `require-*.ts` guards, `lib/` (`acpx-types`, `acpx-select`, `worker-transport`, `live-stream`, `pane-read`, `runtime-results`, `claude-auth-config`, `claude-auth-headers`, `model-failover-native`, `routing-template`), `scripts/` (`delegate.ts`, `delegate_core.py`, `headless_supervisor.py`, `stream_endpoint.py`, `runtime-settle.ts`, `init.mjs`, `doctor.mjs`, `migrate.mjs`, `policy-resolver.mjs`, `acpx-plan.ts`), `package.json`, and both READMEs. The retained plan answer and the PRD tree were treated as a checklist, not as a source; neither was modified. That initial source inspection left `specification.md`, `AGENTS.md`, the READMEs and all code untouched; the worker resources increment records later implementation changes.