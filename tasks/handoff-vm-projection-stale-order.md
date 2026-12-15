# Handoff: VM projection serves a stale postimage when an earlier write's manifest digest sorts later

Status: projection fix and the read-only bytecode fix (option 1b) both landed and verified; live home runs reach full terminal review PASS / test GREEN / audit PASS (2026-12-15).

## Symptom (live, run_ddee10e1-4ceb-4eaa-8c03-82dfcc357545)

A home/create-only build run wrote `src/greeting.py` (`greet` only) on the first implement, integrated
and accepted it. Review FAILed (the slice also required `farewell`), so fix iterations rewrote
`src/greeting.py` to add `farewell`; each fix settled, integrated (`applied`) and was accepted. The
workspace file ended with both functions. But every subsequent review still saw **only `greet`** and
FAILed again, so the run looped to `blocked` (fix budget exhausted) instead of reaching terminal PASS.

The reviewer's evidence is the VM projection `journal.acceptedVmFiles(runId, workspace)`
(`extensions/pi-agent-wave/index.ts:1481`), not the dirty working tree. That projection returned the
first write's 58-byte `greet`-only content even though the latest applied postimage was 123 bytes with
`farewell`.

## Root cause (confirmed against the run's graph.db)

`extensions/pi-agent-wave/lib/runtime-integration.ts`:

- `acceptedManifests(runId, workspace)` ends its query with `ORDER BY i.id`. `i.id` is the manifest
  **content digest** (`runtimeDigest(manifest)`), not apply order.
- `acceptedVmFiles` iterates those manifests and does `latest.set(path.toLowerCase(), …)` per path,
  relying on the comment's invariant "Manifests arrive in apply order; a path rewritten by a later fix
  iteration keeps only its latest postimage." Digest order is **not** apply order, so an earlier write
  whose digest sorts later shadows the latest fix iteration.
- `appliedProjection(workspace)` has the identical defect: `… ORDER BY id` then the same latest-per-path
  dedup. It feeds `validateVmCheckout` preimage validation (`runtime-integration.ts:392`, `:494`).

Verified rows for the run (workspace `…/wave-second-write-home-…`), ordered by `decided_at` (apply order):

| decided_at | integration id (digest) | greeting |
| --- | --- | --- |
| 14:42:59 | `ea6dd669…` | greet only, 58 B (first write) |
| 14:45:23 | `1f477a2b…` | greet+farewell, 123 B (fix 1) |
| 14:48:21 | `d1a188fc…` | greet+farewell, 123 B (fix 2, latest) |

`ORDER BY i.id` yields `1f477a2b`, `d1a188fc`, `ea6dd669` — so the dedup keeps `ea6dd669` (the **first**
write) and the reviewer sees stale `greet`-only content. Confirmed by reading each integration's
postimage through `RuntimeContentStore`.

## Fix

Order both queries by **apply order**, not digest. The journal is append-only and the
`runtime_integration_owner` unique index forces integrations for one workspace to be strictly
sequential (prepare → apply → next prepare), so journal insertion order (`rowid`) **is** apply order:

- `acceptedManifests`: `ORDER BY i.id` → `ORDER BY i.rowid`.
- `appliedProjection`: `ORDER BY id` → `ORDER BY rowid`.

`publishAccepted` also calls `acceptedManifests` but only checks count/baseRevision (order-independent),
so it is unaffected.

## Regression test

`extensions/pi-agent-wave/test/runtime-integration.test.ts` — "acceptedVmFiles keeps the latest applied
postimage per path even when an earlier write's manifest digest sorts later". Seeds two accepted coding
integrations that rewrite one path, choosing the second `candidateId` so its manifest digest sorts
**before** the first's (deterministic nonce search), then asserts the projection returns the latest
(farewell) content. Red before the fix, green after.

## Acceptance

- [x] Failing test red before the fix, green after. (`runtime-integration.test.ts` 17/17 green; the new
      case fails on the pre-fix `ORDER BY i.id` and passes on `ORDER BY i.rowid`.)
- [x] Full isolated gate no worse than the pre-existing host-condition baseline. After 1b: 854 tests,
      847 pass, 5 fail, 2 skip; the 5 are the identical pre-existing host-condition set verified on the
      clean tree (acpx-cleanup ×2, failure-bundle-live, provider-runtime-config, worker-startup-failure).
      Typecheck and `git diff --check` clean.
- [x] Live home run reaches full terminal review PASS / test GREEN / audit PASS. With 1b, two live home
      runs (`run_24a59268…`, `run_21768985…`) both reached terminal with the test node GREEN (3 read-only
      checks, status 0, read-only audit clean) — the `__pycache__` park is gone. The projection fix's
      direct proof (second review PASS on the correct greet+farewell postimage, second write `applied`)
      is the earlier post-fix run `run_52e0934a…`; the two 1b runs took the complete-first-slice path
      (thinker variance), so they exercise terminal test/audit rather than a second write. Together the
      runs prove the second-write settlement, the projection ordering, and the read-only bytecode fix.

## Finding (separate, confirmed systematic): read-only checks lack bytecode suppression

A read-only `test`/`review` worker that imports a workspace module in a `run_check` program creates
`__pycache__/*.pyc`, changing the tree and failing `audit_check`'s read-only invariant
(`vm_broker.py:133`). **Confirmed systematic, not a one-off worker choice:** the option-1a retry
(user-authorized) re-dispatched the test node with a fresh tester, which again did
`sys.path.insert(0, root); import src.greeting as g` and failed identically. Two independent home-mode
testers reproduced it; the repository-mode run passed only because its tester happened to avoid importing.

**Precise root cause:** `extensions/pi-agent-wave/scripts/delegate_core.py:1139` gates the
bytecode-suppression environment behind `if not read_only:` — `PYTHONDONTWRITEBYTECODE="1"` and
`PYTHONPYCACHEPREFIX=str(scratch / "bytecode")` (line 1148) are applied only to **writable** attempts.
Read-only review/test/audit attempts skip that block, so their Python checks write bytecode into the
workspace. (`stopped_tree.py:58` already anticipates `cpython-312.pyc` caches for the execute path, but
the read-only `audit_check` expected tree is `spec['source']` + parents only, with no `__pycache__`.)

**Fix (option 1b, implemented 2026-12-15, user-authorized):** `PYTHONDONTWRITEBYTECODE="1"` now lives
in the base guest environment in `prepare_acpx_attempt` (`delegate_core.py`), applied to every attempt
including read-only review/test/audit; `PYTHONPYCACHEPREFIX` stays writable-only. Failing test first:
`test/runtime-lifecycle-python.test.ts` "a read-only worker's guest environment suppresses bytecode…"
(red on the pre-fix `if not read_only` gate, green after; 6/6 in that file). Plan of record updated:
`specification.md` Worker tool caches. The option-1a retry is exhausted (two identical failures) — do
not keep retrying.

Retry evidence: `agent-output/second-write-live-home-postfix-2026-12-15/resume.log` and `resume-test.ts`
(resume driver, test-only). Run parked again at `awaiting_user`; test op `op_3fdf8f7c` failed
`check.read-only-change` on both attempts.

## Evidence

Live run roots were transient driver scratch under `$HOME` and were reclaimed on 2026-12-15. The
`vm-second-write-live.ts` driver now scratches to `/tmp` for repository mode and auto-removes its run
root after writing evidence (`--keep-run-root` to retain). The durable evidence is the JSON under
`agent-output/`:

- Pre-fix live run `run_ddee10e1…` (blocked, false review FAIL on stale content):
  `agent-output/second-write-live-home-2026-12-15/second-write-live.json`.
- Post-fix live run `run_52e0934a-2a73-4afd-9b92-d2e955891579`:
  `agent-output/second-write-live-home-postfix-2026-12-15/second-write-live.json`.
  thinker_plan READY → implement DONE → review FAIL → implement DONE (fix 1) → review **PASS** (fix 1) →
  test failed (`check.read-only-change`) → `awaiting_user`. Both integrations `applied` (changes 2).
- Driver: `extensions/pi-agent-wave/test/support/vm-second-write-live.ts` (`--home` mode added this session).
- 1b live terminal runs (both review PASS / test GREEN / audit PASS, fix 0, complete-first-slice path):
  `run_24a59268-e367-4b78-b63a-7832487cc657` (`agent-output/second-write-live-home-1b-2026-12-15/`) and
  `run_21768985-2aaf-47e6-a8f0-991111ff1f08` (`agent-output/second-write-live-home-1b-full-2026-12-15/`).
  Test worker `vmProof`: 3 checks, all status 0, read-only audit clean. The driver's `pass` flag stays
  false on these because its criterion specifically requires a second write, which the complete-first-slice
  path does not produce; the run itself is terminal PASS.