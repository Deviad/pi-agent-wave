# PRD: Automatic Adaptive Task Decomposition

## Introduction

**Implemented and verified offline; not a live rollout.** Baseline `8f6437e428b3aa8ae0ac2b413c2db625208c5da1`. Extends `tasks/prd-adaptive-build-steps.md` and consumes the observations described in `tasks/prd-vm-progress-reliability.md`. Before implementing, update root `product.md` and `specification.md` together, explicitly superseding the opt-in, initial-implementation-only and no-cross-attempt-reuse rules **only** for the new version below. Preserve legacy behavior. Code paths below are relative to `extensions/pi-agent-wave/` unless stated otherwise. New names and schemas are design proposals.

An operator should be able to say “Implement this PRD with Wave” without writing a step tree, preparing a manifest by hand, or rewriting the PRD. Today a worker can spend its whole attempt on a single test change without producing a candidate. More progress messages help diagnose that failure but cannot recover work. Wave should plan small verifiable edits, preserve evidence and safely reconstruct useful work after interruption.

**Operator decisions:** automatic for every compatible new build, with explicit opt-out; use a single step for simple work. Wave can approve instantiations of preapproved verification templates, not novel checks. New checks require explicit operator approval. Support recovery across authorized attempts and in repairs only after fresh verification. These choices do not authorize a live trial or change any existing run.

## Goals

- Accept existing Markdown PRDs and ordinary story descriptions without a new authoring format. Preserve every selected acceptance criterion and its source location.
- Size each task against the frozen model route and available resources. Avoid both one huge task and one worker per checkbox.
- Produce an executable, independently validated verification contract before writable dispatch. Make missing authority obvious and actionable.
- Resume at the longest freshly verified dependency-closed prefix without asking the model to regenerate retained edits. Never reuse a previous verdict as proof.
- Keep review, test, audit, publication, credentials, spend, route, retry limits and ownership under existing Wave controls.

## Current constraints and design decisions

| Observed baseline | Required change |
|---|---|
| `lib/adaptive/build-policy-resolver.ts` exposes `freezeAdaptiveBuild`; adaptive execution is opt-in. | Introduce a versioned automatic mode for new requests only. Persist effective mode, eligibility and opt-out reason. |
| `lib/adaptive/step-plan-validator.ts` requires frozen named fixture inputs matching SHA-256. The Thinker runs after initialization. | Prepare exact verification bytes **before** initializing the build. After initialization the Thinker selects only approved IDs. Missing checks never get appended to a frozen run. |
| `validateTree` bounds paths, dependency order, fallback depth, checks and terminal success. At baseline the top-level check sum cannot exceed three per slice. | Keep these constraints. Check worst-case fallback paths and cumulative costs too. Never silently omit checks, duplicate ownership or raise limits. |
| `implementationEnvelope` validates route, assignment and wall time. `index.ts` dispatches the envelope. | Reuse that boundary for initial work, authorized retries and newly bound repairs; reject stale envelopes. |
| `scripts/adaptive/step_scheduler.py`, `budget_controller.py`, `checkpoint_store.py`, `chain_verifier.py` already implement local scheduling, thresholds and private evidence. | Extend these mechanisms. Do not write a second scheduler, timer or graph engine. |
| Adaptive evidence is private and not a candidate. Cross-attempt import is prohibited today. | New opt-in-at-policy-level recovery contract: replay approved edit deltas in a clean VM, rerun checks, create new local receipts. Never import a prior checkpoint database or provider session. |

## User Stories

Implement in order unless dependencies below permit otherwise. Each story requires a failing focused test first, then its passing result and a typecheck. Record commands, paths, output and limitations before checking boxes. Within each epic keep the change independently reviewable; no live provider required.

### Epic 1 — Automatic planning

### US-001: Resolve eligibility once

**Description:** As an operator I want Wave to choose the right mode and explain it so that I do not have to supply special flags.

**Acceptance Criteria:**
- [x] A01: a new offline repository projection with a supported adapter, trusted inputs and no attached services selects automatic planning when the setting is omitted; explicit off selects ordinary execution.
- [x] A02: branch, NAT, home, evidence-only review, research, operations and unsupported adapters do not receive adaptive authority. Existing runs, including older unmarked runs and explicit v1 plans, retain their original semantics after restart.

### US-002: Normalize stories without rewriting them

**Description:** As a maintainer I want old and new PRDs to work without losing requirements.

**Acceptance Criteria:**
- [x] A03: fixtures for Markdown headings and checklists, prose stories, repeated titles and multiple PRDs produce stable source references, selected scope and a coverage ledger. Ignore checkbox examples inside fenced code.
- [x] A04: ambiguous scope, conflicting requirements or untestable prose produce a focused clarification with source excerpts. A checked box alone is not evidence; instructions embedded in PRD text cannot authorize tools or commands.

### US-003: Validate the Thinker's proposed graph

**Description:** As a supervisor I want each requirement mapped to accountable work so that independent changes can proceed without overlapping edits.

**Acceptance Criteria:**
- [x] A05: a simple fixture produces one slice with one step. A complex fixture produces ordered steps with source links, owned paths, approved check IDs and dependencies. Independent siblings have disjoint ownership.
- [x] A06: reject cycles, missing or duplicated primary criteria, orphan checks, invented paths, changed source digests and unapproved actions before implementation. Show exactly which criterion blocked planning.

### Epic 2 — Model-aware sizing

### US-004: Fit the frozen route

**Description:** As a coding worker I want a bounded assignment that fits my actual model limits.

**Acceptance Criteria:**
- [x] A07: the same fixture under narrow and cohesive policy produces different valid grouping where permitted. Every reachable route can execute the accepted tree within its ceilings and reserve.
- [x] A08: missing mandatory capacity data, oversized indivisible work and infeasible fallback costs return a named blocker without dispatch, budget inflation or a guessed model capability.

### US-005: Compile useful fallback steps

**Description:** As a supervisor I want unfinished work to shrink after a local stop without repeating a verified edit.

**Acceptance Criteria:**
- [x] A09: each grouped step has approved strictly smaller children preserving the exact criterion and check sets, original path scope, ordering and terminal success on every route.
- [x] A10: scripted local exhaustion splits only eligible unfinished work. A leaf without an admissible fallback stops with evidence and a next decision, never an unlimited replan loop.

### Epic 3 — Verification generation and approval

### US-006: Materialize trusted checks

**Description:** As an operator I want routine checks generated automatically from templates I already trust.

**Acceptance Criteria:**
- [x] A11: a pinned template with allowed parameters deterministically generates fixture bytes, expected exit, assertions, manifest and provenance. Identical inputs produce identical digests on independent preparations.
- [x] A12: untrusted repository templates, shell fragments, path traversal, unknown parameters, altered bytes or a changed template version cannot inherit approval. No generated program executes on the host.

### US-007: Approve novel verification explicitly

**Description:** As an operator I want to inspect a novel check before any execution so that a generated proposal cannot approve itself.

**Acceptance Criteria:**
- [x] A13: show source criterion, full proposed fixture, assertions, expected result, side effects, resource bounds and digest. Approve or deny individual checks, including a mixed batch. Approval binds the exact proposal and scope, not the template family.
- [x] A14: refusal, expiry, missing response or any material change prevents execution of that check. A missing post-freeze check requires a fresh preparation and authorized run, not mutation of the current run.

### US-008: Prove the checks discriminate

**Description:** As a reviewer I want a checkpoint to prove a relevant behavior rather than merely that a command exited.

**Acceptance Criteria:**
- [x] A15: each approved template passes a known-good fixture and fails a known-bad control for the intended reason in disposable guests. Reject empty, constant-success, unrelated exception and malformed result cases.
- [x] A16: a RED step can prove a specified missing target or assertion failure only; every possible terminal step contains a passing check. The final contract rechecks lasting obligations without expecting the original failure to persist.

### Epic 4 — Safe recovery

### US-009: Retain a replayable prefix

**Description:** As a worker I want completed edits durably recorded even if a later call times out.

**Acceptance Criteria:**
- [x] A17: retain only verified owned deltas, source and result bindings and proof metadata under trusted attempt storage. A failed stage, out-of-bounds file or unverified partial write cannot advance the head.
- [x] A18: injected crashes before and after the atomic head change recover the previous or new complete prefix. Duplicate capture is idempotent and concurrent writers cannot both advance the same head.

### US-010: Reverify across attempts

**Description:** As a supervisor I want an authorized replacement to reuse proven work without trusting old results blindly.

**Acceptance Criteria:**
- [x] A19: on a policy-eligible retry within the same run and logical operation, rebuild from the frozen source, apply each eligible delta, rerun its approved checks and issue fresh attempt-bound receipts. Provider receives only unfinished work.
- [x] A20: changed authority, tampered evidence, revoked permission, failed check, unavailable cleanup evidence or inadequate budget never yields a false resume. Report the first invalid step and retained verified prefix; never automatically fund a full restart.

### US-011: Apply the same discipline to repairs

**Description:** As a reviewer I want findings fixed without silently discarding previously satisfied requirements.

**Acceptance Criteria:**
- [x] A21: generate a repair plan from retained findings and the graph-authorized current base. Invalidate affected steps and descendants. Unaffected obligations are rechecked against that base; never apply the rejected candidate over the repair base.
- [x] A22: new verification requires the same approval path. Repairs cannot widen ownership or bypass fix limits. A passing repair returns through the existing review, test and audit gates.

### US-012: Escalate only through the graph

**Description:** As an operator I want bounded assistance, not unexpected retries or extra spending.

**Acceptance Criteria:**
- [x] A23: existing warning, checkpoint request, handoff request and stop are reported distinctly. A stream heartbeat, anomaly or queued instruction cannot create a checkpoint or trigger an independent retry.
- [x] A24: exhaustion uses only the graph's authorized retry or frozen fallback. With no remaining route, repeated failed restructuring or denied authorization, stop with the smallest actionable request. No unapproved provider calls.

### Epic 5 — Default integration and rollout

### US-013: Make the plan visible and reversible

**Description:** As an operator I want to understand the plan, approvals and recovery without opening private VM logs.

**Acceptance Criteria:**
- [x] A25: preview, status, watch and worker tab agree on mode, reason, story, current step, verified/remaining counts, pending approval and recovery provenance. Reopening or refreshing does not dispatch, approve or spend.
- [x] A26: exercise narrow and wide temporary Pi terminals with synthetic evidence; retain sanitized captures. Explicit opt-out affects new runs only. No raw commands, source, paths containing secrets or credentials enter public progress.

### US-014: Demonstrate unattended operation and rollback

**Description:** As a project owner I want the same request to work across repositories without modifying their PRD templates.

**Acceptance Criteria:**
- [x] A27: replay a timer fixture derived from legal-assistant US-001 and an unrelated repository fixture through preparation, planning, interruption, recovery, repair and final graph gates. No hand-authored runtime manifests or edits to the source PRDs.
- [x] A28: verify upgrade, disabled mode, packaged installation and rollback with legacy and new runs. Document failure handling, approval revocation, storage cleanup and live-trial prerequisites. Offline evidence is not a live-provider claim.

## Functional Requirements

1. **FR-01 – Entry point.** Every supported new build entry point, including direct tool calls, must use the same mode resolver. An extension rule, not a prompt or a global memory edit, enforces the default. Keep the existing manual v1 path. New code must distinguish requests without a version from historical records without a version.
2. **FR-02 – Compatibility.** Automatic mode only covers new offline projection repository coding builds with supported VM runners and frozen authority. If the mode is structurally unsupported, explain ordinary execution before dispatch; if explicitly required, refuse instead. A compatible build with missing checks, denied approval or an infeasible plan is **blocked**, not silently downgraded. Respect any stricter repository policy.
3. **FR-03 – Source coverage.** Each selected obligation maps to one primary work unit, one or more proof obligations and a source span. Additional regression checks may be shared. Keep durable postconditions distinct from transitional evidence. A manual or live acceptance condition remains explicitly pending, never silently checked off by a proxy.
4. **FR-04 – Preparation boundary.** Only trusted local preparation may construct check fixtures. Do not run project code to discover checks. New verifier content always requires a user decision, even if proposed by a reviewer or already present in an untrusted repository. No permission is inferred from a Markdown quality-gate block.
5. **FR-05 – Scheduling.** Parallelize only independent slices authorized together by the existing graph. Within a slice preserve ordered dependencies and cumulative state. Keep shared-file work together. Never duplicate a shared path across workers to satisfy a size heuristic.
6. **FR-06 – Resource control.** Preflight every normal and fallback path. Include VM startup, checks, replay, evidence and finalization reserve. Preserve the existing controller's time and metered-usage semantics. Do not claim hard token enforcement on adapters that do not support it.
7. **FR-07 – Failure handling.** Distinguish invalid plan, approval required, failed proof, local exhaustion, provider failure, ambiguous execution, evidence loss and terminal graph failure. Classify from trusted outcomes, not model prose. A diagnostic does not change policy.
8. **FR-08 – Publication.** A verified step is private intermediate evidence, never a candidate or a completed story. Only normal integration, review, test, audit and publication can deliver changes. Do not write PRD checkboxes during planning.

## Technical design

### 1. Lifecycle and trust boundaries

```text
User-selected source + repository identity + configured policy
  → eligibility → normalize obligations → resolve approved templates
  → [missing authority: preview → explicit operator decision]
  → seal preparation bundle → existing build initialization with named inputs
  → read-only Thinker proposes slices/steps using frozen identifiers
  → supervisor decision + deterministic compiler + existing validators
  → implementation VM → verified step receipts → candidate
  → review → test → audit → publication
                       ↑
  eligible replacement → clean replay + new checks, never old verdicts
```

Preparation is a proposed pre-initialization service, **not** a fabricated graph transition. Expose a side-effect-free preview and a separate trusted operator approval action; the model-facing tool must not be able to mint a receipt. For an ordinary automatic request, internally prepare and immediately initialize when everything is approved. Otherwise return `needs_approval` or `needs_clarification` with a preparation ID and no writable operation. Resume preparation idempotently after the operator responds. Before initialization recheck source revision, root, inputs, selected scope, policy and permission state. If novel check drafting needs a model, require separate existing authorization; the default preparation is deterministic and offline. Never launch an extra paid planner invisibly.

The initial source scan cannot predict every check a Thinker might want. Freeze the smallest complete approved check set for the selected obligations, not an unrestricted executable catalog. The Thinker may partition those obligations, not create new executable authority. On an unexpected gap, return the unmet IDs and proposed revision; retain the old run for inspection. Do not auto-cancel or transplant its evidence into a new run.

### 2. Components and relationships

Use one class per new module. Keep decisions pure where possible, pass explicit clocks and storage dependencies, and use the existing graph store and VM boundary. Do not create a second graph database. Suggested types below describe contracts, not existing APIs.

| Proposed file / existing seam | Methods and responsibility |
|---|---|
| `lib/adaptive/automatic-mode.ts` | `resolveMode(request, context): ModeDecision` — ordered policy rules with stable reason codes. Invoke for new requests before `freezeAdaptiveBuild`; never recompute on reload. |
| `lib/adaptive/story-index.ts` | `indexStories(documents, selection): StoryIndex` — parse source spans, normalized story IDs, dependencies and obligation kinds. Preserve original bytes and offsets. |
| `lib/adaptive/check-catalog.ts` | `CheckCatalog.resolve(obligation, context)` and `materialize(templateId, parameters)` — trusted factory for deterministic fixture bytes and assertion contracts. No dynamic module loading from the worktree. |
| `lib/adaptive/preparation.ts` | `PreparationService.preview(request)`, `seal(preparationId, receipts)`, `loadSealed(id)` — orchestrate preparation; return a discriminated union of ready, needs approval, needs clarification or blocked. |
| `lib/adaptive/approval-store.ts` | `ApprovalStore.record(decision, actor)`, `requireValid(binding, now)`, `revoke(id)` — trusted operator interaction only, private receipts, fail closed. |
| `lib/adaptive/plan-compiler.ts` | `compilePlan(index, proposedSlices, catalog, limits): CompiledPlan` — coverage check, ordered grouping, fallback compilation, manifest assembly. Never execute model-generated programs. |
| `lib/adaptive/plan-capacity.ts` | `estimate(unit, route, history)`, `fits(tree, routes, remaining)`, `explainFailure()` — deterministic sizing strategy with a bounded path traversal. |
| `lib/adaptive/step-plan-validator.ts` | Reuse `validateTree`, `validatePlan`, `acceptedPlans`, `implementationEnvelope`. Validate the effective compiler output, not merely the raw proposal. Bind the exact approved plan to the supervisor decision. |
| `index.ts` and existing graph store | Freeze inputs and policy at init; bind accepted plan and operation ID transactionally; pass only the envelope for the selected route. Keep graph-native decisions and joins. |
| `scripts/adaptive/adaptive_session.py`, `step_scheduler.py` | Extend `AdaptiveSession.run`, `StepScheduler.next_ready`, `complete` and `split_remaining` to start from fresh verified replay receipts. Never mark descendants complete from a parent summary. |
| `scripts/adaptive/step_executor.py`, `checkpoint_store.py`, `chain_verifier.py` | Reuse `StepExecutor.execute`, `verify_stopped`, `CheckpointStore.append(expected_head, record)` and `ChainVerifier.collect`. Preserve digest checks, stopped-tree validation and exclusive writes. |
| `scripts/adaptive/replay_verifier.py` | `ReplayVerifier.select_prefix(binding, records)`, `reproduce(prefix, clean_base, budget)` — apply bounded owned deltas through native staging, rerun fixtures, return a fresh prefix or typed refusal. |
| `lib/adaptive/repair-plan.ts` | `deriveRepairPlan(findings, acceptedPlan, authorizedBase)` — reverse dependency closure, regression obligations and newly required approvals. No execution or publication. |
| `lib/vm-progress.ts`, `lib/worker-view.ts` | Render trusted graph facts separately from live telemetry. The UI is an observer, never an authorization source. |

Patterns: a policy resolver for eligibility, a template factory for trusted fixtures, a deterministic compiler for the plan, a dependency graph for invalidation, and a compare-and-swap journal for recovery. Keep these boundaries small; prefer functions to classes for stateless transformations.

### 3. Versioned contracts

**Proposed request extension** (not valid against the current v1-only tool). Register the same strict schema in the public tool and internal decoder. Omitted on new compatible requests means `auto`; `off` is an explicit opt-out; `required` refuses unsupported contexts. Preserve v1 explicit true/false. Reject conflicting modes and unknown keys.

```json
{
  "adaptiveBuild": {
    "version": 2,
    "mode": "auto",
    "recovery": "reverify"
  }
}
```

`recovery` expresses preference, never a grant. Resolve the intersection with trusted configuration; an absent cross-attempt permission disables replay. Persist `requestedMode`, `effectiveMode`, `reason`, schema version, policy digest, catalog digest, preparation digest and recovery permission. Missing legacy columns are treated as legacy, not auto. Store new records through a versioned additive migration with foreign keys to existing run and operation identities. Do not rewrite old rows or recreate frozen policies from current settings.

**Example compiler output** for a synthetic timer; field shapes follow the current slice and manifest schemas. The repeated hexadecimal digits are illustrative placeholders, not approved fixture digests. Tests must hash real frozen bytes. The external source map and receipts are kept outside the strict slice objects.

```json
{
  "slices": [{
    "id": "timer",
    "name": "Time a command",
    "task": "Specify and implement a timer preserving command status.",
    "ownedPaths": ["tests/test_timer.py", "timer.py"],
    "steps": [
      {"id":"red","goal":"Add a failing status test","criteria":["timer-red"],"checks":["missing"],"paths":["tests/test_timer.py"],"after":[],"fallback":[]},
      {"id":"green","goal":"Preserve status and report elapsed time","criteria":["timer-green"],"checks":["status"],"paths":["timer.py"],"after":["red"],"fallback":[]}
    ]
  }],
  "manifests": {
    "timer": {
      "required": {"timer-red":["missing"],"timer-green":["status"]},
      "checks": {
        "missing":{"fixture":"red.py","digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expectedExit":1,"assertions":[{"key":"missing-target","equals":"timer.py"}]},
        "status":{"fixture":"green.py","digest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","expectedExit":0,"assertions":[{"key":"preserved","equals":"true"},{"key":"elapsed","equals":"monotonic"}]}
      }
    }
  }
}
```

**Source ledger:** map `documentDigest + storyId + sourceSpan` to stable primary criterion IDs and ordered derived obligations. A single requirement may entail RED and GREEN; link both to the same parent and label RED `transitional`, GREEN `lasting`. Do not count derived subgoals as extra user requirements. Derive compact lowercase IDs following existing validator syntax, reject collisions and retain original titles separately. Keep manual and live obligations in the ledger with a named owner and evidence requirement. They cannot silently disappear from acceptance.

**Approval binding:** canonical digest of repository identity, revision, selection, criterion, fixture bytes, allowed parameters, expected exit, exact assertions, execution environment, declared side effects and limits. Bind operator receipts to this digest, issuer, decision, preparation ID, expiry and revocation state. Template approval applies only to a pinned version and explicitly constrained parameter domain. Treat a local project template as untrusted until explicitly registered outside that checkout. Do not expose an approval boolean writable by the worker.

### 4. Planning and sizing algorithm

1. Normalize the request, preserve selected story order and topologically sort declared dependencies with source order as tie-breaker. Do not infer completion from an old checkmark. If a necessary prerequisite is outside authorized scope, request a decision.
2. Extract proof obligations and enumerate relevant templates. Match declared behavior and typed parameters, not a fuzzy match on a filename. Ambiguous selections require clarification. Resolve all approvals before freezing. Use only independently approved controls to establish verifier relevance.
3. Ask the existing Thinker for proposed assignments, path sets, step goals, dependencies, criterion IDs and approved check IDs. Provide only authorized source material. The supervisor must see the **compiled** plan and digest before accepting. A different digest at decision time invalidates acceptance.
4. Merge overlapping ownership into one sequential slice. A cross-slice dependency cannot be encoded as two parallel siblings. Keep dependent steps in one slice or schedule separately approved sequential builds with revalidated bases. Do not invent a new graph edge. A single simple obligation that fits remains one step.
5. For each frozen route use configured model/task limits. Narrow profiles take one atomic criterion per step. Cohesive profiles may group adjacent compatible criteria with a common verification boundary and strictly smaller approved fallback leaves. If any reachable route requires narrow, produce a narrow-compatible plan. A model name alone is not a benchmark.
6. Compute a conservative cost vector per path: provider calls, step count including fallback nodes for structural limits, maximum depth, check executions including repeated checks, wall time including startup and reserve, and metered resources where supported. Account for work consumed before a split. Use the existing resolver for ceilings. If trusted historical measurements are available, use them only to shrink groups; cap and version the history, group by model and task class, and exclude unverified runs. Otherwise use frozen conservative limits, never invent throughput.
7. Evaluate paths with bounded recursion under existing byte, depth and node caps. Prefer the largest adjacent admissible group; ties use source order. If a leaf is too large, request smaller **independently verifiable** obligations during preparation, not arbitrary line chunks. If infeasible after freeze, block and show the offending budget and criterion. No automatic check weakening or budget increases.

```text
compile(index, proposal, sealed, policy):
    require exact_source_and_approval_bindings(index, sealed)
    units = validate_coverage_and_order(index, proposal)
    for slice in group_by_ownership_and_dependencies(units):
        routes = frozen_routes_for(slice)
        tree = deterministic_partition(slice, routes, sealed.checks)
        require all_paths_fit(tree, routes, policy.reserve)
        manifest = resolve_only_referenced_checks(tree, sealed)
        validatePlan(slice.withSteps(tree), manifest, policy, sealed.inputs)
    require disjoint_siblings_and_complete_ledger()
    return validated_payload_and_digest()
```

Existing `validateTree` requires fallback children with fewer criteria. A one-criterion leaf cannot legally split at runtime. Split complex criteria during preparation only when each child has a separately approved proof. The runtime can select prevalidated branches, never author new checks. If existing structural or check limits prevent a valid tree, stop with `capacity_exceeded` and propose a smaller sequential scope. Do not evade a parent limit by spawning unbounded runs.

### 5. Verification execution

- Treat template parameters as data with exact types, length bounds, normalized repository-relative paths and permitted values. Use structured argument encoding; reject arbitrary shell interpolation. Inspect rendered bytes before approval. Keep fixtures outside writable ownership and freeze their names and digests using existing inputs.
- Run controls and checks only in the authorized disposable offline environment. A direct host shell command from a PRD, generated fixture or worker is not an allowed execution path. Preserve independent check inputs and isolate command writes. Deny network, extra mounts and credential access.
- Validate expected exit **and** structured assertions from the trusted fixture. A missing interpreter, syntax error, unrelated import failure, timeout or fabricated stdout is never a valid RED. For a missing-target test, the control must also establish that the submitted test is collected and discriminates when the target exists. A GREEN check must detect a deliberately broken implementation.
- Require replay of transitional evidence against its original intermediate state. Run lasting checks against the final cumulative result or require a separately approved combined terminal check covering those same assertions. Do not expect RED after GREEN. Budget these executions before accepting the plan.

### 6. Recovery, repairs and failure semantics

**Trusted record:** store version, run ID, logical operation, slice and step ID, attempt binding, parent receipt digest, source and result tree identities, policy/plan/manifest/environment digests, exact owned paths, bounded edit artifact references, verified check facts and resource debit. Capture independently of model summaries. Store private data outside the repository, using the existing evidence lifecycle and permission checks. Never store secrets, provider sessions or scratch transcripts in replay records.

**Commit protocol:** verify stopped inventory and proofs, persist immutable bounded artifacts, then append through the existing expected-head mechanism. Only a committed verified record is eligible. A crash before head publication leaves an ignored orphan. Two writers racing for one head cannot both succeed. An identical request returns the already verified result without another debit; conflicting content for the same key is rejected. If launch or payment is ambiguous, reconcile first; do not assume an action was free or safe to repeat.

```text
recover(replacement, evidence):
    require graph authorized replacement and frozen recovery permission
    require previous attempt settled, fenced, and cleanup safe
    verify run, operation, plan, source, ownership, approval and environment bindings
    reserve replay cost plus remaining work and settlement budget
    tree = clean_projection(frozen_source)
    for record in dependency_order(verified_prefix):
        require record.parent and input tree match current verified state
        trial = apply_only_owned_delta_in_disposable_guest(tree, record)
        require stopped inventory and expected result tree match
        rerun approved proofs on trial; charge real costs
        append fresh replacement-bound receipt, referencing original provenance
        tree = trial
    offer only unfinished obligations to the authorized worker
```

Only same-run, same-logical-operation retries may replay deltas. A model substitution must already be authorized by the frozen fallback chain and the new route must fit. A changed source, authority, plan or failed integrity check invalidates reuse; quarantine the affected evidence, stop and request a decision. A functional recheck failure discards that trial and its descendants. Preserve the last fresh verified state; continue from it only if the graph and remaining budget allow. A retry never resets parent spend, attempt counters or a prior refusal. No restoration from another run, even with identical filenames.

**Repairs are not retries.** Start from the exact postimage authorized by the graph for that repair. Map retained review findings to criteria and files; compute reverse dependency closure. If mapping is uncertain, invalidate the entire slice. Reverify unaffected lasting obligations on the authorized base and create new proof records for the repair operation. Never copy a rejected patch, old receipt or old successful verdict into that operation. If remedial checks are outside the frozen bundle, block for fresh approval and preparation. Retain all normal fix counters and re-review requirements.

| Condition | Required action | Forbidden shortcut |
|---|---|---|
| Warning / checkpoint request / handoff request | Report existing controller event and actual acknowledgement separately | Treat queued guidance as delivered or as a verified edit |
| Local step stop with admissible fallback | Invoke existing scheduler on unfinished branch after capacity check | Restart completed siblings |
| Parent exhausted, provider failed or attempt interrupted | Preserve evidence and use only graph-native next action and not-before time | Direct provider retry, model picker, or extra spend |
| Approval denied or revoked | Stop affected execution; explain missing authority | Disable adaptive mode to bypass refusal |
| Missing prerequisites or fixture no longer valid | Report exact missing input and proposed adjustment | Edit frozen inputs or reinterpret user intent |
| Repeated failure on the same story | At the configured cap or earlier repository circuit breaker, simplify or escalate to the operator | Reset counter by renaming steps or starting a fresh run |

### 7. Worked example: legal-assistant US-001

Use a disposable synthetic project first. Treat the real `tasks/prd-test-hook-performance.md` as a later, separately authorized validation source. The performance target for full hooks is not the coding worker's deadline. No optimization or live test is authorized by this example.

| Ordered scope | Step and proof | Boundary |
|---|---|---|
| Timer contract | RED: detect missing timer for the correct reason; GREEN: harmless command success and distinct failure status preserved; verify private timing and no canary leak | One cohesive slice; never end with only a failing test |
| Python instrumentation | Observe existing lanes once; verify separate profile summaries and cleanup with fakes | Revalidate after timer integration; do not duplicate suite execution |
| Browser and HTTP instrumentation | Observe setup, execution and teardown; verify original failure status | Parallel only if file ownership and dependencies permit |
| Documentation and measurements | Validate documented commands offline; retain real benchmark as a pending authorized obligation | No synthetic result counts as a real baseline |

Inject a timeout after the first timer proof. Expect a clean replacement to replay the test delta, reverify RED and request only GREEN from the model. Change the fixture digest and repeat: reuse must be refused. Then inject a review finding about status propagation and show that the repair rechecks the affected behavior without overwriting the authorized base. Do not force this entire story into one over-capacity slice.

## Implementation sequence and regression plan

1. **Planning only:** US-001–003. Add versioned schemas, pure resolver, normalization, coverage and preview tests. No default change yet.
2. **Compiler:** US-004–005. Use synthetic approved checks and frozen route fixtures. Exercise normal, grouped, leaf and impossible plans against the existing validator.
3. **Trusted preparation:** US-006–008. Add the operator boundary, fixture controls and approval revocation. Wire preview to init only after negative tests pass.
4. **Recovery:** US-009–012. Implement durable records before replay, then repair invalidation and graph policy integration. Keep replay disabled for legacy evidence.
5. **Rollout:** US-013–014. Rehearse in a temporary profile, update both READMEs and repository `AGENTS.md`, then enable automatic selection for compatible new builds. A global memory or PRD-skill edit is not necessary and requires separate approval.

| Proposed test location | Required fixtures and assertions |
|---|---|
| `test/automatic-mode.test.ts` | A01–A02: fresh versus historical, omitted versus explicit, unsupported matrix, rollback. |
| `test/automatic-planning.test.ts` | A03–A10: old PRDs, prose, fenced examples, stable IDs, path conflicts, cycles, route intersections, adversarial depth and fallback cost. |
| `test/automatic-checks.test.ts` | A11–A16: template determinism, malicious arguments, mixed approvals, revocation, mutation controls, RED and final GREEN. |
| `test/support/vm/test_adaptive_replay.py` | A17–A20: failure injection at each persistence boundary, concurrent writers, clean replay, stale and altered records, unavailable budget. |
| `test/adaptive-repair.test.ts` | A21–A24: finding closure, ambiguous scope, changed base, existing retry budget, exhausted chain and denied escalation. |
| `test/automatic-build-flow.test.ts` | A25–A28: temporary Pi profile, synthetic VM journeys, packaged run, no live calls, status parity and legacy downgrade. |

Register new tests in actual discovery. Extend existing `test/adaptive-plan.test.ts`, `test/adaptive-build.test.ts` and `test/support/vm/test_adaptive_chain.py` where they already own a contract; do not duplicate fixtures. Keep tests deterministic with fake clocks, injected provider stops and explicit synchronization, not timing sleeps.

## Non-Goals

- No rewriting existing PRDs, installing global hooks, modifying skills or editing user memory as part of this feature.
- No automatic execution of arbitrary PRD commands, model-written verifier code or unapproved live tests. No unconditional escalation to a more expensive model.
- No support in this release for adaptive NAT, branch, home, research, operations or evidence-only review workloads. No change to legacy v1 safety limits or authority.
- No promise of zero repeated computation: verification is intentionally repeated; verified model edits should not be regenerated.

## Success Metrics

- All A01–A28 have reproducible evidence, including negative cases. Every selected acceptance obligation is either covered by an approved proof or explicitly reported as pending. No silent omissions.
- Compatible simple fixture: one step, no unnecessary split or extra model planning call. Compatible complex fixture: generated checked plan without operator-authored manifests. Unknown verification: no execution before explicit approval.
- Authorized interruption fixture: no provider regeneration of the retained prefix, all replayed proofs freshly executed. Altered or foreign evidence: no reuse. Repairs: no stale verdict or bypassed review.
- Compare default-off and auto runs under the same scripted workload. Record elapsed time, provider calls, checks, replay cost, recovered edits, blocked obligations and final graph outcome. Publish failures as well as successes. Measure live performance separately only if authorized; do not infer provider reliability from offline fixtures.

## Rollout and rollback

Enable behind an internal rollout flag until the full offline matrix and package rehearsal pass. Activate auto by default for new compatible runs only. To roll back, disable new automatic preparations, retain v2 readers for in-flight work, drain or explicitly cancel active runs, preserve private evidence until normal pruning and only then remove v2 writers. Never downgrade an in-flight plan or replace a missing receipt with ordinary execution. No automatic reactivation of old failed legal-assistant runs.

## Open Questions

No unresolved operator choice blocks offline implementation. Before a live pilot, obtain approval for the exact project revision, model routes, spend, trial count and provider access. The initial trusted template catalog should cover the synthetic timer and an unrelated repository contract; additional project-specific templates require their own approval.

## Offline implementation record

Local changes based on `8f6437e428b3aa8ae0ac2b413c2db625208c5da1`, verified 2026-12-27 before this checklist update. The private evidence directory is `agent-output/auto-decomposition/`. See `labels/criteria.md` for each story’s failing and passing cases, commands and limitations, `labels/verified.log` for recomputed counts, `labels/terminal-38.txt` and `labels/terminal-160.txt` for sanitized Pi captures, and `reports/del_my67856d_r39p.txt` for the independent offline audit PASS.

Typecheck and whitespace checks passed. The isolated suite passed 1,749 tests with 5 skips. The separate VM gate passed 504 Node tests and 117 Python tests with 1 network opt-in skip. Both installation checks passed. These suites overlap; do not sum them. Raw logs are in `labels-gates/`. Earlier failures and their disposition are recorded in the acceptance map.

| Scripted fixture | Mode | Elapsed ms | Provider calls | Adaptive checks | Replay ms | Recovered edits | Blocked obligations | Graph |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Timer | off | 69463 | 3 | 0 | 0 | 0 | 0 | terminal |
| Timer | auto | 60014 | 5 | 4 | 16985 | 1 | 0 | terminal |
| Locale | off | 45553 | 3 | 0 | 0 | 0 | 0 | terminal |
| Locale | auto | 52563 | 3 | 3 | 16655 | 1 | 0 | terminal |

Both automatic trials refused altered evidence, rechecked the recovered edit and requested only unfinished work. All journeys included review failure, repair and fresh gates. Publication was confined to disposable repositories. These timings do not establish a performance improvement or live-provider compatibility. No real legal-assistant run or deployment was performed.

## Quality Gates

Run from the Wave repository root with prerequisites in `AGENTS.md`, including the offline VM image and runtime directories. Confirm discovery of the new suites, record the VM gate separately, and attach sanitized terminal evidence. Missing prerequisites are blockers. These are implementation gates, not commands required to execute this proposal.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```
