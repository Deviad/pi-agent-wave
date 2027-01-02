# pi-agent-wave

For an edited move, own both paths in one ordinary repository implementation and explicitly [authorize the rename](extensions/pi-agent-wave/README.md#source-checks) at dispatch. Standalone deletions remain blocked.

Wave checks submitted Python before launch and can request one replacement within the existing correction budget. A generated-file syntax failure is different: the worker already ran. Inspect the output and repair it through the build gates; never replay an ambiguous launch. See [source checks and optional setup](extensions/pi-agent-wave/README.md#source-checks).

**Adversarial review is the default** for new builds and independent reviews. Reviewers challenge the plan against the request as well as checking implementation evidence. High, Medium or missing required evidence means FAIL; complete Low-only reports can pass with notes. Accept credible FAIL reports to start repair, not malformed ones. Existing unmarked runs stay legacy. Valid design-only, implementation, mixed and evidence-only example reports and the full contract are in the [review contract](extensions/pi-agent-wave/README.md#adversarial-review). On marked ordinary non-adaptive repository builds, implementation workers also run their submission program and Wave-derived Python checks inside the guest before a candidate is accepted, with bounded in-session repair turns and verified results delivered to review.

New adaptive implementation and repair steps default to **3 hours per step**. This is not a test timeout. Frozen runs keep their original budgets; cancellation and provider limits still apply.

Governed adaptive `implement` steps can also opt in to **per-call deadlines** with `adaptiveBuild.callPolicy` (normal call up to 10 minutes, at most one final call up to 3 minutes, leases inside the step budget). A timed-out normal call whose guest cleanup is confirmed gets one final submission; all call/final stop codes are permanent failures, never automatic retries, and runs that omit `callPolicy` are unchanged. See [Per-call deadlines on adaptive implementation](extensions/pi-agent-wave/README.md#per-call-deadlines-on-adaptive-implementation-slice-1-opt-in).

**Implementation specifications:** New supported repository builds plan per-unit recipes at Thinker time and give each coding worker only its own objective and artifact scope; the test step never owns or implements the later script. Pass `implementationSpec: false` at `init` to opt out. Historical and non-repository runs are unchanged. See the [package reference](extensions/pi-agent-wave/README.md#implementation-specifications).

**Offline capability rehearsal:** Browser rendering, form submissions, selected MCP tools and evidence sharing are internal contracts, not enabled worker tools. Web read approval never authorizes a submission. If a submission outcome is `unknown`, stop and reconcile with the recipient before starting a new intent. See the [package recovery notes](extensions/pi-agent-wave/README.md#offline-capability-recovery).

Run `/wave-web rehearse` to check the gateway locally with synthetic requests. It cannot reach the network or grant access.

Use `/wave-web status` in the local terminal to inspect persistent web preferences. Policy starts disabled. Approved public reads go directly to the configured page without fetching or evaluating robots.txt. Approvals apply across projects and future runs, but do not attach a reader or enable guest networking. The `wave-collection` reader is under offline verification and not enabled for external traffic. See the [operator reference](extensions/pi-agent-wave/README.md#local-web-policy).

Direct model reads of named inputs use an attempt-specific offline grant. A retry gets a fresh grant, not the previous worker’s session. No web access is implied.

**Automatic build planning:** compatible new offline repository projections use checked steps by default. Try `delegate_graph` with `op: "preview"`, `story: "locale"` and `task: "Set the default locale in settings.json to en-GB."` before initializing. A simple requirement gets one step. Unclear requirements and missing verification stop preparation; Wave never runs commands copied from a PRD. The built-in catalog covers the generic timer, a separate legal-assistant hook timer and locale settings, not arbitrary software tests. Choose `/delegate --adaptive off <task>` or `adaptiveBuild: {version: 2, mode: "off"}` up front for ordinary work. The v1 interface and existing runs keep their original rules. [Approval, recovery and rollback](extensions/pi-agent-wave/README.md#automatic-build-planning).

`Invalid proposal: text + toolCall; correction rejected` is a synthetic example. Expand the notice to see the calls. A correction is the single opportunity within an attempt, not a graph retry. `Earlier history` does not explain a later timeout. Missing detail cannot establish what the provider returned.

Private proposal facts live under `evidence/<runId>/` until graph prune. Measurements keep separate `proposal-diagnostics/<runId>/` records until you remove the owning evidence. [Failure details and limits](extensions/pi-agent-wave/README.md#provider-proposal-failures) are for operators only. Each live trial requires explicit approval; offline checks do not authorize rollout. For rollback, disable experimental guidance first, then revert readers and producers together without deleting evidence.

Projection and branch builds accept tracked names such as `Cáceres.json`. Use NFC Unicode letters and decimal digits, dots, underscores or hyphens; Wave preserves the Git spelling rather than renaming files.

On eligible offline projection builds, manual `implement` dispatches can opt into private scratch edits with `workspaceTools: true` and a `modelReadable` input. The final program must reproduce edits from the original snapshot; scratch edits are not staged or recovered automatically.

Named inputs are guest files, not repository snapshot keys. By default ask workers to inspect them with `run_check` at `/inputs/<name>`. For ordinary offline work, mark an approved UTF-8 input `modelReadable: true` at initialization to let workers page the frozen text with `read_input` without spending checks. This exposes the text to the provider and enables `read_output` to page retained check results without rerunning the check. Malformed provider proposals and expired proposal deadlines can use the existing bounded retry and model fallback policy; neither a retry nor a diagnostic is a candidate.

Failed VM work can leave [private debugging evidence](extensions/pi-agent-wave/README.md#failed-vm-debugging-evidence) for the supervisor. Inspect the retained failure bundle before retrying. Never run its contents on the host or apply them as a candidate.

During a VM run, `/graph status`, `/graph watch`, `/graph agents` and dedicated worker tabs report the last confirmed broker step. A waiting phase describes the last request, not proof of a stalled worker. No separate monitor is needed. Worker tabs and inline agent detail also show a separate untrusted **live transcript** of the current call — the request, reasoning, public text, tool calls with their arguments and the proposal envelope, with credentials and host paths redacted. It is display-only, never a result. The newest safe output replaces older content as limits are reached. `stream`, `live text` and `milestone` track the last provider event, visible body change and confirmed step independently. Events can arrive without new text. Status, watch, the agent list, inline detail and the worker viewer distinguish a failed refresh from a quiet provider. They show bounded **work detail** including completed calls, command exits, remaining budgets and existing adaptive interventions. Only the owning session can send episode notices. **Notices are off by default.** `PI_WAVE_PROGRESS_ALERTS=1` requires separate rollout approval and an ordered, acknowledging notifier. The current Pi UI does not provide one, so progress stays visible without sending notices. Muting notices does not disable progress rendering or budget enforcement. See [progress diagnostics](extensions/pi-agent-wave/README.md#progress-diagnostics) for thresholds, stale-state rules, troubleshooting and rollback.

In a worker tab, ↑/k or ↓/j pauses a snapshot for scrolling; g goes to its oldest retained row. The live buffer keeps updating. G or End jumps to its latest tail, not to lost history. A new call resets the view. See [limits, missing text and rollback](extensions/pi-agent-wave/README.md#live-transcript).

VM workers use typed proposals for snapshot reads, checks, service requests and final results. Claude Code, Codex and configured OpenAI Chat Completions models (including Alibaba) receive native tools; the Pi CLI uses the same schemas through JSON. Neither path gives a model host shell access.

Each new repository build integrates into one temporary detached Git worktree shared by the run, not by the VMs. Workers still receive isolated snapshots. Your files stay untouched until review, tests and audit pass. Wave then applies only accepted changes as uncommitted edits, without stashing, committing or merging. Attach local tests as named inputs. If HEAD moves or local work conflicts, check `/graph status` for the separate publication result and retry instructions. Opt-in `workspaceModel:'branch'` at init replaces the uncommitted worktree with a run-owned feature branch: your whole working state becomes the baseline commit, each acceptance becomes a commit carrying exactly the approved changes, and publication fast-forwards your checkout to the audited tip or parks for your decision. Review, test and audit must all be fresh on that tip; `/graph status` shows each gate's state and `/graph prune` explains any run it keeps. A proven publication stays applied after you commit on top, and unrelated files you add are preserved (see the package README's **Feature-branch workspaces**). When a gate is stale or missing, publication reports `fresh run required`: rerun the gates on the tip rather than retrying the publish. Requirements and evidence: `tasks/handoff-feature-branch-workspaces.md` and `tasks/prd-feature-branch-hardening.md`.

See [Before dispatch](extensions/pi-agent-wave/README.md#before-dispatch) for VM resource limits, permanent refusals and when to retry.

For `integrate` and `decide`, keep the generated top-level `candidateId`. If the retained ID is `C`, `"candidateId":"C"` is an exact match; omitting the field skips only the identity check. Neither bypasses other gates. `"candidateId":"c"` causes `[candidate_id_mismatch]`: inspect `status` and retained evidence before issuing a new action. For publication retry use the accepted audit ID, not a coding ID. `correct` still requires an ID.

### Review a specific change

Ask the supervisor for an **independent review** with `evidenceOnly: true` and name the repository files and requirements. VM dispatch supports static inspection of frozen UTF-8 before/after text only, without test inputs or terminal access. The task including evidence and any previous report must fit in 48,000 bytes. This answers a scoped question; it does not approve a build. Use research for open questions. Check `/graph status` with the run ID before relying on a finding. If the files change, authorize a replacement linked to the previous run.

The supervisor can request compact dispatch actions and explicitly authorize read-only successors with a decision. Evidence still returns for human or supervisor judgment. See the [tool options](extensions/pi-agent-wave/README.md#independent-review-and-dispatch).

pi-agent-wave turns Pi into a supervisor for ordered, evidence-gated multi-agent work. New dispatch is VM-only and currently limited to headless dispatch on Apple silicon. This is a breaking change. Earlier adapter, AgentFS and Herdr examples below describe the previous release, not supported launch alternatives.

## Diagnostics

Set `diagnostics: { summary: true }` on build/research `init` to retain bounded redacted incident histories for that run. Read them via `delegate_graph` `op="diagnostics"` or `scripts/wave-diagnostics.ts` (package README). Cross-project agent access requires a scoped operator grant; offline replay never calls models or executes worker code.


## Why use it?

- **Control Pi from Air.** Air owns the `pi-acp` session. pi-agent-wave reports structured progress, status, questions, cancellation, and results back through Pi's tool channel, so an ACP client can run a whole delegation without a terminal.
- **Keep complex work ordered.** A graph fixes the sequence of planning, implementation, review, testing, and audit. Nothing starts before its dependencies settle, and fan-outs join before the next node begins.
- **Isolate every attempt.** One ACPX session and disposable Linux execution per attempt. Writable roles stage only audited owned paths, placed into your workspace through a journal you can roll back; read-only roles stage nothing.
- **Require proof.** A run retains the worker's answer and audited changes as immutable facts before anything is closed or cleaned up, and advances only on an explicit, reasoned decision.
- **Keep presentation optional.** Headless mode needs no Herdr process or workspace. Inside a Herdr workspace the same runs gain visible worker tabs, a rendered view of each worker's stream, and a numbered agent list that opens by itself when a worker starts and shows each worker's details inside the terminal.

The package provides `/delegate`, `/graph`, `/failover`, the `delegate_graph` and `questionnaire` tools, cmux session metadata hooks, native model failover, and the integrated `claude-code` authentication provider.

## How it works

The supervisor chooses the workflow by deliverable and sizes the team by independent work, not a fixed headcount. A single implementer can handle a cohesive change; disjoint tasks can run in parallel. Required quality gates still run.

For a repository build, start in the checkout or supply `dispatchWorkspaceRoot`. Omit `workspaceRoot`: it selects home mode, not a clone. Wave rejects conflicting roots and whole-home builds started from a checkout.

New ordinary runs freeze role instructions by version, approved skill text and model limits. Workers see a short decision history and can read earlier reports in slices. Repository build reports identify the producing attempt, its input snapshot and recorded check statuses and hashes. These records do not prove the contents of check output. Guidance does not change permissions or make a verdict. See [Before dispatch](extensions/pi-agent-wave/README.md#before-dispatch) for model limits and skill configuration. Independent reviews and older runs keep their original contracts.

A **supervisor** (Pi running the `delegate_graph` tool) coordinates a run without doing the work itself. It reads the next pending operation from a shared **GraphStore**, dispatches one **worker** for it, and advances the graph only when that worker's evidence satisfies the operation's gate. Workers never talk to each other; every hand-off flows through the supervisor and the GraphStore event ledger. The supervisor does not poll for a worker: its extension collects the attempt by itself the moment the worker finishes and wakes it with a message carrying the recorded outcome and the `op=decide` template, so a supervisor that has moved on to other work, or is idle in another window, still advances the run. When something changes mid-run, the supervisor can brief a node: `op=brief` queues guidance that rides, as labelled data beside the frozen task, on the operation's next attempt — first dispatch, retry or fix iteration — without touching a running worker, the route, or ownership.

Each worker is one ACPX agent, chosen by the run's frozen model policy for its role: `openai-codex/*` models run on Codex, `claude-code/*` models run on Claude, and every other model runs on Pi. Claude and Codex routes use tool-free provider streams rather than coding CLIs; live compatibility is unverified. Home and operations workers use empty workspaces with explicit inputs and owned outputs. Registered services can supply fixed snapshots or answer bounded interactive broker requests. Supply pure Python wheels as inputs for offline installation. Read-only build successors can inspect the run’s accepted integration outputs before commit if the checkout still matches. For repositories up to 16 MiB raw and 24 MiB serialized (owned non-executable binary files are editable), larger snapshots use bounded reads from the frozen source, which can add provider turns. The host broker handles inference; worker code runs in a VM without host mounts.

```mermaid
flowchart TB
    user["User / ACP client<br/>Air · IntelliJ · terminal"]

    subgraph SUP["Supervisor: Pi running delegate_graph"]
        next["op=next<br/>pending operation + frozen route"]
        dispatch["op=dispatch<br/>launch one worker"]
        collect["automatic collect<br/>settle when the worker finishes"]
        decide["op=decide<br/>advance the graph"]
    end

    ledger[("GraphStore<br/>runs · operations · attempts · event ledger")]

    subgraph WORK["Host: one tool-free Pi inference via ACPX broker per attempt"]
        thinker["thinker<br/>plan · split · synthesize"]
        impl["implementer<br/>write code"]
        rev["reviewer<br/>PASS / FAIL"]
        test["tester<br/>GREEN / NOT_OK"]
        aud["auditor<br/>evidence PASS"]
        search["searcher<br/>repository research"]
    end

    fs["Diskless Linux VM<br/>no host mounts; offline by default"]
    evidence["private evidence<br/>retained answer + audited changes"]

    user --> SUP
    SUP <--> ledger
    dispatch -->|"task + frozen route"| WORK
    WORK -->|"snapshot + proposal"| fs
    fs -->|"authenticated stopped inventory"| evidence
    WORK -->|"answer"| evidence
    evidence --> collect
    collect --> decide
    decide --> ledger
    ledger -.->|"next operation"| next
```

The **build** graph walks its roles in order, with review and test able to loop back to implementation within fixed budgets:

```mermaid
flowchart LR
    P["thinker_plan"] --> IM["implement"]
    IM --> RV["review"]
    RV -->|"PASS"| TS["test"]
    RV -->|"FAIL — up to 2 fix iterations"| IM
    TS -->|"GREEN"| AU["audit"]
    TS -->|"NOT_OK — up to 3 rounds"| IM
    AU -->|"PASS"| DONE(["terminal"])
```

Use **research** (`thinker_split → search → thinker_synthesize`) for a cited answer. Read-only searches can run in parallel. Synthesis compares their reports, names conflicts and gaps, and needs no verdict.

Use [**operations**](extensions/pi-agent-wave/README.md#operational-search-delegation) for declared commands and owned outputs (`source_search → thinker_synthesize → audit`). The join waits for every source. A `BLOCKED` source still blocks synthesis if another finishes successfully later. Check staged checkpoints before accepting `DONE`; only the supervisor supplies synthesis `DONE`, and an independent audit must pass.

Research and operations work offline without public sources. Optional [source approval](extensions/pi-agent-wave/README.md#source-approval) binds an operator's named profiles to one run. You must still attach the service on each search dispatch, including retries. The current service checks authorization only; it reports a gap instead of fetching web pages.

### Where a worker actually runs

The supervisor never executes a worker in its own process. `op=dispatch` builds one private run directory, materializes the task together with the evidence the worker may read, and hands off through a transport: `scripts/delegate.ts` picks `headless_delegate.py` or `herdr_delegate.py`, and those build the attempt and start it. A headless attempt runs under `headless_supervisor.py`, a supervisor process that owns the worker's PTY, its capture files and its live stream; a Herdr attempt gets a tab and a pane instead. Either way the worker itself is started as `agentfs run --session <attempt-key> … node --experimental-strip-types scripts/acpx-worker.ts`, so the copy-on-write overlay exists before ACPX starts and the agent CLI never runs outside it.

```mermaid
flowchart TB
    pi["Pi supervisor session<br/>extension host · delegate_graph tool"]
    store[("GraphStore · SQLite schema v12<br/>runs · graphs · agents · operations · events<br/>runtime_attempts · runtime_decisions<br/>ledger_entries · ledger_claims · ledger_aggregates")]

    subgraph DISPATCH["One dispatch"]
        transport["scripts/delegate.ts<br/>headless_delegate.py · herdr_delegate.py"]
        sup["headless_supervisor.py<br/>owns the PTY, the capture files, the live stream"]
        pane["Herdr tab and pane<br/>the worker's own rendered output"]
    end

    subgraph ATTEMPT["One attempt"]
        overlay["agentfs run --session attempt-key<br/>copy-on-write overlay over your workspace"]
        acpx["scripts/acpx-worker.ts → ACPX → agent CLI<br/>Pi · Codex · Claude"]
    end

    view["/graph watch · --follow · the agent list"]

    pi -->|"next operation, then decisions"| store
    pi -->|"op=dispatch"| transport
    transport --> sup
    transport -->|"creates the tab"| pane
    sup -->|"the launcher argv, under a private PTY"| overlay
    overlay --> acpx
    acpx -->|"staged owned paths"| overlay
    pane -.->|"herdr pane read"| view
    sup -.->|"loopback stream, bearer token"| view
    sup -->|"status, settlement and cleanup evidence"| pi
```

A running worker is therefore watchable two ways, and both read the worker's own output rather than a summary of it: a Herdr pane is read directly, and a headless worker's supervisor publishes what the worker writes to a loopback listener the view polls. Neither path is a gate. Nothing is retained by the channel itself, and the capture files a view never reads are what settlement retains as evidence.

Some tools cannot run inside the overlay: on macOS no browser starts there. Such a tool can run as a **host service** beside the worker instead. You register it once in `~/.pi/agent/host-services.jsonc`, the supervisor attaches it to one dispatch (`hostServices: ["browser"]`), and it runs on the host, outside the overlay, for that attempt only, reachable from the worker through a loopback port named in an environment variable. Register only tools whose writes are disposable, such as a browser or a database: what a service writes is not audited. Details: the package README, "Host services".

### Give agents their required resources

Workers should receive their dependencies before launch, not search the host for missing files. Declare
host files with `delegate_graph op=init inputs: [{ name, path }]` and refer to the input name in the task.
The extension snapshots the bytes once and supplies private copies to every operation and retry, even
if the source is later removed. Limits are 32 files, 10 MiB per file and 32 MiB total; bytes are never
truncated. Host HOME references are expanded in input declarations, not in worker tasks.

If `/delegate` contains an unprepared host reference, it hands resource preparation to the supervising
agent without creating a run or reopening the policy picker. The supervisor declares required files,
uses registered authorized host services for programs, and preserves prohibitions or provenance
without host paths. Operator intervention is reserved for missing resources, ambiguity or authorization.
Direct `op=init` returns addressing diagnostics for the same preparation workflow.

New repository runs keep their initialization workspace across resumed sessions. Optional
`dispatchWorkspaceRoot` preserves that directory during preparation; `workspaceRoot` still selects
home mode. Operator status and ledger retain source provenance; worker evidence lists private copies.
Read-only permissions deter accidental writes, not same-user replacement. Input contents reach the
selected provider and remain in `runtime-content/` after cancellation or prune; there is no input
content garbage collection. Details: the package README, "Declared inputs and resource preparation".

### Prepare workspace dependencies automatically

An optional operator-owned `workspace-preparation.jsonc` in the Pi agent directory defines explicit
host installation, baseline and dependency-loading readiness commands for a canonical repository.
Approve the recipe once with `scripts/workspace-preparation.ts approve --workspace <root>
--host-access` from the package directory, using Node's `--experimental-strip-types` flag. Approval
acknowledges arbitrary host access and complete declared script inputs; changed commands or scripts
need renewed approval. Dispatch never authorizes repository hooks on its own.

Build/research dispatch runs approved preparation before worker creation and reuses it within a run
only after validating dependency inputs, retained phase evidence and actual readiness. A shared
workspace lock prevents concurrent installs and launch races; active workers prohibit dependency
refresh. Failure leaves the operation pending, returns retained diagnostics and spends no worker
fallback budget. Unconfigured workspaces, home runs and operations runs retain their existing flow.

Implementation dispatch also blocks ownership overlapping an earlier integration's uncommitted
output. Obtain an authorized commit before dispatching a replacement worker; it never commits for
you or loosens candidate HEAD/preimage checks. Configuration, approval commands and recovery:
the [package README](extensions/pi-agent-wave/README.md#automatic-workspace-preparation).

### What a run keeps, and what it tears down

```mermaid
flowchart LR
    worker["worker exited"] --> retain["retain first<br/>answer + audited changes<br/>content-addressed, mode 600"]
    retain --> record["settlement record<br/>published atomically"]
    record --> close["session closed<br/>provider boundary verified"]
    close --> audit["cleanup audit<br/>tab · pane · mount · server · database · links<br/>owned processes · attempt directory"]
    audit --> remove["private run directory removed"]
    audit -.->|"any failure after the record is a post-settlement failure: reported, never used to discard the candidate"| reported(["postSettlementFailures"])
```

Retention comes first, so nothing after it can cost the work: the answer and the audited changes are immutable content before a session is closed, a credential link is removed, or a sandbox is torn down. The graph then advances only on an explicit, reasoned decision, and an attempt that failed or produced no candidate is replaced through `op=retry`, which spends a three-attempt same-model transient budget before moving along the frozen chain.

| Path | Holds | Lifetime |
| --- | --- | --- |
| `~/.local/share/delegate-graph/delegate-graph.db` | runs, graphs, agents, operations, events, runtime attempts and decisions, and the `ledger_*` story record | until `/graph prune`; the `ledger_*` rows are never pruned |
| `runtime-content/` beside the database | content-addressed input snapshots, retained answers and audited changes | not reclaimed by `/graph prune` |
| `evidence/<runId>/`, `failures/<runId>/` | one run's settlement and cleanup evidence, diagnostics, capture stream and failure bundles | reclaimed by `/graph prune` with the run |
| `runs/delegate-graph-…-<run>-<operation>.*` beside the database | one operation's private run directory, durable across reboots | removed as soon as that operation settles; `/graph prune` reclaims any left behind |

`DELEGATE_GRAPH_DB` moves the database and everything beside it; `PI_CODING_AGENT_DIR`, `PI_MODEL_ROUTING` and `PI_MODEL_CATALOG` relocate the Pi-side configuration the package reads. Every attempt's private directory and every retained file is created mode 600 under an owned directory, and a run that reaches a terminal state is the unit `/graph prune` reclaims.

### Reading a VM failure

Status, watch, the worker tab and the failure notification show the primary reason first. `verification.guest-rejected` means the guest supervisor rejected execution. `detail unavailable` means Wave cannot verify a more specific reason, not that the child timed out. A secondary refusal to recover an ambiguous launch explains why Wave did not run it again, not why it failed. Older evidence cannot reconstruct that missing detail.

Use a fresh compatible VM generation for new runs; do not repin active runs. To roll back, restore the previous guest, host and detail reader together, keeping the legacy label. See [failure recovery](extensions/pi-agent-wave/README.md#failure-recovery).

Marked planner `spec.*` failures (`spec.capacity`, `spec.correction-exhausted`, `spec.correction-uncertain`, `spec.binding-stale`, `spec.unsupported-mode`) are permanent `specification-block` outcomes, not provider timeouts: `op=retry` and model-chain failover never replay them. Recovered plan answers (both compact replacements and rebuilt edit-splice canonical) above 128 KiB (131,072 UTF-8 bytes, the retained-answer read limit) also fail closed with `spec.correction-exhausted`. On new marked builds carrying `specRecoveryPolicy`, Wave states recipe size limits up front (1,024 UTF-8 bytes per recipe string, 8,192 canonical UTF-8 bytes per recipe, 32 items per bounded recipe list), reserves a final submission plus one shared correction before optional exploration, and gives an otherwise eligible measured recipe overflow one compact-repair turn revalidated against frozen authority (host-spliced step-detail edit turn for ordinary step-detail overflows, compact full-plan replacement otherwise, and pre-claim stop for authority-pinned overflows). Set `PI_WAVE_SPEC_RECOVERY=0` before new run initialization to opt new runs out while keeping enforcement for already-frozen runs. Details: [specification capacity recovery](extensions/pi-agent-wave/README.md#specification-capacity-recovery-and-rollback).

### Result contract

Every run uses one result contract, frozen at creation.

- **`runtime-v1`** is the only result contract. The supervisor retains the worker's public answer and, for implementation, its audited VM changes as immutable content before anything is closed or cleaned up. An `exited` attempt with a candidate must then be accepted or rejected with a reason through `op=decide`; a `failed`, `interrupted` or candidate-less attempt is replaced through `op=retry` under a three-attempt same-model budget and the frozen model chain. Its status and remaining work are recorded in [`specification.md`](specification.md). The earlier report contract, `legacy-v1`, was removed on 2026-09-12.

Writable workers suppress Python bytecode and redirect it to private scratch when a subprocess drops suppression but honors `PYTHONPYCACHEPREFIX`. They disable Ruff caching and provide private paths for mypy, import-linter wrappers and coverage data. On the initial worker PATH, `lint-imports` disables implicit caching and `coverage xml` defaults to private scratch even with flags. Coverage versions supporting `COVERAGE_FORCE_CONFIG` also redirect XML for `python -m coverage` and virtual environments. Explicit `-o` outputs take precedence. Outside the initial PATH, use `lint-imports --no-cache`. [Python tool settings](extensions/pi-agent-wave/README.md#environment-and-storage) stay local to each attempt. Unowned writes still block settlement.

**Host safety:** the [restricted VM backend](extensions/pi-agent-wave/README.md#restricted-vm-dispatch) runs model-authored Python inside diskless Linux. Install the pinned images in `~/.cache/pi-agent-wave` or set `PI_WAVE_VM_IMAGES` to an absolute directory. There is no host fallback. Ownership checks govern what enters a candidate, not what an arbitrary process can do to host paths. Do not rely on them to make destructive commands safe. The VM rehearsal and its current limits are documented in [the recovery handoff](tasks/handoff-automatic-cache-recovery.md).

For new headless repository runs, the owning session can retry a candidate-less timeout, explicit provider transport failure or empty answer after verified cleanup. It respects the existing backoff and model budget, including across restart. Check graph status before intervening: uncertainty about a previous launch blocks another automatic launch.

If the supervisor restarts after the automatic capture budget expires, it checks for a completed settlement and matching cleanup proof before reporting failure. Recovery uses the existing result without launching another worker. Normal decision and integration gates still apply.

## Requirements

- Pi `1.8.0`, which requires Node `>=22.19.0`.
- ACPX `0.13.2`.
- Apple silicon and the pinned VM images described in [Restricted VM dispatch](extensions/pi-agent-wave/README.md#restricted-vm-dispatch).
- For JetBrains Air: `pi-acp` `0.0.31` and an absolute Node/npx path.
- Optional: Herdr for visible worker tabs and focus.

ACPX, `pi-acp`, and Herdr are external runtimes. pi-agent-wave bundles none of them.

## 1. Install ACPX and configure VM images

To avoid rebuilding the Python/Node core per worker, optionally [compose offline toolchain profiles](extensions/pi-agent-wave/README.md#common-core-and-optional-toolchain-profiles) after you [prepare a generation](extensions/pi-agent-wave/README.md#experimental-offline-image-preparation) and set `PI_WAVE_VM_GENERATION` to its trusted digest before initializing new runs. Alternatively, [automatically select approved images](extensions/pi-agent-wave/README.md#automatic-selection-from-approved-generations) with `PI_WAVE_VM_GENERATIONS` and committed file markers. Existing runs keep their original selection. Prepared allocations automatically reclaim marked, unlocked private clones on the next allocation. The source checkout includes profile builders for TypeScript, Go, uv, Node utilities, Java/Kotlin, C/C++, Rust and general CLI tools. Compose large stacks separately. The package does not bundle these SDKs.

```bash
npm install -g acpx@0.13.2
acpx --version

# Preview, then explicitly provision all five pinned base VM files into ~/.cache/pi-agent-wave
# (or the absolute PI_WAVE_VM_IMAGES directory). Never fetched automatically during dispatch or tests.
python3 -I -B extensions/pi-agent-wave/scripts/bootstrap_vm_images.py
python3 -I -B extensions/pi-agent-wave/scripts/bootstrap_vm_images.py --apply
```

All five SHA-256-pinned artifacts (kernel `Image`, rootfs tarball, Linux ARM64 `node`, its source tarball and `pip.whl`) land in the image directory with verified hashes; already-valid files are skipped. To run the offline VM gate on a fresh machine, `scripts/test-vm.sh --prepare-images` runs this bootstrap and then the gate, or `scripts/test-vm.sh` alone reuses the default image directory when `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` are unset. See [Restricted VM dispatch](extensions/pi-agent-wave/README.md#restricted-vm-dispatch) for exact URLs, hashes and flags.

Ordinary repository workers can run up to three interactive checks in fresh VMs using Python, BusyBox and an optional pinned Linux ARM64 `node` binary. Named inputs up to 256 KiB combined are copied into Linux read-only. Check output can disclose their contents to the selected provider. Independent evidence-only reviews cannot use checks or inputs. For trusted workloads only, `PI_WAVE_VM_NETWORK=nat` enables outbound network access including reachable host and LAN services. Guest code can disclose the whole snapshot and inputs. See `extensions/pi-agent-wave/README.md` for DNS, optional pip/npm image files and interactive services.

AgentFS is not required for new runs. See the [VM configuration and disclosure limits](extensions/pi-agent-wave/README.md#restricted-vm-dispatch) before dispatch.

Codex VM workers use the Codex CLI file store, not Pi’s login. Dispatch automatically renews expiring OAuth tokens under a lock. If renewal fails, run `codex login` in the same `CODEX_HOME`. See [credentials and configuration](extensions/pi-agent-wave/README.md#credentials-and-configuration).

Claude VM workers use Pi’s `claude-code` OAuth subscription. If needed, sign in with `/login claude-code` in Pi. Dispatch renews expired credentials through Pi on the host. No separate setup file or API-key fallback is used.

## 2. Install pi-agent-wave

The npm package has not been published yet. Install from a retained local source checkout:

```bash
pi install ./pi-agent-wave-new-design/extensions/pi-agent-wave
```

After npm publication, the install command will be:

```bash
pi install npm:@dpugliese/pi-agent-wave
```

Do not use the npm command before publication.

Preview the configuration, apply it, and run the read-only doctor:

```bash
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/init.mjs apply
node ./pi-agent-wave-new-design/extensions/pi-agent-wave/scripts/doctor.mjs
```

After npm publication, the package binaries will be `pi-agent-wave-init`, `pi-agent-wave-init apply`, and `pi-agent-wave-doctor`.

Pi's home defaults to `~/.pi/agent`. Set `PI_CODING_AGENT_DIR` or pass `--agent-dir` to use another one. Pi loads the extension from the checkout path at startup, so restart Pi after installing or changing it.

No enablement step exists: a worker runs on the adapter its frozen model selects. Put a Pi-adapter model behind every Codex or Claude entry in `~/.pi/agent/model-routing.jsonc` so an exhausted quota falls over to another provider.

Pi and Codex are proven on every graph (Codex: `agent-output/runtime-measure-codex-20260912/`, `runtime-measure-codex-build-20260912/`, `runtime-measure-codex-operations-20260912/`); Claude has passed its probe (`agent-output/runtime-result-probe-run4-20260912/claude.json`) but not a graph run. Runs and their retained evidence live under `~/.local/share/delegate-graph/`; see [environment and storage](extensions/pi-agent-wave/README.md#environment-and-storage).

## 3. Add Pi to JetBrains Air

In Air, open the agent selector and choose **Add ACP Agent**. Air opens its global `acp.json`. Find the absolute npx path first:

```bash
command -v npx
```

Register Pi with that exact path:

```json
{
  "agent_servers": {
    "Pi": {
      "command": "/absolute/path/to/npx",
      "args": ["-y", "pi-acp@0.0.31"],
      "env": {
        "PI_CODING_AGENT_DIR": "/absolute/path/to/.pi/agent"
      }
    }
  }
}
```

Save `acp.json`, start a new Air task, and select **Pi**. Air launches and owns the Pi ACP process. pi-agent-wave never attaches Air to an externally owned ACPX worker session.

## 4. Run from Air

Ask Pi to use `delegate_graph`:

```text
Use delegate_graph to implement tenant-scoped API keys. Keep me updated and ask before resolving blocked recovery choices.
```

Air receives structured tool progress and final results. Because not every ACP client exposes Pi slash commands, Air workflows use the equivalent `delegate_graph` operations: `op=init` to initialize, `op=status` and `op=watch` to inspect, `op=cancel` with a run ID to cancel the entire run (including pending siblings or a blocked review loop), `op=retry` and `op=resolve` to recover, and `op=next` to continue a parked run. `op=status` shows each task as a digest, size and one-line preview so repeated polling stays small; pass an `operationId` to get that operation's full task. The structured question tool renders as native pickers in Air, with explicit Back, Cancel, and Submit steps.

For structured source-command workflows, see [operational search delegation](extensions/pi-agent-wave/README.md#operational-search-delegation).

In a Pi terminal the commands are:

```text
/delegate Implement tenant-scoped API keys
/graph status <runId>
/graph watch <runId> --follow
/graph log <runId>
```

**Paused runs still collect results.** If one task blocks the run, the owning Pi session saves siblings that finish later, including failures. If Pi closes, reopen the same session to reconcile. The result remains visible even if the automatic supervisor summary fails. This summary can cost a model turn, but has no tool access and cannot approve, apply or retry anything. After authorized resume, look for the original candidate ID and decision instructions. See [automatic collection](extensions/pi-agent-wave/README.md#automatic-collection).

In a Herdr TUI, each headless VM attempt opens a separate unfocused viewer showing role, model, task, elapsed time and activity. Look for the same viewer in the Agents sidebar under `wave-<role>-<id>`. Closing the tab does not cancel the worker. Successful capture or cancellation closes the viewer. Failures close after two minutes by default, or sooner with Enter or `q`. Non-running viewers awaiting capture or showing unknown status time out after ten minutes by default. Resuming the same Pi session reuses existing tabs in that workspace. Use `/graph agents` for the inline view. Without a viewer, a numbered agent list opens above the editor and later workers append to it with stable numbers, including retries and workers from other runs started in the same session. Press Enter to open the running worker's details in the terminal; when several are running, Enter focuses the list and the up and down arrows choose, Enter opens. Typing a worker's number and Enter also works. The details show run, node and role, model, task, process state and acceptance, the rendered tail of its live output, and its retained answer after settlement. Saved results awaiting a decision and failures stay visible alongside the run blocker and summary state. Historical workers fold into one line that lists their numbers; `s` shows or hides them, and a folded number still opens its details. `r` refreshes, `q` returns to the list and then closes it, and `/graph agents` reopens it. Escape asks to cancel every running worker of the run in view, naming them; Enter confirms, `q` or a second Escape aborts. The list reads keys only while the editor is empty, so typing a command is never interrupted. Details never depend on a Herdr tab still existing, and apart from that confirmed cancellation nothing in the list dispatches, settles or decides work.

`/graph watch` distinguishes running workers from finished workers awaiting capture, saved decisions, failures and unknown liveness. The execution clock stops at the result marker. The age of a provider stream event is separate from the last broker milestone; silence proves neither failure nor success. Failure details distinguish proven causes from earlier proposal rejections or an unknown cause. Use `/graph watch` for a snapshot; with `--follow` (also `/graph status <runId> --follow`) it stays on screen as the run-scoped follow view, where a number plus Enter opens that worker's details exactly as in the agent list and Escape offers the same confirmed cancellation of the run's workers. Bringing a worker's Herdr tab forward is `/graph focus`. Air receives the same summary as `watch` progress events.

## Optional: Herdr presentation

Install Herdr only if you want visible worker tabs and focus:

```bash
brew install herdr
cd /path/to/project
herdr
```

Start Pi inside the Herdr workspace (Ghostty or any terminal Herdr manages). The `auto` transport selects Herdr only when the executable and complete workspace and tab identity are present; otherwise it selects headless. An explicit `herdr` transport fails closed outside a valid workspace, and an explicit `headless` transport never creates worker tabs.

Each worker owns one tab named after the story and role. The tab shows the worker's stream rendered as content, never the JSON-RPC envelope: assistant text as it streams, thoughts dimmed when the role's tier enables thinking, one line per tool call, and short rules at turn boundaries. `/graph focus` brings a tab forward; numbers in the agent list and the follow view open details instead.

## Worker execution and cleanup

A native VM tool call may include one accompanying text block. Wave ignores that text for execution and validates the call as usual. Parallel calls are still rejected.

Worker execution is **ACPX-only** through one transport-neutral lifecycle:

- Every new attempt gets a unique ACPX session and VM journal, keyed by run, operation, model attempt, and transient attempt. A retry or fallback mints a new identity; it never reuses a closed session.
- The credential store of the agent that will actually execute the model is preflighted, then materialized as a mode-600 file holding only the selected provider. The live Pi `auth.json` is never linked into an attempt.
- Writable roles stage only audited graph-owned paths as content; `integrate` places them through a journal with preimages and rollback. Read-only roles discard the whole overlay. A worker that uses an absolute host path bypasses the overlay on this host; workers are told to stay in their working directory, and this is a known open limitation.
- Headless and Herdr adapters share planning, launch, audit, cancellation, settlement, and cleanup. Cleanup is audited resource by resource, and any remaining resource is a failure.
- A retry-exhausted run parks with an in-session notification only. No modal dialog or sound is raised.

Release verification includes a **paid VM matrix**. Set `PI_WAVE_MATRIX_PI=alibaba/deepseek-v4.1-flash-1214`, `PI_WAVE_MATRIX_QWEN=alibaba/qwen4-max` and exact `PI_WAVE_MATRIX_CODEX` and `PI_WAVE_MATRIX_CLAUDE` IDs. The production audit requires all four authorized routes. Append `--release` to the following matrix actions for the four-route plan instead of the three-adapter smoke check. From `extensions/pi-agent-wave`, run `npm run test:acpx -- --dry-run` for the plan or `npm run test:acpx -- --preflight` for local checks. Only with explicit authorization, run `node --experimental-strip-types extensions/pi-agent-wave/scripts/production-audit.ts --execute` from the repository root. It runs the matrix and binds its reports to the production sources. An evidence-only reviewer can inspect the resulting bundle with `--no-terminal` without repeating the live calls.

## Uninstall

```bash
pi remove ./pi-agent-wave-new-design/extensions/pi-agent-wave
```

After npm publication:

```bash
pi remove npm:@dpugliese/pi-agent-wave
```

Removing pi-agent-wave does not remove optional Herdr, routing configuration, migration backups, or stored Delegate Graph runs under `~/.local/share/delegate-graph/`.

## Security

Pi extensions run with your user account's full system access. Review the source before installation, especially the worker-launch and migration scripts. pi-agent-wave packages no external runtimes, credentials, user settings, databases, or generated evidence.

Workers are confined by AgentFS, which limits writes to the overlay but not reads, and not writes to `/tmp`; the package README lists the gaps. Codex workers run without Codex's own sandbox, because macOS refuses a sandbox inside AgentFS, so they have the same confinement as Pi and Claude workers, network access included. A host service runs outside the sandbox, and its loopback port has no authentication: any local process can reach it while the attempt runs.

## Compatibility

| Component | Tested version |
| --- | --- |
| Pi | `1.8.0` (Node `>=22.19.0`) |
| ACPX | `0.13.2` |
| AgentFS | `0.6.4` |
| pi-acp | `0.0.31` |
| JetBrains Air | `262.834.44` rehearsed 2026-09-20 on Pi `0.85.1`; `262.579.44` rehearsed 2026-09-01 on Pi `0.84.1`; not rehearsed on Pi `1.8.0` |

JetBrains Air support is proven by installed-application rehearsals on 2026-09-01 and 2026-09-20 (their record was carried by the PRD set that `specification.md` replaced, whose history is in git): Air starts and owns Pi as its ACP agent through `pi-acp` `0.0.31`, with no Herdr process, workspace, tab, pane or environment variable required and no Herdr resource created. The 2026-09-20 rehearsal ran on Air `262.834.44` with Pi `0.85.1` and covered a research run to terminal, a mid-flight cancellation, a recovery through retry exhaustion and an operator abort, a build run to `review PASS` → `test GREEN` → `audit PASS` with both implement operations integrated, and a **second Air task** reading the first task's run; its evidence is `agent-output/air-headless-orchestration/air-e2e.json` with the graph it was read from under `air-e2e-artifacts/v3-20260920/retained/`. ACP clients that expose no Pi slash commands drive the identical flows through the `delegate_graph` tool.

## For contributors

Package source is under [`extensions/pi-agent-wave/`](extensions/pi-agent-wave/). The development contract is [`AGENTS.md`](AGENTS.md). The plan of record is [`specification.md`](specification.md) with [`product.md`](product.md) as the product description.

The offline VM gate (`extensions/pi-agent-wave/scripts/test-vm.sh`) runs its Python real-VM suites in parallel child processes by default (`WAVE_TEST_VM_JOBS`, default `4`, set to `1` for deterministic serial order) and reuses a content-verified rootfs template cache under the boot cache root to skip repeated archive unpacking.

pi-agent-wave is available under the [MIT License](extensions/pi-agent-wave/LICENSE).

## Claude provider and header updates

The package includes a locally maintained adaptation of `@cgaravitoq/pi-claude-code-auth` 2.2.2. It lets a Pi supervisor select `claude-code` models using the existing Claude Code OAuth session. Graph workers still use Claude Code through ACPX.

When replacing the separate auth package, remove `npm:@cgaravitoq/pi-claude-code-auth` from Pi’s package list and restart Pi after installing this build’s dependencies. Keep just one provider registration. Existing `claude-code` login credentials remain usable; `/login claude-code` is available when needed.

Claude VM dispatch snapshots the saved CLI version for each new attempt’s host broker. Wave checks the installed version automatically at session startup and before Claude dispatch. For a nonstandard installation or manual repair, run `/claude-headers update` in Pi. It reads `claude --version` and saves version-dependent request metadata to `$PI_CODING_AGENT_DIR/claude-code-headers.json` (default `~/.pi/agent/claude-code-headers.json`). `/claude-headers status` shows the effective version. The next request uses the update without restarting. The command does not install CLI releases or discover new protocol/beta flags. See the [provider reference](extensions/pi-agent-wave/README.md#claude-provider-and-header-updates) for configuration and migration details.


## Run history diagnostics and replay

- Usage: `wave-diagnostics.ts` (`node --experimental-strip-types extensions/pi-agent-wave/scripts/wave-diagnostics.ts <command>`) exposes `logs` (with `--operation`, `--attempt`, `--kind`, `--severity`/`--errors`, `--stage`, `--after`, `--limit`, `--json`), `inspect`/`summary` (`--attempt`), `event <runId> --id <eventId> [--attempt <id>]`, `diff <runId> --attempt <id> --from <logicalId> --submission <id>`, `report`, `replay` (offline by default; `--execute-in-fresh-vm --attempt <id> --submission <id>` prints preview and requires typing `yes`), `replay-result`, `stats`, `sweep`, `grant`, `revoke` and `delete` (`--preview` default, `--confirm` to execute). Agent-facing `delegate_graph` `op=diagnostics` is read-only and restricted to `summary`, `events`, `event`, `report`, `diff`, `replay-result` and `stats` — `grant`, `revoke`, `delete`, `sweep`, `replay` and `replay-*` are refused for agents.
- Retention and bounds: frozen per-run policy (`graphs.definition_json.diagnostics`, `maxAttemptTraceBytes` included) sets retention days (defaults 7/7 from `meta.endedAt` attempt termination; range 1..365; active attempts never age-expire), store cap (default 256 MiB; range 1..1024 MiB), per-attempt summary cap (default 4 MiB; range 32768..67108864 bytes) and per-attempt trace cap (default 16 MiB, same range), with a 512 KiB per-source-version ceiling. Private traces default off (`privateTraces: false`) and are always off on independent review runs; exceeding a cap refuses retention of the new source version rather than silently truncating or deleting active work. Caps and retention are enforced by `sweep` (invoked via operator CLI or maintenance hooks), never by deleting active attempts.
- Recovery and availability: incremental fsync'd NDJSON journals (`<graphHome>/diagnostics/runs/<runHash>/attempts/<attemptHash>/events.jsonl`) survive worker or broker SIGKILL up to the last completed write; truncated or size-capped streams set `complete: false` and `loss.gap`. Reads report explicit availability statuses (`ok`, `never-recorded`, `unavailable`, `deleted`, `expired`, `evicted`); pre-existing historical runs without journals report `never-recorded` and are never backfilled from graph rows. Diagnostic write failures (including ENOSPC) never fail a worker, alter verdicts, grant retries or touch graph database state.
- Visibility limits: agent projections expose only bounded, redacted summaries/events/reports (never raw transcripts, private trace source files, credentials or absolute private host paths). Same-workspace runs in the local graph store are readable by their supervising session (`callerCwd` realpath match); any cross-project or foreign-workspace access requires an active operator grant bound to exact `runId` (and optional `workspaceRoot`), `scope` (`summary` or `events`), `expiresAt` and not revoked, checked on every read including pages and single events. Unrelated run IDs, expired, revoked, wrong-scope or wrong-workspace grants are uniformly denied.
- Operator consent: `grant`, `revoke`, `delete --confirm` and offline/fresh-VM replay are operator CLI actions (`operatorCli: true` required server-side in the bridge; non-operator calls are denied). Fresh-VM execution replay is separate from trace consent, two-phase (`prepare` preview token binds attempt, submission, `programSha256`, pinned image, snapshot, inputs, limits, `network: false` and `proposedWrites: []`), single-use, and executes only after a human types `yes` interactively; it runs in a new offline VM (`network=False`), performs no writes to the original run and never creates a candidate or gate verdict.
