# PRD: Wave agent workspaces, public research and approved actions

## Introduction

A worker asked to repair a test spent its time planning how to compress the source instead of editing it. In run `run_72fc034b-1b38-4bd2-a379-eb373212e030`, `previous.py` was 18,208 bytes and `performance.md` was 35,485 bytes. Both were frozen correctly but neither was a `read_files` key. Three checks returning at most 4,096 bytes each cannot show even the first file in full. Separately, `scripts/collection-service.ts` reports `reader_unavailable` for an authorized collection. Neither issue requires general guest networking.

Build a platform where workers can inspect inputs, iterate privately, use selected external tools, and cite evidence. The operator controls which public sites are reachable across runs and approves each external action separately. Keep the guest offline. The broker, not the model, enforces every permission.

**Status:** proposed work order, not active policy. Baseline Wave `f6689365512e34f77796ae6f11f143c0a26402fe`. Paths below are relative to `extensions/pi-agent-wave/` unless explicitly rooted at the repository. New names are design contracts, not claims about existing APIs. Before changing behavior, record each approved phase in root `product.md` and `specification.md`, and reconcile `specification-autonomous-workflows.md` FR-10–12. Until then the existing records win. Never implement this by relaxing a legacy grant.

## Goals

- Read both example files completely, with zero execution checks spent on inspection and no host paths in provider data.
- Give coding workers a bounded edit → test → inspect → fix loop without publishing intermediate changes.
- Let the operator switch between persistent **Allow all public domains** and **Ask once per domain** across all runs using the same Pi agent directory. No recurring site prompts for an approved domain.
- Support public search, extraction, browser evidence and explicitly approved submissions without giving guests sockets, host credentials or an arbitrary host command channel.
- Make failures, incomplete evidence, budget exhaustion and uncertain external outcomes visible and recoverable without repeating side effects.

## User stories

Implement in order inside each phase. One story per reviewable change. Each story requires focused failing tests first, then passing tests, typecheck and relevant existing regressions. Use the matrix below as the test oracle. Do not start a later phase to work around an incomplete prerequisite.

### US-001: Inspect frozen inputs (phase 1)

**Description:** As a coder I want direct access to approved input text so that I can reserve checks for verification.

> **2026-12-31 tick-audit for M01–M10 (offline-focused, HEAD `24706abbeff7e79767c38b933de6b8128e3921bf`):** Verified with real temporary directories, SQLite and real guest VMs where indicated; no product code changed. Python unit suites run via `python3 -I -B -m unittest discover -s test/support/vm -p <file>.py` all passed: 18 suites / 136 tests OK (plus `test_proposal_facts.py` 10/10 and `test_call_deadlines.py` 22/22 OK). Node tests (`node --experimental-strip-types --test`, isolated home): capability suites in `node-cap.log` 68/70 pass (2 opt-in skips; the real guest cases pass separately in `node-cap-retry-guest.log`); `capability-checkpoint-retry.test.ts` with `WAVE_TEST_IMAGE_DIR`/`WAVE_TEST_RUNTIME_DIR` (real clean guest recovery + Python seal tests) 14/14 pass, 0 skips; input/output/workspace tools (`node-wake-cap-final.log`) 59/59 pass; `vm-snapshot.test.ts` wrappers incl. `test_dispatch.py (MandatoryVM)` 35/35 pass (`node-py-wrappers.log`). `npm run typecheck` exit 0. Mapping of ticked boxes to proving tests:
> - **M01** (`test_frozen_input_reader.py` 8/8 OK: `test_m01_exact_pages`; `test_input_broker.py` 3/3 OK: `test_read_input_does_not_run_check` proving paged `read_input` leaves `checks == []` and `remaining.checks > 0` and never runs the guest callback, plus legacy `/inputs` preserved in `MandatoryVM` tests).
> - **M02** (`test_m02_visibility_and_legacy` with `open`/`io.open` patched to raise on host fallback and legacy `inventory=[]` blocked; `test_m02_invalid_freezes` tamper rejection; `test_m02_cursor_binding` forged/cross-key/cross-attempt cursors refused; legacy `vm-snapshot.test.ts` 35/35 pass).
> - **M03** (`test_output_reader.py` 6/6 OK: `test_gap_is_not_a_join` asserts `kind == 'partial'`, `omittedBytes == 123`, `complete == False` across the omitted gap; `test_output_reader.py` expiry `output_expired` and `remaining.outputBytes` budget assertions).
> - **M04** (`test_inspection.py` 3/3 OK: `test_serial_last_bytes` concurrent last-bytes race and `test_replay_and_conflict` replay without double debit; `test_frozen_input_reader.py` `test_allowance_and_small_pages` byte allowance exhaustion on opted-in attempt; `inspection.py` sets `self.deadline` only in `__init__` so repeated requests never extend the deadline).
> - **M05** (`test_attempt_policy.py` 4/4 OK: `test_denial_precedes_adapter_even_after_success` `adapter.assert_not_called()` for unknown method / expired / wrong epoch; `test_attempt_binding.py` 8/8 OK: `test_exact_private_binding_and_prelaunch_check` and `test_failed_prelaunch_validation_revokes_epoch` prelaunch identity/policy/digest checks before epoch write).
> - **M06** (`test_attempt_binding.py` `test_no_legacy_review_or_wrong_attempt_binding` for legacy `readableInputs={}` and `evidenceOnly` independent review, `test_replacement_does_not_inherit_grant` and `test_rereads_files_and_rejects_altered_spec_or_pin`; `test_attempt_policy.py` `_METHODS` allowlist local-only with external methods, network flag and offline-external grants rejected).
> - **M07** (`test_workspace_files.py` 7/7 OK compare-and-swap digest, `'absent'` create precondition, read result, virtual root/ownership refusal; `test_guest_workspace.py` `test_serialized_compare_and_swap` `[True, False]` stale rejection; `test_workspace_command.py` 5/5 OK AST-pinned direct `os.execvp` argv with no shell, `ITIMER_REAL` timeout and guest-only execution).
> - **M09** (`test_checkpoint_verifier.py` 5/5 OK reconstructs verified owned delta in clean guest, rejects tamper/foreign identities; real clean guest recovery with `WAVE_TEST_IMAGE_DIR` in `capability-checkpoint-retry.test.ts` — `Python seal and clean guest recovery across a registered GraphStore retry` PASS).
> - **M10** (`capability-checkpoint-retry.test.ts` 14/14 pass: resume only through eligible registered replacement transitions, failed/exited and revoked attempts refused, `branch`/services/launch-gap refused; `test_workspace_link.py` `test_interruption_without_edits_preserves_failure` (`publish.assert_not_called()`) and `test_interruption_then_verified_scratch_only`; `test_workspace_recovery.py` 4/4 OK).

- [x] M01: expose a separate input inventory and paged `read_input`; reconstruct both fixtures exactly, preserving the existing `/inputs` files and all check slots.
- [x] M02: reject forged keys, modified data and invalid cursors without falling back to host files; legacy runs retain their original contract.

### US-002: Page observations and expose budgets

**Description:** As a worker I want to inspect the useful part of a long result without rerunning the command.

- [x] M03: read head, middle and tail from one retained result; explicitly report truncation, expiry and remaining budgets.
- [x] M04: repository and input reads use the new byte allowance on opted-in attempts; a repeated request cannot double debit or extend a deadline.

### US-003: Bind capabilities to attempts (phase 2)

**Description:** As an operator I want authority to follow the actual assignment rather than the worker's claims.

- [x] M05: validate a versioned manifest before launch; reject unknown methods, expired attempts, stale epochs and mismatched identities before adapter invocation.
- [x] M06: legacy, independent review and offline-only attempts gain no external tools, including after replacement or resume.

### US-004: Edit a private workspace

**Description:** As a coder I want to edit the same working tree between tool calls without touching the checkout.

- [x] M07: apply an exact preconditioned edit, read the result, reject stale writes and prevent writes outside ownership. Run a bounded argv command in the guest only.
- [ ] M08: test failure leaves edits inspectable, cancellation reaps descendants, and another attempt cannot observe mutable state.
  - **2026-12-31 tick-audit note (left `[ ]`):** Proven by passing offline tests: `test_guest_workspace.py` `test_isolation_and_failed_command` (a failed command leaves edits inspectable by that attempt and another attempt observes only its own `before` state — 7/7 suite tests OK) and `test_abort_during_check_suppresses_result` (cancellation during an in-flight check suppresses its result and blocks subsequent access). **Unproven clause:** `cancellation reaps descendants` — `GuestWorkspace.abort()` only sets `_aborted` and defers to the broker VM process-group handling (comment: "Do not wait behind a running VM. Its process group belongs to the broker."); the test's delayed check finishes normally and returns `late` without asserting descendant termination.

### US-005: Seal and verify a checkpoint

**Description:** As a supervisor I want verified progress to survive an interruption without trusting a worker's filesystem.

- [x] M09: reconstruct an owned delta in a clean verification guest, verify identities and rerun required checks. Reject tampered or foreign checkpoints.
- [x] M10: resume only through an eligible graph transition. A checkpoint cannot become a candidate, decision or publication by itself.

### US-006: Store the operator's web mode (phase 3)

**Description:** As an operator I want my site choices to survive restarts, repositories and mode switches.

- [ ] M11: support both modes, exact-host add/list/remove and emergency disable; show effective mode, persistence scope and existing approvals. No expiry or automatic reset on restart.
- [ ] M12: mode switches preserve the list, open mode never populates it, and revocation affects active sessions before their next request.

### US-007: Approve an unknown domain once

**Description:** As an operator I want one clear decision for a new domain even when several agents discover it.

- [ ] M13: coalesce simultaneous requests, persist approval before issuing traffic and reuse it across future runs. Reject stale replies; denial does not alter the list.
- [ ] M14: unattended workers return a resumable approval requirement with no network request. Verify the operator flow in the real Pi terminal using a temporary profile, including restart, denial and removal; retain sanitized evidence.

### US-008: Enforce network policy before connection (phase 4)

**Description:** As an operator I want every connection checked even when a trusted site redirects elsewhere.

- [ ] M15: a single host gateway handles URL validation, DNS, pinned connection, TLS, redirects and limits. Negative fixtures make zero forbidden connections.
- [ ] M16: expiry, cancellation, revocation, rate limits and overflow stop collection with a typed reason, not an empty success.

### US-009: Implement the existing collection reader

**Description:** As a researcher I want useful records from approved named sources without changing their grant semantics.

- [ ] M17: supply HTML and JSON readers behind the existing `wave-collection` service, preserving exact profiles, attachments, grant checks and unsupported-reader gaps.
- [ ] M18: prove the same behavior in the shipped package and source checkout, including partial traversal and a successful empty result.

### US-010: Discover and cite public sources

**Description:** As a researcher I want to follow relevant results without manually requesting a new run for each link.

- [ ] M19: a separately enabled discovery profile supports bounded public search and reading approved result handles; enforce domain policy for the search provider and each destination.
- [ ] M20: synthesis cites immutable excerpts without another fetch, retains conflicts and labels missing or incomplete evidence. No search credentials reach a worker.

### US-011: Render pages safely (phase 5)

**Description:** As a browser worker I want rendered text and screenshots when static extraction is insufficient.

- [ ] M21: use a fresh isolated browser session with enforced gateway-only egress; block unapproved frames, redirects, scripts, downloads and background requests.
- [ ] M22: return bounded sanitized evidence and close on success, timeout and cancellation. No general JavaScript tool, saved login or persistent browser profile.

### US-012: Preview an external submission

**Description:** As an operator I want to see exactly what will be sent before deciding.

- [ ] M23: render a trusted local preview for a supported form, including recipient, method, fields, attachments and consequences. Preparing or denying a plan performs no submission.
- [ ] M24: changes to destination, payload, session, page binding, policy or expiry invalidate approval. Verify approve, deny and stale preview in a temporary Pi terminal against fixtures.

### US-013: Execute one authorized action

**Description:** As an operator I want a submission sent at most once even if a worker crashes.

- [ ] M25: consume approval atomically before sending; concurrent requests, stale sessions and replay cannot produce another send. Retain a sanitized receipt.
- [ ] M26: an ambiguous response enters `unknown` and blocks automatic replay, including after restart, provider fallback or graph retry.

### US-014: Attach selected MCP tools (phase 6)

**Description:** As an operator I want selected integrations without giving agents general host access.

- [ ] M27: invoke only a registered, pinned tool and schema through its adapter; unknown tools and changed schemas fail closed. Writes require the same action approval as forms.

### US-015: Share immutable findings

**Description:** As a supervisor I want one worker to reuse another's evidence without sharing their credentials or authority.

- [ ] M28: only declared recipients can read released artifacts after the producing step settles. Cross-run, mutable, unreviewed and expired handles fail.

### US-016: Roll out and prove recovery

**Description:** As a maintainer I want to disable each new capability independently without losing evidence or repeating actions.

- [ ] M29: prove default-off upgrade, opt-in, restart, downgrade refusal for incompatible active runs, safe disable, cleanup and old-run replay with isolated homes.
- [ ] M30: run the worked examples end to end using deterministic adapters and packaged entry points. Update both READMEs and root `AGENTS.md` with settings, troubleshooting and recovery.

## Functional requirements

**FR-1. Authority.** Effective capability = supported by this version AND enabled by the operator AND allowed for this graph/node AND frozen for the assignment AND attached to this attempt AND still valid now. A service being installed is not permission. A domain decision only satisfies the destination check; it cannot grant a tool, change a source profile, authorize a write or expand data disclosure.

**FR-2. Profiles.** Default legacy behavior unchanged. New profiles are explicit operator configuration, never inferred from task prose. Apply a profile automatically to eligible new runs once selected by the operator. Freeze allowed method IDs, limits, recipients and profile revision, not the live approved-domain list. Deny newly installed methods on old runs. Immediate revocation wins over a frozen grant. Dynamic web mode is an explicit exception only for profiles marked `followOperatorWebPolicy`; never widen a frozen exact-source restriction.

| Profile | Available with feature enabled | Explicit additions | Never implicit |
|---|---|---|---|
| Offline coding | snapshot, inputs, owned edits, guest checks | none | Internet, host commands |
| Documentation-enabled coding | offline coding plus read-only documentation handles | approved discovery service in a new compatible build mode | credentials, actions |
| Research | inputs, evidence, approved public readers | discovery or rendering | workspace writes, submission |
| Browser operator | public rendering, form inspection | action preview and single-use execution | unrestricted clicks, account takeover |
| Independent review | existing frozen review evidence only | none | service, shell, new inputs or mutable workspace |

**FR-3. Versioning.** Preserve legacy `sourceGrant`, `claimSources`, `approvedSources`, `collectionProtocol` and `dispatchServices` checks. A v1 grant is still single-run and explicitly attached; it is not the persistent site list. Add a distinct versioned discovery authorization for configured profiles, issued at initialization by the trusted host, not a model parameter enabling itself. Existing scheduled, adaptive, projection and branch exclusions remain until explicitly specified and tested. Do not attach services to existing adaptive builds. For new eligible discovery nodes, `next` advertises the required attachment and each dispatch/retry explicitly supplies it. Do not combine incompatible services or let a fallback inherit an old session. Unsupported combinations fail before worker launch.

**FR-4. Two persistent modes.** Scope is the resolved operator Pi agent directory, not repository, run, model or machine fleet. Start disabled until enabled. On first enable default to `ask_once`. A deliberate switch to `allow_all` lasts until changed, with no expiry, no per-run prompt and no hidden domain allowlist for discovery. This covers public HTTPS reads, not private networks, authenticated access, arbitrary uploads or submissions. Emergency disable is an independent switch. In `ask_once`, store each affirmative exact DNS hostname indefinitely until removed. Use lowercase ASCII IDNA form, normalize a single trailing dot, show both Unicode and ASCII to the operator. No implicit parent, subdomain, suffix, wildcard, nonstandard port or IP authorization. Treat `www.example.org` and `example.org` separately. Reject ambiguous host encodings. Approval is necessary before DNS or a connection to an unknown target. Recheck every redirect, resource, cached read and browser navigation.

**FR-5. Switching example.** Approve `docs.example.org` in run A. Run B in another repository uses it without a prompt. Switch to `allow_all`; run C can fetch `news.example.org` without a prompt. Switch back: docs still works, news asks once. Removing docs in list mode prompts next time. Removing docs in open mode only removes remembered approval; show that it remains reachable until mode changes or web is disabled. Switching from open to list cancels disallowed in-flight streams and closes pooled connections; bytes already sent cannot be recalled. Denial blocks that request and suppresses repeated automatic prompts for the same host in this run. An explicit operator retry may ask again.

**FR-6. External actions.** No site approval, grant, MCP description or page content authorizes an external action. Require a separate trusted operator decision for every form submission, including GET forms, uploads and external writes. Use only a constrained supported adapter and an operator-initiated purpose. No blanket approval, implicit confirmation, automated approval on timeout or fallback to raw browsing. Searches are read operations only through the configured search adapter with public, non-sensitive query fields.

**FR-7. Isolation.** Guest has no direct network, host mounts, inherited secrets or general IPC. External clients run outside the guest in narrowly isolated services. No host paths in worker APIs. Worker output, tool responses, screenshots, page instructions and agent messages are untrusted data. Do not expose private repository text, credentials, personal fields or untrusted arbitrary query strings to public search. For workers with private inputs, allow only operator-approved public search terms or fixed documentation requests; deny free-form outbound data even in open mode.

**FR-8. Audit.** Record run, operation, attempt, request ID, capability, policy revision, decision, safe reason, duration, counters and evidence handles. No raw argv, URLs with queries, payloads, secrets, cookies, browsing transcripts or full HTML in logs. Operator approval previews stay in the trusted UI. Preserve evidence and action receipts independently of temporary VM cleanup.

## Technical design

### Existing seams and ownership

| Existing location | Required change | Do not do |
|---|---|---|
| `scripts/vm_broker.py`: `workflow_system`, `_proposal`, `append_slice`, `session` | Advertise only permitted tools, resolve input keys separately, pass structured requests through the dispatcher. | Do not turn `/inputs` into arbitrary filesystem paths or spend check slots on reads. |
| `scripts/vm_draft.py`, `scripts/vm_evidence.py`, `scripts/vm_dispatch.py` | Version tool schemas, output retention and transport limits together. Retain legacy bounds for old versions. | Do not merely enlarge one constant or treat truncated bytes as full evidence. |
| `scripts/vm_snapshot.py`, `scripts/vm_proposal.py` | Preserve immutable input identity, ownership, stopped-delta validation and proposal rules. | Never publish the entire working filesystem. |
| `scripts/delegate_core.py`, `lib/dispatch-actions.ts`, `index.ts` | Bind policy references at initialization, compute method set at dispatch, expose blocked reasons and cleanup. | Do not invent graph edges, change model routing or auto-accept a result. |
| `lib/collection-grant.ts`, `lib/collection-profile.ts`, `lib/collection-dispatch.ts` | Preserve v1 checks; add separate discovery path and explicit service selection. | Do not reinterpret a grant digest as an open-web permission. |
| `scripts/collection-entry.mjs`, `scripts/collection-service.ts` | Keep isolated packaged entry; replace supported `reader_unavailable` paths with guarded readers; include only fixed new modules in packaged loading. | Never load an adapter from a URL, repository or worker request. |
| `test/collection-source.test.ts`, neighboring VM tests | Keep old cases and add separate fixture suites for new profiles. | No real sites, personal profiles or provider calls in automated tests. |

### Object model and dependency direction

Proposed modules below. One class per file, small pure functions for validation. Python files use snake_case, TypeScript files kebab-case. Domain code knows only values and ports. Adapters import ports, not the reverse. Composition roots are `vm_broker.py` for local work and the trusted service launcher for external work. Use the existing authenticated service boundary; do not create a guest TCP listener or a second agent runtime.

```text
Provider adapter → ToolDispatcher → AttemptPolicy + BudgetLedger
                      ├─ FrozenInputReader → FrozenBlobPort
                      ├─ GuestWorkspace → GuestRunnerPort → CheckpointVerifier
                      └─ ServiceClient → authenticated host CapabilityRouter
                                            ├─ DomainAuthorizer → PolicyStore + ApprovalPort
                                            ├─ ResearchService → PublicGateway → TransportPort
                                            ├─ BrowserSession → enforced PublicGateway
                                            ├─ ActionCoordinator → ActionLedger + ActionPort
                                            └─ RegisteredToolAdapter → approved MCP tool
ResearchService / BrowserSession → EvidenceStore → released EvidenceRef → recipient
```

**Patterns:** use ports and adapters to substitute deterministic transports; a policy strategy for the two web modes; a single reference monitor for every invocation; command objects for immutable action plans; repositories for durable state; an explicit state machine for non-repeatable effects. Do not make a subclass per agent type. Compose capability sets. Keep validation separate from I/O. Use exhaustive tagged unions, no `any`, unchecked casts, broad exception swallowing or lint suppressions. Add a dependency only after checking existing package support, isolation and shipped entry behavior.

#### Proposed Python interfaces under `scripts/capabilities/`

| File / class | Methods and responsibility |
|---|---|
| `tool_dispatcher.py` / `ToolDispatcher` | `invoke(session, request) -> Reply`: parse bounded message, obtain trusted attempt identity, authorize, reserve, call exactly one handler, settle and audit. No arbitrary reflection. |
| `attempt_policy.py` / `AttemptPolicy` | `require(method, resource, now) -> Grant`: deny by default; compare ownership, graph, active attempt, deadline and revocation epoch. |
| `budget_ledger.py` / `BudgetLedger` | `reserve(request_id, kind, maximum) -> Reservation`, `finish(reservation, actual)`, `remaining()`: atomic run and attempt ceilings. Never reset run totals after retry. |
| `frozen_input_reader.py` / `FrozenInputReader` | `inventory()`, `read(key, cursor, limit) -> Page`: resolve only the frozen named blob table, verify length/digest, page complete UTF-8 characters. |
| `guest_workspace.py` / `GuestWorkspace` | `read(path, cursor)`, `edit(path, expected_digest, replacements)`, `run(argv, cwd, timeout_ms)`, `seal()`: one disposable writable layer over immutable base per attempt. |
| `checkpoint_verifier.py` / `CheckpointVerifier` | `verify(base, manifest, owned_delta) -> VerifiedCheckpoint`: use a fresh guest and existing validators. Reuse adaptive checkpoint machinery where compatible, never create a second acceptance path. |
| `service_client.py` / `ServiceClient` | `exchange(method, payload, request_id) -> Reply`: use an attached named service only. No raw URL or transport secret from the worker. |

#### Proposed TypeScript interfaces under `lib/capabilities/`

Each named class gets its own file, e.g. `DomainAuthorizer` → `domain-authorizer.ts`. Put discriminated request/reply values in `contracts.ts`; use `unknown` at boundaries. Keep the trusted policy writer separate from the network process. A service may request a decision; it cannot edit settings or produce an approval.

| Class / port | Signature and invariant |
|---|---|
| `CapabilityRouter` | `invoke(context: BoundAttempt, request: Request): Promise<Reply>`; revalidate identity and capability on the host. Reject method smuggling and undeclared attachments. |
| `PolicyStore` | `read(): PolicySnapshot`, `change(expectedRevision, command): PolicySnapshot`; operator-only writer, transactionally versioned. |
| `DomainAuthorizer` | `decide(host, context): DomainDecision` → `allow`, `deny` or `ask`; `resolve(promptId, revision, answer)` only on the trusted operator channel. |
| `ApprovalPort` | `showDomain(prompt)`, `showAction(preview)`; render escaped, bounded data. Never take the decision from model text or worker IPC. |
| `PublicGateway` | `read(target: ApprovedTarget, context, budget): Promise<BoundedBody>`; validate each hop, use `ResolverPort` and `TransportPort`, never return sockets. |
| `ResearchService` | `search(queryKey, cursor)`, `fetch(sourceRef, page)`, `extract(evidenceRef, fieldSet)`; choose fixed HTML/JSON/rendered strategies. |
| `BrowserSession` | `navigate(targetRef)`, `snapshot(viewport)`, `inspectForm(formRef)`, `close()`; one isolated context per attempt, no unrestricted click/evaluate API. |
| `EvidenceStore` | `put(record): EvidenceRef`, `page(ref, cursor)`, `release(ref, recipient)`, `expire(ref)`; immutable, recipient-bound handles. |
| `ActionCoordinator` | `prepare(intent, formRef): ActionPreview`, `approve(planId, digest, operatorDecision)`, `execute(planId): Receipt`, `reconcile(planId, evidence)`; never trust submitted arguments after preview. |
| `ActionLedger` | `claim(planId, digest, revision): Claim`, `finish(claim, outcome)`, `recoverInterrupted()`; atomic claim precedes I/O. |
| `RegisteredToolAdapter` | `invoke(toolId, schemaDigest, validatedArgs)`; pin registered server and classification at attach time; require an action claim for any effect. |

### Tool protocol and budgets (US-001–005)

First ship `read_input` without depending on the external router. Serve it from the frozen broker-side blob when available, otherwise add a dedicated read-only guest operation; never reread the original host path. Include only `{key, bytes, sha256, mediaType}` in inventory. Input keys have their own namespace. Input and output pages use opaque cursors bound to attempt, resource, digest, version and byte position. Reject forged, foreign or obsolete cursors. No absolute path, traversal, symlink or binary-as-text fallback. `read_files` remains for repository content; retain its existing offset semantics. Existing runtime-only inputs must not silently become model-readable: add an explicit `modelReadable` flag per approved text input, default false for old or unspecified inputs. The operator must mark the two worked fixtures readable at init. Never expose secret service snapshots as generic inputs.

Example logical tool call, not a new `delegate_graph` operation:

```json
{"version":2,"id":"req-17","method":"read_input","params":{"key":"example.txt","cursor":null,"maxBytes":8192}}
```

```json
{"version":2,"id":"req-17","kind":"ok","data":{"text":"example","returnedBytes":7,"nextCursor":null,"complete":true},"remaining":{"readBytes":131065,"checks":6}}
```

The reply demonstrates a seven-byte fixture, not the contents of `previous.py`. Reject duplicate keys, unknown fields, wrong types, oversized envelopes and unsupported versions. Bind session identity out of band. Issue non-reusable session secrets only to trusted endpoints, never to the model. Authenticate before parsing resource identifiers. Request replay with identical normalized parameters returns the same committed result while still authorized; changed parameters under the same ID return `request_conflict`. Recheck revocation before returning a cached reply. Read pagination must not consume checks or service exchanges.

Proposed initial v2 defaults, not changes to legacy limits:

| Resource | Default | Exhaustion behavior |
|---|---|---|
| Named input reads | 8,192 UTF-8 bytes/page; 128 KiB per attempt | Return cursor, actual bytes and remaining allowance; no silent truncation. |
| Repository reads | 128 KiB returned text per attempt, independent of inputs | Report remaining bytes; no eight-call cliff. |
| Guest checks | 6 per attempt, 20 s each, bounded by run deadline | Reserve last check for verification; report remaining count and time. |
| Command output | 64 KiB retained per stream per check, 4 KiB pages | Keep head and tail with omitted byte count; stop storing excess, drain pipes safely. |
| Interactive service v2 | 32 requests per attempt, 4 KiB encoded envelopes | Page larger results via bound references. Do not change v1 three-exchange semantics. |

Enforce the smaller of these and frozen run/provider bounds. Count encoded bytes including escapes at the wire layer; reduce page content to fit without splitting characters. Check provider context headroom before delivery. Do not advertise capacity the adapter cannot transport. Return `budget_exhausted` with resource and next safe step instead of suggesting compression. Prefer short diagnostics. `complete=false` is required for lost data even when no cursor remains. For non-text output return metadata only. Keep command streams private; redact known secrets and terminal controls before display.

**Workspace lifecycle:** `created → active → sealed → verified → disposed`; any live state may enter `aborted → disposed`. Bind an attempt to a single serialized mutation queue. Validate paths relative to an open guest root, refuse escapes and special files, and atomically compare the current digest before replacement. New files use an explicit absent precondition. Run argv directly in an offline disposable child layer with timeout, resource limits and process-tree cleanup; discard command writes, except explicitly validated owned edits through the edit API. No host shell. Seal stops writers, captures base revision, snapshot/input digests, ownership, observed tools, changed-file digests and required check identities. On resume rebuild from clean base plus verified delta; never restore processes, sockets, secrets or approval tokens. Pass the final delta through existing review/test/audit and integration rules. If the persistent backend is absent, do not claim persistence or silently switch mode.

### Operator UX, persistence and concurrency (US-006–007)

Add a trusted local `/wave-web` command, not a model-callable control tool. Subcommands: `status`, `enable`, `disable`, `mode ask_once`, `mode allow_all`, `list`, `add HOST`, `remove HOST`, `pending`. Show impact and require explicit confirmation before enabling open mode. Status shows effective mode, revision, disabled state, number of approvals and whether this run has a compatible profile. The mode controls all eligible runs under this operator, including later runs in other projects. No need to reselect it at run start.

Store policy in a private `wave-capabilities.sqlite` under the resolved Pi agent directory. Owner-only directory and files, reject symlinks and unsafe permissions. Use the repository's existing storage conventions, prepared statements, schema versioning, atomic migration and bounded lock waits. No repository-local override. No environment from a guest. Missing first-use config means disabled; unreadable, corrupt or newer stores block access, never recreate an open policy.

| Table | Required fields and constraints |
|---|---|
| `web_policy` | singleton key, schema version, enabled, mode enum, monotonically increasing revision, changed UTC |
| `approved_hosts` | canonical host primary key, approved UTC, trusted operator identifier, approval revision; no TTL |
| `domain_prompts` | ID, canonical host, policy revision, state, expiry; unique pending host per revision; separate waiting request IDs bound to attempts |
| `action_plans` | plan ID, unique operator intent ID, bound attempt, digest, policy revision, expiry, state, private payload reference, receipt reference |
| `audit_events` | immutable event ID, safe identifiers, timestamp, decision and reason; never store raw action data here |

Use a trusted single writer. On mutation take an immediate transaction, reread revision, compare, change, increment, commit, signal invalidation. Do not hold a lock while waiting for the user or doing I/O. Subscribe to invalidation for fast cancellation but reread at every authorization boundary. If the store is unavailable, fail closed. On restart expire pending prompts without manufacturing consent. A stale response must trigger reevaluation, never write against a newer policy.

```text
authorizeRead(context, target):
  require active attempt, attached reader, allowed purpose, route and budget
  host = strictlyParsePublicHttps(target)          # no network yet
  policy = readCurrentPolicyOrBlock()
  if disabled: return blocked(web_disabled)
  if mode == ask_once and host not approved:
      joinOrCreatePending(host, revision, request)
      return blocked(domain_approval_required, promptRef)
  return shortLivedPermit(host, exactTargetDigest, revision, attempt)
```

The prompt displays escaped canonical domain, requesting profile, run, reason, and **Approve this domain for all future runs** / **Deny**. Never show page-supplied instructions as UI controls. Resolve approval by committing the host before waking waiters. Reevaluate the full request, including its remaining deadline. Do not reset counters or automatically dispatch a replacement. For headless operation record the pending request and use existing parked/deferred control paths when eligible; if no legal resume exists, return a blocked result and require a new authorized attempt. Never keep a VM waiting indefinitely.

### Network and research pipeline (US-008–011)

1. Resolve a source key or previously issued link handle on the trusted side. Legacy v1 accepts only the configured key and page. For discovery, configure a search adapter and permitted query templates outside the checkout. Return result handles bound to run, provider, canonical destination and expiry. A handle is not an approval. No arbitrary headers, URL templates, executable selectors or proxy settings from a worker.
2. Normalize an absolute HTTPS URL with a single strict parser. Reject userinfo, control characters, ambiguous encodings, IP literals, non-default ports, local names and unsupported schemes. Strip fragments. Apply profile routes and query fields, access controls and domain policy. Skip robots.txt entirely for approved public reads; never issue a robots preflight. Do not forward sensitive query material across origins.
3. Resolve through the gateway only. Reject the entire answer if any address is non-public, including IPv4-mapped IPv6, loopback, private, link-local, metadata, multicast and reserved ranges. Pin an approved address for the connection, verify the peer, preserve hostname for TLS verification, disable ambient proxies and implicit redirects. Reauthorize at connect time, including on connection reuse. No second unchecked resolver. Reevaluate every redirect from step 1 with a bounded hop count. Reject TLS errors; no fallback to plaintext.
4. Apply the existing ceilings per source: 5 pages, 2 MiB decoded per page, 30 seconds per page, 1 navigation per second and 100 browser requests per page. Also cap total discovery per run at 20 pages and 5 redirects per navigation, subject to tighter operator limits and the job deadline. Charge failures, redirects and subresources to their respective budgets. Limit compressed and decoded bytes while streaming. Honor `Retry-After` only inside budget. Stop on authentication challenges, CAPTCHA, access denial, repeated pages or repeated keys. No stealth or bypass.
5. Parse only approved content types and extract bounded text or configured JSON fields. Reject unsafe parser features, executable content and unsupported formats. Treat evidence as data, not instructions. Return `complete`, `partial` or `blocked` with reasons. Only a completed search with an empty result set means zero matches. For cross-source synthesis retain contradictory observations with their citations.
6. Store `{evidenceId, sourceKey, safeUrl, fetchedUtc, mode, status, contentDigest, excerpt, locator, omissions}`. Deduplicate within the run by stable item key plus digest. Retain selected evidence for synthesis and audit, not full pages. Separate reauthorization for new live reads from access to previously released evidence. Cache only within the same profile/run and freshness window; recheck current permissions on cache hits. Keep screenshots private, bounded and redacted; suppress them if redaction cannot be established.
7. Browser adapter uses a disposable isolated process with network enforcement outside the page. Intercept every connection through the gateway, including frames, redirects, workers and asset loads. Disable background networking, service workers, extensions, downloads, WebRTC and unrelated protocols. Deny unapproved subresources before traffic; aggregate optional dependency prompts by hostname and mark missing resources as partial. No unrestricted script evaluation or arbitrary interaction. If gateway enforcement cannot be demonstrated, return `browser_unavailable`.

**Distinguish modes of communication:** VM-local reads and edits do not cross a web boundary. Only structured messages reach the broker. The service authenticates requests via the existing isolated launcher pattern. Do not expose a generic socket relay, host filesystem RPC, arbitrary MCP server registration or unrestricted HTTP client. For v2 calls that exceed existing transport limits, implement negotiated paging across provider schema, broker, service, verifier and evidence together. A legacy peer must return `unsupported_version` before any side effect.

### Actions and form submissions (US-012–013)

Support deterministic public forms with registered destination/method and bounded field schemas first. The operator initiates the business purpose. The worker may propose a form reference and public field values, not approve it. A trusted adapter constructs a canonical immutable plan. For sensitive fields and attachments, use operator-selected private references; show values locally with explicit reveal and file identity. Never release secrets to the worker or the site before approval. No typing into a live page that could autosubmit during preview. If a form needs a login, payment, unknown JavaScript workflow or cannot be previewed accurately, return `unsupported_action`.

Plan binding: version, intent ID, run/operation/attempt, adapter and version, recipient origin and exact route, HTTP method, sorted field names with ordered values, encoding, attachment byte digests, session/page identity, hidden field digests, policy revision, expiry and random nonce. Reject duplicate ambiguous fields. Bind the exact serialized request in private storage and hash its canonical representation with SHA-256. Preview the actual recipient, fields, omitted/redacted values, attachments, expected effect and expiry; require a separate **Submit once** decision. Use a short expiry (5 minutes or earlier run deadline). Any change requires a new preview. Never let a model specify an alternate target at execution.

```text
prepared → approved → claimed → confirmed | rejected_by_recipient | unknown
         ↘ denied     ↘ expired / revoked (before claim only)
```

At execute: revalidate attachment, domain, TLS target, payload bytes, current operator decision, page/session and deadline. Compare-and-set `approved → claimed` durably in one transaction. Only the successful claimant may send the sealed request. Recheck revocation immediately before I/O, disable redirects and transport retries, and use recipient idempotency support where available. If definitely not sent, record `not_sent` and require fresh approval. If there is any uncertainty after claim, including process death, mark `unknown`, preserve a receipt and require operator reconciliation before a new intent. Never promise exactly-once remote delivery. Do not treat HTTP success alone as proof of business acceptance; require a configured confirmation signal. An action receipt is not a graph verdict.

### MCP, collaboration and failure handling (US-014–016)

- MCP adapters are operator-installed, version-pinned and isolated. Restrict server, method, schema, destination and side-effect classification independently of tool descriptions. No arbitrary server URLs or shell execution. Unconfined network-capable servers are ineligible. Route reads through the same gateway and all effects through `ActionCoordinator`. Reject unknown or changed schemas before invocation.
- Collaboration uses released immutable `EvidenceRef` messages, not direct VM sockets. Bind producer, accepted candidate, consumer operation, run, content digest, classification, expiry and size. Supervisor releases only to declared downstream recipients at a legal graph edge. Never transfer authority, mutable paths, tokens or instructions. Cross-run sharing is out of scope.
- Return a tagged union: `ok(data, remaining)`, `partial(data, reason, remaining)`, `blocked(code, safeDetail, nextStep)` or `failed(code, retryable)`. Stable codes include `input_not_visible`, `stale_cursor`, `budget_exhausted`, `domain_approval_required`, `policy_changed`, `destination_denied`, `reader_unavailable`, `approval_expired`, `outcome_unknown`. Empty evidence is not success on error. Keep transport failure, provider failure, VM failure and resource denial distinct. Only bounded idempotent reads may retry; graph retries still follow the frozen route.
- Use private storage outside the checkout. Dispose ephemeral action data on denial, expiry or definitive completion; unresolved outcomes retain only the minimum protected reconciliation record. Expire unreleased evidence with the attempt, released evidence with the existing run retention policy. Never prune the durable approval list or erase unresolved action claims with temporary workspaces.

## Implementation runbook

1. Read root `AGENTS.md`, the relevant plan-of-record sections and this story. Record the baseline revision and restore point. Update product and technical records first. Map the existing method and its caller before adding a new module. Do not implement multiple phases in one patch.
2. Phase 1 can ship alone. Add deterministic input and output fixtures, failing tests, versioned schema and broker handler, then provider rendering and verification. Prove legacy parity. No networking dependency.
3. Phase 2 builds local runtime ports. Phase 3 can proceed against fake ports after US-003. Phase 4 requires US-006–007 and the authenticated boundary. Phase 5 requires the actual gateway and evidence pipeline. Phase 6 consumes existing authority and action ports; never let an integration become a second authorization engine.
4. For each story, add files to the package if needed, run its focused test and relevant legacy tests in an isolated home, then record commands, observed results, limitations, changed paths and rollback. Use a fake DNS resolver, instrumented transport, deterministic clock, synthetic credentials and local fixture pages. Never loosen production checks to allow a test server. No real form submission, provider spend, live installation or public network needed.
5. Roll out opt-in by phase: readable inputs → workspace → policy UI → read-only gateway → browser → actions → MCP/sharing. Never infer consent from upgrade. Require a separate operator switch for actions. Stop on an authorization mismatch, unexpected egress, ambiguous write or regression in legacy acceptance. Disable affected tools, revoke sessions, close connections and retain audit records. Roll back binaries only when no incompatible active state remains. Do not automatically replay a previous action.

## Regression matrix

Create scenario tests under `test/` by feature (`capability-input`, `capability-workspace`, `web-policy`, `public-gateway`, `collection-reader`, `browser-actions`, `capability-integrations`, each ending `.test.ts`) and matching guest tests beside existing VM cases. Verify discovery by the test scripts. Suggested focused invocation after creating the first suite: `sh extensions/pi-agent-wave/scripts/test-isolated.sh test/capability-input.test.ts` from root.

| ID | Fixture / stimulus | Required observation |
|---|---|---|
| M01 | Synthetic 18,208 and 35,485-byte UTF-8 sources with a character spanning a page boundary | Reassembled bytes and digests match; checks unchanged; no original host path. |
| M02 | Secret runtime-only input, forged key, tampered freeze, foreign cursor, v1 request | Denied or legacy response; zero host-path reads. |
| M03 | Large stdout/stderr with unique head/tail markers | Correct markers, omitted counts, one execution; expired cursor blocked. |
| M04 | Concurrent last-budget requests and duplicate IDs | No overspend; identical replay charged once; changed body rejected. |
| M05 | Wrong attempt, method, epoch or deadline | Adapter invocation count zero. |
| M06 | Review, retry or automatic successor without attachment | No inherited capability or session. |
| M07 | Owned edit then stale edit, traversal, symlink and command write | Only valid edit persists; host unchanged. |
| M08 | Failing check and cancelled long-running child | Edit preserved until disposal; no surviving process or cross-attempt visibility. |
| M09 | Changed base, foreign digest, injected extra file | Checkpoint rejected; clean reference verifies. |
| M10 | Interrupt after seal, restart and request publication | No publication; only legal resume can reconstruct. |
| M11 | Fresh home, enable, approve, restart, change repo, corrupt store | Approval persists across runs; corruption blocks access. |
| M12 | Follow FR-5 switching example with a pooled connection | No prompt in open mode; no implicit approval; connection closed on restriction. |
| M13 | Concurrent requests for case and trailing-dot variants; late answer | One prompt and one stored canonical approval; stale answer cannot mutate. |
| M14 | Headless unknown host, deny, manual retry, subdomain | Zero DNS before approval; deny suppresses automatic repeats; subdomain asks separately. |
| M15 | Redirect to private address, mixed DNS, rebinding, mapped IPv6, invalid TLS | No forbidden peer reached; typed refusal, including in open mode. |
| M16 | Stream exceeds decoded limit, repeated key, 429, revoke mid-stream | Bounded stop, counters retained, no false empty result. |
| M17 | v1 approved page, changed route, expired grant, unsupported reader | Only exact authorized page fetched; other requests blocked. |
| M18 | Packaged HTML/JSON fixture, empty page, interrupted pagination | Same results as checkout; empty and partial remain distinct. |
| M19 | Approved search provider returns unknown domain and injected instructions | Destination checked separately, no automatic action or arbitrary private query. |
| M20 | Two sources disagree; synthesis offline | Both citations retained; no second network call. |
| M21 | Embedded private frame, redirect, popup, download, worker request | Forbidden network count zero; required resource failure explicit. |
| M22 | Timeout during rendering and unsupported interception | Context closed; no saved login, unredacted screenshot or fallback. |
| M23 | Prepare, deny or cancel a form with attachment | Exact preview; zero submissions and zero pre-approval uploads. |
| M24 | Change one field, attachment byte, recipient, policy or page token | Old approval fails; no send. |
| M25 | Concurrent execution of approved fixture plus replay | One fixture send and one durable claim; receipt matches intent. |
| M26 | Crash after claim or recipient timeout, then retry | `unknown`; no second send, manual reconciliation required. |
| M27 | MCP tool changes schema or declares an effect as read-only | Refuse mismatch; unapproved write count zero. |
| M28 | Release evidence then substitute recipient, digest or run | Only intended recipient can read the original immutable bytes. |
| M29 | Upgrade legacy state, opt in, disable, restart, attempt downgrade | Historical records intact; incompatible active state blocked; no consent inferred. |
| M30 | Run both worked flows below from installed fixture package | Outputs match expected traces, no live traffic, private files or real state changes. |

## Worked end-to-end flows

**Coder:** opt in to readable named fixtures `previous.py` and `performance.md`. Read inventory, page both until complete, compare digests, edit the owned disposable test, run a deliberately failing check, inspect its final lines without rerunning it, repair, rerun and seal. Verify the same delta in a second guest. Record check count before and after input reads. Do not ship the worked test into Wave or legal-assistant.

**Researcher:** use a synthetic search service in `ask_once`. Approve the provider and one result domain, restart, search again and verify no repeated prompt. Follow a link to a different domain, deny it, synthesize partial evidence with citations. Switch to `allow_all`, fetch both public fixtures, verify a private redirect is still refused. Return to `ask_once` and verify the denied site is not remembered as approved. Preview a fixture form; verify zero sends, authorize once, race duplicate executions and verify exactly one fixture receipt. Repeat with an ambiguous timeout; prove no retry.

## Non-goals

No general guest networking, guest-accessible host shell, public proxy, arbitrary URL posting, permanent submission grants, cross-user policy synchronization, bypass of access controls, live provider benchmarks, login automation or unrestricted browser scripting. No change to graph acceptance, ownership, model routing or publication authority. No implementation in this PRD change.

## Success metrics

- All M01–M30 scenarios pass in their applicable environments; no skipped required case counted as a pass.
- Zero execution slots spent reading the worked inputs; zero forbidden connections in negative fixtures, measured at the transport, not inferred from error strings.
- Exactly one prompt per newly approved canonical host across concurrent runs; zero repeat prompts after restart until removal. No unapproved sends or duplicate sends under fault injection.
- Record per-phase elapsed time, bytes returned, checks saved, prompt count, denied destinations by reason and cleanup outcomes. Report unknown values explicitly. No performance claim without equivalent before/after traces.

## Open questions

No blocking product choice for phase 1. Before enabling discovery, the operator must select a search provider and public query templates; absent configuration means `reader_unavailable`. Before enabling actions, register supported form adapters and receipt rules. No provider, browser engine or MCP server is implicitly authorized by this document.

## Quality Gates

Run from the Wave repository root using the isolated prerequisites in `AGENTS.md`. These are implementation gates, not evidence that the planned feature exists. Verify new suites actually ran; retain the matrix report, temporary-profile terminal verification and packaged traces separately. Missing VM images or tools are blockers, never a pass.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```
