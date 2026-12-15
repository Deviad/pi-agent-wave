# Handoff: the task path scanner rejects HTTP route paths and Wave's own `/inputs/<name>` convention

Date: 2026-12-15 (clock-verified 21:28 EET). Author: Legal Assistant supervisor session.
Status: reproduced against the current tree with a runnable probe; cause read in source. Usability defect — it refuses a valid `op=init`, it does not corrupt a run.

## Symptom

`op=init` refuses a task that merely *describes an HTTP API*, and refuses the very sentence the
tool's own supervision instructions tell the supervisor to write:

```
[dispatch_precondition] resource preparation required before launching workers:
/inputs/<name>, /inputs/prd, /inputs/agents, /inputs/coding-principles,
/inputs/solution-architecture, /inputs/ubiquitous-language, /inputs/solution-profile,
/matters/{matter_id}/additions/{account_id}, /matters/{matter_id}/owners/{account_id},
/matters/{matter_id}/owners/{account_id}, /matters/{matter_id}/owners/current?confirm,
/sessions/current.
```

Every token above is either an API route or the documented input convention. None is a host file.
No run is created, so the supervisor must rewrite the task and call `op=init` again.

Observed on the Legal Assistant `pilot-authorization` build run. The rewrite succeeded as
`run_de8cee89-eef6-4a9a-99e5-93b91eb71cbc`; the refused init created nothing.

## The self-contradiction

`extensions/pi-agent-wave/index.ts:1289` instructs the supervisor, verbatim:

> "Prepare required host files as named inputs at op=init, and refer to their names in the task.
> Say: inspect with run_check; the file is at /inputs/<name> inside your program, not in read_files."

A supervisor that follows this instruction literally writes `/inputs/<name>` into `task`, and
`taskPathIssues` then rejects the init. The tool fails its own documented usage.

## Reproduction (verified, current tree)

`/tmp/wave-scanner-repro.mts`, run with `node --experimental-strip-types`:

```ts
import { taskPathIssues } from "<repo>/extensions/pi-agent-wave/lib/task-host-paths.ts";
const ws = "/Users/davidepugliese/projects/legal-assistant";
const cases: [string, string][] = [
  [" documented inputs convention", "inspect with run_check; the file is at /inputs/<name> inside your program, not in read_files."],
  [" named input reference", "Read /inputs/prd and /inputs/agents."],
  [" HTTP route, bare", "PUT /matters/{matter_id}/owners/{account_id} appoints an owner."],
  [" HTTP route, existing", "The repository already uses /sessions/current for the caller's own session."],
  [" HTTP route, quoted no leading slash", 'PUT "matters/{matter_id}/owners/{account_id}" appoints an owner.'],
  [" HTTP route, backticked with slash", "PUT `/matters/{matter_id}/owners/{account_id}` appoints an owner."],
  [" URL form of the same route", "PUT https://localhost/matters/{matter_id}/owners/{account_id} appoints an owner."],
];
for (const [name, task] of cases) {
  const issues = taskPathIssues(task, ws);
  console.log(`${issues.length ? "FLAGGED" : "clean  "} |${name} | ${issues.map(i => i.token).join(", ") || "-"}`);
}
```

Actual output:

```
FLAGGED | documented inputs convention | /inputs/<name>
FLAGGED | named input reference | /inputs/prd, /inputs/agents
FLAGGED | HTTP route, bare | /matters/{matter_id}/owners/{account_id}
FLAGGED | HTTP route, existing | /sessions/current
clean   | HTTP route, quoted no leading slash | -
FLAGGED | HTTP route, backticked with slash | /matters/{matter_id}/owners/{account_id}
clean   | URL form of the same route | -
```

Two things worth noting for whoever fixes this:

- **Quoting does not help.** Backticking the route still fails; only *removing the leading slash*
  passes. The obvious workaround is the wrong one.
- **Writing the route as a full URL passes**, because of the scheme exemption — so the same
  semantic content is accepted or refused depending on punctuation alone.

## Cause

`extensions/pi-agent-wave/lib/task-host-paths.ts`:

- `taskPathTokens` (line 13) splits the task into quoted strings, URLs and bare words. It has no
  notion of what a token *means*; `/sessions/current` and `/etc/passwd` are the same shape.
- `taskPathIssues` (line 28) then flags any token that starts with `/` or contains `/`:
  - line 36 exempts anything with a URL scheme (`https://…`), which is why the URL form passes;
  - line 37 exempts `/graph`, `/delegate`, `/failover` — but only in command position;
  - line 38 `if (!token.startsWith("/") && !token.includes("/")) continue;`
  - lines 40–42 resolve the token against the workspace and flag it when
    `relative(workspace, resolved)` escapes the workspace.

An absolute route path resolves to itself on the host, `relative()` returns an absolute path, and
the token is reported as "path resolves outside the worker workspace". Correct arithmetic, wrong
premise: the token was never a filesystem path.

The `SLASH_COMMANDS` allowlist at line 10 shows the design already accepts that some leading-slash
tokens are not paths. It just does not cover API routes or the input namespace.

## Related inconsistency in the same instruction

`index.ts:417-427` delivers inputs by writing read-only copies into a private run directory and
appending their **absolute host paths** to the task suffix:

```
Declared inputs, read-only copies of snapshots taken at run start: <name>: <path>; …
```

So the worker is not actually handed `/inputs/<name>`; it is handed a private absolute path. The
instruction at `index.ts:1289` describes a namespace the current delivery does not use. Fixing the
scanner alone would leave the instruction misleading; fixing the instruction alone would leave
`/inputs/prd`-style references rejected.

## Options

1. **Exempt the input namespace.** Skip tokens matching `^/inputs/` in `taskPathIssues`, and make
   `index.ts:1289` describe the delivery that actually happens (named inputs, paths supplied in the
   task suffix). Smallest change, removes the self-contradiction.
2. **Recognise API routes.** Skip a leading-slash token when it contains a `{placeholder}` segment
   or is immediately preceded by an HTTP method word (`GET`, `PUT`, `POST`, `DELETE`, `PATCH`,
   `HEAD`, `OPTIONS`). Narrow, testable, and covers both the templated routes and the plain
   `/sessions/current` case.
3. **Downgrade non-existent absolute tokens to a warning.** Rejected here, and worth stating why:
   the lint exists to catch *unprepared* resources, which are precisely the files that do not yet
   exist. "Only flag what exists" would silence the cases the check is for.

Options 1 and 2 are independent and both are small; together they remove every failure above.

## Suggested regression cases

Extend `extensions/pi-agent-wave/test/task-host-paths.test.ts` (currently one test,
"addressing lint is useful and bounded") with the seven probe cases above, asserting that the four
route/input forms are clean and that a genuine escape (`/tmp`, `~/a/b`, `../outside/b`) is still
flagged. The existing test already pins the `SLASH_COMMANDS` behaviour, including that `/graph` in
*file* position is not exempt — keep that distinction.

## Workaround used, and its cost

The task was rewritten with slash-free route notation (`PUT "matters/{matter_id}/owners/{account_id}"`)
and inputs referenced by bare name. One wasted `op=init` round trip, no lost work. The rewrite is
lossy in a small way: the task now shows routes without their leading slash, which is not how they
are written in the code.

## Resolution (2026-12-15, clock-verified): options 1 + 2, plus a conservative route-shape carve-out

Fixed in `extensions/pi-agent-wave/lib/task-host-paths.ts`. `taskPathTokens` now also reports whether a
token is immediately prefixed by an HTTP method word (`precededByMethod`) or is a `--flag=` file argument
(`fileArgument`). A new `isApiRoute` guard exempts, in order:

1. the `/inputs/<name>` guest input namespace (option 1);
2. any token containing a `{placeholder}` segment (route template);
3. a leading-slash token immediately prefixed by `GET`/`PUT`/`POST`/`DELETE`/`PATCH`/`HEAD`/`OPTIONS`;
4. a route-shaped prose path: absolute, two or more segments, no file extension in the last segment, no
   `..`, not a `--flag=` file argument, and whose **first segment is not an existing host directory**.

All seven probe cases now return clean (the four previously FLAGGED forms included). The first-segment
condition is load-bearing: it keeps a path under an existing host root (`/private`, `/etc`, `/tmp`,
`/Users`) flagged, so the existing symlink-escape case (`<workspace>/link/c`, normalized by `join` to a
non-existent leaf) is still caught. Existing host paths, single-segment names (`/tmp`, `/`, `/graph` in
file position), home references, relative escapes and `--flag=` file arguments remain flagged.

The instruction at `index.ts:1289` is **unchanged**: `/inputs/<name>` is the real VM guest mount
(`scripts/vm_broker.py:124,154,161`, `scripts/vm_dispatch.py:127`, `lib/vm/guest.py:87`; specification.md
Worker inputs), so it is correct for VM-only workers. The host-side suffix at `index.ts:417-427` supplies
absolute private copies for the host/AgentFS delivery path; the two are transport-specific, not a
contradiction. The "related inconsistency" therefore needed no instruction edit.

Regression: `test/task-host-paths.test.ts` gains "addressing lint exempts API routes and the guest input
namespace" (the seven probe forms clean; `/etc/passwd`, `/tmp`, `~/a/b`, `../outside/b`, `--file=/outside/a`
still flagged). Mutation-proven: removing the `isApiRoute` exemption fails the new test; restoring passes.
The original "addressing lint is useful and bounded" test is unchanged and still passes.

Gate (run made 2026-12-15): full isolated suite 859 tests, 857 pass, 0 fail, 2 skip; `npm run typecheck`
and `git diff --check` clean. specification.md addressing-lint paragraph updated to record the exemptions.

---

# Second finding (same session): settlement raises an unhandled ValueError

Distinct from the scanner issue above. An `implement` attempt failed capture with:

```
reason: VM settlement refused: inventory.missing-owned-edit
```

The retained diagnostics show the refusal is an **uncaught exception**, not a clean
verdict. From
`~/.local/share/delegate-graph/evidence/run_95c8f6a0-c698-437e-91a1-bd0cbcf02216/failure-op_5f4c0aeb-4574-42aa-a5d6-92642fc957c0.json`,
field `untrustedDebugEvidence.settlement`:

```
Traceback (most recent call last):
  File "delegate_core.py", line 2519, in settle_runtime_attempt
  File "vm_dispatch.py", line 284, in collect
  File "replay.py", line 59, in recover
  File "vm_dispatch.py", line 281, in verify
  File "stopped_tree.py", line 74, in derive_delta
ValueError: missing…
```

Other fields from the same file, which together describe what actually happened:

| Field | Value |
| --- | --- |
| `workerResult.output.capture.answerBytes` | `11` |
| `workerResult.output.capture.publicChunks` | `1` |
| `recentEvents[5].params.update.content.text` | `placeholder` |
| `recentEvents[6].result.stopReason` | `end_turn` |
| `workerResult.output.outcome.exitCode` | `0` |
| `workerExit.exited` | `true` |
| `untrustedDebugEvidence.proposalRejections[0].shape` | `toolCall+toolCall` |
| `capture.responseCompleteness` | `unverified` |

So the worker exited **0** having emitted the single word `placeholder`, with a
tool-call proposal rejected, and settlement then raised instead of reporting
"this attempt produced no owned edit".

## Why it matters

> **Partly retracted by the author, 15 Dec 2026.** The last sentence below is
> wrong: `classifyFailure` classifies this refusal as `permanent`, so it parks for
> the operator and does **not** spend the transient budget. See "Supervisor
> verification" at the end of this file, and the pin at
> `extensions/pi-agent-wave/test/retry.test.ts:61-67` (commit `7bdc719`). The
> remaining point — that a bare traceback is a poor supervisor-facing diagnosis —
> stands as a usability observation, not a defect.

`inventory.missing-owned-edit` is a legitimate outcome — a worker that changes
nothing should fail settlement. But the supervisor currently receives a Python
traceback rather than a diagnosis, and the recovery hint (`op=collect`, then
`op=retry`) does not distinguish "worker did nothing" from "capture broke".
Those need different responses: retrying a worker that emitted `placeholder`
just burns another attempt. **← this sentence is incorrect; see the retraction above.**

## Suggested fixes

1. Make `stopped_tree.derive_delta` return a typed refusal for the no-edit case
   instead of raising `ValueError`; surface it as a verdict with the reason.
2. Include the observed edit inventory (empty) and the answer size in the
   failure record, so "no work produced" is distinguishable from "capture lost
   the work" without reading raw ACP events.
3. Consider treating `exitCode 0` + near-empty answer + rejected tool proposal
   as a distinct outcome (`worker produced nothing`) rather than a capture
   failure, so the retry policy can react differently.

## Reproduction context

Run `run_95c8f6a0-c698-437e-91a1-bd0cbcf02216`, operation
`op_5f4c0aeb-4574-42aa-a5d6-92642fc957c0`, node `implement`, slice `accounts-http`,
model `alibaba/deepseek-v4.1-flash`, agent `pi`, result contract `runtime-v1`.
The full retained diagnostics are at the path above.

## Supervisor verification (2026-12-15, clock-verified): already addressed by current code; no defect found

Investigated against the current tree and the actual retained record
(`~/.local/share/delegate-graph/evidence/run_95c8f6a0-…/failure-op_5f4c0aeb-….json`, present, 9423 bytes).
The finding's premise does not hold for the current code:

1. **The supervisor-facing reason is a clean typed diagnosis, not a traceback.** The record's top-level
   `reason` is exactly `"VM settlement refused: inventory.missing-owned-edit"`. `settle_runtime_attempt`
   (`scripts/delegate_core.py:2519-2528`) catches the `ValueError` from `collect`, maps it via
   `vm_diagnostic.settlement_code` (`'missing owned edit' -> 'inventory.missing-owned-edit'`), and re-raises
   `DelegateError(f'VM settlement refused: {code}')`. The traceback the finding quotes lives only in
   `untrustedDebugEvidence.settlement`, which is bounded, redacted, display-only evidence by design
   (`scripts/vm_evidence.py:155 settlement_trace`: basename-only frames, <=20 frames, no locals/host
   paths/argv; the retained string is 311 chars). It is not the diagnosis the supervisor acts on, and per
   AGENTS.md guest diagnostics never drive retries. Suggested fix 1 is therefore already satisfied at the
   settlement boundary; `derive_delta` raising `ValueError` is an internal signal the boundary translates.
2. **The answer size and proposal evidence are already retained.** `workerResult.output.capture.answerBytes`
   is `11`, `publicChunks` `1`, and `untrustedDebugEvidence.proposalRejections` + `recentEvents` are present
   (the finding itself cites these). The empty edit inventory is conveyed by the `missing-owned-edit` code.
3. **The no-edit case is permanent, so retry does not burn attempts.** `classifyFailure("VM settlement
   refused: inventory.missing-owned-edit")` returns `{kind:"permanent", reason:"unclassified"}` (verified by
   running `retry.ts:classifyFailure`). A permanent refusal parks the run for the operator; it is not placed
   on the transient budget and `scheduleReplacements` does not auto-replace it. A worker that emitted
   `placeholder` and changed nothing therefore does **not** consume retry attempts. Suggested fix 3's concern
   is already handled by the permanent classification.

Conclusion: no product change is warranted. The only marginal option is clearer human-readable wording for
the `inventory.missing-owned-edit` reason, but the typed code is already machine-actionable (permanent ->
park) and the recovery brief is standard; left unchanged to avoid churn against a correct, contract-aligned
behavior. The finding appears to have mistaken the bounded `untrustedDebugEvidence.settlement` traceback for
the supervisor-facing reason and assumed the no-edit case is auto-retried.
