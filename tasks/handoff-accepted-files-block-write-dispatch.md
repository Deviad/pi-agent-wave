# Handoff: an accepted candidate that adds a file blocks the next write dispatch

Status: open, run parked. Found on Legal Assistant US-006 part A,
`run_c1cb8e1c-1dd2-470c-9344-500612664989`, fix iteration 1
(`op_d788c57d-f5be-484b-a53f-7678fe08c5d5`).

## Symptom

A coding candidate was integrated (`state: applied`) and accepted. The review
returned FAIL with four confirmed defects, which correctly opened fix iteration
1. That fix iteration can never launch:

```
[dispatch_precondition] VM preparation refused:
VM local conflict at frontend/src/documents/api:
preserve local work or choose disjoint ownership
```

No attempt is consumed. `op=resolve retry` re-arms it and dispatch refuses again.
The run is stuck between an accepted candidate and the fix it authorised.

## Root cause (verified in source)

`scripts/vm_snapshot.py:192-194` tolerates accepted files, but only those handed
to it:

```python
projected = {item['path'] for item in applied or [] if item['revision'] == revision}
validate_build(repo, set(build_owned) | projected, source, executables, index, ...)
```

`validate_build` then compares the owned directory listing against the pinned
revision and raises `VM local conflict` on any extra entry (`:63`).

`index.ts:1475` only supplies that projection for **read-only** operations:

```ts
if (repositoryBuild && operation.read_only === 1) {
    const files = journal.acceptedVmFiles(runId, dispatchCwd);
    if (files.length) writeFileSync(join(privateRunDir, "vm-applied.json"), ...);
}
```

A fix iteration is a **write** operation, so `vm-applied.json` is never written,
`applied` is empty, and the accepted candidate's own added file is treated as
foreign local work.

Concrete instance: the accepted candidate added
`frontend/src/documents/api/documents.ts`. The worktree holds
`documents.ts` + `matters.ts`; pinned revision `03b8110` holds only `matters.ts`.
`expected != actual` → conflict. Any accepted candidate that **adds** a file
inside an owned directory reproduces this; edits to existing files do not.

## Why the obvious workarounds are wrong

- **Committing in the build worktree** is refused by design:
  `lib/build-worktree.ts:26` pins the worktree HEAD to the frozen revision and
  raises `build worktree identity changed`. The supervisor tried this once; it
  was reverted with `git reset --mixed 03b8110`, restoring HEAD and keeping the
  12 accepted files. Do not retry it.
- **Committing in the source checkout** does not help either:
  `store.ts:1302-1309 buildWorkspace` uses the tree frozen at init and ignores
  the revision passed from the caller, so the run stays pinned to its original
  revision for its whole life.
- **Deleting the added file** to satisfy the listing destroys accepted work.

## Proposed fix

Supply the accepted-file projection on write dispatches too, not just read-only
ones: drop the `operation.read_only === 1` condition at `index.ts:1475` (keeping
the `repositoryBuild` guard). `acceptedVmFiles` already returns
`{revision, path, text}` and the projection already filters on
`item['revision'] == revision`, so the pinned-revision safety property is
unchanged: only files this run accepted, at this revision, are tolerated.

Keep the rest of `validate_build` intact — unexpected local work must still be
refused. The change widens the allowlist by exactly the accepted set, no more.

## Acceptance checks

- [ ] A write fix iteration dispatches successfully after an accepted candidate
      that **added** a file inside an owned directory. Assert `dispatched: true`
      and that `vm-applied.json` exists in the private run dir with that path.
- [ ] An unrelated untracked file inside an owned directory still refuses with
      `VM local conflict` — the allowlist is the accepted set, not "anything".
- [ ] An accepted file recorded at a different revision is still refused.
- [ ] Read-only dispatch behaviour is byte-identical to today.
- [ ] The worktree identity guard still refuses a committed worktree; the fix
      must not be implemented by moving the pin.
- [ ] Regression on the real case: US-006 part A fix iteration 1 launches and
      receives the review findings.

## Evidence

- `scripts/vm_snapshot.py:63` — the conflict raise.
- `scripts/vm_snapshot.py:192-194` — projection filtered by revision.
- `index.ts:1475-1481` — projection written only when `read_only === 1`.
- `lib/build-worktree.ts:26` — worktree HEAD pinned to the frozen revision.
- `store.ts:1302-1309` — `buildWorkspace` ignores the caller's revision.
- Worktree: `~/.local/share/delegate-graph/build-worktrees/run_c1cb8e1c-1dd2-470c-9344-500612664989`,
  HEAD `03b8110`, 12 accepted files uncommitted, `frontend/src/documents/api`
  holding `documents.ts` (accepted) and `matters.ts` (pinned).

Related, same family of "a transition that looks available but cannot succeed":
[handoff-rejection-feedback-not-delivered.md](handoff-rejection-feedback-not-delivered.md).
