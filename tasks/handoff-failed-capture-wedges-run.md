# Handoff: a failed worker capture leaves the run active but unrecoverable

Date: 2026-12-15 (clock-verified 15:45 EET). Author: Legal Assistant supervisor session.
Status: reproduced on a scratch build. No Wave product code was changed by this investigation.

## Symptom

A worker exits 0 and produces an answer, but settlement throws. From that moment the run has
**no recovery path**: it is still `active`, so `op=resolve` is refused, and every operation that
could replace or inspect the attempt either repeats the same failure or crashes. Only
`op=cancel` works, which discards the run.

The triggering settlement failure here is the second-write bug (see
`tasks/handoff-second-write-pass.md`, probe 2), but the wedge is independent of its cause: any
failed capture on an active run should still be retryable and inspectable.

## Reproduction

- Run `run_53b2ecf7-c234-41e0-be92-a2f9c6a92442`, graph `build`, policy `auto`,
  digest `524e808cb6b6d183dd2e23e796c2382a5cf62541fc513ec514ca628062181558`.
- Workspace `/Users/davidepugliese/wave-probe2-1797340789` (no git repo, create-only VM path; transient scratch, reclaimed 2026-12-15).
- Failing attempt `op_2efef47d-0b5a-4a3d-95db-17509eab23db`, node `implement`, `fixIteration 1`,
  model `alibaba/deepseek-v4.1-flash`, pi transport. Worker exit code 0, 814-byte answer.
- The run was left **uncancelled** so the state can be inspected live.

Diagnostics file:
`~/.local/share/delegate-graph/evidence/run_53b2ecf7-c234-41e0-be92-a2f9c6a92442/failure-op_2efef47d-0b5a-4a3d-95db-17509eab23db.json`
— `workerResult.output.capture.captureStatus = "complete"`, `outcome.exitCode = 0`,
settlement error `runtime settlement failed: VM destination exists`.

## Observed operation results after the failure

| op | result |
| --- | --- |
| `collect` (twice) | `runtime settlement failed: VM destination exists` — deterministic, same error |
| `retry` | `Cannot read properties of undefined (reading 'test')` |
| `status` (compact and full) | `Cannot read properties of undefined (reading 'test')` |
| `next` | `actions: []`, `blockers: ["op_2efef47d…: failed"]`, attempt `processState: "failed"` |
| `resolve retry` | `run is not awaiting a recovery decision` |

Two distinct defects:

1. **`op=status` must never crash.** A read-only inspection op throwing on a run with a failed
   attempt removes the supervisor's only way to see what happened. Whatever else is broken,
   status has to render the failed attempt.
2. **A failed capture on an active run has no legal transition.** `op=retry` is the documented
   replacement path for a failed attempt on runtime-v1, and `op=resolve` is refused because the
   run is not parked. Either retry must work here, or the run must park into a state where
   `op=resolve retry` is accepted.

## Crash site: not reproducible on the current tree (investigated 2026-12-15)

The `Cannot read properties of undefined (reading 'test')` crash does **not** reproduce on the
current code (`6d9b450` plus the uncommitted `vmAppliedBase` fix, which does not touch the
classify/status/retry path). Driven directly against this exact run id with the extension's own
jiti loader (`moduleCache:false`, both with and without `tryNative:false`):

- `renderStatus(store, runId)` returns the run and the failed attempt without throwing
  (`process=failed`, `next=op=cancel`).
- `retryRuntimeAttempt({ runId, operationId })` reads the recorded outcome, classifies the
  settlement message `{kind:"permanent", reason:"unclassified"}`, and parks the run to
  `awaiting_user` (`exhausted:true`, `retry:null`).
- `retryRuntimeAttempt({ …, approved:true })` (the `op=resolve retry` path) is then accepted:
  run `active`, operation `pending`, `transient_attempts:1`.

So both acceptance behaviors below already hold on the current tree. The leading explanation for
the live crash — **unverified, not proven** — is a stale module in the long-lived supervisor
session: pi's `reload()` (on `/reload` or session resume) clears the extension cache and re-imports
whatever is on disk, so a resume that caught a mid-edit tree could load a `retry.ts` whose imported
regex constants did not yet match `model-failover-native.mjs`. Both committed versions
(`51d1b65`, `6d9b450`) have matching imports/exports, and a fresh import classifies correctly, which
is consistent with a transient mid-edit load rather than a defect in committed code. No product
code change was warranted for the crash itself; the durable guard is the regression test below.

## Acceptance for a fix — verified

- [x] With a failed capture on an active run: `op=status` returns the run and the failed attempt
  without throwing. (Verified against `run_53b2ecf7…` on the current tree.)
- [x] Either `op=retry` replaces the attempt under the frozen model policy, or the run parks and
  `op=resolve retry` is accepted. (Verified: the permanent settlement failure parks to
  `awaiting_user`, then approved retry resumes — one documented path.)
- [x] A regression test drives a settlement failure and then asserts both of the above:
  `extensions/pi-agent-wave/test/runtime-results.test.ts` — "a failed capture on an active run
  stays inspectable and keeps one legal recovery path". File gate: 34 tests, 34 pass, 0 fail.
