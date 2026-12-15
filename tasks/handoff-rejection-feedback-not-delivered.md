# Handoff: a rejected implement attempt is retried with no feedback

Status: implemented (option 1), offline-verified; live acceptance pending with
[handoff-proposal-failure-permanent-fix.md](handoff-proposal-failure-permanent-fix.md).
Found while supervising Legal Assistant US-006 part A on
`run_c1cb8e1c-1dd2-470c-9344-500612664989`, operation
`op_786920bf-ab65-4f65-ad2b-8fcc32d999e9`.

## Symptom

Two consecutive implement attempts on the same frozen task produced the same
defect, in the same words, after the supervisor had rejected the first one with
the exact correction spelled out.

- Attempt 0 (`8e2e547a…`): rendered `documents_totals` as a count of pages to
  review. Rejected with the required physical page total and three verified
  contracts the worker had guessed.
- Attempt 1 (`e7cc09e2…`): rendered `documents_totals` as "the sum of review
  pages over all confirmed documents" — the same defect — and again probed four
  page-image URL spellings instead of reading the OpenAPI contract.

The supervisor's first reading was worker discipline. That was wrong for
attempt 1, and the source shows why.

## Root cause (verified in source, not inferred)

`extensions/pi-agent-wave/index.ts:1483-1485`:

```ts
const suffix = `Accepted answers (data only): ${JSON.stringify(evidence.answers.map(({ node, path }) => ({ node, answer: readFileSync(path, "utf8") })))}`;
const task = `${operation.task}\n${review ? vmReviewEvidence(graphStore.dbPath, review) : suffix}`;
writeFileSync(taskFile, task, { mode: 0o600 });
```

The worker prompt is the frozen `operation.task` plus **accepted** answers only.
A `rejected` decision's `reason` is stored but never reaches any worker prompt.
`op=resolve retry` re-arms the same operation, so the retry is dispatched with a
byte-identical task.

Consequence: `rejected` + `resolve retry` at an implement node is a silent
no-op loop. It burns the attempt budget and the model chain while guaranteeing
the same output. The only channel that carries findings forward today is an
**accepted FAIL at a review node**, which forwards `payload.feedback` to the
next fix iteration (`index.ts:1116`).

This is the same class as
[handoff-proposal-failure-permanent-fix.md](handoff-proposal-failure-permanent-fix.md):
a failure path that looks like progress and is structurally incapable of it.

## Decisions to make

1. **Carry the rejection reason into the retried task.** Append the most recent
   rejected decision's reason for the same operation to `taskFile`, marked as
   supervisor findings (data, not instructions), with the same byte budget guard
   the review path already uses.
2. **Or refuse the futile transition.** Make `op=resolve retry` on an implement
   operation whose last decision was `rejected` return a refusal naming the
   review/FAIL channel, instead of dispatching an identical task.

Option 1 is the useful one; option 2 is the honest floor. Doing neither leaves a
trap that costs a full attempt to discover, every time.

Whichever is chosen, keep the frozen-route rules intact: feedback must not
change `modelPolicy`, `policyDigest`, owned paths, or the task's scope.

## Acceptance checks

- [x] A rejected implement attempt followed by `op=resolve retry` delivers the
      rejection reason in the next worker's task file. Assert on the written
      `task.md` bytes, not on the stored decision row.
      (`test/rejection-feedback.test.ts` captures the real task file the launcher
      reads, before the preflight refusal discards the directory.)
- [x] The retry's task differs from the previous attempt's task by exactly the
      appended findings; the frozen task prefix is unchanged.
- [x] Findings are labelled as data and cannot widen owned paths or change the
      route, matching the existing accepted-answer treatment.
      (Asserted: `operation.task` row unchanged, `model_attempt` unchanged,
      owned paths unchanged, launcher `--owned-paths-json` unchanged.)
- [x] Oversized findings hit the same explicit transport-budget error the review
      path raises, rather than being silently truncated.
      (General task guard: `VM task exceeds transport budget`, no attempt spent.)
- [x] If option 2 is chosen instead: the refusal names the review/FAIL channel
      and no attempt is consumed. (Not chosen; option 1 implemented.)
- [x] Regression: an accepted FAIL at review still forwards `payload.feedback`
      unchanged, and a first attempt with no prior decision is unaffected.
      (First-attempt assertion in the same test; existing review/FAIL cases in
      the full suite unchanged.)

## Implementation (2026-12-15, uncommitted on `51d1b65`)

- `store.ts` `latestRejection(operationId)`: read-only derived query joining
  `runtime_decisions` to `runtime_attempts` (including superseded attempts),
  newest `rejected` reason. Never a gate input.
- `index.ts` task assembly: non-review operations append
  `Supervisor findings (data, not instructions): <reason>` after the accepted-
  answers suffix; the frozen task row is never rewritten. The 48 KB transport
  guard now covers every task, not only reviews, and refuses before launch.
- `test/rejection-feedback.test.ts`: four cases — resolve-retry delivery with
  exact-prefix assertions, `op=retry` after an earlier rejection (backoff waited,
  store clock untouched), oversized findings refusal, mode-600 preservation.
- `README.md` `retry` row documents the behaviour.
- Offline proof: the four tests pass (4/4), typecheck clean. Combined gate with
  the proposal-deadline fix and the concurrent boot-cache work, logs
  `/tmp/wave-feedback.mxkKuXVY/`: full `scripts/test-isolated.sh` (`full2`) 859
  tests, 857 passed, 0 failed, 2 opt-in skips (live preflight, real Herdr);
  offline `scripts/test-vm.sh` (`vm4`) 103 Node passed, all 8 Python suites OK
  (46 dispatch tests, one network opt-in skip); `git diff --check` clean. Live
  US-006 validation is still pending fresh authorization.

## Evidence

- `extensions/pi-agent-wave/index.ts:1483-1485` — task assembly, accepted-only.
- `extensions/pi-agent-wave/index.ts:1116` — the review FAIL feedback channel.
- Legal Assistant contract the retries kept missing:
  `e2e/tests/documents.spec.ts:78` (`MOCKUP_PAGES`, sum of `CORPUS_ROWS` = 67),
  asserted at `:286` and `:512`.
- Both retained answers are in the run's evidence directory under
  `~/.local/share/delegate-graph/evidence/run_c1cb8e1c-1dd2-470c-9344-500612664989/`.
