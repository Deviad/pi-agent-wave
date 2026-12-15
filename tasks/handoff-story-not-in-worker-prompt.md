# Handoff: `story` is required at init but never reaches a worker

Date: 2026-12-15 (clock-verified 15:45 EET). Author: Legal Assistant supervisor session.
Status: observed on a live run; cause read in the current tree. Small usability defect, not a crash.

## Symptom

`op=init` requires `story`. A supervisor naturally writes the specification there and then writes
a short `task` such as "implement exactly as the story specifies". The worker never sees the
story, so it correctly refuses:

```
decision blocker: story is missing
```

Observed on `run_879e592b-fbd0-437a-8752-4aaa232b75e6` (cancelled): the planner returned a blocker instead of slices, and
the run had to be relaunched with the full specification inlined into `task`
(`run_53b2ecf7-c234-41e0-be92-a2f9c6a92442`, which then planned normally).

## Cause

`extensions/pi-agent-wave/index.ts:1493` builds the worker prompt from `operation.task` plus
accepted answers and findings. The run's `story` is stored but is not part of that prompt.

So `story` is a required input with no effect on worker behaviour — a field that looks like the
place to put the specification and silently is not.

## Options

- Include the run `story` in the worker prompt (before `task`), so the required field means
  what its name suggests; or
- make `story` optional and document it as supervisor-side bookkeeping only, with `task` as the
  single self-contained worker instruction; or
- keep the current behaviour and reject/warn at dispatch when `task` references the story
  without containing it.

Any of the three removes the trap. The current combination — required, invisible to workers,
undocumented — is the part that costs a wasted run.

## Resolution (2026-12-15): option 1 — the story reaches the worker

Implemented the first option, respecting the frozen-task-prefix invariant. Every non-review worker's
task file now carries a labelled `Story (run context): <run.story>` line after the frozen `task`
(which still leads the file) and before accepted answers
(`extensions/pi-agent-wave/index.ts`, dispatch task assembly). `task` stays the frozen instruction
and its hashed identity (`operation.task`) is unchanged; a retry's task remains the first task plus
appended findings. Independent evidence-only review keeps its self-contained before/after evidence
prompt and does not receive the story. The assembled task obeys the existing 48,000-byte transport
budget.

Chosen over option 2 (make `story` optional) because `story` is load-bearing as the session name
(`delegate: ${story}`), the Herdr tab label and the story-ledger grouping key; relaxing it would
touch the init contract and those consumers. Option 1 removes the trap with a one-line prompt change
and no contract relaxation.

Recorded in the plan of record (`specification.md`, "Worker story context") and the package README
(`init` row). Regression test: `extensions/pi-agent-wave/test/home-workspace.test.ts` — the home
dispatch harness captures the task file at `start` and asserts the frozen task leads the file and the
run story reaches the worker (red before the fix, green after). The existing rejection-feedback
prefix invariant (`test/rejection-feedback.test.ts`) still passes. File gates: home-workspace 10/10,
rejection-feedback green; `npm run typecheck` clean.
