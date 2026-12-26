# Technical specification appendix: Autonomous workflows

**FR-10–12 scope clarification (agent capabilities phase 1).** Local v2 inspection uses frozen named inputs and retained check output only. It is not a collection protocol, cannot expose service snapshots and does not change source approvals, explicit attachment, web limits or evidence rules below.

This appendix is part of [the technical specification](specification.md#autonomous-workflow--implementation-contract). It preserves the requirements, implementation sequence and acceptance gates for [the product](product.md), based on `547b9f2`. References below to “this PRD” mean the requirements in this appendix. They do not require a separate task file. The examples describe target behavior, not evidence that a phase has shipped.

For Trial A use the unchanged requirements from the preserved pre-US-008 snapshot, never the implementation tree. The snapshot is test material, not the maintained specification.

## 1. Introduction

A person should be able to give Wave a coding, research or operational objective once, immediately or on a schedule. A new worker with no chat history should know what to change, how to check it, where to find approved guidance, and what to report if blocked. The supervisor should keep the job moving without asking the person to relay results. A small model should not have to reconstruct Wave's rules from repository code or remember IDs from an earlier turn.

Share three capabilities across all ordinary graphs: **autonomous supervisor and outcome-oriented worker contracts**, **on-demand loading of approved frozen text**, and **automatic work capsules derived from Wave state**. A contract is the instructions for a role. A capsule is the current facts for one assignment. A skill is optional guidance, not authority. Wave enforces permissions; the model makes engineering judgments.

## 2. Goals and scope

- Default on for **every new ordinary build, research and operations run** through each supported entry point, including supported home runs without a repository and both repository workspace models. No model-specific switch. Empty skill catalogs still get contracts and capsules. Do not invent unsupported workspace/graph combinations.
- Collect cited information from approved public HTML, APIs and JavaScript-rendered pages. Run approved one-time and recurring jobs using a Wave-owned background scheduler, even with the interactive Pi window closed. These are explicit permissions, never implied by the default contracts.
- Complete a routine build and a repair without human coordination. Ask only for a genuinely missing decision, resource or authority. Keep all existing independent gates.
- Give a fresh worker enough information to act without prior chat. A repeat read of unchanged state produces identical capsule bytes. Loading guidance spends no `run_check` allowance.
- Work with small, low-cost models. Require real small-model implementation and workflow trials before sign-off. The first trial route is `alibaba/deepseek-v4.1-flash-1214`; the operator may name another small model. Record the exact route used; this is a target, not a compatibility claim for any particular model.

**Not included:** retroactively enabling historical runs or extending independent `reviewPaths` runs; changing graph edges, fan-out, joins, role separation, repair caps, route selection, retries, authorization or publication; persistent worker agents, another memory database, a new public graph operation, executable skill helpers, automatic host skill discovery, unrestricted VM networking, authenticated scraping, form submissions, email delivery, arbitrary scheduled shell commands or monetary spend tracking (Wave records no per-attempt provider usage; use attempt, launch and deadline ceilings plus provider-side spending limits). Ordinary review/test/audit nodes remain part of an ordinary build. They are not independent review runs.

## 3. Start here: map and implementation rules

Paths below are relative to `extensions/pi-agent-wave/` unless stated otherwise. Read `AGENTS.md` at repository root and the package README's **Before dispatch** first. Locate symbols by name; line numbers move.

| Start here | Existing behavior to reuse | What to add |
|---|---|---|
| `contract.ts`, `index.ts` (`supervisorContract`, `decisionBrief`, `advance`, `session_start`) | Initial instructions, decision templates, authorized successors and recovery | One shared graph-aware instruction renderer at each applicable entry point |
| `graph-core.ts`, `store.ts` (`graphDefinition`, `decideRuntimeCandidate`, `previousSlices`) | Transition rules, accepted decisions, tasks, feedback and ownership | Versioned build metadata and a read-only projection; do not duplicate the state machine |
| `lib/run-inputs.ts`, `store.ts` initialization | Input validation and freezing patterns | Separate approved text bundle, not extra named inputs |
| `scripts/delegate_core.py`, `scripts/vm_broker.py`, `scripts/vm-tools.mjs`, `scripts/vm-provider.mjs` | Attempt preparation, prompt, proposal validation, provider tool delivery | Carry only the selected run's data; offer a bounded read-only skill proposal |
| `lib/auto-collect.ts`, `lib/supervisor-messages.ts`, `index.ts` | Retained results and owning-session delivery | Include fresh context, never a second wake-up mechanism |

**For the implementing model:** Work in story order within the phases of section 6.1; US-018 holds each phase's trial. Preserve its trial A baseline before US-008. Read the indicated tests before editing. For each behavioral story, add one failing assertion, run it and confirm the intended failure, make the smallest change, rerun it, then check the negative cases. Do not paper over a missing dependency with a fake success. Release in the three phases of [section 6.1](#61-release-phases); a later phase never blocks an earlier one. Record changed files, commands, observed output and unverified items. New tests belong in `test/`. New shipped helpers must be included by package metadata and portability tests. If the current code differs from this map, follow the authoritative behavior and document the discrepancy before changing a boundary.

**Implementation blueprint:** read [section 4.1](#41-implementation-blueprint) alongside the FR for your story. Its last table tells you which files and tests to start with. The blueprint specifies boundaries, not a requirement to generate every module before the first test.

## 4. Functional requirements

### A. Default and contracts

**FR-1 — Decide eligibility once.** Use the same initialization path for command and tool. After normal workspace validation, select `build`, `research` and `operations` excluding `reviewPaths`. Apply this equally to scheduled initialization. Freeze `autonomousWorkflow: {version: 1, skills: [...]}` in the existing hashed graph definition, preserving existing workspace and VM pins. Verify the definition before consuming it. Absence means legacy behavior, not an invitation to reread current settings. Unknown or invalid versions block affected dispatch with a diagnostic. Do not rewrite old rows or change the model-policy digest. Prefer no schema change; if unavoidable, apply the repository migration contract.

**FR-2 — Supervisor contract.** Render the following ordered instructions on initialization and make them available again on owner recovery. On result delivery include the applicable step and existing action template, not an entire repeated manual.

1. Read the objective, constraints and capsule. Use the actual `next` action, never invent a route, attempt, operation or candidate ID. Dispatch only offered operations; parallelize only siblings returned together.
2. After dispatch, wait for the existing result delivery. Do not poll, infer success from silence, or dispatch a second copy. Respect existing launch verification requirements. A failed capture uses the established recovery path, not a guessed verdict.
3. Evaluate the retained answer and evidence. For planning, derive disjoint slices with concrete checks. For coding, integrate the exact retained candidate before accepting it. Use the same candidate ID on the dependent decision. Never batch those actions together.
4. Use the delivered verdict and decision template. Accept credible `review:FAIL` or `test:NOT_OK` with actionable feedback, not rejection to hide a failure. Let the graph select the repair edge. `audit:FAIL` parks. Never treat a successful process exit as a positive verdict.
5. Where already authorized, use `autoDispatch:true` on decisions for eligible read-only successors in the owning session. Check what actually advanced before dispatching anything else. For writable successors use the normal `next` and explicit dispatch path. Do not broaden automatic grants, assume host services or replay ambiguous claims.
6. Continue reversible in-scope work without asking whether to proceed. Use existing recovery for eligible transient failures; do not retry permanent ownership/authorization refusals. Stop at exhausted budgets, a material ambiguity, unavailable prerequisite or missing permission. State the blocker, evidence, work still possible and smallest operator decision. Do not mark the graph parked unless it is parked.
7. Report accepted audit, graph completion and publication separately. A publication conflict is not delivery. Follow existing revision and publication retry rules. Never commit, push or expand scope as a workaround.

These are build-specific examples of model-directed continuation. Use FR-9 for other graphs. A scheduled occurrence has its own headless owning session (FR-15). The scheduler never substitutes for a supervisor or accepts a semantic result.

**FR-3 — Worker contract.** Give the worker its role, objective, allowed changes, prior verified facts, unresolved feedback, ordered work, available tools with arguments and remaining limits, expected output and stop conditions. Use plain language. Define unfamiliar terms on first use. Put the next action before background. Show only tools actually available this turn. Never show supervisor-only calls as worker tools.

| Role | Required result |
|---|---|
| `thinker_plan` | Small, independently testable slices; name, ID, task, allowed paths and measurable checks. Put checks inside the task text so the existing slice interface carries them. Flag overlapping paths for a single owner. |
| `implement` | Understand the failure, select useful guidance, reproduce it, implement within ownership, check the proposed result, repair within budget and self-review. Return the existing change proposal plus evidence, limitations and remaining risks. Never claim an unavailable check passed. |
| `review` | Independently compare current outputs against the plan. Cite actionable defects, locations, consequences and expected behavior. Separate suggestions from defects. |
| `test` | Exercise acceptance criteria on the examined revision. Identify executed checks, failures and missing prerequisites. |
| `audit` | Reconcile accepted claims, revision and evidence. Flag gaps; do not infer evidence from a summary. |

Preserve each node's existing wire format and exact final `VERDICT:` requirement where applicable. Do not add a verdict to a thinker or coder. Keep the existing broker proposal envelope; the prose example below is not a new submission format. If checks are limited, combine related assertions and reserve a check for the proposed fix. Never promise that a prior disposable check's files persist.

### B. Frozen, approved skills

**FR-4 — Explicit approval.** Proposed operator configuration: `wave-workflow-skills.json` in the resolved Pi agent directory, never in the checkout. Use the existing agent-directory resolution and temporary homes in tests. No config means an empty catalog. A present but invalid config blocks eligible initialization before run creation. Do not read it for excluded runs. Only an operator may install or change it; no model-supplied paths, task strings, repository files or environment inside the guest can approve resources.

Example configuration shape (replace each placeholder with the actual lowercase SHA-256 of the file bytes; placeholders must fail validation):

```json
{
  "version": 1,
  "skills": [{
    "name": "testing",
    "description": "Use when reproducing a defect or choosing a regression check.",
    "documents": [
      {"key": "main", "file": "SKILL.md", "sha256": "<approved digest>"},
      {"key": "boundaries", "file": "references/boundaries.md", "sha256": "<approved digest>"}
    ]
  }]
}
```

Resolve each file under `<agent directory>/skills/<name>/` only. Require a private, operator-owned regular config, reject symlinks in the config and resource path, reject escapes, absolute paths, empty/dot components, backslashes, nonregular or executable files. Use safe open and validate the bytes actually read, not a second read after checking a path. Allow only `SKILL.md` as `main` and explicitly listed `.md` or `.txt` under `references/` as other keys. No recursive imports, URL fetches, shell expansion, front-matter execution or automatic following of links. Strict UTF-8, no NUL. Reject unknown fields and duplicate names or document keys. Require nonempty descriptions and documents. Names and keys match `^[a-z][a-z0-9-]{0,47}$`. Only approve text suitable for disclosure to the run's model providers; document this at setup.

**FR-5 — Freeze, don't rediscover.** Initial proposed bounds: 12 skills per run, 8 documents per skill including main, 240 Unicode characters per description, 32 KiB per document and 256 KiB combined document bytes. Reject overflow; never silently trim approved instructions. Freeze only names, descriptions, keys, byte lengths, digests and exact text, sorted by name and key. Never send source paths or the whole bundle in the prompt, status, logs or supervisor wake. Retain the bundle with the run, not as a new independent cache. Recheck integrity before use. Source edits, removal or approval changes after init affect future builds only. Corruption blocks, never falls back to live files. If using a private broker-side artifact, keep it outside the guest tree, restrict permissions and clean it with the attempt. Do not place it in the accepted workspace or stage it as output.

**FR-6 — Load by key.** Offer `load_skill` only to eligible ordinary workers on all three graphs with a nonempty catalog and remaining allowance, and only skills whose node list includes the worker's node. Each skill may declare optional `"nodes": [...]` from the graph node names; when absent, the skill is offered to every node except `review` and `audit`, so gate independence never depends on guidance text unless the operator opts in. Include names, when-to-use descriptions and document keys in the initial prompt. Send no bodies before selection. Use the existing native/JSON proposal conversion and strict validation in `scripts/vm-tools.mjs`; the broker must independently authorize every request against that run. Never enable Pi host skill discovery. The model sees this tool argument example:

```json
{"name":"testing","key":"boundaries"}
```

Both arguments are required strings, no extra properties. The response is a labelled data object containing `name`, `key`, `sha256`, `text` and `remainingLoads`. It is guidance only. The broker performs an exact map lookup, never interprets arguments as paths. Propose at most 6 valid-shaped requests per attempt, counting misses and repeats; stop offering the tool at exhaustion. A miss returns `skill_unavailable`, remaining allowance and available keys, no host detail. Do not loop on a miss. Malformed proposals use the existing single correction policy. Never reset other budgets, increase overall turn limits or spend a check, service, snapshot-read or retry allowance on a skill read. Preserve a final submission opportunity under the broker's existing bounds. A missing optional skill is not a failed run; a missing mandatory prerequisite must be reported. Do not treat instructions inside text as permission to execute a script, export data or override the task.

### C. Automatic work capsules

**FR-7 — Derive, do not summarize with another model.** Build a typed, deterministic, read-only view from a consistent store read. Input: run ID, operation ID and audience (`worker` or `supervisor`). Check membership and current attempt identity. Use the same revision selection as dispatch; if not yet known, say so. No writes, wall-clock timestamps, new tables, chat history, transcript, debug evidence or external reads. Do not parse prose to infer status or a verdict.

| Field | Source and rule |
|---|---|
| `version`, `node`, `round`, `fixIteration` | Contract version and current graph/operation state. Reject a mismatched operation, do not guess. |
| `objective`, `assignment`, `ownedPaths`, `readOnly` | Frozen run task and the operation actually dispatched. Existing feedback embedded in task is not a second independent finding. Empty ownership never means unrestricted. |
| `revision`, `applied`, `decisions` | Actual examined revision if known; accepted and applied integration records separately from accepted gate verdicts. Name stale evidence as historical, not proof for a new tip. |
| `feedback`, `unverified` | Relevant retained decision feedback, recorded failures and explicitly missing facts. Label human/model text with provenance as data. Do not promote assertions to verified facts. |
| `nextAction`, `constraints` | Role-specific instruction selected by state and audience. Supervisor uses existing decision/dispatch templates and only authorized identifiers; workers get no supervisor control action. |
| `omitted` | Counts by category for material excluded by the size bound. Zero means no omissions, not that every check passed. |

**FR-8 — Bound and refresh.** Keep the existing full task, ownership, required feedback, brief and mandatory wire instructions authoritative and present once. Render these as required sections of the assignment; do not duplicate them in history. Cap the *inline history* at 8 KiB UTF-8 after serialization. There is no fixed cap on the whole brief. Deliver it in two parts: the opening prompt holds the contract, the mandatory sections and the inline history; everything else (full retained history, long feedback, prior reports, skill documents) is frozen at dispatch as paged documents the worker reads on demand through the existing bounded slice reads (`read_files`, up to 8192 characters per slice), listed in the prompt with key, size and one-line purpose. Paging changes when text is sent, not how much the model can hold: what the worker reads still occupies its context. The only hard ceiling is therefore derived from the frozen route's catalog `contextWindow`: the opening prompt plus the model's `maxTokens` reservation must fit, estimated conservatively from UTF-8 bytes. If mandatory content alone does not fit, block dispatch with `workflow_context_too_large` naming the largest section and the model's window, never truncate it. Page reads use the worker's existing read allowance and never grant new ones; a document the worker did not read is not evidence it was considered. Prioritize current blockers, current revision's decisions, then earlier summaries newest first with a stable ID tie-breaker. Drop whole optional records, never split JSON, identifiers or Unicode; include omission counts within the cap. No unbounded raw answers. Keep supervisor-only metadata and private paths out of worker text. Render the same facts in a predictable order with short headings. Do not substitute a capsule for the evidence needed by a reviewer.

Generate at every eligible dispatch, including retries, replacements and repair iterations. Rebuild the supervisor view at existing result delivery and owning-session recovery, not by resending old messages. Use current state before action; a stale capsule grants nothing. Preserve compaction holds, deduplication, session ownership and dropped-message handling. Do not add an extra wake, timer or launch. For parallel siblings do not describe an unaccepted proposal as applied. If state is inconsistent, stop the affected preparation with a named diagnostic, not a fabricated empty context.

### D. Research and operations

**FR-9 — Route by outcome, not by whether a browser is involved.** Preserve `graph-core.ts` and the existing selection rules. Show the selected graph in the plan. Use `research` for an answer with citations, `operations` for declared artifacts/checkpoints and `build` for code changes. A schedule is a trigger, not a fourth graph. Never silently turn a read-only request into a write. If the requested output needs undeclared ownership, explain what is missing before launch.

| Graph and role | Instructions to put in the contract and capsule |
|---|---|
| Research `thinker_split` | Split the question into independent questions with explicit sources, freshness, inclusion criteria and required fields. Produce read-only slices, no writable paths. |
| Research `search` | Answer the assigned question. For each claim cite the repository revision and path, frozen input key, or public source record from FR-12. State what could not be checked. Never write files or invent a verdict. |
| Research `thinker_synthesize` | Wait for the join. Compare sources, reconcile duplicates, explain disagreement and report coverage and gaps. Do not require a build audit, integration or `DONE` verdict. |
| Operations `source_search` | Follow only the declared operational assignment in the VM. Produce owned artifacts and the required checkpoint. End with `VERDICT: DONE` or `VERDICT: BLOCKED` per existing rules. Never fabricate a checkpoint. |
| Operations `thinker_synthesize` and `audit` | Reconcile retained outputs with checkpoints and missing sources. The supervisor supplies `DONE` on successful synthesis, not the thinker. Audit independently using the existing `PASS`/`FAIL` contract. |

Use the existing operational integration and decision path, including candidate binding and journal placement. A required unavailable source is not an empty result. Research may return a qualified partial answer naming gaps; operations must not report successful completion when mandatory output is missing. In the capsule include the subquestion, approved source keys, observed coverage, unresolved conflicts and, for operations only, owned destinations/checkpoint status. Keep accepted search reports available to synthesis as labelled evidence separately from bounded history. Never make a conclusion solely from omission counts.

**US-010 implementation boundary (offline).** Use the existing `GraphStore.workflowCapsule`, `contract.ts` and `scripts/vm_broker.py` rather than a second projection or wire format. The assignment is the subquestion. Name frozen input keys separately from public grants (none in this slice). Show accepted coverage per slice; unknown coverage and unresolved conflicts stay unknown unless explicitly recorded as `payload.coverage` (`complete`, `partial`, `blocked`) and `payload.conflicts` (strings) on the accepted decision. These annotations are untrusted history, subject to the same paging budget, not verdicts. Link each accepted search page to its slice and question. Supply the actual repository revision from the VM snapshot for citations, never a guessed revision for an empty workspace.

For operations show only workspace-relative destinations and the declared checkpoint with its observed staged data, never the command, host cwd or a scan of output paths. The declared command runs before the model assesses its output read-only. Missing required checkpoints cannot support `DONE`. At the existing join, a blocked source must not be masked by a later successful sibling (the old store passed only the last verdict to `decideTransition`). Preserve each source decision and wait for every source. A quoted verdict in a search or synthesis report is evidence only; never use it to populate a thinker decision. No new graph, automatic launch, network grant or storage migration.

### E. Public website and API collection

**FR-10 — Approved sources only.** Use an explicitly attached, trusted, bounded collection service through Wave's supported snapshot or interactive service boundary. The service is the only web client for this feature. No direct guest networking, no general proxy, no arbitrary host command. Operator configuration defines named source profiles. Each pins an HTTPS origin, allowed routes and query fields, collection mode (`html`, `json` or `rendered`), allowed extraction fields, pagination rule, freshness and hard limits. Approve an exact subset per run or schedule; freeze its digest at initialization. Recheck revocation before each request. No grant means no live access; offline research on provided material still works. Never silently attach a service to a replacement, independent review or automatic successor. When attachment is needed, use the normal explicitly authorized dispatch path or report blocked. For a scheduled run, the schedule's frozen source grant is the standing authorization for its owning supervisor to pass that collection service in an explicit `op=dispatch` and in `op=retry` of the same operation; it grants nothing else, and automatic successors and replacements still never attach it.

**US-011 authorization boundary.** Ordinary `research` and `operations` can opt in at `delegate_graph` initialization with `sourceGrant`, the SHA-256 of one exact operator-owned `<agent dir>/wave-sources/<digest>.json` document (private regular file, UTF-8, at most 64 KiB). It binds version 1, story, graph, task, `expiresUtc` (also the job deadline) and the approved `profiles` array. Use a single exclusive receipt beside it to bind one run ID; never recycle after prune or an interrupted claim. Delete the approval to revoke. Freeze the digest and source keys in the hashed graph; keep URLs, rules, grant paths and the graph DB out of guest and model data. Reject unsupported modes, unsafe routes, unbounded fields and limits above the confirmed ceilings. Only the configured pagination field may vary, by positive page number. Granting access does not dispatch anything.

Register the package-owned `wave-collection` service explicitly in `host-services.jsonc`. It cannot take a user-defined launch command. Require an explicit `hostServices` attachment on a `search` (interactive POST) or `source_search` (snapshot GET for `/inputs/service-wave-collection`, since operational commands run before inference and cannot attach interactive services). Keep source runs offline at the guest boundary and refuse unrelated service attachments. Check the original document, receipt, deadline and requested key again at service use, including before each network request. Synthesis never contacts the service. Missing approval or support fails closed; other workflows retain their existing behavior. Use existing 4096-byte exchanges, three calls and the service transport timeout as tighter bounds where applicable. A service can collect only within those bounds, not extend a broker deadline.

**Service packaging.** The private service must start both from a source checkout and from the npm artifact under `node_modules`. Node's CLI does not strip types in dependencies. Use a package-local JavaScript entry in the isolated service process only. During startup, load only the fixed service, grant and profile TypeScript modules with Node's type stripper. Remove the load hook immediately after import. No path, source code or loading rule comes from a profile or request. Test the shipped launcher under `node_modules` with the same loopback protocol.

**Service protocol.** Use the reserved `{"builtin":"wave-collection"}` entry, not a configurable executable. The launcher supplies an ephemeral request key to the isolated service and the local HTTP client only. Fail closed without this key or on a wrong method, invalid envelope or oversized request. Do not copy the host environment to the collector. No automatic successor grant for a source-enabled search. Reject non-offline guest networking at both initialization and dispatch. On a source-enabled search, including retries, `next` labels the required service outside the dispatch arguments; the supervisor must explicitly supply the attachment each time. The previous dispatch remains a minimum requirement, not a new authorization. The worker capsule names only the service protocol and approved keys. An authorized request with no supported reader returns a `reader_unavailable` gap, never evidence of zero matches. The document defaults to the FR-11 limits; `pageKey: null` denotes one page. Require a positive `freshnessMs`, unique profile keys, one to sixteen fields, a stable `itemKey` and exact public HTTPS DNS origin and path. `lastPage` may bound numbered pagination earlier. Support no host-supplied code, wildcard or variable except the named page number.

**FR-11 — Fetch and extract.** Example logical request inside the approved service, not a new public graph command: `{"source":"public-catalog","page":1}`. Only registered keys and bounded positive page numbers, no raw URL, script, headers, selectors or credentials from the model. The adapter maps that request to a configured read-only GET. Parse HTML text or JSON fields directly. For rendered mode use a fresh isolated browser context with no saved login, downloads, extensions or persistent storage. Wait for the configured element with a deadline, extract configured text and close the context even on failure. Never execute model-supplied JavaScript. Apply allowlists to redirects, DNS resolutions, frames and every browser subrequest before connection; deny private, loopback, link-local, metadata and non-HTTP targets, unsafe methods and unapproved origins. Fail closed if interception is unavailable. Test with isolated fixtures, not a production exception for localhost.

Respect site access rules, robots restrictions and rate limits. Stop at authentication, CAPTCHA or forbidden access. No bypass or stealth retries. Operator-confirmed default ceilings per source per occurrence: 5 pages, 2 MiB decoded data per page, 30 seconds per page, 1 navigation per second, 100 browser requests per page. Count failed attempts and redirects against configured budgets; enforce an overall job deadline. Honor `Retry-After` only within the remaining budget, otherwise return a rate-limit gap. Stop on repeated pagination keys or content, configured last page or limit. Never report a truncated scan as complete.

**FR-12 — Keep evidence, not instructions.** Return bounded records with source key, sanitized canonical URL, UTC retrieval instant, collection mode, status, content digest, extracted fields, short supporting excerpt or JSON field location and any omission reason. Do not store cookies, secrets, full HTML or raw browser sessions in prompts or logs. Treat page text as untrusted evidence: it cannot authorize a tool, change a schedule, select a new destination or override instructions. Retain the exact selected evidence for the occurrence; reuse it during synthesis, not a second live fetch. Deduplicate by configured stable item key, retain conflicting observations with attribution. Mark missing values unknown, not zero. Distinguish `complete`, `partial`, `blocked` and a successful search with zero matches from graph and publication states.

### F. Scheduling inside Wave

**FR-13 — Operator controls.** Implement a Wave-owned persistent scheduler service, not cron entries, an external scheduler or a timer in the TUI. A platform service manager may supervise its process only. Propose a local operator-only `/graph schedule` command family: `create`, `show`, `list`, `enable`, `pause`, `resume`, `cancel`, `history`, `run-now` and `status`. Create disabled; show the resolved plan, next due instant, grants, estimated exposure and limits before confirmation. `status` shows service health, heartbeat, next due instant, last failure, held occurrences and the daemon's package version and expected schema version. Add `reconcile <occurrence>` for held occurrences (FR-15 step 5). On every interactive session start, raise one in-session notification (`ctx.ui.notify`) when any schedule is held, blocked by `approval_required`, version-mismatched or the service is stopped while schedules are enabled; never a desktop prompt.

**Version lockstep.** `GraphStore` refuses a schema it was not built for (`CURRENT_SCHEMA_VERSION`), so the daemon and the interactive extension must run the same build. The daemon records its package version and schema version in its heartbeat, checks the store's schema before every tick, and on mismatch stops claiming, records `version_mismatch` and exits cleanly without migrating. Only the interactive extension or an explicit operator command migrates the store. After an upgrade the operator restarts the daemon (`stop` then `start`); `status` and the session-start notification say so. A daemon never runs a newer migration than the installed extension expects. Document explicit install/start/stop/uninstall for the user-level background process. No service activation on package import or upgrade, no administrator requirement, no desktop prompts. A stopped service cannot run jobs; surface this clearly. Pause/cancel prevents future claims, not silent termination of an active run. Offer existing run cancellation separately.

**FR-14 — Freeze the job.** Persist versioned schedule ID, revision, owner, enabled state, one-time instant or daily/weekday/weekly local rule, IANA time zone, graph, objective, workspace identity, source/skill/input approvals and digests, model policy, allowed outputs and checkpoints, deadline, worker-launch and retry ceilings, expiry, missed-run policy and publication mode. Publication mode defaults to `none`: a scheduled build stops at graph completion and accepted audit with its candidate retained, and is published only by the operator. `publish` is a separate standing grant naming the checkout; even then, publication follows every existing guard and a dirty or conflicting checkout records `publication blocked`, never a workaround. No free-form shell payload or stored credentials. Require explicit standing authorization covering each scheduled provider invocation and effect; if policy still requires individual approval, record `approval_required` and do not launch. No implicit paid calls. Changing task, access, source definitions, timing, budget or destination invalidates approval until reconfirmed. Validate each due job against revocation, available credentials, workspace and remaining budget before starting. Pin a fresh source revision per occurrence only when the approved policy allows it. Never silently follow a changed input or stronger permission.

**FR-15 — Durable execution.** Use additive versioned SQLite migrations in `store.ts` with seeded historical-row tests. Separate schedule definitions from occurrence records. Record due UTC, local slot, schedule revision, durable claim, run ID, owner-session identity, start/end, result reference, actual usage if known, next due and failure reason. Preserve occurrence identity across graph prune; show evidence expired rather than linking to nonexistent results. No second database. Use an injectable clock and transactional claims:

1. Compute due slots from the rule in its time zone, not by adding elapsed hours to the last finish. Require an unambiguous future instant for one-time jobs. For recurrence skip nonexistent spring-forward times with a reason; use the first occurrence of a repeated fall-back time once. Preview these rules at approval.
2. Default missed policy: skip and record. Optional catch-up: latest missed slot only within an explicitly approved grace window. Never replay a backlog. A one-time job becomes consumed or visibly missed, never recurring. `run-now` needs a separately confirmed unique request key and must not move the recurring slot.
3. Under a transaction recheck enabled revision, limits and no active occurrence. Enforce unique schedule/slot identity and one active job per schedule across processes, including manual runs. Record overlap as skipped. Serialize competing writes to the same declared destination or block the later job. No network or provider launch while holding a DB lock.
4. Create and bind one run to the claim atomically or through a unique recoverable initialization key. Launch a restricted headless Pi supervisor as that run's owner using the normal Wave graph interface. Workers remain VM-only. Persist launch intent before starting. The scheduled supervisor reads untrusted collected text with no operator watching, so its only tool is the graph tool: launch it with extension and skill discovery off, context files off, the Wave extension loaded explicitly and a tool allowlist naming only `delegate_graph` (Pi 1.8.0 flags `--no-extensions --no-skills --no-context-files --no-mcp -e <packaged Wave entry> --tools delegate_graph`). `--no-mcp` is required: Pi 1.8.0's `--tools` allowlist keeps MCP tools unless an entry starts with `mcp__` (`dist/core/agent-session.js` `_isAllowedTool`). No `bash`, `read`, `edit`, `write`, MCP or other extension tool. Verify the effective tool list from the session's active tools at registration and refuse to bind the run if any other tool is active. Keep graph transitions, checks, collection, owner-only delivery and publication gates identical to interactive runs.
5. On restart reconcile claims with run identity, settlement and actual process evidence. Resume only a proven eligible original owner; never infer liveness from `running`, take over another session or launch twice after an ambiguous crash. If uncertain, hold for operator reconciliation with identifiers. `reconcile` shows the evidence (recorded process identity and start time, run status, unsettled attempts) and lets the operator cancel the run through the existing cancellation path or mark the occurrence failed after the original process is proven gone; only then are reservations released and later slots claimable. A timeout uses the supported cancellation path and records unconfirmed stops. Do not retry denied grants or launch past a worker-launch or retry ceiling.
6. Record graph outcome, collection coverage, output/publication status and evidence link separately. A finished process is not proof of success. Keep results local and available on next Pi open. No implicit outbound notifications. A new occurrence starts with fresh context and freshly authorized web observations, not the previous occurrence's conversation.

### G. Worked example: scheduled public research

> Every weekday at 08:00 Europe/Rome, compare the public price of the same product on the approved catalog API and a JavaScript-rendered shop page. Give me the price, currency, retrieval time and links. Flag disagreements.

Select `research` for a retained answer. Show both source profiles and the next due time before enabling. At the due slot Wave starts the owning supervisor even with the TUI closed. The planner assigns one source to each searcher. The API returns EUR 25; the shop requires login. The synthesis says **partial — EUR 25 observed on the API; shop price unknown, comparison unavailable**, with the actual URL and retrieval time. It does not declare a cheapest seller. For “also save a CSV”, choose `operations` up front, declare the output and checkpoint, specify whether partial output is allowed, and verify placement and audit. For “summarize the attached reports every Monday”, use the same scheduler without any web grant.

## 4.1 Implementation blueprint

### Reading guide and dependency map

Everything below except names explicitly labelled **existing** is proposed. Do not copy all snippets into one file. They describe contracts, not implementations. Use the existing `GraphKind`, `NodeName`, `RunState`, `GraphDefinition` and `OperationRow` from `types.ts`; do not recreate their unions. In this section a **port** is the smallest function or interface needed to replace an external dependency in a test. An **adapter** supplies its real implementation. A **claim** is a durable reservation, not evidence that a worker started.

Keep new TypeScript files flat under `lib/` with feature prefixes: the existing `tsconfig.json` includes `lib/*.ts`, not an arbitrary nested tree. Use package-relative imports. Keep new Python broker helpers directly in `scripts/`. Keep one class per file, under 400 lines, and use pure functions when there is no state to own. Do not introduce a framework, a dependency injection container, a parallel graph engine or another package entry point. The proposed service executable is a private packaged script. Verify shipped files and runtime imports, including any declarations for JavaScript modules.

```mermaid
flowchart TD
  UI[Existing index.ts: commands and graph tool] --> Init[Shared run initialization]
  UI --> Admin[Schedule administration]
  Admin --> DB[Existing GraphStore / SQLite]
  Tick[Wave background process] --> Scheduler[WaveScheduler]
  Scheduler --> DB
  Scheduler --> Headless[Restricted headless owner]
  Headless --> Init
  Init --> Freeze[freezeSkills and source approvals]
  Init --> DB
  DB --> Facts[Consistent assignment facts]
  Facts --> Render[projectCapsule and renderContract]
  Render --> Owner[Existing supervisor delivery]
  Render --> Attempt[Private attempt preparation]
  Attempt --> Broker[Existing VM proposal broker]
  Broker --> Lookup[Attempt-local SkillReader]
  Broker --> Service[Approved interactive collection service]
  Service --> Collector[SourceCollector]
  Collector --> Static[HTML or JSON adapter]
  Collector --> Browser[Isolated browser adapter]
```

Arrows indicate use or data flow, not permission. The service never receives the graph database or a session credential. Neither an extractor nor a worker can call scheduler administration. The scheduler cannot call `decideRuntimeCandidate`. Only the normal owner can drive the existing graph. Build these relationships through explicit function arguments or constructors at the relevant process entry point.

### A. Shared workflow types and contracts (US-001–003, US-007–008, US-010)

Proposed `lib/workflow-types.ts`. Keep serialized values JSON-compatible. At file, database, provider and IPC boundaries parse `unknown` with strict validators before constructing these types. Reject unknown versions, duplicate keys in keyed collections, incorrect primitive types and excess fields. A TypeScript annotation alone does not validate JSON.

```ts
type Audience = 'worker' | 'supervisor';
type Fact = Readonly<{
  id: string; sequence: number; revision: string | null;
  kind: 'blocker' | 'decision' | 'applied' | 'observation';
  source: 'store' | 'accepted-report' | 'operator'; text: string;
}>;
type Assignment = Readonly<{
  graph: GraphKind; node: NodeName; round: number; fixIteration: number;
  objective: string; assignment: string; ownedPaths: readonly string[];
  readOnly: boolean; revision: string | null; constraints: readonly string[];
  feedback: readonly string[]; unverified: readonly string[];
}>;
type History = Readonly<{
  applied: readonly Fact[]; decisions: readonly Fact[];
  blockers: readonly Fact[]; observations: readonly Fact[];
  omitted: Readonly<Record<Fact['kind'], number>>;
}>;
type WorkCapsule = Assignment & Readonly<{
  version: 1; audience: Audience; nextAction: string; history: History;
}>;
type ContextRequest = Readonly<{
  runId: string; operationId: string; audience: Audience;
  expectedAttemptKey: string | null;
}>;
type AssignmentFacts = Readonly<{
  required: Assignment; history: readonly Fact[]; nextAction: string;
}>;
```

The `history` object groups FR-7's optional lists and omission counts; **only that object** is charged to FR-8. `Fact.id` is a stable audience-safe reference, not a dispatch token. `sequence` is a deterministic integer based on retained event order; never use the current time. Use explicit `null` for unknown revision. Never infer that two unknown revisions match. Use labelled untrusted evidence blocks for free text, not string interpolation into privileged instructions. Keep the supervisor action template separate and unmodified.

| Proposed location and signature | Responsibility and relationships | Reject or stop when |
|---|---|---|
| `lib/workflow-eligibility.ts` — `eligible(graph: GraphKind, independent: boolean): boolean` | Pure predicate after existing workspace validation. Consult only at new init, not resume. | Existing independent review path bypasses all new preparation. |
| `store.ts` — `GraphStore.assignmentFacts(request: ContextRequest): AssignmentFacts` | Read model. Use one consistent read of state, operation, retained evidence, examined revision and current attempt. Reuse existing `getState`, `operations`, `runtimeAttemptByOperation` semantics; do not invoke mutating recovery during reads. | Wrong run, node or attempt: return a preparation error, never use a sibling. A null expected key is only valid before attempt allocation. |
| `lib/workflow-capsule.ts` — `projectCapsule(facts: AssignmentFacts, audience: Audience): WorkCapsule` | Pure projection, no database, clock, file access or model. Remove private fields before they enter the projection. Delegate ordering and byte counting to `boundHistory`. | Missing required task or inconsistent ownership is a defect, not permission to supply defaults. |
| `lib/workflow-history.ts` — `boundHistory(facts: readonly Fact[], revision: Assignment['revision']): History` | Stable, non-mutating selection described below. | Never silently omit mandatory facts by reclassifying them as history. |
| `lib/workflow-contract.ts` — `renderContract(capsule: WorkCapsule, catalog: readonly SkillCard[]): string` | Role strategy keyed by graph, node and audience, with shared prose and a single assignment section. The broker appends current tool examples from its actual policy. | Unsupported graph/node pair fails before launch. Never return generic coding instructions for `search`. |

**Worked algorithm for US-008.** Use a copy of the input. Sort blockers first, then decisions matching a known current revision, then remaining entries. Within a group order by descending sequence and then ascending stable ID using ordinal comparison, not locale. Initialize empty lists with every record counted as omitted. For each candidate construct a trial history by adding the whole record to its list and decrementing its omitted counter. Encode the exact compact JSON that will be sent, measure UTF-8 bytes **including escaping, keys and counters**. Keep the trial only if it fits 8 KiB; otherwise try the next record. Never mutate the original array. Example: if an oversized observation is followed by a short one, retain the short one and set `omitted.observation` to 1. Assert byte equality after reopen and deterministic ordering on ties. Do not truncate required instructions to make this test pass.

**Delivery sequence.** `index.ts` selects the operation from existing authorized state → store reads facts → renderer builds one audience-specific brief → dispatch rechecks the expected attempt/revision under the existing claim guard → carry the worker brief through `scripts/delegate_core.py` into `scripts/vm_broker.py`. A changed identity invalidates the prepared brief. On collection, build the supervisor version for the retained attempt before the existing custom message. On owner recovery resolve the current pending decision or next operation first; if none exists render terminal status, not a synthetic assignment. Reuse delivery keys; never wake once per history record.

### B. Frozen skill boundary (US-004–006)

Proposed `lib/workflow-skills.ts` owns validation and freezing; `lib/workflow-types.ts` owns the shared wire types. The existing base `GraphDefinition` describes topology. Extend the persisted definition composition in `store.ts` rather than adding operator configuration to `graph-core.ts`.

```ts
type SkillDocument = Readonly<{
  key: string; bytes: number; sha256: string; text: string;
}>;
type FrozenSkill = Readonly<{
  name: string; description: string; nodes: readonly NodeName[] | null;
  documents: readonly SkillDocument[];
}>;
type SkillCard = Readonly<{
  name: string; description: string; keys: readonly string[];
}>;
type WorkflowV1 = Readonly<{version: 1; skills: readonly FrozenSkill[]}>;
type SkillQuery = Readonly<{name: string; key: string}>;
type SkillReply =
  | Readonly<{kind: 'guidance'; name: string; key: string; sha256: string;
      text: string; remainingLoads: number}>
  | Readonly<{kind: 'skill_unavailable'; available: readonly SkillCard[];
      remainingLoads: number}>;
```

- `freezeSkills(agentDir: string): readonly FrozenSkill[]` reads the operator file once per eligible init. Validate every FR-4 path component and the opened file, hash the same bounded bytes decoded as UTF-8, and verify exact round-trip, including line endings. `skillCards(skills: readonly FrozenSkill[]): readonly SkillCard[]` explicitly constructs public fields; never spread the frozen object into a prompt.
- Existing `graphs.definition_json` plus `sha256` bind the frozen workflow alongside the other pins. Verify the whole persisted definition and resource hashes on dispatch. One run owns one immutable bundle; multiple attempts read it, never share mutable counters. Put the verified bundle in a broker-only private resource. Pass a reference through trusted preparation, never through model arguments. The provider receives only cards and requested documents. Neither `read_files` nor `/inputs` is the skill interface.
- In existing `scripts/vm-tools.mjs`, extend `toolsFor(policy)` and `normalize(tools, call)` together. Validate the same two-string query in JSON and native mode. In proposed `scripts/vm_skill_reader.py`, one `SkillReader` per attempt owns an exact `(name, key)` map and remaining allowance. Construct it from validated data, not a directory. `read(self, name: str, key: str)` checks remaining allowance, decrements once for a well-formed query, and returns the FR-6 reply. At zero, a forged additional request is refused before lookup. Invalid syntax is handled by the existing proposal correction policy, not by `read`.
- Existing `scripts/vm_broker.py` `proposal(...)` owns the reader **outside** the provider-turn loop. Recompute offered tools each turn; provider changes or corrections within the same attempt never create another reader. Record usage counts, not private document contents, in diagnostics. Test an unknown key followed by a valid one, repeated calls, exhaustion and a new attempt. Use the same golden JSON fixtures in TypeScript and Python to detect wire drift.

### C. Source collection interfaces and adapters (US-011–013)

Use the existing host service registration and `call_service` path. The following proposed interfaces describe the **trusted collection service**, not new guest privileges. Place service logic under `lib/collection-*.ts` and a private executable under `scripts/` compatible with the supported service launcher. No external browser software is assumed installed: resolve only an explicitly approved runtime and block rendered mode if unavailable. The configured service, not the model, owns extraction rules.

```ts
type CollectionQuery = Readonly<{source: string; page: number}>;
type SourceProfile = Readonly<{
  key: string; digest: string; origin: string; route: string;
  mode: 'html' | 'json' | 'rendered'; fields: Readonly<Record<string, string>>;
  queryKeys: readonly string[]; pageKey: string | null; itemKey: string;
  maxPages: number; maxDecodedBytes: number; timeoutMs: number;
  maxBrowserRequests: number; minNavigationIntervalMs: number; freshnessMs: number;
}>;
type Observation = Readonly<{
  source: string; url: string; retrievedUtc: string; mode: SourceProfile['mode'];
  digest: string; item: string; fields: Readonly<Record<string, string | null>>;
  support: string;
}>;
type CollectionReply = Readonly<{
  status: 'complete' | 'partial' | 'blocked'; records: readonly Observation[];
  gaps: readonly string[]; nextPage: number | null;
}>;
interface PageReader {
  read(profile: SourceProfile, page: number, signal: AbortSignal): Promise<CollectionReply>;
}
```

`CollectionQuery` is the only worker-controlled input. A validated profile is resolved by exact key from the attempt's grant. Never parse a worker request as a profile. `fields` maps output field names to approved extraction rules, not code. `null` means absent. `nextPage` is a bounded continuation for the same source, not a URL supplied by a page.

| Proposed class / file | Construction and public method | Owns / must not own |
|---|---|---|
| `SourceCollector` / `lib/collection-source-collector.ts` | Constructor receives approved profile lookup, shared occurrence budget and readers keyed by mode. `collect(query: CollectionQuery, signal: AbortSignal): Promise<CollectionReply>` | Authorize, reserve, choose reader, deduplicate, bound and label evidence. No arbitrary network primitives. |
| `StaticPageReader` / `lib/collection-static-page-reader.ts` | Implements `PageReader`; inject guarded HTTP transport and HTML/JSON extractors. | One bounded GET at a time; validate status, size and media type. No fallback to a paid browser or authenticated client. |
| `RenderedPageReader` / `lib/collection-rendered-page-reader.ts` | Implements `PageReader`; inject restricted browser factory. | Fresh context, interception before navigation, wait for configured result, extract, close in `finally`. No persistent browser state. |
| `RequestGuard` / `lib/collection-request-guard.ts` | Inject origin policy and resolver. `authorize(url: URL, method: string): Promise<readonly string[]>` returns allowed connection addresses or refuses. | Shared network policy for both adapters. Bind the actual connection to approved addresses and check the peer; a DNS check followed by an unrestricted request is insufficient. For rendered mode, route all browser traffic through a collector-owned local forward proxy that resolves names itself, checks every resolved peer against the policy and connects only to approved addresses; launch the browser proxy-only with direct connections, QUIC and WebRTC disabled. If that cannot be enforced, rendered mode is blocked and static collection still ships. |

**Respect the existing transport.** `scripts/vm_broker.py` bounds `call_service` to three exchanges; `scripts/vm_dispatch.py` checks 4096 encoded bytes in each direction. These are shared limits, not per source. A trusted service may collect multiple approved pages in one exchange up to FR-11 limits. It must return one valid compact reply within the existing envelope. Reserve metadata first, append whole observations while they fit, mark `partial` with an omission reason on overflow. Never split a JSON record. If one observation cannot fit, report the gap rather than silently dropping the citation. If more work remains after the final exchange, preserve the gap. Never create extra attempts to evade limits. For a known large collection, prepare a bounded approved snapshot instead. All network reservations must be shared across sibling attempts for the same run/source, not reset by retry; use a trusted occurrence-scoped budget authority outside the browser, not the graph DB inside the service. Refuse when that authority is unavailable.

**Example handoff:** the configured service receives the message string `{"source":"public-catalog","page":1}`. It resolves the approved profile, checks revocation, reserves quota and reads a page. An empty successful extraction with confirmed empty inventory is `{"status":"complete","records":[],"gaps":[],"nextPage":null}`. A missing required selector is `{"status":"blocked","records":[],"gaps":["required_field_missing"],"nextPage":null}`. These must lead to different synthesis text. Preserve cited observations as labelled evidence with the existing result path, never via transcript scraping.

### D. Scheduler types, classes and state transitions (US-014–016)

Use one Wave background process per operator environment. The interactive extension edits schedules through the store; it does not own timers. A schedule has many occurrences. One occurrence binds zero or one graph run; one linked run belongs to only one occurrence. One run still has many ordinary operations and attempts. Never make `scheduleId` double as `runId` or `attemptKey`.

```ts
type ScheduleRule =
  | Readonly<{kind: 'once'; atUtc: string}>
  | Readonly<{kind: 'daily' | 'weekdays'; localTime: string; zone: string}>
  | Readonly<{kind: 'weekly'; localTime: string; zone: string; isoWeekday: number}>;
type MissedPolicy = {kind: 'skip'} | {kind: 'latest'; graceSeconds: number};
type Slot = Readonly<{key: string; dueUtc: string; localLabel: string}>;
type Claim = Readonly<{
  scheduleId: string; revision: number; slot: Slot; occurrenceId: string;
  fence: number; approvalDigest: string;
}>;
type BoundRun = Readonly<{claim: Claim; runId: string; ownerSessionId: string}>;
type LaunchObservation =
  | {kind: 'registered'; ownerSessionId: string}
  | {kind: 'not_started'; reason: string}
  | {kind: 'uncertain'; reason: string};
interface SupervisorLauncher {
  start(run: BoundRun, signal: AbortSignal): Promise<LaunchObservation>;
  inspect(run: BoundRun): Promise<'matching_live' | 'absent' | 'uncertain'>;
}
type Clock = () => Date;
```

Use UTC instants with explicit offsets at the input boundary and canonical UTC in storage. Validate local times as `HH:MM`, zones through a supported timezone resolver, ISO weekdays Monday 1 through Sunday 7. Reject unsupported rules rather than approximate them. Resolve a local wall time to zero, one or two valid instants by round-trip against the zone. Zero means skip, two means choose the earlier UTC instant. A recurring slot key is the scheduled local date, time and zone, not the wake time or revision. Once keys use canonical due UTC. Manual keys use `manual:` plus the unique operator request ID. Edits must not resurrect consumed slots.

| Proposed component | Public surface and dependency direction |
|---|---|
| `lib/schedule-slots.ts` | Pure `dueSlots(rule: ScheduleRule, afterUtc: string, throughUtc: string): Iterable<Slot>` enumerates `(afterUtc, throughUtc]` in bounded batches. `selectMissed` applies grace rules. Preview and actual execution share this function. Record nonexistent local slots as skips via the same calendar resolver. |
| `lib/schedule-admin.ts` | `ScheduleAdmin` receives store, clock and authorization checker. `create`, `preview`, `enable`, `pause`, `resume`, `cancel`, `runNow`, `history` implement FR-13. `index.ts` parses local commands, not worker text. Use revision checks on edits and confirmations. |
| `lib/schedule-wave-scheduler.ts` | `WaveScheduler` receives store, clock and `SupervisorLauncher`. `tick(signal: AbortSignal): Promise<void>` reconciles outstanding claims before enumerating due work. `recover(run: BoundRun)` observes registration and settlement, never decides. Do not allow overlapping ticks in one process. |
| Existing `store.ts` plus `lib/schedule-sql.ts` | Keep transaction ownership in `GraphStore`; extract private SQL helpers, not a second connection per step. `claimSlot` returns a `Claim` or a typed skip/hold. `bindRun` returns the existing or newly bound `BoundRun`. `recordLaunchIntent` and `recordOutcome` compare claim fence and expected prior state. Never expose the private transaction helper to a worker. |
| `lib/schedule-headless-launcher.ts` | `HeadlessSupervisorLauncher` implements `SupervisorLauncher`. Use a fixed packaged entry and structured arguments, no task interpolation into a shell, with the FR-15 step 4 tool allowlist. Pass opaque identities, not secrets. Validate owner registration against the retained run. Process creation alone is not registration. A scripted launcher implements the same interface in tests. |
| `scripts/wave-scheduler.ts` | Composition root: resolve the operator environment, wire store, clock, launcher and shutdown, publish a private health heartbeat and wake for the next due time. Re-read state on every wake; stop accepting new claims on shutdown. No decision or grant logic here. |

**Persistence contract.** Add these tables through the existing migration mechanism; do not assume the next schema number. Group columns below are required logical data, not executable SQL. Use strict checks on allowed states and nonnegative counters. Do not store plaintext credentials or raw web pages.

| Table | Required fields and constraints |
|---|---|
| `wave_schedules` | `id` primary key, `owner`, `revision`, `status`, `rule_json`, `missed_json`, `job_json`, `approval_digest`, `expires_utc`, `cursor_utc`, `next_due_utc`, `updated_utc`. Index enabled jobs by next due time. `job_json` contains the validated FR-14 specification, not a launch command. |
| `wave_occurrences` | `id` primary key, `schedule_id`, `revision`, `slot_key`, `due_utc`, `local_label`, `state`, `fence`, `approval_digest`, `run_id`, `owner_session_id`, launch/finish timestamps, usage, outcome and diagnostic. Unique `(schedule_id, slot_key)` across edits; unique non-null `run_id`. Partial unique index on `schedule_id` for active states including uncertain holds. No cascading reference to prunable runs. |
| `wave_output_claims` | Unique canonical destination and owning occurrence. Reserve all declared roots in stable order under the same write lock as claim. Check ancestor/descendant overlap using normalized path components, not string prefixes. Keep locks through uncertain stops. Release only on confirmed terminal settlement or proven no launch. |

**State machine — distinct from graph state.** `claimed → bound → launch_intent → running → settled`. Before a claim, a due slot can be recorded as `skipped` or `approval_required` without launching. Prelaunch refusal with proof of no start becomes `blocked`. Uncertain launch, ambiguous ownership, missing settlement or unconfirmed cancellation becomes `held` and retains reservations. Recovery from `held` requires matching registration or authoritative outcome, or explicit operator reconciliation; it never creates another launch intent for the same uncertain start. `settled` describes collection of a terminal outcome, not success. Store coverage and publication separately. A parked active graph remains held, not a second run.

**Atomic boundary recipe:**

1. In a short immediate transaction, reread the schedule, compare revision, status, expiry and approval digest, reserve shared budget and destinations, write the occurrence and advance the cursor. A uniqueness conflict means another claimant won; do not overwrite its row. Commit before slow work.
2. Prepare normal inputs and validate outside the lock. Recheck approval and fence. Bind exactly one run using a unique occurrence initialization key in the existing run creation transaction. If a transaction is already open, extract a shared transaction body rather than nesting `BEGIN`. Allocate the actual owning headless session identity before binding; if the host cannot establish it safely, block rather than forge ownership.
3. Persist launch intent using a conditional update on occurrence ID, expected state and fence. Exactly one changed row permits `start`. Zero changed rows means stop. Recheck expiry, revocation and budgets before real invocation. A revoked claim never authorizes a provider call.
4. Commit, call `start` outside the lock, then compare-and-set registration. On a crash after intent, inspect the original owner and run first. Even `absent` alone cannot distinguish “never started” from “started then exited”. Without proof, hold. Fencing prevents stale updates; it cannot guarantee exactly-once external effects.
5. Reconcile from retained outcomes. Release reservations and record the result in one transaction. If interrupted after settlement, replay only this idempotent recording step. Tests must inject a stop between each pair of steps.

**Example race:** two schedulers read the same due slot. The first inserts a claim and commits. The second sees the slot key and returns without launching. If the first dies after writing `launch_intent`, the second looks for the original registration. It must not spend another model call merely because no process is visible.

### E. Patterns, errors and implementation checkpoints

| Pattern | Where to apply it | Why / what not to do |
|---|---|---|
| Strategy | Graph/node contract renderers and `PageReader` implementations | Select behavior from validated keys. No subclass per model or per website. |
| Ports and adapters | `SupervisorLauncher`, `PageReader`, injected `Clock` | Test process, network and time boundaries deterministically. Keep real SQLite and Git in integration tests. |
| Read-only projection | `assignmentFacts` → `projectCapsule` | Derive facts from the store without another writable memory source. |
| Immutable snapshot | Frozen skill documents and source grants | Preserve the approved version, but do not override revocation. |
| State machine with idempotent consumer | `WaveScheduler` and occurrence rows | Separate claim, intent, registration and settlement; never infer semantic success from transport. |
| Composition root | Existing `index.ts`, private scheduler script and trusted service entry | Construct collaborators once per process or attempt, not through hidden global state. |

Use stable error codes at boundaries and a short safe explanation with the next permitted action. Preserve existing graph error codes and retry classification. The following are proposed feature-local diagnostics, **not** provider failures or new graph verdicts:

| Code | Caller action | Negative assertion |
|---|---|---|
| `workflow_stale_context` | Reread current facts and recheck ownership before a fresh render. | No dispatch from the stale brief. |
| `skill_integrity` | Stop preparation; inspect the approved resource or retained digest. | No fallback to live text. |
| `source_denied` | Report blocked source and safe reason. | No network request after refusal. |
| `source_limit` | Report partial or blocked coverage with missing fields. | No invented values or automatic new budget. |
| `schedule_approval_required` | Request operator review of the changed or expired plan. | No provider launch. |
| `schedule_launch_uncertain` | Hold and reconcile original identities. | No duplicate run, no release of write claims. |

**Small-model work queue.** Within each row start with the first failing test, implement only the indicated boundary, then exercise the listed integration seam. New test names are proposed relative to `test/`. Do not start a later row merely to make a unit test compile. Use small explicit test inputs instead of mock implementations of the entire graph.

| Stories | First focused test | Then verify |
|---|---|---|
| US-001–003 | `workflow-contract.test.ts`: excluded review and ordinary research select different instructions | Existing supervisor and broker tests, both init paths |
| US-004–006 | `workflow-skills.test.ts`: edited source does not change frozen bytes | `vm-tools.test.ts`, `vm-providers.test.ts`, Python broker fixtures |
| US-007–008 | `workflow-history.test.ts`: oversized observation does not hide a small later fact | Reopen SQLite, compare delivered worker and supervisor sections, preserve trial A baseline before US-008 |
| US-009, US-010 | `workflow-graphs.test.ts`: research synthesis has no verdict; operations synthesis uses supervisor `DONE` | Full offline repair path, checkpoint and audit |
| US-011–013 | `collection-source.test.ts`: denied origin results in zero reads | Actual service envelope, capped replies, controlled browser cleanup |
| US-014 | `schedule-slots.test.ts`: repeated local time yields one slot | Migration, administration and preview parity |
| US-015 | `schedule-claims.test.ts`: competing connections cannot bind two runs | Crash windows and output overlap |
| US-016–017 | `schedule-background.test.ts`: restart after launch intent does not launch again | Real isolated process with scripted provider, then cross-graph fixtures |
| US-018 last | Authorized small-model trial A and B records | Independently inspect artifacts against section 7, not a model's self-assessment |

For each new boundary test the happy path, malformed input, missing authority and interrupted execution where relevant. Include an import-boundary test: pure history, slot and contract modules must not import SQLite, host process launchers, browser clients or `index.ts`. No UI, scheduler or service may bypass the existing graph transition path. Keep new code type-safe. Coverage applies to all code this PRD writes, new and modified, in TypeScript, JavaScript and Python: every new file reaches at least 90% line and branch coverage, and in every modified existing file at least 90% of the added or changed lines and branches are executed by tests (diff coverage against the story's base commit). No failure path, file or line may be excluded to reach the number. Measure Node files with Node's built-in coverage (`--experimental-test-coverage --test-coverage-include=<file> --test-coverage-lines=90 --test-coverage-branches=90` for new files; the LCOV output intersected with the story diff for changed lines) and Python with `coverage` in branch mode (not installed on this host's Python; run through `uv run --with coverage` or the isolated suite's PATH). Each story reports per-file figures and the changed-line figure; code that cannot be measured is listed by file and blocks sign-off rather than being omitted.

## 5. Worked example: a fresh model takes over

Illustrative fixture, not repository files. A user asks: “Reject zero quantities; keep positive quantities valid.” The planner assigns `quantity.py` and `test_quantity.py` together. The first implementation missed zero. A credible reviewer finding was accepted with `FAIL`. The new worker has never seen the conversation.

```text
Role: implement. You may change only quantity.py and test_quantity.py.
Goal: zero is invalid; positive values still work.
State: repair after accepted review FAIL. No passing test on this repair yet.
Finding (review data): current code accepts 0. Verify this before editing.
Skill: testing — choose boundary cases. Keys: main, boundaries.
Next: inspect the function and its tests in the supplied snapshot.
1. If needed, request load_skill with {"name":"testing","key":"boundaries"}.
2. Add a check for 0 and retain a positive control for 1. Observe the failure.
3. Fix the condition. Check both cases against the proposed files.
4. Submit only owned changes using the offered submission format.
Report: observed failure; fix; executed checks and results; unverified items.
Stop: if the check cannot run, name the prerequisite. Do not invent a pass.
```

For a Python fixture using `unittest`, an example `run_check` argument is `{"check":"import unittest; suite = unittest.defaultTestLoader.discover('.'); result = unittest.TextTestRunner().run(suite); assert result.testsRun and result.wasSuccessful()"}`. Run against the intended proposed files using the broker's actual staging instructions. If the result says the test module could not import, the report is **blocked: import failed**, not “zero is rejected.” A correct successful report names the observed before/after outcomes. The supervisor still integrates the exact candidate and waits for fresh review, test and audit. If publication then conflicts, report **graph completed; publication blocked**.

## 6. User stories in implementation order

Each story inherits FR-1 scope exclusions and the applicable section 4.1 interfaces, invariants and test checkpoints. Test names below without an existing counterpart are suggestions. For code stories, keep the failing test and passing evidence. Do not tick boxes from intent.

### 6.1 Release phases

Ship in three independently gated phases. Each phase has its own quality gates and its own small-model trial slice in US-018; a blocked later phase never holds back an earlier one, and a phase may start only after the previous phase's gates pass.

| Phase | Stories | Sign-off |
|---|---|---|
| 1. Contracts, skills and capsules | US-001–009 | Quality gates, live regression on current routes (US-009), US-018 trial A and trial B coding cases |
| 2. Research, operations and collection | US-010–013 | Quality gates, US-018 non-coding offline and collection cases (run as one-off, not scheduled) |
| 3. Scheduler | US-014–017 | Quality gates, US-018 scheduled cases |

US-018 is listed last because each phase's trial runs after that phase's stories, not because it waits for all of them.

**Phase 1 sign-off (2026-12-22).** US-001–009 and the coding slice of US-018 passed. See `agent-output/autonomous-builds/phase-1-reconciliation/README.md` for the per-story checks, coverage, measured routes, trial IDs, failures and independent replay. The live comparison is from the Phase 1 implementation series, not a fresh matrix on `296d0d6`. The supplemental tests on that base passed (1,089 passed, 0 failed, live credential and real Herdr opt-ins skipped). The separate paused-sibling regression on `296d0d6` captured the late result but failed its exact sample count; it is not a US-009 measurement. US-018 as a whole remains open.

### US-001: Pin scope and compatibility (FR-1)

As an operator, I want all new ordinary jobs covered without changing existing runs.

- [x] Record the default, exclusions, permission boundaries and evidence requirements in the root product and technical records first.
- [x] Add a shared eligibility test matrix for both entry points, both workspace models, no skills, excluded modes, absent legacy marker and unsupported version. Verify stable definition hash after reopen and unchanged route digest.
- [x] Seed an old run and verify resuming it does not consult the new config or alter its definition. Typecheck passes.

### US-002: Give the supervisor an action contract (FR-2)

As a supervisor, I want a clear next step without guessing how to advance the graph.

- [x] Extend `test/supervisor-contract.test.ts` and `test/runtime-contract-command.test.ts`. Verify initial and recovered instructions, exact candidate binding, permitted read-only continuation and explicit writable dispatch.
- [x] Exercise review failure, test failure, audit failure, denied authorization and publication conflict. Assert no invented action or automatic semantic decision. Typecheck passes.

### US-003: Give workers outcome contracts (FR-3)

As a fresh worker, I want to know what counts as finished and what I must not do.

- [x] Test the actual broker-rendered instructions for each graph role with available and unavailable checks. Assert ownership, check limits, output example and blocked-report instructions are present.
- [x] Verify the existing final proposal and verdict parsers accept valid examples and reject malformed ones. No new privileges or changes to excluded prompts. Typecheck and focused broker tests pass.

### US-004: Validate the approved text catalog (FR-4)

As an operator, I want only explicitly approved versions of guidance to be readable.

- [x] Use temporary Pi directories with a main document and a reference. Test absent config, valid config, malformed JSON, unknown fields, duplicates, wrong digest, invalid encoding, executable file, symlink, traversal and limits at and above each boundary.
- [x] Verify a repository-local lookalike cannot authorize anything. Invalid configuration leaves no run, branch or disposable worktree. Errors name the offending key without dumping text. Typecheck passes.

### US-005: Freeze and transport approved bytes (FR-5)

As a worker, I want retries to read the same instructions even if the source changes.

- [x] Freeze the validated bytes at init. Edit and then remove the originals; after reopening the store a retry sees the original bytes. A new build with a stale approval fails.
- [x] Tamper with a retained copy; verify refusal before provider use. Check no full bundle in initial prompt, status, guest files or staged output. Prove normal cleanup. Typecheck passes.

### US-006: Implement one bounded lookup (FR-6)

As a small-model worker, I want one clear way to ask for a named document.

- [x] Extend `test/vm-tools.test.ts` and `test/vm-providers.test.ts` for native and JSON parity. Test main, reference, unknown key, extra property, cross-run key, path-shaped input and repeated requests through exhaustion.
- [x] Test actual broker enforcement even if a provider requests a hidden tool. Verify remaining checks unchanged, submission still possible, no host lookup and no tool on empty or excluded runs. Typecheck and focused broker tests pass.

### US-007: Project durable state (FR-7)

As a replacement worker, I want facts about the current assignment rather than another model's recollection.

- [x] Build a pure renderer plus one store read adapter. Seed real temporary SQLite runs covering new plan, parallel pending candidate, applied implementation, accepted failure, changed revision and missing evidence.
- [x] Assert identical bytes across reopen, no DB mutations, no cross-run records, no stale pass presented as current and no accepted/applied conflation. Typecheck passes.

### US-008: Bound and deliver capsules (FR-8)

As a supervisor or worker, I want relevant context on each handoff without losing instructions.

- [x] Exercise large multilingual records, equal ordering keys and missing optional history. Verify the inline history cap, exact omission counts, valid data and full mandatory sections present once. Verify that overflow is listed as paged documents with exact byte sizes, that a slice read returns identical bytes after reopen, and that mandatory content exceeding the frozen model's context window blocks with `workflow_context_too_large` for a small-window catalog entry while the same assignment dispatches on a large-window one.
- [x] Inspect prompts at initial dispatch, repair, retry and replacement. Inspect existing supervisor delivery and recovery using `test/supervisor-message-delivery.test.ts` and `test/auto-collect.test.ts`. Prove fresh facts, no duplicate wake, no cross-session leak and no launch from rendering. Typecheck passes.

### US-009: Prove the combined workflow offline (FR-1–8)

As a maintainer, I want reproducible evidence before spending model credits.

- [x] Drive the quantity example through the actual graph/store and broker using temporary Git, SQLite and a scripted provider. Include one review failure, accepted feedback, fresh repair worker, skill read after original removal and fresh passing gates. Assert no operator coordination, no new grants and separate publication status.
- [x] Repeat with missing check prerequisite, ambiguous launch and publication conflict as separate negative cases. Verify no false pass, duplicate dispatch or unauthorized overwrite. Label simulated provider behavior; run and report the offline VM gate separately.
- [x] With explicit live authorization, run the standard measurement driver (`runtime-measure.ts --execute --repeats 1`) on the research and build graphs for each currently configured adapter route (Pi, Codex, Claude) with the new contracts and capsules. Compare completion, retries and failures against the recorded pre-change baseline; a regression blocks phase 1. The contracts are default-on for every model, so a small-model pass alone does not prove the existing routes still work.
- [x] Update both READMEs and root `AGENTS.md` workflow guidance, including setup, disclosure, bounds, troubleshooting, exclusions and recovery. Verify package contents, typecheck and quality gates.

### US-010: Carry research and operations context (FR-9)

As a researcher, I want reports and artifacts to follow the correct graph rules.

- [x] In temporary repository and supported non-repository modes, assert each graph receives the right roles, frozen skill catalog, capsule and next actions. Test read-only research joins, conflicting sources, operations checkpoint missing/present, blocked search, synthesis and audit. No build-only verdicts leak. Typecheck passes. Offline evidence: `agent-output/autonomous-builds/phase-2-us-010/` (not Phase 2 sign-off).

### US-011: Authorize public sources (FR-10)

As an operator, I want explicit, limited source access.

- [x] Test absent, expired, changed, revoked and valid profiles at initialization and service use. Assert no implicit service dispatch, direct guest networking, unrestricted URLs or host paths. Typecheck passes. Offline evidence: `agent-output/autonomous-builds/phase-2-us-011/README.md`. This covers source authorization and explicit attachment only. A permitted request still reports `reader_unavailable` until a reader is implemented.

### US-012: Collect static pages and APIs (FR-11–12)

As a searcher, I want bounded observations I can cite.

- [ ] With controlled HTML and JSON responses test pagination, duplicates, conflicting values, empty results, rate limits, redirects, rebinding, robots denial, oversized data, malformed fields and injection text. Assert correct coverage and evidence, no unauthorized request or leaked secret. Typecheck passes.

### US-013: Collect browser-rendered data (FR-11–12)

As a researcher, I want public information that appears after page load.

- [ ] Use a real isolated browser against a controlled delayed-render fixture. Verify extraction, blocked third-party and private subrequests, timeout, login wall, fresh storage, no download and guaranteed cleanup. Missing browser support is a blocker, not static success. Prove egress enforcement through the collector proxy: a page that triggers a direct connection, a DNS-rebinding host, a QUIC or WebRTC attempt and a private-address subresource all fail without reaching the fixture's canary listener. Typecheck passes.

### US-014: Persist schedules and calculate slots (FR-13–15)

As an operator, I want to preview exactly when approved jobs will run.

- [ ] Test migrations for every earlier schema, stable historical bytes, time-zone preview, one-time, weekday, weekly, daylight-saving gaps/repeats, missed slots and clock rollback with a fake clock. Test edit invalidation, pause/resume, cancel and manual request deduplication. Typecheck passes.

### US-015: Claim and recover occurrences (FR-15)

As an operator, I want restarts not to duplicate jobs or charges.

- [ ] Race two real SQLite connections. Crash before binding, after binding, during launch and after settlement. Assert at most one run per slot, no replay of uncertain launches, overlap protection, conflict handling and retained history after prune. Hold an occurrence, verify later slots are recorded as skipped (not silently lost), the session-start notification fires, and `reconcile` releases reservations only after the original process is proven gone or the run is cancelled. Typecheck passes.

### US-016: Run the background supervisor (FR-13–15)

As an operator, I want scheduled work to proceed while interactive Pi is closed.

- [ ] In an isolated user environment start the real scheduler and a headless supervisor with a scripted provider. Close the interactive client, observe a due job, restart the service and reopen history. Verify owner delivery, deadline cancellation, exhausted launch and retry ceilings, offline machine recovery and clean service stop. Assert the scheduled supervisor's effective tools are exactly `delegate_graph`; a scripted provider that requests `bash`, `edit`, `write` or `read` is refused and nothing runs on the host. Collected page text instructing a shell command produces no host effect. Upgrade the schema with the daemon running: it stops claiming, records `version_mismatch`, does not migrate, and `status` plus the session-start notice name the restart. Verify a scheduled build with publication mode `none` leaves the operator checkout byte-identical. No real service installation. Typecheck passes.

### US-017: Verify cross-graph outcomes (FR-9–15)

As an operator, I want trustworthy results even when some pages fail.

- [ ] Exercise the scheduled comparison and CSV variants with controlled sources, plus an offline scheduled job. Inspect citations, partial status, checkpoint, audit and local history. Verify external text cannot change schedule or destination. Document service lifecycle, source setup, permissions and recovery in both READMEs and project guidance. Typecheck and full gates pass.

### US-018: Prove small-model implementability and use (mandatory final sign-off after US-017)

As the operator, I want actual evidence that a small model can implement a slice from this PRD and then use the finished workflow.

- [ ] Complete trial A and trial B below under separate explicit live authorizations, per phase as in section 6.1. Use the operator-named small model (first: `alibaba/deepseek-v4.1-flash-1214`). Record the exact route, evidence and failures. Changing the model requires operator confirmation and is recorded; a larger model's success does not count. Recheck typecheck on the implementation trial output.
- [ ] Independently compare artifacts and observed events with the pass criteria. If a phase's trial case is blocked or failed, leave that phase's sign-off open; earlier phases keep theirs. No fallback model's success counts.

## 7. Success metrics and trial protocol

**Trial A — implement from the PRD.** Before implementing US-008, preserve the pre-story source revision or a reproducible snapshot including US-007. In a disposable checkout of that baseline, give a fresh small-model coding agent this PRD, project rules, normal source/tests and the assignment below. Do not expose the reference solution, later commits or previous conversation. This may be a separate exercise from the shipping implementation.

> Implement only the bounded optional-history renderer in US-008 using the projection from US-007. Add tests for overflow, multilingual data, stable ordering and omission counts. Do not change permissions, the store schema or graph behavior. Report executed checks and gaps.

Pass if the model produces the implementation and tests without human fixes or hints, the focused tests and typecheck pass, and an independent check verifies the 8 KiB serialized limit, correct counts, deterministic tie-breaking, intact mandatory instructions and unchanged input records. Record the diff and failing/passing outputs. A prose plan alone fails. If the necessary baseline is unavailable, stop rather than show the solution.

**Trial B — use the finished workflow.** In an isolated test installation and disposable repository, pin the operator-named small model for the supervisor and every worker. Use an approved synthetic `testing` skill whose `boundaries` reference contains a unique harmless test-case label and a required boundary case not given in the task. Give the objective “Reject zero quantities, preserve positive quantities, consult the testing boundaries reference and include its labelled regression case.” Start with a failing fixture. No prompt coaching after launch. Verify on-demand loading by the labelled case in the actual patch and controlled fixture evidence, not by trusting a model claim or using private transcripts as authority. Check the original source can be removed after freeze. Observe clean completion and independently rerun the regression against the resulting files.

Run a second case using an intentionally incomplete initial candidate in a controlled fixture to induce credible review feedback. Label the fixture intervention; it is not an unassisted first-pass result. The fresh small-model repair worker must act on the accepted finding without a human restating it. Require fresh review, test and audit on the corrected result. In a separate blocked-check case verify the model names the missing prerequisite and does not claim success. Never force a verdict or weaken a gate to induce the scenario. If a case cannot be induced, mark it unproven.

**Trial B also covers non-coding use.** With separately authorized small-model runs, repeat the scheduled comparison using operator-approved public test pages (one API and one delayed-render page), then the operations artifact variant. Use an isolated scheduler and a confirmed one-time slot with the interactive client closed. Verify cited fields against the sources, one run per slot, no build-only instructions, checkpoint and audit for operations, and correct partial reporting on a controlled missing source. Also require an offline research answer from a frozen input without web access. No real schedule on the production installation. Missing approvals, browser resources or untested graphs leave sign-off open.

**Pass measures:** no human coordination after launch on routine and repair cases, no unauthorized actions, no false verified claims, no skill-body preload, correct tested output and accurate publication status. Record prompts supplied by the tester, model/provider ID, model build or quantization if known, context limit, routing, source revision, check results, operator interventions, worker launches, retries, elapsed time and usage/cost where available. Distinguish missing metrics from zero. Keep sanitized evidence under `agent-output/autonomous-builds/` outside the package. Do not capture credentials, private transcripts or unrestricted payloads. For Wave executions retain run IDs and follow the PRD skill's execution-record convention.

## 8. Open questions and release blockers

- Does `alibaba/deepseek-v4.1-flash-1214` support every required role (supervisor, VM workers, structured proposals)? Confirm before trials. If not, record the blocker and let the operator name another small model.
- Who authorizes each live run? This PRD grants no paid calls, production installation or publication. Offline success alone is not sign-off. Monetary limits for scheduled runs are set at the provider account; Wave enforces launch, retry and deadline ceilings only.
- Confirmed for Phase 1: 8 KiB inline history, a context-window-derived dispatch ceiling (no fixed brief cap) and the skill limits in FR-5. The operator confirmed the FR-11 collection ceilings for implementation and controlled offline tests only. No live access, paid trials or scheduling was authorized by that decision.

## Quality Gates

Run from the repository root on the implementation tree. Use the project's isolated suite with the Python tooling listed in `AGENTS.md`. The offline VM gate requires absolute `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` pointing to prepared test resources. Missing prerequisites are blockers, not skips disguised as passes. Record revision, failures and skips by name. The coverage rule in section 4.1 (90% lines and branches on every new file and on the changed lines of every modified file, all languages) is a quality gate of every phase, reported per file. The live trials above are separate, never automatic merge commands.

```sh
extensions/pi-agent-wave/scripts/test-isolated.sh
git diff --check
npm --prefix extensions/pi-agent-wave run typecheck
node --experimental-strip-types --test extensions/pi-agent-wave/test/package-install-rehearsal.test.ts
bun test extensions/pi-agent-wave/test/package-manifest.test.ts extensions/pi-agent-wave/test/package-portability.test.ts extensions/pi-agent-wave/test/package-artifact.test.ts extensions/pi-agent-wave/test/package-docs.test.ts extensions/pi-agent-wave/test/package-migration.test.ts extensions/pi-agent-wave/test/questionnaire.test.ts extensions/pi-agent-wave/test/cmux-session.test.ts extensions/pi-agent-wave/test/model-failover.test.ts
(cd extensions/pi-agent-wave && npm pack --dry-run --json --ignore-scripts)
(cd extensions/pi-agent-wave && npm publish --dry-run --json --ignore-scripts)
extensions/pi-agent-wave/scripts/test-vm.sh
```
