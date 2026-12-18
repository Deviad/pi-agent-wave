# Software Factory — generalist agents, disposable conversations, durable knowledge

**Status: Idea for future exploration.** Not a PRD, an approved design, a work order or a change to Wave's current policies. The examples below describe possibilities, not existing features or permissions.

## What we want

Describe a business outcome, set constraints and a budget, then walk away. Come back to working software, a release candidate, evidence of what was tested, known limitations, actual costs and a short list of decisions only the product owner can make. Closing the terminal should not stop production.

The aim is to minimize **human minutes per accepted feature** without trading away quality, safety or cost control. More agents, more activity and more generated code are not goals.

## Why not reproduce a software company?

We tried separating business analysis, solution architecture, development and review. Too much time went into explaining the same problem across layers, waiting for handoffs and sending work back for clarification. Collapsing those layers was deliberate. Adding a permanent AI manager above them would bring much of that overhead back.

Keep the useful responsibilities, not the job titles. One agent can understand a requirement, design a solution, write a failing test, implement it, verify it and repair it. Bring in another perspective where independence matters, not every time the activity changes.

## The working idea

```text
                 Product owner
            intent · limits · priorities
                       │
              Factory controller
        durable queue · policy · recovery
                       │
           ┌───────────┼───────────┐
        Agent A     Agent B     Agent C
           └───────────┼───────────┘
                       │
       Shared assignments, skills and evidence
                       │
          Wave execution and isolation
                       │
          Verified release candidate
```

Start by imagining **three general-purpose agents**, not three permanent roles. Three is a hypothesis, not a hardcoded limit. An agent is a logical slot that can acquire the skills needed for its current work. It need not be a permanently running model process or VM.

### How the same pool could work

| Situation | Agent A | Agent B | Agent C |
| --- | --- | --- | --- |
| Small bug | Reproduce and fix | Verify independently | Unrelated work |
| New feature | Design and implement | Derive acceptance tests independently | Other eligible story |
| Large change | Backend | Frontend | Integration and contract checks |
| Difficult defect | Investigate one hypothesis | Investigate an alternative | Build a reproducer |
| Architecture uncertainty | Propose an approach | Challenge assumptions | Compare a simpler alternative |
| Independent stories | Own X | Own Y | Own Z |

For independent stories, B might review X, C review Y and A review Z. Reserve capacity for reviews so finished work does not sit behind new implementation. An agent that contributed to a change cannot become its independent reviewer just by refreshing its conversation. Track contributions and the revision reviewed. If everyone contributed, seek an eligible independent reviewer or park the gate.

**Default path:** one owner takes a story through implementation and self-checks. A fresh independent reviewer checks the candidate. Confirmed defects go back to the owner with evidence. A third agent is available for other work or a disputed claim. For example, instead of debating a possible race condition, ask the third agent to construct and run a reproducer.

## Refresh conversations, not identities

Separate the lifetime of the **worker slot** (persistent), **assignment** (until accepted or abandoned) and **conversation** (disposable). Keep a productive conversation alive for related work and minor repairs. Refresh when accumulated context becomes a liability.

| Signal | Possible response |
| --- | --- |
| Unrelated assignment or switch to independent review | Start fresh; check reviewer eligibility separately |
| Context pressure or excessive tool output | Checkpoint and reload only relevant evidence |
| Repeated failed approaches or contradictory assumptions | Rebuild from facts and reconsider the approach |
| Model replacement, crash or restart | Reconcile durable state before resuming |
| Productive implementation or small feedback loop | Keep the current context |

Context utilization alone is a poor trigger. A short conversation can already contain a bad assumption. We could compare refresh strategies against repair time, cost and defects rather than guessing a fixed threshold.

### A work capsule

A fresh session should not need the previous transcript. Reconstruct the assignment from authoritative records and retrieve supporting artifacts on demand. A narrative summary can explain rationale, but cannot prove that a change was applied or a test passed.

```yaml
# Illustrative checkpoint, not a proposed public schema
objective: Bind integration to the candidate the supervisor reviewed
status: repairing
workspace:
  revision: <recorded revision>
  candidate: <retained identity>
  owned_paths: [index.ts, test/candidate-binding.test.ts]
requirements:
  - Refuse mismatched identity before mutation
  - Preserve compatibility for omitted IDs
verified_facts:
  - <test result and evidence reference for this revision>
decisions:
  - Validate at the tool boundary to preserve store contracts
unverified_assumptions:
  - Publication retry follows the same identity checks
failed_approaches:
  - Manifest validation alone did not check caller intent
outstanding:
  - Verify publication retry against the accepted audit
skills: [coding-principles, solution-architecture]
next_action: Reproduce a mismatched publication retry
```

Generate as much of the capsule as possible from Wave's records. On resume, check revision, ownership, candidate, outstanding effects and evidence freshness before acting. Never replay a possibly completed action solely because a summary says it is next.

## Design for smaller models first

The workflow should be usable across model sizes, including small MoE models such as Qwen4 MoE 3AB. This is a design target, not a compatibility claim. Neither a supervisor nor a worker should need prior conversation history or implicit knowledge of Wave to understand its next decision.

Wave should assemble a short, self-contained brief for the current step:

- Explain the objective, why it matters, what is already verified, what remains unknown and which files may change.
- Give ordered instructions, concrete acceptance checks and stop conditions. Explain when to use each relevant skill or tool, its inputs, expected result and what to do on failure. Include a worked example using the actual interface.
- Show the required reply format with an example. Distinguish a failed check from a check that could not run. Provide deeper references on demand rather than loading every manual into the conversation.

For example, instead of “fix the failing test”, name the failing case, expected and observed behavior, permitted files and exact check to rerun. Ask for the observed result. If a dependency is missing, report the missing prerequisite and mark the behavior unverified; do not change the assertion to get a pass.

Keep bookkeeping in the controller: supply identifiers, enforce permissions and validate transitions. Let the model focus on the engineering decision. Start by testing whether a smaller model in a fresh conversation can follow the brief, recover from a failed check and report a blocker accurately without human clarification. Compare with a larger model using the same acceptance criteria.

## Skills on demand

Give agents a compact skill catalog. Identify the capabilities needed for the assignment, load relevant guidance as the activity changes, and verify its required outcomes. An agent implementing authentication might move from requirements analysis to architecture and security, then coding, integration tests and documentation without a handoff.

- **Policy-selected:** isolation, security boundaries, applicable coding standards, architecture constraints and verification obligations.
- **Agent-selected:** domain expertise, troubleshooting, alternative reasoning strategies and specialized tools.
- **Authority stays separate:** loading a skill never grants access, permits a host command or expands ownership. For isolated workers, consider freezing the relevant skill versions and approved resources at dispatch rather than exposing the host environment.

## Coordinate through shared state

Use a shared, structured board for objectives, acceptance criteria, decisions, dependencies, open questions, ownership, candidates, defects, checkpoints and evidence. Agents publish changes once and retrieve what is relevant. Reserve direct conversation for genuine coordination: interface changes, blocked dependencies, incompatible assumptions or disputed ownership.

Prefer references to existing records over a second copy of the truth. Wave already has graph state, candidate identities, integration journals, revision-aware gates and a SQLite story ledger. Explore building on those. The Markdown ledger helpers can remain a compatibility interface for work outside Wave. Distinguish the story evidence record from the derived `/graph ledger` view.

## A controller, not a fourth full-time agent

Keep routine supervision in durable software. Use an available agent temporarily when a decision requires judgment. The controller should be able to resume without the original Pi conversation.

```text
Observe durable state → identify permitted actions → evaluate evidence
  → select eligible work → act through Wave → verify effects → record → repeat
```

| Software enforces | Agents reason about | Product owner decides |
| --- | --- | --- |
| Eligibility, scheduling, ownership, identity, revision freshness | Requirements interpretation and design trade-offs | Material changes to business intent |
| Budgets, retry limits, permissions and isolation | Root causes, alternatives and disputed findings | New authority, risk tolerance and spending limits |
| Test outcomes, evidence presence and release gates | Whether evidence actually demonstrates the desired outcome | Irreversible commitments outside standing policy |

Existing automatic dispatch is narrower than this idea. Explore an explicit, opt-in authority model rather than silently extending existing grants. Preserve the difference between graph completion, checkout publication, commit, push, merge and production release. Permission for one does not authorize the others.

### Exception-only intervention

Define standing boundaries once per project: eligible repositories and models, allowed operations, cost and time budgets, worker limits, external services, mandatory verification and delivery permissions. Prefer reversible choices within those boundaries. If an issue requires the owner, park only dependent work, continue unrelated assignments and batch nonurgent questions with evidence, options and a recommendation.

A durable backlog could connect objectives, features, stories, implementation slices, defects and releases. Select work by priority, dependency readiness, risk, available capacity, workspace conflicts and expected verification cost. Avoid starving verification or blocking the whole queue on one story.

## Verification without endless review loops

Turn each requirement into a verification obligation where possible: an executable test, invariant, benchmark, static check, security check, independent judgment or explicitly human decision. For example, a mismatched candidate should produce the expected refusal **and** leave workspace bytes, Git tip and integration records unchanged. Independent tests can be designed before implementation to reduce shared misunderstandings.

- Block on unmet requirements, confirmed correctness or security defects and missing mandatory evidence.
- Put optional improvements and unrelated technical debt in the backlog. Do not silently widen scope.
- Ask for a reproducer or evidence when a finding is speculative. Record what remains unknown.
- Bound repair rounds. If the same approach keeps failing, refresh, decompose or replan rather than repeat it. Respect existing circuit breakers and frozen ownership.
- Bind every verdict to the candidate and revision actually examined. A fresh conversation does not make stale evidence fresh.

### Capture facts automatically

Record revisions, candidates, model identity, executed checks, exit codes, test counts, coverage, artifact digests, changes, review findings, remediation history, resource consumption and acceptance decisions at the infrastructure boundary. Agents explain the evidence; they do not certify their own work.

Our ledger reconstruction exposed a useful example: one review said **code FAIL** and **ledger PASS**. A keyword scanner treated the quoted PASS as a contradiction in a partial outcome. Store the subject of each verdict, its evidence and subsequent resolution separately. Preserve history, distinguish mechanical checks from semantic review and recompute aggregates from their components.

## Recovery is more than retry

| Failure | Possible autonomous response |
| --- | --- |
| Transient provider failure | Apply bounded backoff and eligible fallback on the frozen route |
| Missing prerequisite | Select an approved environment or identify what must be prepared before launch |
| Context exhaustion or oversized task | Checkpoint, narrow or split the assignment |
| Invalid proposal | Use the bounded correction path |
| Compilation or regression failure | Return concrete diagnostics to the owner for repair |
| Suspected flaky test | Isolate and reproduce without silently waiving it |
| Disputed review | Assign an independent reproducer or adjudication task |
| Candidate mismatch | Stop the action and inspect intent and retained evidence; never strip or silently substitute the ID |
| Stale gates or integration conflict | Obtain fresh gates through the supported workflow, or prepare an isolated reconciliation proposal |
| Crash, reboot or duplicate notification | Reconcile durable records and observed effects before deciding whether work remains |
| Denied authority or exhausted budget | Park affected work; never bypass the refusal through a different model |

Learn from recurring incidents: capture a failure fixture, identify the root cause, propose a reusable preventive mechanism and evaluate it against historical cases. Do not allow the factory to expand its permissions or weaken its own acceptance gates. Production feedback could create new backlog items without automatically authorizing a deployment.

## How we might explore this later

A possible first experiment, tentatively **Wave Autopilot**: take one approved story in an isolated repository from intent to a verified release candidate, using a small pool of generalists. Compare it with the role-by-role workflow. Keep external publication out of the experiment.

1. Start with startup health checks, automatic evidence capture and a durable assignment capsule.
2. Try dynamic skill loading, outcome ownership and a fresh independent review using three logical slots.
3. Exercise restart and recovery: crash a worker, interrupt the supervisor, introduce a regression, stale evidence, a misleading report, a disputed review and a denied action. Observe whether the factory recovers or parks safely.
4. If that works, explore a persistent scheduler, executable acceptance plans, standing authorization policies and eventually controlled delivery and production feedback.

Measure human minutes per accepted feature, handoff and waiting time, intervention frequency, first-pass acceptance, repair rounds, cost per accepted story, recovery success and escaped defects. Track unauthorized actions, unsupported completion claims and missing mandatory evidence explicitly. A faster factory that hides failures is not an improvement.

### Questions worth revisiting

- Is three the right pool size, or should capacity vary by workload and review demand?
- What is the smallest reliable capsule that lets a different model resume without rereading the entire history?
- Which signals predict when a fresh conversation will help rather than waste useful context?
- How do we keep independent reviewers free of implementation bias while giving them enough evidence?
- Which decisions can safely become standing policy, and which truly need the product owner?
- Can we remove a handoff or a source of duplicated state before adding another component?

**Guiding principle:** agents own outcomes, skills supply specialization, conversations are disposable, knowledge survives, and humans set direction rather than operate the machinery.
