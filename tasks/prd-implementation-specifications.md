# PRD: Implementation-ready specifications for Wave repository builds

Status: implemented and enabled by default for supported new repository builds (`implementationSpec` omitted at init enables supported markers; `implementationSpec: false` opts out before freeze; `implementationSpec: true` fails initialization with `SPEC_UNSUPPORTED_MODE` on unsupported modes). Live paid verification was separately authorized on 2026-12-28 and executed against frozen production source digest `fb34fe93fdb18998beab46b5ed69b2e28bf5470e39560696efbb5f95b2333368`: the four-route release matrix passed 4/4, and the pre-registered 80-trial A/B/C/D submission experiment supported the B→C specificity hypothesis (+75 pp, two-sided Fisher p = 7.71×10⁻⁷, ownership non-regression) while the C→D Low-vs-Max effort pass-rate difference was inconclusive (16/20 vs 15/20, Fisher p = 1.0; no routing or rollout authority changed). This work order supplements `product.md` and `specification.md`, which record the live contract. All paths below are relative to `extensions/pi-agent-wave/` unless identified as repository-root paths.

## Introduction

A worker asked to write a failing timer test was also told to implement the timer in a file it did not own. In `lib/adaptive/plan-compiler.ts`, `assignments()` prefixes the entire frozen criterion with `Mandatory ${phase}` and appends the Thinker's goal. `scripts/vm_broker.py::_proposal` also supplies parent context. A better advisory sentence cannot cancel a conflicting mandatory instruction.

In a controlled submission-only diagnostic on legal-assistant revision `5073bae148c2baa96ef380bb0b3148c3d3b4d31b`, DeepSeek Flash Max streamed until the 180-second cutoff without a tool call. Low returned a schema-valid proposal in 65.36 seconds and Astra High in 39.38 seconds. These were single observations, not verified implementations or an exact replay. Ambiguity is a plausible contributor, not a proven cause. Fix the contradictory contract independently of any latency benefit.

## Goals

- Give each coding worker one actionable objective, a concrete recipe, exact boundaries and one observable completion predicate. Move design choices into the existing Thinker turn, without another role or mandatory model call on the happy path.
- Preserve every original obligation, check and dependency across the plan. No later-phase imperative may appear in an earlier phase's generated assignment.
- Reject structurally inconsistent plans before dispatch. Make unresolved product choices visible rather than silently inventing requirements.
- Cover all repository coding flows in stages. Measure time to verified work, including planning cost, not just response speed.

## User Stories

Implement in order. Start each story with its failing fixture. Run the typecheck and relevant isolated tests for every story; the full gates below apply before completion.

### US-001: Reproduce the mixed-phase defect

**Description:** As a maintainer, I want a regression fixture that fails on the actual worker request so that fixing only the planner preview cannot pass.

- [x] Freeze a synthetic mixed timer criterion, disjoint RED/GREEN ownership and existing proof shapes. Demonstrate the old RED request contains the GREEN imperative. Capture the old behavior only as a negative control.
- [x] Trace a second, unrelated single-phase production change through the same fixture harness. Record existing authority and check bindings for parity assertions.

### US-002: Define the typed specification contract

**Description:** As a Thinker, I want a bounded format that makes design decisions explicit.

- [x] Strict schema and parity fixtures accept the examples below and reject missing fields, unknown properties, invalid variants, duplicate IDs and invalid references. Unmarked plans retain their original encoding.
- [x] The Thinker tool and instructions agree on required fields, limits and clarification behavior. No executable proof, new permission or route can be proposed in a recipe.

### US-003: Partition requirements into phase obligations

**Description:** As a reviewer, I want to see which step satisfies each part of the original request.

- [x] Store the original criterion unchanged. Map each frozen obligation to a primary unit, with explicit prerequisite and verification references. Reject gaps, duplicate owners, cycles and invented checks.
- [x] The timer RED unit creates only the test; GREEN implements only the script. A production-only criterion does not acquire a synthetic RED obligation. Unknown phase boundaries require clarification, not keyword splitting.

### US-004: Generate and validate the design

**Description:** As an implementer, I want to know what to build without choosing an architecture or inventing test expectations.

- [x] The existing Thinker provides signatures, collaborators, ordered actions, failure behavior, fixtures, exclusions and completion evidence according to the recipe variant. A complete answer needs no extra planner round trip.
- [x] The deterministic validator rejects the negative matrix below. The operator can inspect the complete design and traceability map before accepting the exact plan. Review remains necessary for meaning, not just syntax.

### US-005: Bound planning correction

**Description:** As an operator, I want recoverable mistakes corrected once without an unbounded retry loop.

- [x] One invalid but correctable specification can receive one correction within the original planning budget. A second invalid answer blocks before coding. Duplicate delivery, restart and replacement cannot reset the allowance.
- [x] Missing authority, contradictory product requirements or insufficient budget block without an extra call. The operator sees the affected unit, field, reason and safe next action, not raw content.
- Narrowed only for new runs carrying the frozen `specRecoveryPolicy` marker of [tasks/handoff-specification-capacity-recovery.md](handoff-specification-capacity-recovery.md): a measured recipe output overflow (`SPEC_CAPACITY` with kind `recipe_bytes`, `string_bytes` or `list_count`, valid bindings) is correctable inside the same single durable allowance (compact replacement; production repair is topology-compact only because `compileRetained` binds original sealed-ledger unit IDs and `compilePlan`/`step-plan-validator.ts` bind one check ID per proof unit; ordinary step-detail overflows use host-spliced edit-splice repair and authority-pinned overflows stop pre-claim), never by adding bare `SPEC_CAPACITY` to the global correctable set. Unmarked historical runs and all non-overflow `SPEC_CAPACITY` (including insufficient execution/correction budget) keep the permanent-block rule above.

### US-006: Deliver scope-correct worker requests

**Description:** As a coding worker, I want the same objective in every part of my request.

- [x] Inspect actual serialized system, user, tool descriptions, parent context, guidance and task pages on supported transports. None reintroduces the mixed mandatory goal, a second task or future write authority. Preserve applicable constraints and exact authorized briefs as data.
- [x] An oversized or stale recipe blocks before launch. The operator-approved digest covers the exact recipe; a modified recipe cannot dispatch, resume or be integrated as the accepted plan.

### US-007: Support v2 repairs and recovery

**Description:** As a maintainer, I want a repair limited to the failed behavior on the current accepted base.

- [x] Derive the repair recipe from accepted scope, current base, validated findings and applicable proofs. Recheck lasting assertions. Never replay a transitional failing test as a terminal success condition.
- [x] Verified-prefix reuse requires the existing recovery grant and a matching recipe binding. Changed authority, revision, recipe or findings invalidate incompatible reuse. A missing repair design cannot trigger an implicit new Thinker call.

### US-008: Extend to ordinary projection builds

**Description:** As an operator, I want the same clarity for ordinary plans, splits and feedback repairs without changing their graph protocol.

- [x] Marked ordinary builds compile each accepted slice and its split children into separately scoped recipes. Check the union against the parent. Existing slice decision fields, joins, review and publication remain intact.
- [x] Cover ordinary initial work, feedback, replacement, readable and runtime-only inputs and optional workspace tools. No recipe grants inspection, service access or a replacement tool grant.

### US-009: Cover remaining repository coding modes

**Description:** As an operator, I want consistent specifications on branch and explicit v1 builds without migrating historical runs.

- [x] New marked branch builds bind their adopted baseline and retain stale-tip and publication protections. New marked v1 plans preserve named fixtures, initial-only adaptive behavior, ordinary repairs and no cross-attempt reuse.
- [x] Inventory every repository coding entry point and demonstrate a marked-path test or an explicit unsupported preparation error for each. Existing unmarked runs resume unchanged. Package, rollback and compatibility rehearsals pass before default activation.

### US-010: Evaluate the ambiguity hypothesis

**Description:** As a product owner, I want to distinguish specification quality from model reasoning effort.

- [x] An offline harness produces the four controlled variants below, validates their differences, checks synthetic outcomes and reports failures and missing data without network or credentials.
- [x] Publish an experiment protocol, sanitized report format and evidence-based decision rule. No live execution is part of this story. Without separately authorized live evidence, report latency impact as unknown.

## Functional Requirements

- FR-1: Freeze protocol version and supported mode at preparation. The Thinker is the architect. Do not introduce an Architect worker, new route or extra approval bypass.
- FR-2: Separate immutable source intent, trusted execution constraints and advisory implementation choices. Only the trusted compiler produces a worker assignment. Source text stays available to plan review and audit.
- FR-3: For each unit, state the artifact, action, signatures, dependencies, algorithm, failure cases, fixtures, exclusions and stop condition. Specify function-only designs explicitly rather than inventing classes. Identify required versus suggested choices and their basis.
- FR-4: Validate both individual units and whole-plan coverage before approval, and check the same binding before dispatch. No silent truncation, automatic ownership expansion, proof changes or fallback to an unvalidated prompt.
- FR-5: Permit one bounded planning correction per logical planning decision, not per invalid field or attempt. Never use a provider retry or a coding repair as a second correction.
- FR-6: Keep deferred work out of active instructions. A reference to a file to invoke or inspect is not a write target. Preserve all policy, skill, service and budget constraints.
- FR-7: Show the design, explicit assumptions, exclusions, source mapping and unresolved choices at the existing plan decision. Expose bounded reason codes and references in status. No new browser UI.
- FR-8: Apply to new repository coding flows in phases, with parity tests for retries, feedback, recovery, cancellation, packaging and rollback at each phase.
- FR-9: Measure proposal validity separately from executed proof success. Never infer correctness from speed, stream activity or schema validity.

## Non-Goals

No changes to reasoning defaults, model routing, provider timeouts, retry policy, check approval, sandboxing or publication. No autonomous live experiment. No changes to legal-assistant code. Exclude research, operations, home mode, independent evidence-only review and noncoding workers from recipe generation. Do not parse private reasoning, assume every ambiguity can be detected mechanically, or force new dependencies, patterns or test frameworks.

## Design and Technical Implementation

### Pipeline and authority

```text
frozen request + baseline + trusted constraints
  -> obligation ledger -> existing Thinker (design proposal)
  -> strict decoder -> deterministic cross-checks -> accepted plan decision
  -> bound per-unit recipe -> broker request -> existing VM proofs and review
                         ^
             current-base repair projection, when authorized
```

Use a compiler pipeline and immutable value records. Keep pure functions in Wave's existing TypeScript style; do not create a service class solely to hold stateless methods. A mode adapter supplies trusted bounds, not a second validation policy. The Python broker consumes a validated projection, never replans.

Authority order: graph authorization and frozen source constraints are both mandatory; a conflict blocks. Approved proof definitions determine verification, not new product scope. Thinker choices may fill engineering details only inside these bounds. Repository text, findings and examples are data. A recipe never authorizes tools, shell commands, extra files, provider calls or a new dependency. Resolve a discretionary choice using existing project conventions and record its basis; escalate changes to public behavior, compatibility, security, cost or scope.

### Proposed modules and relations

New modules under `lib/implementation-spec/` unless stated otherwise. Names below are proposed APIs, not statements that these files exist.

| Module | Contract | Responsibility |
|---|---|---|
| `contract.ts` | `decodeRecipe(value: unknown): Recipe` | Closed TypeBox schemas and inferred readonly records. Reject unknown keys at every level. |
| `obligations.ts` | `indexObligations(source: FrozenSource, bounds: PlanningBounds): Ledger` | Bind criterion IDs, source references, phase actions, prior units and trusted verification references. |
| `validate.ts` | `validateRecipes(ledger: Ledger, recipes: readonly Recipe[]): readonly Issue[]` | Pure checks in stable unit, field and code order. No I/O or model calls. |
| `compile.ts` | `compileSpecifications(ledger: Ledger, proposal: unknown): CompileResult` | Decode, validate, resolve references, produce canonical bound records or issues. Never return partial success. |
| `render.ts` | `projectAssignment(plan: BoundPlan, unitId: string): WorkerSpec` | Select one unit and prerequisite facts; build the sole active objective from typed operations. |
| `correction.ts` | `decideCorrection(state: CorrectionState, issues: readonly Issue[], budget: Budget): CorrectionDecision` | Pure `correct` or `block` decision; persisted consumption belongs to the graph owner. |
| `repair.ts` | `projectRepair(accepted: BoundPlan, baseDigest: string, findings: Findings): CompileResult` | Narrow the existing design; never add a new obligation or infer permission from prose. |

Relationships: a `Ledger` has ordered obligations; a unit owns one or more obligations; a `Recipe` addresses one unit; a `BoundPlan` contains a validated recipe for every unit plus the ledger digest. `WorkerSpec` is a projection, not an editable copy of the authority. `Issue = {code, unitId, field, relatedIds, correctable}`; never include arbitrary provider values in diagnostics. `CompileResult` is a tagged success or failure, not a nullable plan with optional errors.

### Source partition and completeness

1. Start with the frozen criteria and trusted `ProofUnit` identities from `lib/adaptive/automatic-contract.ts`. Preserve `id`, `criterionId`, `kind`, `paths`, `after`, `checkId` and check contents. Transitional units prove RED; lasting units prove GREEN. Do not assume every criterion needs both.
2. For catalog-backed mixed criteria, extend the trusted template metadata with phase-specific obligations and allowed actions. For the timer, the test obligation owns test creation and observed behavior; the production obligation owns the wrapper. Keep shared behavioral facts once, referenced from both. Never derive phases by splitting prose on commas or the word “then”.
3. For ordinary free-form work, ask the Thinker for source references and atomic actions in the same plan response. Use offsets into exact frozen UTF-8 bytes with half-open ranges; reject invalid boundaries, gaps over required text or fabricated IDs. Mark shared constraints separately. Before plan acceptance show each original requirement beside its mapping. Structural coverage cannot establish semantic completeness: require operator confirmation via the existing decision, or block if the source cannot be mapped faithfully.
4. Check every atomic action has one primary owner and every check reference resolves in the mode's authorized set. Multiple units may verify the same behavior; they may not silently duplicate a write obligation. A split partitions its parent actions; a repair references existing actions. Preserve upstream graph dependencies even if a narrow recipe does not mention them.

### Recipe format

Version 1 of the **recipe**, independent of adaptive build version. The following is a synthetic decoded RED recipe; IDs resolve against the test ledger, not real launch grants. The trusted compiler supplies the source digest, unit binding, checks and permitted paths outside this object. Adapt the existing plan envelope rather than trusting a second copy of ownership.

```json
{
  "version": 1,
  "unitId": "timer-red",
  "kind": "test",
  "obligations": ["timer-test"],
  "artifacts": [{"path": "tests/architecture/test_hook_command_timer.py", "action": "create", "symbol": "test_hook_command_timer(tmp_path: Path) -> None"}],
  "collaborators": [{"ref": "scripts/time-hook-command.py", "relation": "invoke"}],
  "decisions": [{"choice": "Use one stdlib function and a child process as a probe", "basis": "fixture", "strength": "required"}],
  "steps": [
    {"op": "arrange", "target": 0, "detail": "Resolve the script relative to the test file and create a separate working directory."},
    {"op": "exercise", "target": 0, "detail": "Run both status cases and assert actual exit before opening each report."},
    {"op": "assert", "target": 0, "detail": "Check forwarding, report contents, permissions and both refusal cases."}
  ],
  "cases": [
    {"id": "ok", "input": "child exit 0", "expect": "status 0 and matching report"},
    {"id": "failure", "input": "child exit 37", "expect": "status 37 and matching report"},
    {"id": "exists", "input": "pre-existing report", "expect": "positive exit, original bytes intact, child not run"},
    {"id": "local", "input": "absent repository-local report", "expect": "positive exit, report absent, child not run"}
  ],
  "exclusions": ["production-write", "dependency-change"],
  "done": {"proofRefs": ["timer-red-proof"], "predicate": "all-authorized-proofs-match"}
}
```

- `kind`: `test`, `implementation`, `refactor` or `configuration`. Repair is a projection of the original kind. Use `action` = `create` or `modify` under existing file policy. For configuration use a key instead of a function signature. A class-based recipe names the class, constructors and method signatures as symbols, plus dependency relations (`calls`, `implements`, `reads`, `invoke`). A function-only change needs no class. State design pattern and rationale only when applicable.
- `decisions.basis`: `source`, `fixture`, `convention` or `design`. Required choices must resolve to trusted source or fixture facts; design choices are suggestions. For each required choice bind the relevant obligation or fixture in the ledger. Add ordered implementation operations `define`, `delegate`, `validate`, `return`, `configure` for non-test variants; permit only actions appropriate to that artifact. `target` indexes a local artifact, never an arbitrary path. Match test operations to trusted case IDs through the ledger. Include error outcomes or an explicit reviewed reason no failure case applies.
- Reject blank strings, out-of-range indices, duplicate identifiers and noncanonical or unowned write paths. Use existing path and ownership checks, not string prefixes. Allow a future collaborator as an invocation target only where the trusted contract declares it. Resolve exact symbol and collaborator spelling against frozen source or an explicitly planned new artifact. No arbitrary command fields or code blocks in the recipe.
- Proposed limits: at most 32 entries per recipe collection, 1,024 UTF-8 bytes per detail, 8,192 UTF-8 bytes per serialized recipe and the existing lower model, transport and plan limits. Check before persisting and again on the final serialized request including tool schemas, policy and correction reserve. Do not truncate; report the over-limit field and suggest a smaller independent unit. Chunking must not drop a mandatory constraint.
- Keep the original `goal` only where an existing transport requires it; derive its worker-facing value from the artifact action and symbol. Never concatenate free-form criterion or advisory prose into it. Outside the structured operations, arbitrary language can still contradict the design. Block conflicting structured references, flag suspect prose for review and show all free-text fields at approval. Do not claim a keyword filter proves semantic consistency.

### Wiring sequence

1. Add marked planner schemas to `scripts/vm-tools.mjs` in `toolsFor` and `normalize`, and matching planner instructions in `scripts/vm_broker.py::workflow_system`. Keep ordinary, automatic and unmarked response shapes distinct. Add a typed unresolved-choice result that cannot become an accepted plan. Do not let a tool-normalization branch silently strip new fields.
2. In `lib/adaptive/plan-compiler.ts`, keep existing envelope, identity, ownership, order and proof checks. For marked plans replace the mixed `Mandatory ...` branch with validated projection. Bind recipes through `compilePlan`, `lib/adaptive/step-plan-validator.ts` and `lib/adaptive/plan-capacity.ts` so grouping, nested steps and fallback leaves retain the correct recipe. Include canonical recipes, source mapping, protocol and authority identity in the existing plan digest. Use the existing canonical serialization, not independently ordered JSON. Never substitute a digest supplied by the model.
3. At `lib/adaptive/automatic-dispatch.ts` and the broker's `_proposal`, supply a scoped `task`, identical `currentStep.goal`, recipe, verified prerequisite facts, applicable constraints and deferred IDs only. Replace raw mixed `parentContext` with a structured projection. Check all automatic prompt/page builders, including repair and fallback. Keep original source for audit and authorized reads; do not modify repository files or hide independent evidence. A raw brief required verbatim stays labeled as data; if it contradicts scope, block for review instead of rewriting it.
4. In `lib/adaptive/repair-plan.ts`, apply the same compiler to `repairAssignment`, `deriveRepairPlan` and `preflightRepair`. Bind to the current accepted base and findings digest. Reuse verified work only through existing grants. Preserve final green checks, collection, cleanup, cancellation, terminal audit and publication.
5. For ordinary `thinker_plan` and `thinker_split`, adapt existing slice IDs, tasks and owned paths to the same ledger. Bind the compiled recipe internally to the retained candidate and accepted slice identity. Validate the existing supervisor decision payload against that candidate; no unreviewed task edits. Preserve the automatic digest-only decision and the ordinary slice decision separately. For nonadaptive tasks without approved runnable proofs, use `done = {proofRefs: [], predicate: 'existing-review-and-test-gates'}` only when the mode already permits it; require concrete case expectations. Never replace a required proof with this variant.
6. Freeze an explicit `implementationSpecVersion` marker for supported new runs. Add readers before producers. Keep old bytes and old readers for unmarked runs. Check persistence, private evidence lifecycle and package inclusion for each new module. Update both READMEs and the root records of authority before activation.

### Correction state machine

```text
proposed -> decoded -> validated -> pending existing approval -> accepted -> dispatchable
                    -> correctable -> durable allowance claimed -> revised -> validate once
                    -> blocked (uncorrectable, second failure, missing budget or unclear outcome)
```

Use the existing graph owner and transaction/lock discipline. Key the durable allowance by run, logical planning operation, frozen scope and protocol, **not** attempt ID, provider response or proposal digest. Claim before sending. Count any existing format correction for that same planning response against the single allowance; do not stack correction loops. Pass bounded codes, references and expected shapes to the same Thinker under its frozen route and remaining time/call/token limits. Revalidate the entire replacement from scratch. A crash after claim without a retained answer must not cause another send. Provider failures remain subject to normal graph policy, never a recipe-triggered retry.

| Reason | Action |
|---|---|
| `SPEC_FIELD_MISSING`, `SPEC_PHASE_MISMATCH`, `SPEC_CASE_MISSING`, `SPEC_REFERENCE_INVALID` | Correct once if the trusted facts already resolve the issue and the graph permits it. |
| `SPEC_AUTHORITY_CONFLICT`, `SPEC_SOURCE_AMBIGUOUS`, `SPEC_BINDING_STALE` | Block immediately. Show the unit, conflicting field IDs and what must be clarified. Changed frozen intent requires a fresh run. |
| `SPEC_CAPACITY`, `SPEC_CORRECTION_EXHAUSTED`, `SPEC_CORRECTION_UNCERTAIN` | Block. Never auto-split away an obligation or silently switch model. (For new marked runs with frozen `specRecoveryPolicy`, see US-005 narrowing above: one shared durable recovery allowance for measured recipe size overflow.) |

Honor permanent ownership refusals and authorization denials before any correction. Where a mode has no planning turn, use already accepted bindings or block; do not manufacture a planning operation. Operator clarification follows native graph next actions. No new worker, hidden retry, extra spend authority or automatic approval.

## Worked example: the exact handoff a timer test needs

This is the human-readable expansion of the example recipe plus trusted facts. Supply concrete values in the rendered assignment, not a link to this PRD. Keep them in timer-specific template data, never in the generic compiler.

**RED objective:** create only `tests/architecture/test_hook_command_timer.py` with `test_hook_command_timer(tmp_path: Path) -> None`. The guest calls it directly. Use standard library and plain assertions. No production writes, pytest fixtures beyond the supplied path, or dependencies.

1. Resolve the repository root as `Path(__file__).resolve().parents[2]`. Invoke the absolute script via `sys.executable`, `--output`, a unique external report path, `--lane`, `base`, `--`, then the child interpreter and its arguments. Use a list, never a shell. Run in a new directory under `tmp_path`, with a copy of the environment plus `TIMER_PROBE=present`.
2. Child probe: read stdin as bytes; write observed arguments, working directory and the sentinel value to a separate JSON witness in the temporary directory. Echo stdin to stdout and write `b'err\n'` to stderr. Exit with the supplied status. Use literal arguments `a b`, `*`, `$HOME`, and the empty string. Send `b'in\x00\n'`. Compare exact bytes, argument order, resolved working directory and the selected variable. Do not compare the entire environment.
3. Run cases 0 and 37 with separate reports and witnesses, bounded subprocess timeouts, captured streams and `check=False`. Assert process status **before** reading the report so a missing script fails by assertion. Then check exact keys `lane`, `elapsed_ns`, `exit_code`, lane `base`, exact integer types (not booleans), matching status, nonnegative elapsed time bounded by the surrounding monotonic measurement, and `stat.S_IMODE(...) == 0o600` under the controlled guest umask. Avoid arbitrary timing minima.
4. For refusal cases use a pre-existing external file containing `b'keep'` and a unique absent path inside the disposable repository. Have a harmless child create a fresh marker if launched. Assert positive return, no marker, unchanged existing bytes and absent local report. Never overwrite or remove a pre-existing project file. A refusal test alone does not establish atomicity; verify exclusive creation separately in the production review.
5. Submit only the test-file edit. Completion means the authorized RED proof matches its registered outcome, including discrimination between the missing implementation, reference behavior and a status-masking mutant. A random exception or any nonzero exit is not sufficient. Only the broker reports proof results.

**GREEN objective, separate request:** implement `scripts/time-hook-command.py` only. Parse the frozen CLI boundary, reject invalid or repository-local destinations before child launch, acquire the exclusive report file with restrictive permissions before executing, preserve literal argv and inherited process context, measure monotonic duration, write the specified JSON and return the child status. Use the accepted test unchanged. The lasting proof and all applicable terminal gates must pass. If a security-sensitive behavior is unspecified by the source or trusted fixture, surface it rather than inventing a public guarantee.

## Regression matrix

| Fixture | Required outcome |
|---|---|
| Original mixed RED/GREEN criterion with future script path | RED invokes, never writes the script. GREEN never owns the test. Full source still visible at review. |
| Clean single-phase configuration change | One scoped recipe, explicit key and expected value; no fictitious classes or RED phase. |
| Function-only versus collaborating classes | Exact symbols and relations survive serialization; no invented framework. |
| Foreign path, traversal, missing ownership or executable proof injection | Refuse before launch; authority and check bytes unchanged. |
| Missing case, duplicate primary action, dependency cycle, orphaned source span | Deterministic field diagnostics; no partial plan. |
| Valid correction, repeated defect, simultaneous delivery, crash after claim | At most one correction; only the valid retained revision can advance. |
| Oversize Unicode fixture, omitted model capacity, exhausted call budget | No truncation or extra call; capacity or prerequisite block. |
| Mixed parent prompt, advisory text, deferred pages, conflicting brief | No duplicated future imperative; unresolved conflicts stop dispatch. |
| Modified recipe after approval, stale branch or changed repair base | Reject stale binding; no unauthorized replay or publication. |
| Split, fallback, repair and replacement | Active actions remain a subset of parent authority and preserve applicable proofs. |
| Unmarked historical and noncoding flows | Existing protocol and decision fixtures remain unchanged. |
| Private canary in source or diagnostics | No prompt/response, raw evidence, private reasoning or secret in metrics or public errors. |

Use golden wire fixtures on both sides of the TypeScript/Python boundary and the installed package. Run actual synthetic guest proofs, not only snapshot assertions. Mutate each binding independently. Include cancellation before correction and between validation and dispatch. Test the final request, not just intermediate objects.

## Success Metrics and controlled experiment

**Offline release criteria:** every supported coding entry point has a passing fixture. Zero misplaced write actions, missing obligations, altered proof bindings, stale accepted recipes, extra corrections, unauthorized launches or canary leaks. All positive fixtures reach the expected gate; every negative fixture fails at the expected boundary. Measure planning turns, recipe size and serialized request size. A valid first plan uses no extra provider turn.

**Live research protocol — separate approval required.** Do not reuse the previous diagnostic consent. Obtain explicit approval for exact project and Wave revisions, route and effort settings, account access, trial and repeat counts, spending limits, deadlines, cleanup and evidence retention. Rehearse offline first. No additional routing or rollout authority is implied.

| Arm | Assignment | DeepSeek V4.1 Flash 1214 effort | Comparison |
|---|---|---|---|
| A | Frozen historical mixed goal and original system restriction | Max | Negative control, isolated diagnostic only |
| B | Identical to A except the out-of-phase implementation imperative is removed | Max | A versus B isolates conflict removal |
| C | B plus the complete scoped recipe and exact test cases | Max | B versus C estimates the benefit and cost of specificity |
| D | Byte-identical task, tools and recipe to C | Low | C versus D isolates effort on a clear task |

Use the same frozen source, submission tool, provider adapter, model revision, context, timeout and proof harness. Propose a 180-second cutoff per submission, no retry and one submission request per trial. Never dispatch A through the production compiler. Replay variants in an isolated measurement harness; validate outputs with normal ownership checks and approved disposable guest proofs, never host execution. Counterbalance order across approved repeats. Pre-register sample size, meaningful improvement threshold and analysis before spending quota. Record input sizes and cache effects; C changes prompt length as well as specificity. This design does not estimate the full prompt-by-effort interaction.

Primary endpoint: proportion of all authorized started trials that produce an ownership-valid, proof-passing proposal within the submission cutoff, with proof execution time reported separately. Report unmet deadlines and failures in the denominator, plus provider errors separately. Secondary: first delta, first tool, submission time, schema validity, proof result, timeouts, aggregate usage when supplied, planning overhead and end-to-end time to verified work in a separate full-flow benchmark. Use monotonic time, counts, denominators and uncertainty intervals. Never report only successful latencies. Store sanitized metrics, arm IDs, digests and outcome codes only; no raw reasoning or generated programs in telemetry.

Do not claim an improvement from one run. Support the ambiguity hypothesis only if the pre-registered A/B or B/C comparison meets its threshold without correctness or scope regression. A D-only benefit points toward effort configuration, not proof that the specification solved latency. If evidence is inconclusive, retain the correctness fix and report speed as unknown. Do not change routing automatically.

## Rollout and rollback

1. Offline compilation with synthetic fixtures was proven against old fixture wire controls (`test/implementation-spec.test.ts` US-001/US-006) and then wired into production init, preview, decide, dispatch and broker paths. Shadow-only activation is no longer used for supported new builds.
2. Default activation (implemented in this working tree, offline gates green): supported new automatic v2 catalog projection builds, ordinary projection and branch builds, and explicit adaptive v1 builds carrying named manifests freeze their marker at init (`implementationSpecVersion: 1` in `sealed`, `ordinarySpecVersion: 1` or `v1SpecVersion: 1` in the hashed graph definition). Unmarked legacy tests opt out explicitly with `implementationSpec: false`. Historical unmarked runs and independent review/home/research/operations flows keep their unmarked protocols. Novel automatic checks without catalog metadata remain unmarked by default.
3. Live paid verification (separately authorized and executed 2026-12-28; evidence and disclosures in `agent-output/implementation-spec/live-verification-report.md`): multi-model release matrix passed 4/4 (`alibaba/deepseek-v4.1-flash-1214`, `alibaba/qwen4-max`, `openai-codex/gpt-6-astra`, `claude-code/claude-opus-5-5`; each with fresh completion, durable cancellation and clean settlement, 0 retries and 0 post-settlement failures), and the A/B/C/D submission experiment completed 80/80 pre-registered trials meeting the B→C specificity gate (A 0/20, B 0/20, C 15/20, D 16/20) without establishing a significant C→D pass-rate effect. Roll back new markings by passing `implementationSpec: false` at init and draining or cancelling marked runs. Missing bindings on marked runs fail closed with `SPEC_*` / `VM execution failed: spec.*` (permanent `specification-block`). Preserve readers and correction claims through prune. Never downgrade a frozen plan or bypass a refusal by switching modes.
4. Full-flow marked builds (separately authorized and executed 2026-12-28 on final `productionSourceDigest` `b4e24a3c0cb6f88fd34ee17eab8df18bb5063b6c9a51a298700efbc632dcdd13`): four clean-start default-on marked `delegate_graph` runs on `alibaba/deepseek-v4.1-flash-1214` all reached `terminal`/`published`/`graphComplete` with 0 retries and 0 model fallbacks — `pair1g-max` (21.09 min, PASS/GREEN/PASS), `pair1g-low` (11.50 min, PASS/GREEN/PASS), `pair2g-low` (11.58 min, PASS/GREEN/PASS), and `pair2g-max` (38.83 min, including a real `review FAIL` -> marked repair -> `review PASS` loop). Published postimages passed independent supervisor-run functional checks 4/4 (argv/status/report-mode/elapsed contract and RED test behavior). Full table, per-node timings and disclosures: section 5 of `agent-output/implementation-spec/live-verification-report.md` and `agent-output/implementation-spec/full-flow/final-live-verification.json`.

## Recorded offline gate (2026-12-28)

Base HEAD `3ce4e2dc089f0d3e2f470f091d18d05fc6f83e11` (uncommitted working-tree changes; no commit, push or merge performed). Default activation verified without `prepareSpecifications`, `specificationCatalog` or rehearsal switches in `test/implementation-spec-live.test.ts` (9 tests: ordinary projection + reopen + `scopedOperation`, ordinary branch + opt-out, explicit `true` rollback on unsupported mode, automatic v2 default catalog recipes without `Mandatory` prose, timer RED/GREEN and hook RED/GREEN default-on families with exact symbols, explicit v1 named manifests from init options + envelopes, permanent spec failure mapping, broker single durable correction claim across attempts and uncorrectable/second-failure blocks). Catalog obligations (`lib/implementation-spec/catalog-obligations.ts`) now bind exact symbols (`test_status`, `main`, `locale`), real case expectations and per-unit exclusions; marked `proposalFor` goals are artifact-derived and `thinkerTask` names `obligation.unitId` mapping.

- `npm --prefix extensions/pi-agent-wave run typecheck`: pass (exit 0), rerun on final digest `b4e24a3c0cb6f88fd34ee17eab8df18bb5063b6c9a51a298700efbc632dcdd13` (`agent-output/implementation-spec/final-typecheck.log`).
- `sh extensions/pi-agent-wave/scripts/test-isolated.sh` (rerun on final digest `b4e24a3c0cb6f88fd34ee17eab8df18bb5063b6c9a51a298700efbc632dcdd13`): 1787 Node tests, 1782 passed, 0 failed, 5 opt-in skips, 115 suites, suite exit 0, isolated scratch removed `(pass)` (`agent-output/implementation-spec/final-full-suite.log`). All 5 skips confirmed by name in the log: Python seal guest recovery x2, real Herdr tabs, live credential preflight (`PI_RUN_LIVE_PREFLIGHT`), and M30 packaged Coder (`WAVE_TEST_IMAGE_DIR`/`WAVE_TEST_RUNTIME_DIR` unset for that process).
- Offline VM gate (`extensions/pi-agent-wave/scripts/test-vm.sh` full script, exit 0, rerun on final digest `b4e24a3c0cb6f88fd34ee17eab8df18bb5063b6c9a51a298700efbc632dcdd13` with `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` both `/Users/davidepugliese/.cache/pi-agent-wave`): Node VM portion 528 tests, 528 passed, 0 failed, 0 skipped, 7 suites; Python `unittest` blocks 19 suites, 197 tests run, 19/19 `OK`, 0 failures, 0 errors, 1 opt-in skip (`Dispatch.test_online_service_and_binary`: `requires explicit network opt-in`, `WAVE_TEST_ONLINE_IMAGES` unset). First attempt was interrupted by a host restart mid-`test_dispatch.py`; the clean detached rerun completed end-to-end with exit marker 0 (`agent-output/implementation-spec/final-vm-gate-rerun.log`, `agent-output/implementation-spec/final-vm-gate-rerun.exit`). This does not certify other adapters or live providers.
- `bun test` package checks (8 files, rerun on final digest): 54 passed, 0 failed (`agent-output/implementation-spec/final-package-checks.log`).
- `npm pack --dry-run --json --ignore-scripts` (236 packed entries) and `npm publish --dry-run --json --ignore-scripts` (exit 0) with isolated temporary npm `--cache`: pass on final digest.
- `node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts` (rerun on final digest): 2 passed, 0 failed (exit 0, 51.6 s).
- `git diff --check`: clean (exit 0).
- Live paid verification (run 2026-12-28 with explicit per-run authorization, on unchanged `productionSourceDigest` `fb34fe93fdb18998beab46b5ed69b2e28bf5470e39560696efbb5f95b2333368`): release matrix 4/4 routes pass (`agent-output/production-acpx-worker-backend/vm-matrix-Fsupte/`, log `live-release-execute-20261228T131450.log`), A/B/C/D 80/80 trials pass pre-registered B→C specificity gate (+75 pp, Fisher p = 7.71×10⁻⁷; C→D effort pass-rate comparison inconclusive at Fisher p = 1.0). Consolidated report including the zero-spend pre-HTTP local credential-lookup incident disclosure: `agent-output/implementation-spec/live-verification-report.md` (sanitized metrics and preregistration under `agent-output/implementation-spec/ab-harness/live/`). Full-flow clean-start marked end-to-end verification on final source digest `b4e24a3c0cb6f88fd34ee17eab8df18bb5063b6c9a51a298700efbc632dcdd13` subsequently completed 4/4 (`pair1g-max`, `pair1g-low`, `pair2g-max` with a live marked repair loop, `pair2g-low`; all published, 0 retries, post-publication functional checks 4/4; details in Rollout step 4 and `live-verification-report.md` section 5). Still not run: multi-model A/B/C/D generalization beyond DeepSeek V4.1 Flash 1214.

## Open Questions

No unresolved choice blocks offline implementation. Live trial count, spend, statistical threshold and rollout authorization remain operator decisions. Inventory any repository coding path without a trusted planning boundary before enabling it; document the gap rather than inventing a worker.

## Quality Gates

Run from the Wave repository root using the prerequisites in `AGENTS.md`. Include new fixtures in ordinary test discovery and guest proofs in the VM suite. Record missing prerequisites and skipped tests; no live provider call is required by these commands.

```sh
npm --prefix extensions/pi-agent-wave run typecheck
sh extensions/pi-agent-wave/scripts/test-isolated.sh
sh extensions/pi-agent-wave/scripts/test-vm.sh
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
git diff --check
```
