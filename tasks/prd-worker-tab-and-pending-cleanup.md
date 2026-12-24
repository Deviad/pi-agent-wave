# PRD: Close orphaned Wave viewer tabs, stop stale wake-ups, and surface uncollected parked results

**Status:** Proposed, not implemented · **Written:** 2026-12-24 · **Source baseline:** commit `cfa2b0d` (`main`, clean working tree at time of writing) · **Product:** Pi Agent Wave

**Related documents (records of authority):** `product.md`, `specification.md`, `AGENTS.md`, and the previously implemented `tasks/prd-worker-lifecycle-reliability.md` and `tasks/prd-wake-up-out-of-editor.md`. Do **not** edit or re-check completed historical PRDs. This PRD changes one documented product rule (`product.md:33`: "failures stay visible until dismissed"); update `product.md` and `specification.md` in the same change **before or together with** the code (see US-005).

## Implementer start here (read this first)

You do not need prior knowledge of this codebase. Everything below cites exact files, line numbers (valid at baseline `cfa2b0d`), function names, and exact commands.

1. **Working directory for all git and documentation commands:** `/Users/davidepugliese/projects/pi-agent-wave-new-design`.
   **Working directory for all tests and typechecks:** `/Users/davidepugliese/projects/pi-agent-wave-new-design/extensions/pi-agent-wave`.
2. **Never run unit tests directly against your real environment.** Always use the repository wrapper `scripts/test-isolated.sh`, which sandboxes `HOME` and `TMPDIR`:
   - Run one test file (from `extensions/pi-agent-wave/`):
     `scripts/test-isolated.sh test/worker-view.test.ts`
   - Run several chosen test files:
     `scripts/test-isolated.sh test/worker-view.test.ts test/run-tab-cleanup.test.ts`
   - Run the whole suite (required at the end, before marking done):
     `scripts/test-isolated.sh`
   - Typecheck (from `extensions/pi-agent-wave/`):
     `npm run typecheck`
3. **TDD, one story at a time, in strict order:** implement sequentially in this order: **US-001 → US-002 → US-003 → US-004 → US-005 → US-006**. Do not parallelize stories that edit `index.ts` (`index.ts` is touched by US-002 and US-003). For each story:
   - Step A: write the new/updated test assertions listed for that story in §5, run the focused `scripts/test-isolated.sh test/<file>.test.ts` command, and confirm the new tests **fail** (red) for the expected reason (missing export, wrong return value, tab not closed, etc.), not because of a syntax error.
   - Step B: apply the implementation steps in §4 for that story. Re-run the focused test command until it passes (green).
   - Step C: run `npm run typecheck`. Do not use `as any`, `@ts-ignore`, or `ts-expect-error` to silence new type errors.
4. **Never touch the operator's live database from tests or ad-hoc experiments:** `~/.local/share/delegate-graph/delegate-graph.db`. All store tests must pass an explicit scratch `dbPath` (see §5 test helpers). The live database is only touched when a human operator runs the runbook in §6 after code and tests pass.
5. **Git discipline:** do not push, do not rewrite git history, do not commit unless the operator explicitly asks. Leave a clean, reviewable working-tree diff. Never revert pre-existing changes made by others.
6. **Style of this repository:**
   - TypeScript is run with `node --experimental-strip-types` (type annotations only — **no TypeScript enum, no parameter properties, no runtime-only TS syntax that requires transpilation**; `import ... from './file.ts'` uses the explicit `.ts` extension, sometimes single quotes, sometimes double quotes — match the file you are editing).
   - Existing tests use `node:test` (`describe`, `test`) and `node:assert/strict` (`assert.equal`, `assert.deepEqual`, `assert.match`, `assert.ok`). Match the imports at the top of the test file you edit.

---

## 1. Overview and verified root causes

### 1.1 What the operator experienced

The operator observed four connected symptoms in Pi Herdr sessions running Wave (`delegate_graph`):

1. Runs and operations that look permanently "pending" / `running`, even though no worker is doing any work.
2. Worker tabs in Herdr that do not close by themselves, plus viewer screens showing `"Press Enter to dismiss this view."` that stay open forever when nobody presses Enter.
3. Late `[delegate-graph]` notifications that keep arriving in the chat even after the run was **cancelled**, including for run `run_710c5029-60ee-4436-a3ad-00d1a3c83bb8`.
4. Two workers that finished after their run paused (`awaiting_user`) with complete results on disk, yet were never saved (`outcome_json IS NULL`, `collection_attempts = 0` days later).

### 1.2 Measured baseline on the operator machine (2026-12-24)

All numbers below come from read-only queries against `~/.local/share/delegate-graph/delegate-graph.db` (`sqlite3 'file:...?mode=ro'`) and live system checks:

| Observation | Measured value | What it actually means |
| --- | --- | --- |
| Live worker / `acpx` / viewer processes in `ps` | **0** | Nothing real is still running or rendering. |
| `runs` rows by `status` | `active`: 3, `awaiting_user`: 10, `blocked`: 1, `cancelled`: 23, `terminal`: 28 | 3 `active` runs belong to a dead Dec 14–17 session and will never be swept by this session. |
| `operations` with `status='running'` in runs with `run.status != 'active'` | 14 rows, all in `awaiting_user` runs: **12 have `runtime_attempts.outcome_json IS NOT NULL`** and **2 have `outcome_json IS NULL`** | The 12 are **already captured candidates awaiting `op=decide`** (`operations.status` stays `'running'` until `op=decide` — see §1.3). Only **2** are uncollected worker results. |
| Unsettled, non-superseded attempts (`outcome_json IS NULL AND superseded_at IS NULL`) outside cancelled runs, grouped by `(run.status, operation.status)` | Only `('awaiting_user', 'running'): 2` | Both are manual `op=collect`-eligible today because `op.status === 'running'`. |
| Both unsettled attempts' `worker-result.json` on disk | Present in both attempt directories | Results already exist on disk, waiting to be captured. |
| `agents.acpx_state` vs `agents.status` | `acpx_state='alive'`: 206 rows (`status`: 11 `cancelled`, 121 `completed`, 74 `failed`, 2 `running`) | **Expected by design, not a bug to "fix" in DB.** See §1.3 rule 2. |
| `herdr tab list` output | 17 tabs across workspaces `w1` (4), `w2` (12), `w5` (1); **0** labels starting with `Wave ` | No viewer tabs from that moment remain open now, but the code defects that leave tabs open are still present and will reproduce. |
| Exact 2 uncollected attempts (rows of `run_id`, `operation_id`, `attempt_key`) | 1. `run_9bf91333-8429-413b-b931-96b1c89900c8`, `op_50125833-9858-4cea-bbf7-c2d5f41c045a`, `run_9bf91333-8429-413b-b931-96b1c89900c8:op_50125833-9858-4cea-bbf7-c2d5f41c045a:implementer:0:1:alibaba/deepseek-v4.1-flash:pi` (run paused 08:29:16, result written 08:39:57).<br>2. `run_3b3589ce-6b29-4684-9c2b-b4531ed6940c`, `op_e4f95f84-0fad-4c11-9e7a-5197d87ab7e1`, `run_3b3589ce-6b29-4684-9c2b-b4531ed6940c:op_e4f95f84-0fad-4c11-9e7a-5197d87ab7e1:implementer:0:2:alibaba/deepseek-v4.1-flash-1214:pi` (run paused 07:15:07, result written 07:19:37). | Same two incidents cited in `tasks/prd-worker-lifecycle-reliability.md`. Both runs belong to an old `supervisor_session_id` that no active collector owns (see Cause 4), so their `worker-result.json` files sit on disk uncaptured (`collection_attempts = 0`). |

Query to get the exact `operationId`s of the 2 uncollected results for §6 (run it read-only, never copy IDs from memory):

```sql
SELECT a.run_id, a.operation_id, a.attempt_key
FROM runtime_attempts a
JOIN runs r ON r.id = a.run_id
JOIN operations o ON o.id = a.operation_id
WHERE a.outcome_json IS NULL AND a.superseded_at IS NULL AND r.status <> 'cancelled'
ORDER BY a.started_at;
```

### 1.3 Non-obvious invariants you MUST NOT break

1. **`operations.status` intentionally stays `'running'` after capture until `op=decide`.** See `extensions/pi-agent-wave/store.ts:2308-2333` (`settleRuntimeAttempt` updates `runtime_attempts` and `agents.status`, not `operations.status`, unless the attempt fails without a candidate). Graph advancement is driven by `decide`, not by `operations.status` alone. **Never** bulk-`UPDATE operations SET status='completed'` in code or in the recovery script, and **never** invent a new `operations.status` value.
2. **`agents.acpx_state` is registration-time provenance, never liveness.** `lib/liveness.ts:7-9` says verbatim: *"`acpx_state` is deliberately not read, because it is written at registration and never revised, so it still says `alive` for a worker that died days ago."* SQLite triggers `agents_acpx_identity_insert` / `agents_acpx_identity_update` (`store.ts:741-766`) enforce complete ACPX identity provenance. **Do not** write `acpx_state` in SQL, do not add a store method to rewrite it, and do not use it to decide if a worker is alive. Liveness comes only from `workerLiveness` / `runLiveness` in `lib/liveness.ts`.
3. **`workerLifecycle` (`lib/worker-lifecycle.ts:32-58`) is shared by `op=status`, `watch`, and `/graph agents`.** This PRD **does not change `lib/worker-lifecycle.ts`** or its test expectations (`test/worker-lifecycle.test.ts` must pass unchanged). Viewer lifetime changes live only in `lib/worker-view.ts` and `scripts/worker-view.ts`.
   - Exact labels and `viewer` values produced today by `workerLifecycle`:
     - `'Saved — awaiting decision'`, `'Accepted'` (with candidate), `'Rejected'` (with candidate), `'Superseded'` (with candidate): `viewer: 'close'`, `timer: false`.
     - `'Cancelled'` (any `outcome.kind === 'cancelled'`, `operationStatus === 'cancelled'`, or `runStatus === 'cancelled'`): `viewer: 'dismiss'`, `timer: false`.
     - `'Failed'`, `'Interrupted'`, `'Capture failed'`, `'Rejected'` (without candidate), `'Superseded'` (without candidate): `viewer: 'dismiss'`, `timer: false`.
     - `'Running'`: `viewer: 'refresh'`, `timer: true` (`timer` is literally `label === 'Running'`).
     - `'Finished — awaiting capture'`, `'Worker missing — checking outcome'`, `'Unknown'`: `viewer: 'refresh'`, `timer: false`.
4. **Herdr tab ownership safety (`herdr.ts:168-201`):** for regular Herdr worker tabs, `closeRunTabs` closes `agents.tab_id` only when `transport === 'herdr'` and the current tab label still starts with `${runId}-` (because Herdr reuses `tab_id`s). Keep that check untouched. For headless viewer tabs, match by **exact** computed `viewerLabel` equality (never by prefix `Wave `, never by guessing `tab_id`).
5. **Collection ownership is a concurrency boundary (`index.ts:1033-1045`, `lib/auto-collect.ts:252-265`, `lib/auto-collect.ts:58-64` `mayObserve`).** Automatic capture only touches runs in `deps.runIds()` = `store.runsForSupervisor(currentSessionId)` (or `identitylessRunsThisProcess`). **Do not** make one session's background collector auto-capture another session's parked runs. Per approved product decision, results left by dead/other sessions are **surfaced in `op=status`** and captured only by an **explicit `op=collect`**.
6. **`retainRunEvidence` overwrites the named file** (`store.ts`: `writeFileSync(path, content, { mode: 0o600 })` inside `ensurePrivatePath`). Writing `tab-cleanup-${status}.json` again is safe.

### 1.4 Root causes in the code (each mapped to a fix story)

- **Cause 1 — Failed and Cancelled viewer processes never exit by themselves (`scripts/worker-view.ts:65, 74-84`).**
  - Line 65: `if (state.viewer === 'dismiss') return false;` exits `display()`. Then lines 80-83 print `"Press Enter to dismiss this view."` and attach `process.stdin.once('data', ...)` with **no timeout**. In a background Herdr tab nobody presses Enter, so the Node process never exits and `exec` in `herdr.ts` (`lib/worker-view.ts:60` runs `exec "$WAVE_VIEW_NODE" ... "$WAVE_VIEW_SCRIPT"`) never finishes, leaving the Herdr tab open forever.
  - `'Cancelled'` also has `viewer: 'dismiss'` (`lib/worker-lifecycle.ts:42`), so even a cancelled worker's viewer sits waiting for Enter.
  - `'Unknown'`, `'Finished — awaiting capture'`, and `'Worker missing — checking outcome'` have `viewer: 'refresh'`, so line 67 `await sleep(1000)` loops forever. Note also that the `input` handler (`scripts/worker-view.ts:16-23`) handles only scroll keys and Ctrl-C — it does **not** handle Enter during scrolling, and only attaches the dismiss listener *after* `display` has already returned `false`.
  - **Fix:** US-001 (bounded, pure `viewerExitDecision` policy + bounded loop in `scripts/worker-view.ts`).

- **Cause 2 — `closeRunTabs` ignores headless viewer tabs (`herdr.ts:175`).**
  - `const recorded = agents.filter((agent) => agent.transport === "herdr" && typeof agent.tab_id === "string" ...)` drops every `headless` agent (`agents.tab_id` is `NULL` for headless agents — enforced by the v5 migration trigger invariant in `store.ts:752`).
  - Yet headless attempts **do** get Herdr viewer tabs: `ensureViewer` (`lib/worker-view.ts:45-65`) creates an unfocused Herdr tab with label `viewerLabel(view)` = `` `Wave ${role} ${sha256(JSON.stringify([db, key])).hex.slice(0,16)}` `` (`lib/worker-view.ts:12-15`). `workspace` is **not** part of the hash. The only call site opening them is `index.ts:1341`: `openWorkerViewer(graph.dbPath, attemptKey, role)` — so `db` is always `graph.dbPath` (i.e. `store.dbPath`), `key` is `agent.acpx_attempt_key`, and `role` is `agent.role`.
  - Because `recorded` is empty for a headless-only run, `closeRunTabs` returns `[]` immediately without even calling `herdr tab list`, and `closeEndedRunTabs` (`index.ts:845` `if (!tabs.length) return null;`) writes no `tab-cleanup-*.json` evidence. `closeEndedRunTabs` is called from 4 sites (`index.ts:604` `cancelRunWorkers`, `:1873` `op=decide`, `:1879` `op=correct`, `:1902`), so fixing `closeRunTabs` and `closeEndedRunTabs` covers all four.
  - **Fix:** US-002.

- **Cause 3 — Late notifications after cancel come from `SupervisorMessenger` re-sending stale entries, not from fresh collections (`lib/supervisor-messages.ts`).**
  - Already-verified guards that are **good and must stay**: `lib/parked-delivery.ts:10-31` (`currentMessage`) returns `false` for `!mayObserve(status)` (which is false for `cancelled`/`terminal`), decided attempts, superseded attempts, cancelled operations, and already-notified attempts. `pi.on('context')` (`index.ts:1973-1978`) filters non-current Wave messages out of the LLM context via `filterContext`. `deliverPending` (`lib/auto-collect.ts:458-467`) returns `false` for `attempt.decision` and marks cancelled runs `markCollectionNotified`.
  - What is **broken** in `SupervisorMessenger`:
    1. `release()` (`lib/supervisor-messages.ts:411-416`) sends every `held` entry via `this.dispatch(entry)` → `session.send` (`pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` at `index.ts:961`) **without checking `currentMessage`**. Every time the user types a prompt (`messageStart` with `role === "user"` at `lib/supervisor-messages.ts:337` calls `this.release()`), stale `held` messages for a cancelled/decided run are re-sent to Pi's queue.
    2. `resubmit()` (`:386-400`) and `endCompaction()` (`:424-430`) also re-dispatch entries without checking currency. Worse, `resubmit`'s `not-acknowledged` branch (`:392-397`) re-inserts an entry back into `this.entries` as `held` even if it was just discarded as stale — a resurrection trap you must explicitly guard against.
    3. `messageStart` (`:345-348`) re-adopts an entry from `this.lapsed` into `this.entries` on a late `message_start` without checking currency.
    4. `filterContext` (`:229-235`) removes a non-current entry from `this.entries` and calls `entry.ackWaiter?.('held')`, but **does not remove a matching copy from `this.lapsed`** and **does not call `entry.confirm()`**. Resolving `'held'` leaves `collection_notified_at` NULL in the DB and leaves lapsed copies behind.
    5. `cancelRunWorkers` (`index.ts:575-605`) never clears `supervisorMessenger` entries for the cancelled run and never marks `collection_notified_at` for attempts of that run. Meanwhile `store.pendingCollectionNotifications` SQL (`store.ts:2107-2110`) filters only `a.superseded_at IS NULL AND a.collection_notified_at IS NULL` — it still selects attempts on `cancelled` runs and already-decided attempts (which `deliverPending` then skips on every sweep without marking them notified).
  - Once `pi.sendMessage(..., { deliverAs: 'followUp' })` has handed a copy to Pi's internal follow-up queue, Wave cannot un-send that already-queued copy from Pi's queue. Therefore the fix prevents Wave from **handing new copies** to `session.send` after cancel/decision (via a currency check inside `dispatch` itself and `cancelWhere` purging both maps immediately on cancel), and keeps `filterContext` stripping any already-handed-out copy from future model contexts.
  - **Fix:** US-003.

- **Cause 4 — Parked runs from an ended or `/new`-replaced session are never owned by a live collector (`index.ts:1035-1048`, `lib/auto-collect.ts:252-265`, `specification.md:1641-1642`).**
  - `ensureAutoCollector` builds `owned()` as `store().runsForSupervisor(sessionId)`. On `session_start` (including `/new` or app restart) `stopAutoCollector()` disposes the old collector and a new collector is bound to the **new** session ID (`index.ts:1944-1948`). Runs recorded under the previous `supervisor_session_id` are in nobody's `owned` list, so `sweepAutoCollection` never looks at them even though `mayObserve('awaiting_user')` is true and `worker-result.json` is sitting on disk. That is why the Dec 19 incidents recurred today despite `prd-worker-lifecycle-reliability.md` having added `mayObserve` for the *open owning session* (`product.md:5` explicitly says "The open owning session saves late results").
  - Per approved product decision (user choice 2026-12-24), we **do not** add cross-session background capture. Instead `op=status` must list such finished-but-uncollected attempts with the exact manual `op=collect` command, so the operator or supervising model can save them on purpose.
  - Both currently uncollected attempts have `operations.status = 'running'`, so they already pass the manual `op=collect` guard at `index.ts:1791` (`(!current.outcome && op.status !== 'running')` is false). `collectRuntimeAttempt` (`index.ts:857-928`) runs `delegate.ts -- wait`, which calls Python `command_wait` → `settle_runtime_attempt` (`scripts/delegate_core.py:2438-2448, 2538+`) and settles from the retained settlement/evidence on disk. We therefore do **not** change `op=collect`'s guards; we add tests proving manual `op=collect` works for this shape and make `renderStatus` surface it.
  - **Fix:** US-004 (and operator runbook US-006 / §6 for existing data).

### 1.5 Product decisions already approved by the user (2026-12-24, do not change without asking)

1. **Scope:** fix Wave's code **and** ship a one-time, dry-run-by-default recovery script plus operator runbook to clean up already-accumulated DB rows and open Herdr viewer tabs safely without losing candidates.
2. **Failed / interrupted / rejected-without-candidate viewers:** auto-close after **2 minutes (120,000 ms)** of grace; pressing **Enter** (or `q`) closes immediately. Grace period is configurable via env var for tests. **Cancelled viewers close immediately** (same as captured viewers). Viewers stuck in non-running `refresh` labels (`Unknown`, `Finished — awaiting capture`, `Worker missing — checking outcome`) close after a bounded stale timeout (default **10 minutes / 600,000 ms**, env-overridable).
3. **Orphaned results on runs owned by closed/other sessions:** surface them in `op=status` with the exact `op=collect` call to run; the operator/supervisor explicitly invokes `op=collect`. No automatic cross-session background capture. (Note: `delegate_graph` has ops `init, next, record, status, cancel, resolve, dispatch, collect, integrate, decide, correct, retry, watch, brief` — there is no `op=list`, so `op=status` is the query surface.)

---

## 2. Goals and Non-Goals

### Goals

- **G1:** A viewer process in any non-running state eventually exits on its own and leaves no `stdin` listener or timer keeping its Herdr pane/tab alive. Specifically: `'close'` states and `'Cancelled'` exit immediately; `'dismiss'` states exit within `dismissGraceMs` (default 120,000 ms) or immediately on Enter/`q`; non-`'Running'` `'refresh'` states exit within `staleGraceMs` (default 600,000 ms).
- **G2:** Cancelling or terminating a run (or deciding its last operation / cancelling orphaned attempts) closes open headless viewer tabs belonging to that run and records a `tab-cleanup-*.json` evidence file, without ever closing a tab whose label does not match an exact viewer label or owned `${runId}-` prefix.
- **G3:** After a run is cancelled (or a candidate is decided / attempt superseded), `SupervisorMessenger` never calls `session.send` for any entry of that run, even on later user prompts (`release`), timers (`resubmit`), compaction end, or late `message_start`. `pendingCollectionNotifications` never returns targets belonging to cancelled runs or attempts that already have a row in `runtime_decisions`.
- **G4:** `op=status` explicitly lists unsettled, finished (result file present or worker proven gone) attempts with their exact `runId` and `operationId` and the `delegate_graph` `op="collect"` action to save them — and never suggests collecting a worker that is still running.
- **G5:** A tested, dry-run-by-default recovery script and runbook let the operator safely reconcile historical stuck rows and close leftover viewer tabs on the live machine without losing or auto-deciding any candidate.
- **G6:** `product.md`, `specification.md`, and `AGENTS.md` (where relevant) accurately describe the new viewer dismissal and status-surfacing rules.

### Non-Goals

- No automatic cross-session capture or summarization of another session's parked runs.
- No auto-decision (`op=decide`) or auto-apply of any candidate. Candidates stay awaiting human/supervisor decision.
- No change to `lib/worker-lifecycle.ts` outputs (`label`, `visible`, `timer`, `viewer`) or to `test/worker-lifecycle.test.ts` expectations.
- No change to `operations.status` transitions, no bulk setting of `operations.status = 'completed'`, and no writes to `agents.acpx_state` or other ACPX provenance columns.
- No deletion of runs, operations, attempts, evidence files, or content-addressed blobs from `~/.local/share/delegate-graph/runtime-content/`.
- No change to `closeRunTabs` herdr `tab_id` + `${runId}-` ownership rule.

---

## 3. User stories and acceptance criteria

### US-001: Viewers close on their own with a bounded grace period (P0)

**Description:** As an operator, I never want a Herdr viewer tab to remain open indefinitely after its worker finished, failed, was rejected, or was cancelled.

**Files:** `lib/worker-view.ts`, `scripts/worker-view.ts`, `test/worker-view.test.ts`, plus one child-process integration test (new file `test/worker-view-exit.test.ts`).

**Acceptance criteria:**

- [x] `lib/worker-view.ts` exports `ViewerExitDecision` and `viewerExitDecision(state, timing)` with the exact signature in §4.1. `lib/worker-lifecycle.ts` is unchanged and `test/worker-lifecycle.test.ts` passes untouched.
- [x] `viewerExitDecision` returns `action: 'exit'` immediately for `state.viewer === 'close'` and for `state.label === 'Cancelled'`.
- [x] `viewerExitDecision` for other `state.viewer === 'dismiss'` states returns `action: 'wait'` while `elapsedInPhaseMs < dismissGraceMs` (default `120_000`) with `delayMs = Math.min(pollMs, remainingMs)` (never negative), and `action: 'exit'` once `elapsedInPhaseMs >= dismissGraceMs`. When `dismissGraceMs` is `0`, it exits on the first call.
- [x] `viewerExitDecision` for `state.viewer === 'refresh'` with `state.label !== 'Running'` (`'Unknown'`, `'Finished — awaiting capture'`, `'Worker missing — checking outcome'`) returns `action: 'wait'` until `elapsedInPhaseMs >= staleGraceMs` (default `600_000`) and `action: 'exit'` afterwards.
- [x] `viewerExitDecision` for `'Running'` (`viewer: 'refresh'`, `label: 'Running'`) always returns `action: 'wait'` regardless of `elapsedInPhaseMs`.
- [x] `scripts/worker-view.ts` resets its phase clock whenever the rendered `state.label` or `state.viewer` changes (so a `'Running'` → `'Failed'` transition gets a fresh full grace period), displays a countdown line such as `Closing in <seconds>s · press Enter or q to close now` during a timed grace period, and handles Enter (`\r` or `\n`) and `q` during the loop to exit immediately on any non-`'Running'` state (and during `'Running'` too — closing a viewer never stops a worker, per `product.md`).
- [x] `scripts/worker-view.ts` never blocks on `process.stdin.once('data')` after the loop ends, removes its `'data'` listener in `finally`, pauses stdin, closes the SQLite handle, and exits with code `0` when `display` finishes normally. Non-TTY `stdin` (pipes in tests) works without calling `setRawMode`.
- [x] Integration test `test/worker-view-exit.test.ts` spawns `node --experimental-strip-types scripts/worker-view.ts` with `WAVE_VIEW_DB` and `WAVE_VIEW_KEY` against a temp SQLite fixture and proves: (a) a `'Rejected'`-without-candidate row (`viewer: 'dismiss'`) with `WAVE_VIEW_DISMISS_GRACE_MS=150` exits with code `0` within 3 seconds with no stdin input; (b) a `'Cancelled'` row exits with code `0` within 2 seconds with default grace env unset; (c) a `'Running'` row (`viewer: 'refresh'`) with `WAVE_VIEW_DISMISS_GRACE_MS=100` is still alive after 500 ms, then exits within 2 seconds after the test writes `'\n'` to its stdin.
- [x] `scripts/test-isolated.sh test/worker-view.test.ts test/worker-view-exit.test.ts test/worker-lifecycle.test.ts` passes and `npm run typecheck` passes.

### US-002: `closeRunTabs` closes headless viewer tabs by exact viewer label (P0)

**Description:** As an operator, cancelling or finishing a run (or deciding its last operation) must close its headless viewer tabs in Herdr, not leave them behind.

**Files:** `lib/worker-view.ts` (small type widening on `viewerLabel` + `expectedViewerLabels` helper), `herdr.ts`, `index.ts`, `test/run-tab-cleanup.test.ts`.

**Acceptance criteria:**

- [x] `closeRunTabs` keeps its current behavior and report entries for `transport === 'herdr'` tabs with `tab_id` and `${runId}-` label prefix (existing tests in `test/run-tab-cleanup.test.ts` pass unchanged).
- [x] `closeRunTabs` accepts an optional 4th parameter `options?: { viewerDbPath?: string }`. When `viewerDbPath` is non-empty, it also closes Herdr tabs whose **entire current label** equals `viewerLabel({ db: viewerDbPath, key: agent.acpx_attempt_key, role: agent.role })` for an agent in `agents` with `agent.transport === 'headless'`, non-empty string `acpx_attempt_key`, and non-empty string `role`.
- [x] Matching is exact full-label equality (a label `Wave reviewer <hash> extra` or `Wave reviewer wronghash` is **never** closed). Each `tab_id` is closed at most once per call even if both an explicit `tab_id` entry and a viewer label refer to it.
- [x] `closeRunTabs` calls `exec("herdr", ["tab", "list"])` when either `recorded.length > 0` or `viewerLabels` is non-empty, so a run with only headless agents no longer returns `[]` early.
- [x] Each closed headless viewer tab produces a `TabCleanup` entry with `agentName` set to the matching agent's `name`, `tabId` set to the real `tab.tab_id`, and `outcome` `'closed'` on exit code 0, `'failed'` (with `detail`) on non-zero exit code or thrown error.
- [x] `index.ts` `closeEndedRunTabs` (`index.ts:844`) and `collectRuntimeAttempt` orphaned-directory cleanup (`index.ts:874`) pass `{ viewerDbPath: graphStore.dbPath }` as the 4th argument. `closeEndedRunTabs` now writes `tab-cleanup-${status}.json` evidence (via `retainRunEvidence`) whenever viewer tabs were closed or failed to close, for `status` `'cancelled'` and `'terminal'`, and returns `null` only when `tabCleanup` is empty.
- [x] `scripts/test-isolated.sh test/run-tab-cleanup.test.ts test/worker-view.test.ts` passes and `npm run typecheck` passes.

### US-003: Cancelled and decided runs stop generating supervisor messages (P0)

**Description:** As a supervisor, once a run is cancelled (or an attempt is decided/superseded), Wave must not re-send its wake-ups on my next prompt, on retry timers, after compaction, or in late `message_start` events, and `pendingCollectionNotifications` must stop offering them.

**Files:** `lib/supervisor-messages.ts`, `store.ts`, `index.ts`, `lib/auto-collect.ts` (only if a small test seam is needed — see below), plus tests in `test/supervisor-messages.test.ts` and a new `test/stale-run-notifications.test.ts` (for store SQL + `cancelRunWorkers` integration via `delegate_graph` `op=cancel`).

**Acceptance criteria:**

- [x] `SupervisorMessenger` gains `setCurrentPredicate(predicate: (details: SupervisorMessageDetails) => boolean): void` and `cancelWhere(predicate: (message: SupervisorMessage) => boolean): number`. Both are public methods on `SupervisorMessenger`. The predicate survives `reset()` (so `session_start` resetting state does not silently disable currency checks once set); default predicate returns `true`.
- [x] Every internal path that discards an entry (`discard` helper) clears its `timer`, removes it from **both** `this.entries` (only if `this.entries.get(key) === entry`) and `this.lapsed` (regardless of object identity, keyed by `deliveryKey`), and resolves `entry.ackWaiter` with `'not-acknowledged'` (using a local copy of the waiter reference after clearing `entry.ackWaiter` safely, or calling `entry.ackWaiter?.(...)` which itself clears the reference — follow the existing wrapper pattern at `lib/supervisor-messages.ts:307`). It **never** calls `entry.confirm()` for a discarded non-current message.
- [x] `dispatch(entry)` checks `isCurrent` before calling `session.send(entry.message)` in **both** the idle and the busy branch. If not current, it calls `discard` and returns `Promise.resolve('not-acknowledged')` without calling `session.send`.
- [x] `release()` checks currency for every `held` entry: non-current entries are discarded, current ones dispatched. `messageStart` only re-adopts from `lapsed` when currency passes (otherwise discards and returns). `filterContext` non-current branch calls `discard` (or deletes/clears `lapsed` by key even when `entries` has no entry).
- [x] Resurrection trap closed: `resubmit`'s `.then` handler at `lib/supervisor-messages.ts:392` re-inserts a `not-acknowledged` entry back into `this.entries` **only if** `this.entries.get(key) !== entry` (or `!this.entries.has(key)`) **AND** `this.isCurrentMessage(entry)` is true. If not current, it calls `discard` and does not touch `this.entries` or `this.lapsed`.
- [x] `index.ts` `attachMessenger(pi, ctx)` calls `supervisorMessenger.setCurrentPredicate(...)` with a predicate that evaluates `currentMessage(getStore(), details, owns)` using the same `owns(runId)` rule as `pi.on('context')` at `index.ts:1974-1976` (`collectorOwnerOf(ctx)` → `owner === autoCollectorOwner && (sessionId !== null ? getStore().getRun(runId).supervisor_session_id === sessionId : identitylessRunsThisProcess.has(runId))`). Verify `currentMessage` is imported in `index.ts` (it is already used at `index.ts:1977`).
- [x] `GraphStore` (`store.ts`) adds `markRunCollectionNotified(runId: string): number` which executes one parameter-bound `UPDATE runtime_attempts SET collection_notified_at = COALESCE(collection_notified_at, ?) WHERE run_id = ? AND collection_notified_at IS NULL` and returns `Number(changes)`.
- [x] `store.ts` `pendingCollectionNotifications(runIds)` (`store.ts:2103-2113`) keeps its signature and `CollectionNotificationTarget` return type, and adds `AND EXISTS (SELECT 1 FROM runs r WHERE r.id = a.run_id AND r.status != 'cancelled')` and `AND NOT EXISTS (SELECT 1 FROM runtime_decisions d WHERE d.attempt_key = a.attempt_key)` to the `WHERE` clause.
- [x] `index.ts` `cancelRunWorkers` (`index.ts:604`), immediately after `graphStore.cancelRunningOperations(runId, ...)`, calls `graphStore.markRunCollectionNotified(runId)` and `supervisorMessenger.cancelWhere(message => message.details.runId === runId)`. Also call both inside `op=decide` when the run is cancelled (`state.status === 'cancelled'`) — in practice `cancelRunWorkers` and `closeEndedRunTabs` cover the paths, and `pendingCollectionNotifications` SQL excludes cancelled runs as a third layer of defense.
- [x] Unit tests in `test/supervisor-messages.test.ts` prove: a `held` entry for a cancelled run is never sent on user `messageStart` (`release`); a queued entry cancelled via `cancelWhere` before `messageEnd` never calls `confirm` and never re-appears after `filterContext` + `agentSettled` timers fire (use `dropRetryMs: 5` and real short sleeps or the existing fake clock pattern in that test file — read the top 40 lines of `test/supervisor-messages.test.ts` and reuse its exact fake-timer/clock helper). All pre-existing tests in `test/supervisor-messages.test.ts` pass unchanged.
- [x] Store + integration tests in `test/stale-run-notifications.test.ts` prove `pendingCollectionNotifications` omits cancelled runs and decided attempts, and `markRunCollectionNotified` is idempotent (second call returns `0` changes and does not overwrite the original timestamp).
- [x] `scripts/test-isolated.sh test/supervisor-messages.test.ts test/stale-run-notifications.test.ts test/auto-collect.test.ts test/parked-advice.test.ts` passes and `npm run typecheck` passes.

### US-004: `op=status` lists uncollected finished results with explicit `op=collect` next step (P0)

**Description:** As an operator (or supervising model) inspecting a parked or foreign-session run, `op=status` tells me which workers finished with an unsaved result on disk and gives the exact `delegate_graph` `op="collect"` call to save them. It never tells me to collect a worker that is still working.

**Files:** `commands.ts`, `test/status.test.ts` (or whichever existing test file tests `renderStatus` — find it with `grep -rl "renderStatus(" extensions/pi-agent-wave/test/` from repo root and add tests there; if none exists, create `test/render-status-uncollected.test.ts`).

**Acceptance criteria:**

- [x] `commands.ts` exports a pure/testable helper `uncollectedFinishedOperations(store: GraphStore, runId: string, options: { processes?: () => readonly string[] | null; nowMs?: number } = {})` returning an array of `{ operationId: string; node: string; agentName: string; attemptKey: string; evidence: 'result-file-present' | 'worker-process-gone' }` (exact type in §4.4).
- [x] An attempt is included **only if all** are true:
  - `operation.status === 'running'` on an `operations(runId, true)` row with `operation.agent_id === attempt.agentId` (manual collection rejects pending operations);
  - `attempt = store.runtimeAttemptByOperation(operation.id)` exists, has `!attempt.outcome`, `!attempt.supersededAt`, and `store.collectionState(attempt.attemptKey).failedAt === null`;
  - matching `agent` found in `store.agents(runId)` with `agent.id === attempt.agentId` and `agent.acpx_attempt_key === attempt.attemptKey` and non-empty `agent.acpx_cancel_script`;
  - AND (`existsSync(join(dirname(agent.acpx_cancel_script), 'worker-result.json'))` is true → `evidence: 'result-file-present'`, OR `workerLiveness(agent, processes, nowMs).state === 'orphaned'` → `evidence: 'worker-process-gone'`).
- [x] If `processes()` returns `null` (unreadable process table) and `worker-result.json` is absent, the item is **not** listed (`workerLiveness` returns `'unknown'`, not `'orphaned'` — assert this in a unit test).
- [x] `renderStatus` (`commands.ts:77`) appends a section after the existing operations/agents output whenever `uncollectedFinishedOperations(...)` is non-empty:
  ```
  uncollected worker results (finished; this session does not capture them automatically):
  <operationId> | node=<node> | agent=<agentName> | evidence=<evidence> | next=call delegate_graph with op="collect" runId="<runId>" operationId="<operationId>", then review with op="status" and record op="decide"
  ```
- [x] Test proves: (a) an `awaiting_user` run with a running operation, unsettled attempt, dead worker (`last_activity_at` older than `LAUNCH_GRACE_MS = 60_000` — inject a fake clock or set `last_activity_at` > 60s in the past and pass `nowMs`), and a created `worker-result.json` file in its attempt directory appears in `renderStatus` output with its exact `operationId`; (b) an attempt with an outcome (`Saved — awaiting decision`) does **not** appear in the uncollected section (it already appears in the normal `process=Saved — awaiting decision` line); (c) a worker with no result file and `liveness` `'alive'` does not appear; (d) `op=collect` on the parked-`awaiting_user` fixture is **not** refused by the registration guard at `index.ts:1791` (assert the guard condition `(!current.outcome && op.status !== 'running')` is false for that fixture shape, or run `op=collect` with a stubbed `pi.exec` for `delegate.ts wait` if the existing test harness provides one — prefer asserting guard inputs plus existing `collectRuntimeAttempt` unit coverage rather than launching a real Python worker).
- [x] `scripts/test-isolated.sh` on the touched test file(s) passes and `npm run typecheck` passes.

### US-005: Update `product.md`, `specification.md`, and `AGENTS.md` to match (P1)

**Description:** Keep Wave's records of authority consistent with the changed code (`AGENTS.md` in Wave states `product.md` and `specification.md` are the records of authority and approved behavior must be recorded there).

**Files:** `product.md`, `specification.md`, `AGENTS.md` (only if it mentions dismissal/viewer lifetime — grep first), and add a one-line link from `product.md` or `specification.md` to `tasks/prd-worker-tab-and-pending-cleanup.md` if consistent with existing cross-references.

**Acceptance criteria:**

- [x] `product.md:33` no longer says `"Successful captures close automatically; failures stay visible until dismissed."` Replace with accurate prose covering: successful captures and cancelled attempts close their viewers automatically; failures, interruptions and rejected-without-candidate attempts stay visible for 2 minutes (120 s) by default and then close automatically, or close immediately on Enter/`q`; viewers for non-running unknown/awaiting-capture states close after a bounded stale timeout (default 10 minutes). (Find and update `specification.md` equivalents with `grep -n -i "viewer\|until dismissed\|Press Enter" specification.md`.)
- [x] `product.md` and `specification.md` (around `specification.md:1641-1642` which describes `runsForSupervisor(sessionId)` ownership, and around `product.md:5`) state explicitly: runs created by a previous Pi session ID (e.g. after `/new` or restarting Pi) are not captured by the new session's automatic collector; when such a run has a finished, uncaptured worker, `op=status` lists it under `uncollected worker results` with an explicit `op=collect` action the operator/supervisor must run deliberately, followed by `op=decide`.
- [x] `product.md` / `specification.md` sections describing cancellation or messenger delivery state that cancelling a run suppresses queued, held, retry-scheduled, and lapsed Wave messages for that run and marks its undelivered collection notifications notified, so later user prompts do not replay them. (Search with `grep -n -i "supervisorMessenger\|held\|lapsed\|release()" specification.md product.md` and update the matching paragraph — do not append contradictory duplicates.)
- [x] `grep -n "failures stay visible until dismissed" product.md specification.md AGENTS.md` returns **zero** matches (excluding historical `tasks/` files). Historical completed PRDs under `tasks/` are **not** edited.

### US-006: One-time recovery script and operator runbook (P1)

**Description:** Give the operator a safe, tested tool to clean up already-stuck DB rows and open Herdr viewer tabs on the live machine, without losing uncollected candidates and without auto-deciding anything.

**Files:** new `scripts/reconcile-stale-wave-state.ts` (ES module `.ts` run with `node --experimental-strip-types`, importing `GraphStore` from `../store.ts`, `workerLiveness` from `../lib/liveness.ts`, and `closeRunTabs` from `../herdr.ts`) and new `test/reconcile-stale-wave-state.test.ts`. Operator runbook is §6 of this PRD (and summarized in script `--help`).

**Acceptance criteria:**

- [x] CLI interface (parsed strictly by hand in `scripts/reconcile-stale-wave-state.ts`, no new npm dependency):
  - Default (no `--apply`): **dry-run** — never constructs `GraphStore`. Caution: `new GraphStore({ dbPath })` constructor runs `migrate()`, `ensurePrivatePath`, `chmodSync`, and rollback reconciliation, which **writes to the DB file even on dry-run**. Therefore **in dry-run mode** open `new DatabaseSync(dbPath, { readOnly: true })` from `node:sqlite` directly and close it in `finally` (`db.close()`), computing the plan with pure SQL/`fs` checks (`worker-result.json` presence, `herdr tab list` read-only label matches). Only in `--apply` mode construct `new GraphStore({ dbPath })` and close it via `store.close()` (method exists on `GraphStore` at `store.ts:3400`) in a `finally` block. Never use `process.exit(...)` (which can skip `finally`); set `process.exitCode` instead.
  - Flags: `--db <path>` (default `process.env.DELEGATE_GRAPH_DB ?? <DEFAULT_DB_PATH>` imported from `../store.ts`), `--apply` (boolean), `--run <runId>` (repeatable; if given, restrict DB reconciliation to those run IDs; tab closing for cancelled/terminal runs still restricted to target runs when `--run` is passed), `--herdr-bin <path>` (default `process.env.HERDR_BIN_PATH || 'herdr'`), `--help` (prints usage and exits 0). Unknown flag → print error to stderr and exit with code `2`.
- [x] Export `reconcileStaleWaveState(options: { dbPath: string; apply: boolean; runIds?: readonly string[]; herdrBin?: string; exec?: (command: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>; processes?: () => readonly string[] | null; now?: () => string })` returning a plain JSON-serializable report `{ mode: 'dry-run' | 'apply'; dbPath: string; runsToReconcile: string[]; cancelOperationsPlanned: number; collectionNotificationsMarkedPlanned: number; tabsClosed: { tabId: string; label: string; runId: string }[]; uncollectedResults: { runId: string; operationId: string; attemptKey: string; hasResultFile: boolean }[]; errors: string[] }`. Dependency-injected `exec` and `processes` make the whole function testable with zero real Herdr and zero real `ps`.
- [x] **Never** modify any run whose `runs.status === 'active'`. If `--apply` is requested and any explicitly `--run`-targeted run is `active`, throw/record an error for that run and make **no** changes to it (`errors` non-empty and CLI exit code `1` when `--apply` produced errors for explicitly named `--run` IDs).
- [x] DB changes in `--apply` mode (only for target runs with `status IN ('cancelled', 'awaiting_user', 'deferred', 'blocked', 'terminal', 'stopped' — use actual statuses present in DB: `cancelled` for DB mutation, read-only status checks for others):
  - For runs with `status = 'cancelled'`: call `store.cancelRunningOperations(runId, 'reconciled after Wave session ended')` (it is already a safe transaction, sets `pending`/`running` operations to `'cancelled'`, marks matching `agents.status='cancelled'`, is idempotent — returns `{ state, operations: [] }` when already cancelled — and sets `state.status = 'cancelled'`). Note: `cancelRunningOperations` early-returns `if (state.status === "cancelled") return { state, operations: [] };` (`store.ts:3015`) — so for runs **already** marked `cancelled` that still have `operations.status IN ('pending','running')` (possible in old data), run one parameterized SQL statement inside `store.transaction(() => ...)`:
    `UPDATE operations SET status='cancelled', last_error=COALESCE(last_error, 'run cancelled; reconciled'), finished_at=COALESCE(finished_at, ?) WHERE run_id=? AND status IN ('pending','running')`
    and for the cancelled operations' `agent_id` call nothing on ACPX columns — `UPDATE agents SET status='cancelled', last_activity_at=? WHERE id=? AND status='running'` is allowed (does **not** touch `agents_acpx_identity_update` columns; verify in a test that it does not trip SQLite triggers).
  - Also call `store.reconcileCancelledRunOperations(runId, reason)` (public `GraphStore` method specified verbatim in §4.3 Step 3B; it is transactional and idempotent and also performs the `collection_notified_at` `COALESCE` marking for cancelled runs). Never access `store.db` from the script and never bracket-cast private fields (`store['db']`).
  - For runs with `status` in `('awaiting_user', 'deferred', 'blocked')`: **do not** change `operations.status`, do **not** write `outcome_json`, and do **not** call `settleRuntimeAttempt`. Only collect `uncollectedResults` (same rule as `uncollectedFinishedOperations` — including `hasResultFile` boolean) into the report so the operator knows exactly which `op=collect` calls to run next.
  - For runs with `status` `'terminal'` or `'cancelled'` (and only those, or non-active runs' already-settled attempts when `!attempt.outcome` is false): close viewer tabs via `closeRunTabs(runId, agentsForRun, execAdapter, { viewerDbPath: dbPath })` restricted to:
    - herdr tabs that pass the existing `closeRunTabs` ownership rule (`transport === 'herdr'`, `tab_id`, `${runId}-` label prefix) — pass only `agents` belonging to cancelled/terminal runs when closing via `closeRunTabs`, OR write a dedicated helper `closeViewerTabsForRun(runId, viewerLabels: Map<string, string>, exec)` in `herdr.ts` used by both `closeRunTabs` and the script so the script **never** closes herdr `${runId}-` tabs belonging to non-cancelled runs. Specify: use a new exported pure helper `findViewerTabsToClose(tabs: readonly { tab_id: string; label: string }[], labels: ReadonlyMap<string, string>): { tab_id: string; label: string }[]` in `herdr.ts` (exact label equality match) and close only those viewer tabs via `herdr tab close <tab_id>` for runs with `status IN ('cancelled', 'terminal')` **plus** headless viewers of attempts that already have `outcome_json IS NOT NULL` on non-active runs (successful captures are supposed to have closed their viewers per `product.md:33`). For `herdr` exec inside the script, implement `exec` by spawning `herdrBin` with `spawnSync`/`execFileSync` (`shell: false`, timeout `5000` ms) — never shell string interpolation.
- [x] Dry-run writes **zero** bytes to `dbPath` (test: hash or `mtime` of DB file unchanged after dry-run — open with `readOnly: true`, never `GraphStore`), creates zero files in evidence directories, and invokes `exec` only with `["tab", "list"]` (never `"tab", "close"`).
- [x] Test `test/reconcile-stale-wave-state.test.ts` passes via `scripts/test-isolated.sh test/reconcile-stale-wave-state.test.ts test/store.test.ts` and `npm run typecheck` passes.

---

## 4. Technical design and implementation guide (step by step)

Each step below is ordered. Line numbers are from baseline `cfa2b0d` — if line numbers drift, locate by the quoted anchor code, not by line number alone.

### 4.1 US-001 — Pure viewer exit policy and bounded viewer script

#### Step 1A: Add `viewerExitDecision` to `lib/worker-view.ts`

`lib/worker-view.ts` currently has `export function viewerLabel(view: Viewer)` at line 12. Also export `Viewer` (or widen its parameter so tests can pass `{ db, key, role }` without `workspace` — keep `workspace` optional in the interface: `interface Viewer { workspace?: string; db: string; key: string; role: string }`, then `export type { Viewer }` or `export interface Viewer`). Existing callers pass `workspace` — widening to optional breaks nothing.

Append to `lib/worker-view.ts`:

```ts
export type ViewerExitDecision =
	| { readonly action: 'exit'; readonly reason: string }
	| { readonly action: 'wait'; readonly delayMs: number; readonly reason: string };

export interface ViewerExitTiming {
	readonly elapsedInPhaseMs: number;
	readonly pollMs?: number;
	readonly dismissGraceMs?: number;
	readonly staleGraceMs?: number;
}

const DEFAULT_DISMISS_GRACE_MS = 120_000;
const DEFAULT_STALE_GRACE_MS = 600_000;

function nonNegativeMs(value: number | undefined, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function viewerExitDecision(
	state: { label: string; viewer: 'refresh' | 'dismiss' | 'close' },
	timing: ViewerExitTiming,
): ViewerExitDecision {
	const pollMs = Math.max(1, nonNegativeMs(timing.pollMs, 1000));
	const elapsed = Math.max(0, timing.elapsedInPhaseMs);
	if (state.viewer === 'close' || state.label === 'Cancelled') {
		return { action: 'exit', reason: 'terminal-close-state' };
	}
	if (state.viewer === 'dismiss') {
		const grace = nonNegativeMs(timing.dismissGraceMs, DEFAULT_DISMISS_GRACE_MS);
		const remaining = grace - elapsed;
		if (remaining <= 0) return { action: 'exit', reason: 'dismiss-grace-expired' };
		return { action: 'wait', delayMs: Math.min(pollMs, remaining), reason: 'dismiss-grace' };
	}
	if (state.viewer === 'refresh' && state.label !== 'Running') {
		const grace = nonNegativeMs(timing.staleGraceMs, DEFAULT_STALE_GRACE_MS);
		const remaining = grace - elapsed;
		if (remaining <= 0) return { action: 'exit', reason: 'stale-view-timeout' };
		return { action: 'wait', delayMs: Math.min(pollMs, remaining), reason: 'stale-refresh-wait' };
	}
	return { action: 'wait', delayMs: pollMs, reason: 'running' };
}

function envMs(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function viewerTimingsFromEnv(): { pollMs: number; dismissGraceMs: number; staleGraceMs: number } {
	return {
		pollMs: Math.max(5, envMs('WAVE_VIEW_POLL_MS', 1000)),
		dismissGraceMs: envMs('WAVE_VIEW_DISMISS_GRACE_MS', DEFAULT_DISMISS_GRACE_MS),
		staleGraceMs: envMs('WAVE_VIEW_STALE_GRACE_MS', DEFAULT_STALE_GRACE_MS),
	};
}
```

#### Step 1B: Rewrite the loop and bottom entrypoint of `scripts/worker-view.ts`

Keep the imports at lines 1–10, and add `import { terminalText, viewerExitDecision, viewerState, viewerTimingsFromEnv } from '../lib/worker-view.ts';` (replace the existing line 10 import `import { terminalText, viewerState } from '../lib/worker-view.ts';`).

Replace `async function display(...)`'s body and the bottom `const { WAVE_VIEW_DB ... }` block with logic equivalent to:

- Open `const db = new DatabaseSync(path, { readOnly: true });`.
- Local state:
  - `let top: number | undefined, tail = 0, lastCall = 0;`
  - `let previous: string[] = [];`
  - `let dismissRequested = false;`
  - `let phaseKey = '';`
  - `let phaseStartedAt = Date.now();`
  - `const timings = viewerTimingsFromEnv();`
- `input` handler (`(data: Buffer) => void`):
  - Keep existing `g`, `G` / `\x1b[F`, `\x1b[A` / `k`, `\x1b[B` / `j`, and `\x03` lines exactly as they are.
  - Add: `if (key === '\r' || key === '\n' || key === 'q') dismissRequested = true;` (do **not** `process.exit` inside the event handler — let the loop exit cleanly so `finally` closes DB and restores raw mode).
- In `try`:
  - If `process.stdin.isTTY` → `process.stdin.setRawMode(true);`
  - **Always** call `process.stdin.on('data', input);` and `process.stdin.resume();` (not only when TTY, so piped stdin in tests works).
  - Keep `db.exec('PRAGMA busy_timeout=2000');` and the existing `query` preparation verbatim.
  - Inside `for (;;)`:
    - `const row = query.get(key);` → `if (!row) return;` (pruned; exit 0).
    - Compute `state` and `diagnosis` exactly as today (lines 36–39), with `const now = Date.now();`.
    - Update phase clock: `const currentPhase = `${state.label}|${state.viewer}`;` — if `currentPhase !== phaseKey`, set `phaseKey = currentPhase; phaseStartedAt = now;`.
    - Compute `const decision = viewerExitDecision({ label: state.label, viewer: state.viewer }, { elapsedInPhaseMs: now - phaseStartedAt, ...timings });`
    - If `dismissRequested` and `decision.reason !== 'terminal-close-state'`? **Decision:** allow Enter/`q` to close immediately for **any** state including `'Running'` (closing a viewer never stops the worker — `product.md`). So: `if (dismissRequested || decision.action === 'exit') return;` (place right after computing `decision`, **before** writing the screen — when `dismissRequested` is set you exit immediately; on timeout exit cleanly too).
    - Keep the existing rendering lines (live view refresh only when `state.timer`, `readProgress`/`draftLines` only when `state.timer` and `run_directory` string — copy lines 40–63 unchanged, adjusting `return true`/`return false` removals: delete line 46 `if (state.viewer === 'close') return true;` because `decision.action === 'exit'` already returned, and delete line 65 `if (state.viewer === 'dismiss') return false;` because `'dismiss'` now waits through the loop until its grace expires).
    - Append a countdown line to what you write on stdout: if `decision.reason === 'dismiss-grace'`, compute `const leftSec = Math.ceil((timings.dismissGraceMs - (now - phaseStartedAt)) / 1000);` and include `` `\nClosing in ${leftSec}s · press Enter or q to close now` `` in the string passed to `process.stdout.write` (for `stale-refresh-wait` you may show a neutral line or omit it; for `'Running'` show nothing extra). `Math.ceil` here is inside the TS runtime, not mental arithmetic.
    - Sleep before next iteration: `await sleep(Math.min(decision.delayMs, 250));`
      - Why `min(..., 250)`: guarantees that pressing Enter/`q` exits within ≤250 ms even when `dismissGraceMs` is 2 minutes, without needing a custom `Promise` race + event resolver. Simple and leak-free.
- In `finally`:
  - `process.stdin.off('data', input);`
  - `if (process.stdin.isTTY) { process.stdin.setRawMode(false); }`
  - `process.stdin.pause();`
  - `db.close();`
- Bottom of file:
  ```ts
  const { WAVE_VIEW_DB, WAVE_VIEW_KEY } = process.env;
  if (WAVE_VIEW_DB && WAVE_VIEW_KEY) {
    await display(WAVE_VIEW_DB, WAVE_VIEW_KEY).catch(() => {
      console.log('Viewer unavailable. Use /graph agents in the supervisor.');
    });
  }
  ```
  No `stdin.once('data')` block at the bottom. When `display` returns, no timers or listeners remain referenced (the 250 ms `sleep` promise has already resolved before `return`), so Node exits naturally with code `0`.

Note on `input` when dismissed during `sleep`: `dismissRequested` is set in the event callback; `sleep(250)` is pending — Node's event loop runs timers and stdin events while sleeping, so within ≤250 ms `sleep` resolves, loop top checks `dismissRequested` → `return` → `finally` removes `input` and pauses stdin → process exits 0.

#### Step 1C: Unit tests for `viewerExitDecision` in `test/worker-view.test.ts`

Add imports for `viewerExitDecision` from `'../lib/worker-view.ts'` (check existing import block at top of `test/worker-view.test.ts` and extend it). Cases:
1. `{ label: 'Saved — awaiting decision', viewer: 'close' }` with `{ elapsedInPhaseMs: 0 }` → `{ action: 'exit', ... }`.
2. `{ label: 'Cancelled', viewer: 'dismiss' }` with `{ elapsedInPhaseMs: 0, dismissGraceMs: 120_000 }` → `action: 'exit'`.
3. `{ label: 'Failed', viewer: 'dismiss' }` with `{ elapsedInPhaseMs: 119_999, dismissGraceMs: 120_000 }` → `action: 'wait'`, `delayMs <= 1` (e.g. `pollMs: 1000` gives `delayMs: 1`). With `elapsedInPhaseMs: 120_000` → `action: 'exit'`.
4. `{ label: 'Failed', viewer: 'dismiss' }` with `{ elapsedInPhaseMs: 0, dismissGraceMs: 0 }` → `action: 'exit'`.
5. `{ label: 'Failed', viewer: 'dismiss' }` with `{ elapsedInPhaseMs: 0 }` (defaults) → `wait`, and check that `viewerExitDecision(state, { elapsedInPhaseMs: 119_000 }).action === 'wait'` and `viewerExitDecision(state, { elapsedInPhaseMs: 120_000 }).action === 'exit'` (proves 120 000 ms default without duplicating magic numbers).
6. `{ label: 'Unknown', viewer: 'refresh' }` with `{ elapsedInPhaseMs: 599_999 }` → `'wait'`; `{ elapsedInPhaseMs: 600_000 }` → `'exit'`.
7. `{ label: 'Running', viewer: 'refresh' }` with `{ elapsedInPhaseMs: 10_000_000 }` → `'wait'`.

#### Step 1D: Child-process integration test `test/worker-view-exit.test.ts`

Create temp dir in `test` (`const dir = mkdtempSync(join(tmpdir(), 'wave-view-exit-')); t.after(() => rmSync(dir, { recursive: true, force: true }));`). Use `DatabaseSync` from `node:sqlite` and create exactly these tables (all columns read by the SQL in `scripts/worker-view.ts` — verified against `scripts/worker-view.ts:22-33`):

```sql
CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT, role TEXT, selected_model TEXT, current_task TEXT, run_directory TEXT, acpx_cancel_script TEXT, agentfs_session_id TEXT, last_activity_at TEXT, acpx_attempt_key TEXT, transport TEXT);
CREATE TABLE state (run_id TEXT PRIMARY KEY, status TEXT);
CREATE TABLE operations (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, node TEXT, round INTEGER, fix_iteration INTEGER, classifier_reason TEXT, created_at TEXT, slice_id TEXT);
CREATE TABLE runtime_attempts (attempt_key TEXT PRIMARY KEY, agent_id TEXT, run_id TEXT, operation_id TEXT, candidate_id TEXT, outcome_json TEXT, collection_failed_at TEXT, collection_notified_at TEXT, superseded_at TEXT, started_at TEXT);
CREATE TABLE runtime_decisions (attempt_key TEXT PRIMARY KEY, decision TEXT);
CREATE TABLE parked_advice (attempt_key TEXT PRIMARY KEY, state TEXT);
```

Note: `operations b` self-join in the viewer SQL uses `b.run_id, b.node, b.round, b.fix_iteration, b.status, b.classifier_reason, b.created_at, b.id, b.slice_id` — all present in `operations` DDL above. Insert `round=1, fix_iteration=0, node='implement', classifier_reason=NULL, created_at='2026-12-24T00:00:00.000Z'` on the operation row so the `LEFT JOIN operations b` predicate simply matches 0 blocker rows.

Spawn with `spawn(process.execPath, ['--experimental-strip-types', scriptPath], { env: { ...process.env, WAVE_VIEW_DB: dbPath, WAVE_VIEW_KEY: key, WAVE_VIEW_POLL_MS: '25', ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })`.
- `scriptPath` resolved via `fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url))`.
- Helper `waitForExit(child, timeoutMs)` returning `{ code, signal, stdout }` — attach listeners **immediately** after `spawn` (do not create a single shared `once('exit')` promise *after* sleeping, because the process may have already exited — instead create `const exited = new Promise<...>(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));` synchronously right after `spawn`, then `await Promise.race([exited, sleep(timeoutMs).then(() => null)])`, and in `t.after` `if (child.exitCode === null) child.kill('SIGKILL');` so a failing test never leaks a child process or hangs the test runner).
- Row setups:
  - (a) `'Rejected'` without candidate: `run.status = 'active'`, `operation.status = 'completed'`, `outcome_json = '{"kind":"exited","exitCode":0}'`, `candidate_id = NULL`, `runtime_decisions.decision = 'rejected'`. `workerLifecycle` (`lib/worker-lifecycle.ts:44`): `captured` is falsy (`candidateId` null), `attempt.decision` truthy → returns `show('Rejected', 'dismiss', false)`. With `WAVE_VIEW_DISMISS_GRACE_MS: '150'` expect `code === 0` within 3000 ms. (`row.kind` is `'exited'`, not `'failed'`, so `failureDiagnostic` is never called — keep it that way.)
  - (b) `'Cancelled'`: `run.status = 'cancelled'`, `operation.status = 'cancelled'`, `outcome_json = NULL`. With **no** `WAVE_VIEW_DISMISS_GRACE_MS` override, expect `code === 0` within 2000 ms.
  - (c) `'Running'`: `run.status = 'active'`, `operation.status = 'running'`, `outcome_json = NULL`. Note `viewerState` (`lib/worker-view.ts:26-30`) computes `workerLiveness` via `readProcessTable` and `turnEndFor(row.acpx_cancel_script)`: set `acpx_cancel_script` to a real path inside the temp dir, create `last_activity_at` as `new Date().toISOString()` (so `workerLiveness` hits the `< LAUNCH_GRACE_MS` branch and returns `{ state: 'alive' }` **before** calling `processes()` — see `lib/liveness.ts:44`! That makes it deterministic with no `ps` dependence!). Set `agent.run_directory = null` (since `state.timer` is true for `'Running'`, `scripts/worker-view.ts:47` checks `if (state.timer && typeof row.run_directory === 'string')` — with `run_directory` NULL it skips `refreshLiveView`/`readProgress`/`draftLines` cleanly!). Also `turnEndFor(...)` is evaluated in `viewerState` line 28 only when `liveness?.state === 'awaiting-collect'` — for `'alive'` it passes `liveness` directly. With `WAVE_VIEW_DISMISS_GRACE_MS: '100'` and `WAVE_VIEW_STALE_GRACE_MS: '100'`, assert child has **not** exited after 500 ms (`await sleep(500)` then check `child.exitCode === null && child.signalCode === null`), then `child.stdin.write('\n')` and await `exited` within 2000 ms → `code === 0`.
    - Also check `lib/live-stream.ts` `liveViewFor(key)` when `run_directory` is NULL: `liveViewFor` takes only `(key)` — it is an in-memory map lookup (verify by reading its 5-line function if curious; it does no file I/O without a prior `refreshLiveView` call).

### 4.2 US-002 — Close headless viewer tabs in `closeRunTabs`

#### Step 2A: Helper in `lib/worker-view.ts`

`viewerLabel` at `lib/worker-view.ts:12` is:
```ts
export function viewerLabel(view: Viewer): string {
	const id = createHash('sha256').update(JSON.stringify([view.db, view.key])).digest('hex').slice(0, 16);
	return `Wave ${view.role} ${id}`;
}
```
Add directly below it:

```ts
/** Exact Herdr viewer labels for the headless attempts in `agents`, mapped to the owning agent name. */
export function expectedHeadlessViewerLabels(
	dbPath: string,
	agents: readonly { name: string; transport?: string | null; role?: string | null; acpx_attempt_key?: string | null }[],
): Map<string, string> {
	const labels = new Map<string, string>();
	if (!dbPath) return labels;
	for (const agent of agents) {
		if (agent.transport !== 'headless') continue;
		if (typeof agent.role !== 'string' || !agent.role) continue;
		if (typeof agent.acpx_attempt_key !== 'string' || !agent.acpx_attempt_key) continue;
		labels.set(viewerLabel({ db: dbPath, key: agent.acpx_attempt_key, role: agent.role }), agent.name);
	}
	return labels;
}
```
(Verified: `present(ctx, runId, operationId, attempt.attemptKey, role)` at `index.ts:1341` is called with local `role` during dispatch (`index.ts:1764`), the exact same `role` and `attempt.attemptKey` (`acpx-attempt-key`) stored on `registerAgent` at `index.ts:1753` as `agents.role` and `agents.acpx_attempt_key`. The `session_start` recovery path passes `agent.role` at `index.ts:1963`. Therefore `viewerLabel({ db: dbPath, key: agent.acpx_attempt_key, role: agent.role })` is byte-identical to the open viewer's label.)

#### Step 2B: Update `herdr.ts` `closeRunTabs` (`herdr.ts:174-203`)

- Import `expectedHeadlessViewerLabels` from `./lib/worker-view.ts` at the top of `herdr.ts` (`import { expectedHeadlessViewerLabels } from "./lib/worker-view.ts";` — check for circular imports: `lib/worker-view.ts` imports `node:child_process`, `node:crypto`, `node:path`, `node:url`, `node:util`, `./liveness.ts`, `./turn-end.ts`, `./worker-lifecycle.ts`; **none** of those import `herdr.ts` — verify with `grep -rn "herdr.ts" extensions/pi-agent-wave/lib/liveness.ts extensions/pi-agent-wave/lib/turn-end.ts extensions/pi-agent-wave/lib/worker-lifecycle.ts` → must be empty. `herdr.ts` already imports `node:fs` only at line 1, so this adds no cycle. `test/worker-view.test.ts` and `herdr.ts` tests confirm it loads.)
- Signature:
  ```ts
  type CloseableAgent = Pick<FocusableAgent, "name" | "transport" | "tab_id"> & Partial<Pick<FocusableAgent, "role" | "acpx_attempt_key">>;

  export async function closeRunTabs(
      runId: string,
      agents: readonly CloseableAgent[],
      exec: CommandExecutor,
      options?: { viewerDbPath?: string },
  ): Promise<TabCleanup[]>
  ```
- Keep `recorded` (`herdr.ts:175`) and the `recorded` loop body (`:191-201`) unchanged in behavior.
- Compute `const viewerOwners = options?.viewerDbPath ? expectedHeadlessViewerLabels(options.viewerDbPath, agents) : new Map<string, string>();`.
- Early return: `if (!recorded.length && !viewerOwners.size) return [];` (replaces `if (!recorded.length) return [];`).
- List tabs once (existing `exec("herdr", ["tab", "list"])` in the `try` block). On failure (`catch`): keep returning failed `TabCleanup` rows for `recorded` as today, and **also** push failed rows for headless candidates whose viewer label could not be checked:
  `const failedReport = [...recorded.map(...as today)];` plus for each `agent` that produced a viewer label (iterate `agents` headless with `acpx_attempt_key` matching a key in `viewerOwners`), push `{ agentName: agent.name, tabId: "", outcome: "failed" as const, detail }` when `recorded` doesn't already include `agent.name`. Then `return failedReport;`.
- After the existing `for (const agent of recorded)` loop:
  - Track `const closedTabIds = new Set(report.filter(item => item.outcome !== 'absent').map(item => item.tabId));` — actually simpler: keep a `Set<string>` of `tab_id`s already visited in the `recorded` loop (add `seenTabIds.add(agent.tab_id)` in that loop, skipping closing a viewer tab whose `tab_id` is in `seenTabIds`). Even if an agent's recorded `tab_id` was `absent` in Herdr list, its `tab_id` wasn't in `tabs` anyway so viewer loop won't see it.
  - Build `const viewerTabs: { agentName: string; tab: ListedTab }[] = [];` by iterating `tabs` and looking up `viewerOwners.get(tab.label)` — if defined and `!seenTabIds.has(tab.tab_id)`, push `{ agentName, tab }` and add `tab.tab_id` to `seenTabIds` (protects against duplicate `tab_id` entries in `herdr tab list`).
  - For each `{ agentName, tab }` in `viewerTabs`, run the exact same `exec("herdr", ["tab", "close", tab.tab_id])` try/catch block as `recorded` (`closed.exitCode === 0 ? outcome: "closed" : outcome: "failed", detail`), pushing to `report`.
  - Return `report`.

#### Step 2C: Update call sites in `index.ts`

- `index.ts:844` in `closeEndedRunTabs`: change to `const tabs = await closeRunTabs(runId, graphStore.agents(runId), executor(pi), { viewerDbPath: graphStore.dbPath });`.
- `index.ts:874` in `collectRuntimeAttempt` orphaned-directory cleanup: change to `const tabCleanup = await closeRunTabs(runId, [agent], executor(pi), { viewerDbPath: graphStore.dbPath });`.
- Both pass full `AgentRow` objects (which have `role` and `acpx_attempt_key`), so TypeScript types match `CloseableAgent` without casting.

#### Step 2D: Tests to add in `test/run-tab-cleanup.test.ts`

Reuse the existing `fakeHerdr` helper (it already handles `tab list` and `tab close` and mutates its `tabs` array). Import `expectedHeadlessViewerLabels` / `viewerLabel` from `../lib/worker-view.ts`.
1. Headless-only run: `agents` has `{ name: 'w1', transport: 'headless', tab_id: null, role: 'implementer', acpx_attempt_key: RUN + ':op_1:0' }` and Herdr has one tab with `label = viewerLabel({ db: '/tmp/test-dg.db', key: RUN + ':op_1:0', role: 'implementer' })` plus an unrelated tab `{ label: 'Wave reviewer deadbeefdeadbeef' }` and `{ label: label + ' extra' }`.
   - Call `closeRunTabs(RUN, agents, herdr.exec, { viewerDbPath: '/tmp/test-dg.db' })`.
   - Assert `report` contains exactly one entry with `outcome: 'closed'`, `agentName: 'w1'`, `tabId` equal to the real viewer `tab_id`, and that only that one tab remains removed in `herdr.tabs` (the other two viewer-like tabs stay open).
2. Exact-label non-match: label differing by one hex char in hash → not closed, `report` has `outcome: 'absent'` or empty (specify exact behavior: viewer matching only iterates open tabs found by exact label, so a label not found in `tabs` produces **no** report entry for viewers — document this so tests don't assert an ambiguous `'absent'`). **Rule for implementation:** for viewer tabs, only push `report` entries for tabs actually found in `herdr tab list` (found → close and push `'closed'`/`'failed'`). If no matching viewer tab is open, push nothing for viewers. Write that exact rule in code and tests.
3. Mixed run with 1 `herdr` agent (label `${RUN}-op_a...`) and 1 `headless` agent (viewer label) → both closed, both in `report` once.
4. Without 4th options argument (`closeRunTabs(RUN, agents, herdr.exec)`) → old behavior preserved (headless-only returns `[]`).

### 4.3 US-003 — Stop stale supervisor messages on cancel/decide

#### Step 3A: Changes in `lib/supervisor-messages.ts`

Read the top 100 lines of `lib/supervisor-messages.ts` first so you see `Entry`, `MessengerOptions`, and the private field declarations (`entries`, `lapsed`, `session`, `compacting`, `ackTimeoutMs`, `dropRetryMs`, `now`, `advice`).

1. Add field `private currentPredicate: (details: SupervisorMessageDetails) => boolean = () => true;` to `SupervisorMessenger` (do **not** clear it in `reset()`).
2. Add private helper:
   ```ts
   private isCurrentMessage(entry: Entry): boolean {
       try { return this.currentPredicate(entry.message.details); } catch { return false; }
   }
   ```
3. Add public methods (place them right after `reset()`):
   ```ts
   /** Supplies the store-backed currency check used before any entry is (re)sent. Survives reset(). */
   setCurrentPredicate(predicate: (details: SupervisorMessageDetails) => boolean): void {
       this.currentPredicate = predicate;
   }

   /** Drops matching entries from both entries and lapsed without confirming them to the store. */
   cancelWhere(predicate: (message: SupervisorMessage) => boolean): number {
       let cancelled = 0;
       for (const [key, entry] of [...this.entries]) {
           if (!predicate(entry.message)) continue;
           if (this.discard(key, entry)) cancelled++;
       }
       for (const [key, entry] of [...this.lapsed]) {
           if (!predicate(entry.message)) continue;
           if (this.discard(key, entry)) cancelled++;
       }
       return cancelled;
   }

   /** Removes an entry from both maps, stops its timer, and releases any submit waiter as not-acknowledged. */
   private discard(key: string, entry: Entry): boolean {
       let removed = false;
       if (this.entries.get(key) === entry) { this.entries.delete(key); removed = true; }
       if (this.lapsed.has(key)) { this.lapsed.delete(key); removed = true; }
       if (entry.timer) clearTimeout(entry.timer);
       entry.timer = undefined;
       const waiter = entry.ackWaiter;
       entry.ackWaiter = undefined;
       waiter?.("not-acknowledged");
       return removed;
   }
   ```
   Note: `entry.ackWaiter` is only assigned on `Entry` objects that go through the promise branch of `dispatch` (line 306). The wrapper at line 307 itself clears `entry.ackWaiter` and `entry.timer` when invoked — calling `waiter?.(...)` after setting `entry.ackWaiter = undefined` still invokes that wrapper closure, which is safe (it clears the timer id again and calls `resolve`). Verify `Entry.timer` and `Entry.ackWaiter` field types in `lib/supervisor-messages.ts` top (`timer?: ReturnType<typeof setTimeout>` or `NodeJS.Timeout` — keep assignment `entry.timer = undefined;` compatible with its declared type).

4. Guard `dispatch(entry)` (`lib/supervisor-messages.ts:283`):
   At the very top of `private dispatch(entry: Entry): Promise<SubmissionResult>` (after `const key = entry.message.details.deliveryKey;` and `const session = this.session;`), add:
   ```ts
   if (!this.isCurrentMessage(entry)) {
       this.discard(key, entry);
       return Promise.resolve("not-acknowledged");
   }
   ```
   Put this **before** both the `!session` check and `session.send`. Now `submit` → `dispatch` and `release` → `dispatch` and `resubmit` → `dispatch` can never send a stale entry to `session.send`.

5. Guard `release()` (`:411-416`):
   ```ts
   private release(): void {
       for (const [key, entry] of [...this.entries]) {
           if (entry.state !== "held") continue;
           if (!this.isCurrentMessage(entry)) { this.discard(key, entry); continue; }
           void this.dispatch(entry);
       }
   }
   ```
6. Guard `messageStart` lapsed branch (`:345-348`):
   ```ts
   if (!entry) {
       const lapsedEntry = this.lapsed.get(key);
       if (!lapsedEntry) return;
       if (!this.isCurrentMessage(lapsedEntry)) { this.discard(key, lapsedEntry); return; }
       this.lapsed.delete(key);
       entry = lapsedEntry;
       this.entries.set(key, entry);
   }
   ```
7. Fix `resubmit` resurrection trap (`:390-398`):
   Replace `if (result === "not-acknowledged" && !this.entries.has(key)) {` block body so that before inserting into `this.entries` it checks `if (!this.isCurrentMessage(lapsed)) { this.discard(key, lapsed); return; }`. Full replacement block:
   ```ts
   if (result === "not-acknowledged" && this.entries.get(key) !== entry) {
       const lapsed = this.lapsed.get(key) ?? entry;
       if (!this.isCurrentMessage(lapsed)) { this.discard(key, lapsed); return; }
       lapsed.drops = Math.max(lapsed.drops, 2);
       lapsed.state = "held";
       this.lapsed.delete(key);
       this.entries.set(key, lapsed);
       this.session?.notify(`${summaryLine(entry.message.content, entry.message.details)}: waiting for you; it is sent with your next prompt`);
   }
   ```
8. Fix `filterContext` non-current branch (`:229-236`):
   ```ts
   if (details && !current(details)) {
       const entry = this.entries.get(details.deliveryKey) ?? this.lapsed.get(details.deliveryKey);
       if (entry) this.discard(details.deliveryKey, entry);
       else if (this.lapsed.has(details.deliveryKey)) this.lapsed.delete(details.deliveryKey);
       return false;
   }
   ```
   Note on existing tests: `filterContext` previously resolved `ackWaiter('held')`. Check `grep -n '"held"' test/supervisor-messages.test.ts` — if an existing test asserts `await promise` equals `'held'` after `filterContext` drops a non-current entry, update only that expectation to `'not-acknowledged'` and note why in a test comment (`discard` must not look like an operator hold that `release()` would later re-send). Keeping resolution `'not-acknowledged'` is deliberate: `held` entries are released on next user prompt, which is exactly what we are eliminating.

#### Step 3B: Store method and SQL filter in `store.ts`

1. Add method on `GraphStore` right after `markCollectionNotified` (`store.ts:2070-2075`):
   ```ts
   markRunCollectionNotified(runId: string): number {
       return this.transaction(() => {
           const result = this.db.query("UPDATE runtime_attempts SET collection_notified_at=COALESCE(collection_notified_at,?) WHERE run_id=? AND collection_notified_at IS NULL").run(this.iso(), runId);
           return Number(result.changes);
       });
   }

   /** Reconciles leftover pending/running operation rows of a run that is already marked cancelled. */
   reconcileCancelledRunOperations(runId: string, reason: string): number {
       return this.transaction(() => {
           const now = this.iso();
           const running = this.db.query<{ id: string; agent_id: string | null }, [string]>(
               "SELECT id,agent_id FROM operations WHERE run_id=? AND status IN ('pending','running')"
           ).all(runId);
           for (const operation of running) {
               this.db.query("UPDATE operations SET status='cancelled',last_error=COALESCE(last_error,?),finished_at=COALESCE(finished_at,?) WHERE id=?").run(reason, now, operation.id);
               if (operation.agent_id) this.db.query("UPDATE agents SET status='cancelled',last_activity_at=? WHERE id=? AND status='running'").run(now, operation.agent_id);
           }
           this.db.query("UPDATE runtime_attempts SET collection_notified_at=COALESCE(collection_notified_at,?) WHERE run_id=? AND collection_notified_at IS NULL").run(now, runId);
           return running.length;
       });
   }
   ```
   - Check `store.db.query<T, P>` generic parameter order against an existing call in `store.ts` (e.g. `store.ts:2106` is `this.db.query<{ run_id: string; ... }, string[]>(...)` — match that exact generic convention and `.all(param)` / `.run(...)` signatures so `tsc` passes).
   - `UPDATE agents SET status, last_activity_at` does **not** list `agents_acpx_identity_update`'s columns (`transport, herdr_agent, tab_id, herdr_pane_id, acp_agent, acpx_record_id, acpx_session_id, acpx_state, acpx_attempt_key, agentfs_session_id, agentfs_db_path, acpx_cancel_script`) so SQLite's `BEFORE UPDATE OF ...` trigger does **not** fire — and add a test asserting `agents.status` changes without trigger error.
2. Update `pendingCollectionNotifications` SQL (`store.ts:2110`):
   Replace the exact line:
   ` WHERE a.run_id IN (${placeholders}) AND (a.outcome_json IS NOT NULL OR a.collection_failed_at IS NOT NULL) AND a.superseded_at IS NULL AND a.collection_notified_at IS NULL`
   with (same indentation, template literal preserved):
   ` WHERE a.run_id IN (${placeholders}) AND (a.outcome_json IS NOT NULL OR a.collection_failed_at IS NOT NULL) AND a.superseded_at IS NULL AND a.collection_notified_at IS NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.id=a.run_id AND r.status != 'cancelled') AND NOT EXISTS (SELECT 1 FROM runtime_decisions d WHERE d.attempt_key=a.attempt_key)`
   All other lines of `pendingCollectionNotifications` (`ORDER BY a.started_at,a.attempt_key`, `.all(...runIds).map(...)`, generics) stay identical.

#### Step 3C: Wire into `index.ts`

- In `attachMessenger(pi, ctx)` (`index.ts:946-948`), after `supervisorMessenger.attach(messengerSessionFor(pi, ctx));`, add:
  ```ts
  supervisorMessenger.setCurrentPredicate((details) => {
      try {
          const { owner, sessionId } = collectorOwnerOf(ctx);
          const owns = (runId: string) => owner === autoCollectorOwner && (sessionId !== null
              ? getStore().getRun(runId).supervisor_session_id === sessionId : identitylessRunsThisProcess.has(runId));
          return currentMessage(getStore(), details, owns);
      } catch { return false; }
  });
  ```
  Check `getStore` visibility at `index.ts:946`: `const getStore = () => (store ??= new GraphStore());` is declared at `index.ts:1337` as a `const` **inside** the default-exported extension function scope! `attachMessenger` is a module-level function (`index.ts:946`) outside that scope — so `getStore` at `index.ts:946` would be an **out-of-scope reference error**!
  - Check: how does `index.ts:1973` `pi.on('context')` access `getStore()`? Because `pi.on('context', ...)` at line 1973 is registered **inside** the extension factory function (which starts around `export default function ...`), where `getStore` is in scope, whereas `attachMessenger` at line 946 is outside.
  - Correct way to avoid scope mistakes: inside the extension factory (right next to `pi.on('context', ...)` at `index.ts:1973`), set the predicate once with the exact same `getStore()` closure:
    ```ts
    supervisorMessenger.setCurrentPredicate((details) => {
        try {
            const ctx = currentExtensionContext; // or use a module-level holder updated on session_start
            ...
        }
    });
    ```
    Even simpler and cleaner: compute `owns` using `autoCollectorOwner` without `ctx`! Look at `index.ts:1975-1976`: `owns` requires `owner === autoCollectorOwner && (sessionId !== null ? run.supervisor_session_id === sessionId : identitylessRunsThisProcess.has(runId))`. Inside the extension factory at line ~1973, `pi` events pass `ctx`; store the latest session owner info in module-level variables updated in `session_start` (`index.ts:1944`):
    ```ts
    let currentSupervisorSessionId: string | null | undefined = undefined;
    // inside session_start after `const session = ctx.sessionManager?.getSessionId?.();`:
    currentSupervisorSessionId = session ?? null;
    // inside pi.on('context') or a session event where ctx is fresh, also keep it updated; and in setCurrentPredicate use:
    supervisorMessenger.setCurrentPredicate((details) => {
        try {
            const runId = details.runId;
            if (!runId || !details.deliveryKey) {
                // Non-run-scoped messages (e.g. command messages without attemptKey) keep existing behavior:
                return details.kind === 'worker-result' || details.kind === 'worker-result-failed' ? false : true;
            }
            if (autoCollectorOwner === null) return false;
            if (currentSupervisorSessionId !== undefined) {
                return currentMessage(getStore(), details, (id) => getStore().getRun(id).supervisor_session_id === currentSupervisorSessionId);
            }
            return currentMessage(getStore(), details, (id) => identitylessRunsThisProcess.has(id));
        } catch { return false; }
    });
    ```
    Place `supervisorMessenger.setCurrentPredicate(...)` right before `pi.on('context', ...)` at `index.ts:1973` where `getStore` IS in scope (`const getStore` is in the enclosing factory closure). Set `currentSupervisorSessionId` in `session_start` (`index.ts:1949-1950` already computes `const session = ctx.sessionManager?.getSessionId?.();` — set `currentSupervisorSessionId = session ?? null;` there) and on `session_shutdown` (`index.ts:1987`) leave it or reset (resetting predicate isn't needed since `entries` is cleared on shutdown). For `details.kind === 'worker-result'` / `'worker-result-failed'` all real messages carry `runId` (`auto-collect.ts:477` `identity` always includes `runId`), so the early-return branch only guards malformed input.
- In `cancelRunWorkers` (`index.ts:604`):
  Find:
  ```ts
  const result = graphStore.cancelRunningOperations(runId, failed.length ? `${reason}; ${failed.map(item => item.agentName).join(", ")} could not be confirmed stopped` : reason);
  ```
  Right **after** that line, insert:
  ```ts
  graphStore.markRunCollectionNotified(runId);
  supervisorMessenger.cancelWhere((message) => message.details.runId === runId);
  ```
  (`supervisorMessenger` is module-level at `index.ts:940` — in scope inside `cancelRunWorkers`.)

### 4.4 US-004 — Surface uncollected finished results in `renderStatus` (`commands.ts`)

- Imports to add at top of `commands.ts`: `import { existsSync } from 'node:fs';`, `import { dirname, join } from 'node:path';`, and extend line 10 `import { ORPHAN_RECOVERY, readProcessTable, runLiveness } from './lib/liveness.ts';` to include `workerLiveness` (`import { ORPHAN_RECOVERY, readProcessTable, runLiveness, workerLiveness } from './lib/liveness.ts';`).
- Export helper in `commands.ts` above `renderStatus`:

  ```ts
  export interface UncollectedFinishedOperation {
      readonly operationId: string;
      readonly node: string;
      readonly agentName: string;
      readonly attemptKey: string;
      readonly evidence: 'result-file-present' | 'worker-process-gone';
  }

  export function uncollectedFinishedOperations(
      store: GraphStore,
      runId: string,
      options: { processes?: () => readonly string[] | null; nowMs?: number } = {},
  ): UncollectedFinishedOperation[] {
      const out: UncollectedFinishedOperation[] = [];
      const agents = store.agents(runId);
      const processes = options.processes ?? readProcessTable;
      const nowMs = options.nowMs ?? Date.now();
      for (const operation of store.operations(runId, true)) {
          if (operation.status !== 'running') continue;
          const attempt = store.runtimeAttemptByOperation(operation.id);
          if (!attempt || attempt.outcome || attempt.supersededAt) continue;
          if (store.collectionState(attempt.attemptKey).failedAt !== null) continue;
          const agent = agents.find((row) => row.id === attempt.agentId && row.acpx_attempt_key === attempt.attemptKey);
          if (!agent || typeof agent.acpx_cancel_script !== 'string' || !agent.acpx_cancel_script) continue;
          const resultPath = join(dirname(agent.acpx_cancel_script), 'worker-result.json');
          if (existsSync(resultPath)) {
              out.push({ operationId: operation.id, node: operation.node, agentName: agent.name, attemptKey: attempt.attemptKey, evidence: 'result-file-present' });
              continue;
          }
          const liveness = workerLiveness(agent, processes, nowMs);
          if (liveness.state === 'orphaned') {
              out.push({ operationId: operation.id, node: operation.node, agentName: agent.name, attemptKey: attempt.attemptKey, evidence: 'worker-process-gone' });
          }
      }
      return out;
  }
  ```
  Verify `store.runtimeAttemptByOperation` returns an object with `agentId`, `attemptKey`, `outcome`, `supersededAt` — check its definition (`grep -n "runtimeAttemptByOperation(" extensions/pi-agent-wave/store.ts`): if its return type is `RuntimeAttempt` (camelCase fields `agentId`, `attemptKey`, `outcome`, `supersededAt` — as used at `lib/auto-collect.ts:265-267` `attempt.outcome`, `attempt.supersededAt`, `attempt.agentId`, `attempt.attemptKey` — yes, `auto-collect.ts:265-267` uses those exact camelCase properties, so they are verified!). And `operation.id`, `operation.status`, `operation.node` are verified by `auto-collect.ts:264-265` and `commands.ts:112-117`.

- In `renderStatus` (`commands.ts:77`), pass `{ processes: options.processes }` and append the section just before `return lines.join('\n')` (find the exact `return` line at the end of `renderStatus` and insert right before it):
  ```ts
  const uncollected = uncollectedFinishedOperations(store, runId, { processes: options.processes });
  if (uncollected.length > 0) {
      lines.push("", "uncollected worker results (finished; not captured automatically by this session):");
      for (const item of uncollected) {
          lines.push(`${item.operationId} | node=${item.node} | agent=${item.agentName} | evidence=${item.evidence} | next=call delegate_graph with op="collect" runId="${runId}" operationId="${item.operationId}", then review and op="decide"`);
      }
  }
  ```

### 4.5 US-006 — Recovery script `scripts/reconcile-stale-wave-state.ts`

Keep the script small (~180–250 lines), readable, and built entirely on public APIs:

1. Imports:
   - `import { DatabaseSync } from 'node:sqlite';` (read-only dry-run connection)
   - `import { existsSync } from 'node:fs';`, `import { dirname, join, resolve } from 'node:path';`, `import { spawnSync } from 'node:child_process';`
   - `import { GraphStore, DEFAULT_DB_PATH } from '../store.ts';` (both `GraphStore` and `DEFAULT_DB_PATH` are exported — `DEFAULT_DB_PATH` confirmed at `store.ts:65`)
   - `import { closeRunTabs, type CommandExecutor, type ExecResult } from '../herdr.ts';`
2. Pure plan builder `planReconcile(db: DatabaseSync, options)` (shared by dry-run and pre-apply validation — testable directly):
   - Query target runs: `SELECT id, status, supervisor_session_id FROM runs` filtered by `runIds` if `options.runIds?.length`.
   - For each run:
     - `runsToReconcile` (for cancellation reconciliation): runs with `status === 'cancelled'` that either have `operations` in `('pending','running')` or have `runtime_attempts` with `collection_notified_at IS NULL`.
     - `cancelOperationsPlanned`: count of `operations` rows of those runs with `status IN ('pending','running')`.
     - `uncollectedResults`: rows from `runtime_attempts` joined to `operations` and `agents` with `outcome_json IS NULL`, `superseded_at IS NULL`, `run.status` in `('active','awaiting_user','deferred','blocked')`, and (`worker-result.json` exists in `dirname(acpx_cancel_script)` → `hasResultFile: true`, or worker process gone per read-only liveness check if desired — for the script's dry-run report keep it simple and truthful: report all unsettled non-superseded attempts on non-cancelled runs with their real `hasResultFile` boolean so nothing is hidden). Do **not** auto-collect any of them.
     - `tabsClosed` (planned in dry-run, executed in apply): Herdr tabs matching `viewerLabel` of headless agents on target runs that are `cancelled`/`terminal` **or** whose attempt already has `outcome_json IS NOT NULL`. Compute labels with `expectedHeadlessViewerLabels(dbPath, agents)` filtered by those attempt statuses, and match `tabs` from `exec(herdrBin, ['tab', 'list'])` by **exact** `tab.label` equality. In dry-run mode `exec` may only be called with `['tab', 'list']`.
3. Apply phase (`options.apply === true` only):
   - Validate: if any explicitly named `options.runIds` run has `status === 'active'`, push an error string into `report.errors`, skip that run completely, and make CLI exit code `1`.
   - `const store = GraphStore.openForReconciliation(options.dbPath);` only for actionable work after the read-only plan. Use the existing schema without migrations or unrelated startup recovery. Recheck cancellation under the write lock and revalidate the run, attempt and exact tab ID/label immediately before each close.
   - For each cancelled target run: call `store.reconcileCancelledRunOperations(runId, 'reconciled by reconcile-stale-wave-state')` (added in §4.3 Step 3B — handles leftover `pending`/`running` operations even when `runs.status` was already `'cancelled'`, plus marks `collection_notified_at` and never touches ACPX provenance columns). For cancelled runs where `cancelRunningOperations` would be better? `reconcileCancelledRunOperations` already covers both pending/running operations and notification timestamps idempotently without touching `state.status` (already `'cancelled'`). Do not call `settleRuntimeAttempt` or fabricate `outcome_json`.
   - Close planned viewer tabs: for each exact-match viewer tab, call `exec(herdrBin, ['tab', 'close', tab_id])`; only if `exitCode === 0` push to `report.tabsClosed`. Collect any non-zero `stderr` into `report.errors`.
   - Retain a JSON summary of what apply did via `store.retainRunEvidence(runId, 'reconcile-stale-wave-state.json', JSON.stringify(..., null, 2) + '\n')` for each run touched (note: `retainRunEvidence` overwrites the same filename on repeated runs — to preserve each apply run's audit trail use a unique name `reconcile-stale-wave-state-${Date.now()}.json` and also print the path in stdout).
   - Close the store connection cleanly in `finally` via `store.close()` (`GraphStore.close(): void` exists at `store.ts:3400`) and set `process.exitCode = report.errors.length > 0 ? 1 : 0` instead of calling `process.exit`.
4. CLI entrypoint guard so tests can `import { reconcileStaleWaveState } from '../scripts/reconcile-stale-wave-state.ts'` without executing the CLI on import:
   ```ts
   if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
       // parse argv -> call reconcileStaleWaveState(...) -> print JSON -> set process.exitCode
   }
   ```
   (Use `import { fileURLToPath } from 'node:url';`.)

---

## 5. Consolidated test plan and fixtures

### 5.1 Rules for every store-backed test

- Pass an explicit scratch DB path inside a `mkdtempSync(join(tmpdir(), ...))` directory and register cleanup with `t.after(() => ...)` — see how `test/run-tab-cleanup.test.ts` or `test/store.test.ts` creates temporary stores and copies its pattern.
- Never reference `~/.local/share/delegate-graph` in tests.
- When creating `runtime_attempts` rows in a store test, use `GraphStore`'s public methods (or `delegate_graph` tool calls via the extension's registered handler, as `test/run-tab-cleanup.test.ts` / `test/auto-collect.test.ts` do) so invariants (FKs, triggers, required columns) are satisfied. Read the helper `makeRun`/`setup` functions at the top of `test/run-tab-cleanup.test.ts` and reuse them rather than hand-writing `INSERT INTO runtime_attempts` unless you list every `NOT NULL` column.

### 5.2 Minimum focused test commands (from `extensions/pi-agent-wave/`)

Run each command after the corresponding story, and the whole block at the end:

```sh
scripts/test-isolated.sh test/worker-view.test.ts test/worker-view-exit.test.ts test/worker-lifecycle.test.ts
scripts/test-isolated.sh test/run-tab-cleanup.test.ts
scripts/test-isolated.sh test/supervisor-messages.test.ts test/stale-run-notifications.test.ts test/auto-collect.test.ts test/parked-advice.test.ts
scripts/test-isolated.sh test/reconcile-stale-wave-state.test.ts
npm run typecheck
```

Then the **full suite** (from `extensions/pi-agent-wave/`):
```sh
scripts/test-isolated.sh
npm run typecheck
```
The full suite must finish with 0 failures (opt-in live-provider or Herdr-dependent skips reported by the suite itself are expected and must be reported honestly with exact counts — never claim "all passed" if tests failed or were skipped beyond the suite's own opt-in skips).

### 5.3 Regression tests that must pass UNCHANGED

- `test/worker-lifecycle.test.ts` — proves we did not change `workerLifecycle` outputs.
- Existing cases in `test/run-tab-cleanup.test.ts` — proves herdr `tab_id` / `${runId}-` ownership protection still holds.
- Existing cases in `test/supervisor-messages.test.ts` — except at most the single expectation about `ackWaiter` result `'held'` after `filterContext` non-current removal (see §4.3 Step 3A item 8; if you change it, note it explicitly in your final report).

---

## 6. Operator runbook for the live machine (`~/.local/share/delegate-graph`)

**Who runs this:** the human operator (or an agent explicitly asked by the operator to run it). **When:** only after all Quality Gates in §7 pass. None of the steps below are performed automatically by tests.

### Step 1 — Verify clock and make a safe SQLite backup

Run:
```sh
date '+%Y-%m-%d %H:%M:%S %Z'
DB="$HOME/.local/share/delegate-graph/delegate-graph.db"
BACKUP="$HOME/.local/share/delegate-graph/delegate-graph.db.bak-$(date +%Y%m%d-%H%M%S)"
/usr/bin/sqlite3 "$DB" ".backup '$BACKUP'"
ls -lh "$DB" "$BACKUP"
```
`/usr/bin/sqlite3` was verified present on this machine. SQLite's online `.backup` is safe even with WAL readers and produces a single consistent snapshot file. Confirm `$BACKUP` size is non-zero and comparable to `$DB` before proceeding.

### Step 2 — Deploy the updated extension code for Pi

Wave is loaded by Pi from its settings entry (`~/.pi/agent/settings.json` — in this machine it points to `/Users/davidepugliese/projects/pi-agent-wave-new-design/...`). Confirm with:
```sh
grep -n "pi-agent-wave" ~/.pi/agent/settings.json
```
The updated TypeScript extension is picked up by **new** Pi processes; already-running Pi TUI sessions keep their already-loaded in-memory code until restarted (`/new` inside a session resets session state and **changes `session_id`**, which orphans that session's active runs from its new collector — warn the operator: before running `/new`, either finish/cancel active runs or know they will appear under `uncollected worker results` in `op=status`).

### Step 3 — Dry-run the reconciliation script (read-only)

From `/Users/davidepugliese/projects/pi-agent-wave-new-design/extensions/pi-agent-wave`:
```sh
node --experimental-strip-types scripts/reconcile-stale-wave-state.ts
```
Inspect the printed JSON `report`:
- `mode` must be `"dry-run"`.
- Check `runsToReconcile`, `cancelOperationsPlanned`, `tabsClosed` (planned tab labels — must all start with `Wave ` and match exact attempt viewer labels).
- Note the `uncollectedResults` list (`runId`, `operationId`, `hasResultFile`).

Verify DB file was not modified by dry-run: the backup timestamp/checksum check `md5 -q "$DB"` before and after dry-run should match (or check `mtime` with `stat -f '%m' "$DB"`).

### Step 4 — Collect uncollected finished results first (before cancelling or aborting old runs)

**Order matters:** do **not** cancel or `resolve abort` a run that has uncollected worker results on disk before collecting them, or you will discard real work.

In an interactive Pi session with Wave loaded, for each item in `uncollectedResults` with `hasResultFile: true` (currently 2 attempts in `awaiting_user` runs — look up their exact current IDs with the SQL query in §1.2, never from memory):

Call the tool `delegate_graph` with:
```json
{ "op": "collect", "runId": "<RUN_ID>", "operationId": "<OPERATION_ID>" }
```
- Inspect the returned `decisionBrief` and bounded retained answer. Both currently known rows have `operations.status = 'running'` so `op=collect` passes the `index.ts:1791` registration check and runs `delegate.ts -- wait` to write the runtime settlement into Wave (`collectRuntimeAttempt`, `index.ts:857-928`).
- If `op=collect` reports the private run directory was already removed or settlement evidence is missing, record its returned `reason` verbatim in the operator log — do **not** hand-craft `outcome_json` in SQL.
- After `op=collect`, call `delegate_graph` with `op="status"` and `runId` and follow the decision path for that node (`op="decide"` for review/coding candidates per Wave's rules — candidate acceptance remains a human/supervisor decision; this runbook never auto-accepts). If the run is `awaiting_user`, `delegate_graph` `op="resolve"` with `decision: "retry"`, `"defer"`, or `"abort"` is only for a **parked** run (`awaiting_user`/`deferred`/`blocked`) and requires `decision` + `runId` — choose deliberately based on whether you want to finish that old run at all.

### Step 5 — Cancel genuinely dead old `active` runs and apply DB/tab reconciliation

For the 3 `active` runs left from Dec 14–17 (find them with `SELECT id, created_at FROM runs WHERE status='active'` — verify `ps -Ao command=` shows **no** worker processes for their attempt directories before cancelling):

Call `delegate_graph` with:
```json
{ "op": "cancel", "runId": "<STALE_ACTIVE_RUN_ID>", "reason": "orphaned run from ended session 2026-12-14..17; no worker processes alive" }
```
With US-002 and US-003 in place, that call now also closes its open viewer tabs, clears `SupervisorMessenger` entries, and marks collection notifications notified.

Then apply the script to clean up any leftover `pending`/`running` operation rows on already-`cancelled` runs and any leftover exact-match viewer tabs:
```sh
node --experimental-strip-types scripts/reconcile-stale-wave-state.ts --apply
```
Exit code should be `0` and `report.errors` should be `[]`.

### Step 6 — Verify on the live database (read-only)

Run:
```sh
/usr/bin/sqlite3 -readonly "$DB" "SELECT r.status, o.status, COUNT(*) FROM operations o JOIN runs r ON r.id=o.run_id WHERE o.status IN ('running','pending') GROUP BY r.status, o.status;"
/usr/bin/sqlite3 -readonly "$DB" "SELECT r.status, COUNT(*) FROM runtime_attempts a JOIN runs r ON r.id=a.run_id WHERE a.collection_notified_at IS NULL AND a.outcome_json IS NOT NULL AND a.superseded_at IS NULL GROUP BY r.status;"
herdr tab list
```
Expected results:
- The first query shows `pending`/`running` operations only for runs that are legitimately open/decided later — **zero** `cancelled` runs in the left column.
- The second query (unnotified settled attempts) is either empty or only rows belonging to non-cancelled runs whose decision/delivery is still pending — **zero** rows for `cancelled` runs.
- `herdr tab list` shows no leftover viewer tabs (`label` starting `Wave `) for cancelled/terminal runs. Close any remaining old viewer processes that predate the fix by pressing Enter in their tab — after this PRD, newly spawned viewers close on their own.

---

## 7. Functional requirements summary

- **FR-1:** `viewerExitDecision` is a pure function implementing the exact state→exit policy in §4.1 (Story US-001).
- **FR-2:** `scripts/worker-view.ts` exits with code 0 on capture/cancelled immediately, on dismiss after `WAVE_VIEW_DISMISS_GRACE_MS` (default 120 000 ms) or on Enter/`q`, and on non-running refresh states after `WAVE_VIEW_STALE_GRACE_MS` (default 600 000 ms); no post-loop stdin block remains (Story US-001).
- **FR-3:** `closeRunTabs` closes open headless viewer tabs by exact `viewerLabel` match when given `viewerDbPath`, in addition to existing owned herdr `tab_id` tabs; `index.ts` passes `graphStore.dbPath` at both call sites (Story US-002).
- **FR-4:** `SupervisorMessenger` never dispatches non-current messages from `submit`, `release`, `resubmit`, `endCompaction`, or `messageStart` lapsed adoption; `cancelWhere` purges both `entries` and `lapsed`; non-current entries never call `confirm` nor resurrect into `held` (Story US-003).
- **FR-5:** `GraphStore.markRunCollectionNotified` and `reconcileCancelledRunOperations` exist, are transactional and idempotent, never touch ACPX provenance columns, and `pendingCollectionNotifications` SQL excludes cancelled runs and attempts present in `runtime_decisions` (Story US-003).
- **FR-6:** `cancelRunWorkers` marks the run's collection notifications notified and cancels its `supervisorMessenger` entries immediately on cancel (Story US-003).
- **FR-7:** `op=status` (`renderStatus`) lists unsettled, finished attempts (`worker-result.json` present or `workerLiveness` `'orphaned'`) under a clearly labeled `uncollected worker results` section with exact `runId` and `operationId` for explicit `op=collect`, and omits still-running workers (Story US-004).
- **FR-8:** `product.md` and `specification.md` describe the new viewer dismissal timeouts and cross-session uncollected-result `op=status` behavior without contradicting old `"failures stay visible until dismissed"` prose (Story US-005).
- **FR-9:** `scripts/reconcile-stale-wave-state.ts` is dry-run by default (read-only DB handle, zero `herdr tab close` calls), mutates nothing on `active` runs, never fabricates `outcome_json` or `acpx_state`, and closes only exact-label-matched viewer tabs via non-shell `exec` (Story US-006).

## 8. Quality Gates (Definition of Done — all required before reporting done)

- [x] All checkboxes in US-001 … US-006 above are checked (edit this file's checkboxes from `[ ]` to `[x]` as you complete each one, and record focused test counts next to US-005/US-006 in your final report).
- [x] `cd /Users/davidepugliese/projects/pi-agent-wave-new-design/extensions/pi-agent-wave && scripts/test-isolated.sh` passes (0 failed tests; report exact pass/skip counts from TAP output).
- [x] `cd /Users/davidepugliese/projects/pi-agent-wave-new-design/extensions/pi-agent-wave && npm run typecheck` passes with exit code 0.
- [x] Forbidden-change audit on the git diff (`cd /Users/davidepugliese/projects/pi-agent-wave-new-design && git diff`) passes every item:
  - [x] `git diff -- extensions/pi-agent-wave/lib/worker-lifecycle.ts` is empty.
  - [x] No `as any`, `@ts-ignore`, or `eslint-disable` added in source files.
  - [x] No SQL in script or store code updates `acpx_state` or any ACPX identity column (`agents_acpx_identity_update` columns untouched).
  - [x] No script code writes `operations.status = 'completed'` or hand-crafts `runtime_attempts.outcome_json`.
  - [x] No `child_process.exec` with string-built shell commands to `herdr` (`shell: false` / argument arrays only).
- [x] `product.md`, `specification.md` updated; `grep -n "failures stay visible until dismissed" product.md specification.md` is empty.
- [x] No unrequested git commit or push performed; live `~/.local/share/delegate-graph/delegate-graph.db` was **not** touched during development or tests (runbook §6 is executed only by/for the operator).
