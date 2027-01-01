# PRD: Configurable byte-budget read policy (replace the `/8` read cap)

Status: approved by operator decisions (scope = ordinary VM + adaptive `reads=8` ceilings; default = 128 KiB = 131072 bytes; repeat policy = 0-byte exact replay, justified rereads within byte budget, warn-then-non-fatal-block on zero-novelty streak). Plan-of-record section: `specification.md` §"Worker read budget policy".

## 1. Problem and current limits

Wave caps how much frozen source text a VM worker can read with an attempt-wide count of **8 slices**, even though each slice is at most 8192 characters (8 × 8192 ≈ 64 KiB of characters at most):

1. **Legacy broker `indexed` fallback** (`scripts/vm_broker.py` `_proposal`):
   - `append_slice(item, source, slices, seen)` raises `ValueError('invalid or exhausted VM snapshot read')` once `len(slices) >= 8` (the prompt's `payload['slices']` list cannot exceed 8 slices).
   - `remaining_reads = (8 - (control.reads if control else 0)) if indexed else 0` starts at 8 and is spent per **requested item in each batch before dedup** (`content` items including repeats cost budget). When `not content or len(content) > remaining_reads`, the broker raises `ValueError` and **crashes the worker** (fatal, not a typed outcome).
   - Retries/chains (`repeats += duplicates`, `mark('reads', reads=8 - remaining_reads, repeats=repeats)`) report `reads` and `repeats` into `vm-progress` where `lib/vm-progress.ts` pins `reads` in `0..8` and `repeats` in `0..reads`.
2. **v2 `Inspection`** (`scripts/capabilities/inspection.py`):
   - Already caches replies by request `id` (`self.requests`), supports typed `blocked` replies and enforces byte budgets (`self.repository = 128 * 1024` hardcoded), `maxItems` per batch and context-window headroom (`providerContext` at `vm_broker.py`).
   - Hardcoded `self.repository = 128 * 1024` is not configurable per run at `init`.
   - Justified rereads (new `id`, previously read `(path, offset)` range) are allowed and charged bytes, with `_novelty` observational metadata, but there is **no broker-enforced zero-novelty repeat warning or non-fatal repeat stop**.
   - `Inspection` is only constructed when `spec['readableInputs']` is non-empty, so ordinary runs without named `modelReadable` inputs never use v2 `Inspection` and always hit legacy `/8`.
3. **Adaptive `reads=8` ceilings**:
   - `scripts/adaptive/control.py` `Control.debit` hardcodes `ceilings = dict(calls=self.plan['maxProviderCalls'], reads=8, corrections=1)` and raises `ValueError('adaptive_exhausted_reads')` above 8. `self.reads` counts slice items.
   - `scripts/adaptive/chain_verifier.py` hardcodes `ceilings = dict(calls=self.plan['maxProviderCalls'], reads=8, corrections=1)` and checks ledger `debit` records (`count` int ≥ 1, resource order `calls` → `reads` → `corrections`) against `ceilings['reads']`.
   - `scripts/vm_broker.py` `_preview_repair` prices repair findings as `(8 - control.reads) * 8192` characters.

## 2. Scope decisions (proposed — pending user confirmation)

- **In scope**: ordinary VM legacy `indexed` `read_files` path, v2 `Inspection` (`repositoryBytes` configuration and repeat policy), and adaptive `Control`/`ChainVerifier` `reads` ceilings plus `_preview_repair` pricing.
- **Default-on for new runs** (hashed marker in `graphs.definition_json`), overridable at `init`/`preview` with `readPolicy`. Explicit `readPolicy: false` and independent review (`reviewPaths`, including `evidenceOnly`) keep legacy `/8`. Unmarked historical runs and `readPolicy: false` runs remain byte-for-byte legacy `/8` so all historical ledger replay, downgrade and `vm-progress` contracts are preserved.
- **Out of scope / preserved invariants**:
  - Per-call `read_files` batch `maxItems` stays **8** (`policy['reads']` passed to `vm-tools.mjs` schema stays 8).
  - Per-slice read size stays at most 8192 characters (v2 `_pages` byte-bounded by `min(8192, left)` UTF-8 bytes).
  - `runCheck` / exploratory check ceilings (`checks=5` in v2, 3 in legacy), `maxProviderCalls`, call-policy budgets and context-window budgets are unchanged.
  - VM-only execution, network/exchange/service exclusions, independent `evidenceOnly` review (no reads/checks), no host AgentFS usage.

## 3. Exact technical design

### 3.1 Config key and default value

- Public init/preview option: `readPolicy?: false | { repositoryBytes?: number }` on `delegate_graph` (`init`/`preview` only), `RunInitializationOptions.readPolicy` (`types.ts`) and `RunInitializationRequest.readPolicy` (`index.ts`).
  - Omitted: default-on for non-review runs with `repositoryBytes = 131072` (128 KiB). On runs with `options.reviewPaths` (independent review) omitted keeps no marker.
  - `false`: opt out before freeze; no marker in `definition_json`, legacy `/8` applies.
  - `{ repositoryBytes?: number }`: `repositoryBytes` defaults to 131072 when omitted; valid range is integer **16384 (16 KiB) to 4194304 (4 MiB)** inclusive. Out-of-range or non-integer throws `[read_policy_invalid]` at `init`/`preview`. Passing a `readPolicy` object together with `reviewPaths`/`evidenceOnly` throws `[read_policy_unsupported]`.
- **Frozen representation**: `graphs.definition_json` gets `readPolicy: { version: 1, repositoryBytes: N }` inside `store.ts` `frozen` (`INSERT INTO graphs ... definition_json` and `graphHash(frozen)`). Never read from mutable host env: no environment variable is consulted. Retries/replacements read the same frozen `definition_json` row.
- New `GraphStore.readBudgetForRun(runId): number | null` reads `graphs.definition_json` via `specificationGraph`-style hash verification (or direct `definition_json` parse with sha256 check) and returns `repositoryBytes` (`int`) or `null`.

### 3.2 Propagation to worker broker and adaptive ledger

- `index.ts` dispatch builds `--vm-read-budget <N>` in `startArgs` iff `graphStore.readBudgetForRun(runId)` is non-null **and** the attempt is not an independent review (`!review`) and has no attached host services (`!hostServices.length`) and network is not `nat`. (Excluded attempts keep legacy behavior even if marked.)
- `delegate_core.py` adds `--vm-read-budget` argument (default `None`). When provided, validates `type(value) is int` (after `int(...)`) and `16384 <= N <= 4194304` (raises `DelegateError` on invalid) and sets `config['readPolicy'] = {'version': 1, 'repositoryBytes': N}` in the private mode-0600 worker config. Never reads an env fallback.
- `vm_dispatch.py` `configure`:
  - Validates optional `config['readPolicy']` (`dict` with `version == 1` and integer `repositoryBytes` in `16384..4194304`), sets `spec['readPolicy'] = dict(config['readPolicy'])`.
  - For adaptive `implementation` envelope, sets `implementation['plan']['readBudgetBytes'] = N` before `spec['adaptive'] = dict(implementation, ...)` so `spec['adaptive']['plan']` (same dict reference as local `envelope['plan']`) carries the frozen byte budget into `Control.plan`, `ChainVerifier.plan` and `CheckpointStore` binding (`dict(spec=self.spec, plan=self.plan)`). `ChainVerifier` on replay (`replay_verifier.py`) verifies prior archives with `prior['adaptive']['plan']` (prior run's frozen budget).
  - Because `graphs.definition_json` is frozen once per run, all attempts and inherited chains of one run share the same `readBudgetBytes` unit (bytes). Inherited cross-unit (slices → bytes) mixing cannot occur inside a run. Adding `if any(spent[k] > ceilings[k] for k in ceilings): raise ValueError('adaptive_budget_exceeded')` right after `spent.update(debit['spent'])` in `chain_verifier.py` also fails closed on any cross-unit archive injection.

### 3.3 Charging, replay and reread rules

**v2 `Inspection` (`scripts/capabilities/inspection.py`):**
- Constructor: `Inspection(..., *, workspace=None, retain=None, repository_bytes=131072, repeat_limit=3)`. `self.repository = repository_bytes` (still 131072 by default, so existing v2 byte tests and `test_serial_last_bytes` stay unchanged). Tracks `_served_keys` and `_zero_reads`.
- Exact replay (same `id` + identical method/args): served from `self.requests` cache, **0 new bytes charged**, `result` unchanged, `self.repeat_streak` unchanged (cached history is already in the prompt; exact replay never trips repeat streak). Different args with same `id` still returns typed `blocked('request_conflict', 'Use a fresh ID.')` with 0 bytes charged.
- Justified reread (new `id`, previously served range): allowed and charged `returnedBytes` against `self.repository` as today. After serving `kind == 'ok'` `readFiles` with non-replay pages:
  - Compute `items` = non-empty `(sha256('repository:' + path), (offset, returnedBytes))` descriptors (same shape as `_novelty`). If **all** items are already in `self.served_ranges` (zero new ranges delivered) or `items` is empty (`empty=True`): increment `self.repeat_streak` by 1; otherwise reset `self.repeat_streak = 0` and add all `items` to `self.served_ranges`. Non-`readFiles` successful tool calls (`runCheck`, `workspaceRead`, `workspaceEdit`, `workspaceRun`, `readInput`, `readOutput` when non-replay) reset `self.repeat_streak = 0` only for non-`readFiles` or non-empty new content (keep simple: `method != 'readFiles' and kind == 'ok'` resets `self.repeat_streak = 0`).
  - `Inspection` has no 8-read cap and allows justified rereads within its byte budget; non-progress is **reported** (not blocked) by attaching a `note` field on `kind='ok'` replies whose ranges were all previously served (`No new content: all requested slices were already supplied ...`). Request `id` replays stay 0-byte cache hits via `self.requests`.
  - Non-`readFiles` calls or any batch containing a new range reset the repeat streak; byte budget exhaustion still returns non-fatal `blocked('budget_exhausted', ...)` with `remaining.repositoryBytes` and never partially charges a batch.
- Byte budget exhaustion in `_pages` (`BufferError`) and `workspaceRead` (`BufferError`) already returns non-fatal `blocked('budget_exhausted', ...)` with `remaining` balances (`repositoryBytes` etc.). Verify `_pages` is atomic on batch failure (it only writes `self.repository = left` after the whole batch loop succeeds — keep this).
- `providerContext` context-headroom exhaustion (`vm_broker.py:991-996`) already returns non-fatal `blocked('budget_exhausted', resource='providerContext')` with `remaining` balances — unchanged and covered by tests.

**Ordinary legacy `indexed` `read_files` (`vm_broker.py`) with `spec['readPolicy']` present (and not adaptive `Control` — adaptive uses same branch via `control`, unified by `read_budget_bytes` helper):**
- Define `read_budget = spec.get('readPolicy', {}).get('repositoryBytes')` and `read_budget_bytes = read_budget if type(read_budget) is int else (control.plan.get('readBudgetBytes') if control and type(control.plan.get('readBudgetBytes')) is int else None)`.
- When `read_budget_bytes is None`: **exact legacy branch unchanged** (`remaining_reads`, `append_slice` default limit 8, `control.debit('reads', len(content))`, `mark('reads', reads=8 - remaining_reads, ...)`).
- When `read_budget_bytes` is not `None`:
  - `append_slice` gains keyword-only parameter `limit: int = 8` (existing callers unaffected). Budget mode calls `append_slice(..., limit=512)` (structural safety bound only; real limit is byte budget).
  - Validate batch shape: `isinstance(content, list)` and `1 <= len(content) <= 8` (per-call maxItems 8 preserved) and every item is dict with valid `read` key and integer `offset` `0 <= offset < len(source[read])`. Invalid item shape/range still raises `ValueError` (malformed request, not budget exhaustion — preserves safety).
  - Compute **deduped new items** (`key not in keys`, where `key = f'{read}\0{offset}'` — verify exact `key` separator used in `_proposal` and reuse it!). Only new `(read, offset)` items produce new prompt text.
  - Compute `new_texts` (`source[read][offset:offset+8192]` for new items), `new_bytes = sum(len(t.encode('utf-8')) for t in new_texts)`. Duplicates (`dup_count = len(content) - len(new_items)`) cost **0 bytes** because their text is already in `payload['slices']`.
  - Budget & context-headroom pre-check (before mutating `slices` or calling `control.debit`):
    - `spent_bytes = control.reads if control else read_spent_bytes` (local counter for non-adaptive attempts).
    - `byte_exceeded = (spent_bytes + new_bytes) > read_budget_bytes`
    - `context_exceeded`: when `limit = spec.get('workflow', {}).get('inputBudget')` is an int, project `candidate_slices = list(slices)` plus `new_texts`, compute projected `request` size `len(json.dumps(dict(payload, slices=candidate_slices), ensure_ascii='workflow' not in spec).encode())` plus `len(instructions.encode()) + 4096` reserve and compare `> limit` (only when projected `new_bytes > 0`; `context_limit = max(0, limit - len(instructions.encode()) - 4096 - (len(request_bytes_without_slices)))` computed cleanly as: base request bytes with current `slices` vs projected delta — exact formula in code: build candidate `request_json = json.dumps(dict(payload, slices=candidate_slices), ensure_ascii='workflow' not in spec)` and compare `len(request_json.encode()) + len(instructions.encode()) + 4096 > limit`). Also enforce conservative `slices` byte bound `sum(len(t.encode()) for t in candidate_slices) <= read_budget_bytes` so even runs without `workflow.inputBudget` cannot grow prompt slices past the configured read byte budget.
    - **On budget or context exhaustion**: do **not** raise and do **not** append slices or debit budget. Instead set `payload['readBudget']` to `dict(status='budget_exhausted', resource='providerContext' if context_exceeded and not byte_exceeded else 'repositoryBytes', remainingBytes=max(0, read_budget_bytes - spent_bytes), slicesBytes=slices_bytes, requestedBytes=new_bytes, guidance='Read budget or context budget exhausted for this request. Use existing slices in payload.slices, request a smaller batch within remainingBytes, or submit your final result now.')`. Call `work_complete('readFiles', 'blocked', None, ...)` and `mark('reads', reads=min(8, len(slices)), repeats=min(min(8, len(slices)), repeats))`, then `continue` (loop proceeds to next provider turn where `payload['readBudget']` and `payload['slices']` are delivered in `request`).
  - **On success**:
    - Append `new_texts` to `slices` (`slices[:] = list(slices) + new_texts`), update `keys`/`seen` with new keys, `read_spent_bytes += new_bytes`, `slices_bytes += new_bytes`.
    - If `control is not None` and `new_bytes > 0`: call `control.debit('reads', new_bytes)` (single `debit` record after `debit('calls')`, `count` = bytes ≥ 1, exact ledger resource order preserved).
    - Repeat tracking for legacy/adaptive: if `new_bytes == 0` (all requested items were duplicates already in `slices`), increment `repeat_streak += 1` and `repeats += dup_count`; else `repeat_streak = 0` and `repeats += dup_count`.
      - `repeat_streak` in `{1, 2}`: set `payload['readBudget'] = dict(status='warning', code='repeat_warning', streak=repeat_streak, remainingBytes=..., guidance='Requested slices were already in payload.slices. Use the existing slices; further identical no-progress reads will be reported without appending.')` (still non-fatal, still returns the normal loop).
      - `repeat_streak >= 3`: set `payload['readBudget'] = dict(status='repeat_limit', remainingBytes=..., guidance='Three consecutive requests produced no new source slices. All earlier slices remain in payload.slices; stop repeating reads and submit your final result.')` — **non-fatal** (does not raise; model can still finish normally, and loop continues with `slices` intact).
      - When `new_bytes > 0`, `payload['readBudget'] = dict(status='ok', remainingBytes=..., slicesBytes=...)` (or omit when `remainingBytes == read_budget_bytes`? Always set it on budget-mode attempts after first read so model sees remaining bytes; initialize `payload['readBudget'] = dict(status='ok', remainingBytes=read_budget_bytes, slicesBytes=0)` at loop start when budget mode is active!).
    - `mark('reads', reads=min(8, len(slices)), repeats=min(min(8, len(slices)), repeats))` so `lib/vm-progress.ts` pinned `0..8` fields stay valid.

**Adaptive `Control` and `ChainVerifier` (`control.py`, `chain_verifier.py`, `_preview_repair`):**
- `control.py`:
  - `__init__`: `read_budget = self.plan.get('readBudgetBytes')`; `self.read_budget = read_budget if type(read_budget) is int and read_budget > 0 else None`.
  - `debit`: `ceilings = dict(calls=self.plan['maxProviderCalls'], reads=self.read_budget if self.read_budget is not None else 8, corrections=1)`. Direct callers debiting `'reads'` against budget plans get byte ceiling. (`self.reads` holds bytes when `read_budget` is set, slice count otherwise — documented.)
- `chain_verifier.py`:
  - `ceilings = dict(calls=self.plan['maxProviderCalls'], reads=self.plan['readBudgetBytes'] if type(self.plan.get('readBudgetBytes')) is int and self.plan['readBudgetBytes'] > 0 else 8, corrections=1)`.
  - All existing `count` type (`int`, `>= 1`), resource order (`calls` → `reads` → `corrections`) and `spent[key] > ceilings[key]` checks unchanged — byte counts are positive ints and `debit('reads', new_bytes)` only emitted when `new_bytes > 0`.
  - After `spent.update(debit['spent'])` on replay inheritance, also check `if any(spent[k] > ceilings[k] for k in ceilings): raise ValueError('adaptive_budget_exceeded')`.
- `_preview_repair` (`vm_broker.py`):
  - When budget mode active (`control` with `control.read_budget` int): capacity check becomes `len(page.encode('utf-8')) <= max(0, control.read_budget - control.reads)` (report UTF-8 byte size vs remaining byte budget), calls check unchanged, and `append_slice(..., limit=512)`. When `control.read_budget is None`, exact legacy `(8 - control.reads) * 8192` formula and `limit=8` stay unchanged.

### 3.4 Progress schema handling (`lib/vm-progress.ts` and rendering)

- `lib/vm-progress.ts` schema for `vm-progress.json` **is not changed**: `reads` remains `0..8` and `repeats` remains `0..reads` (protects the pinned counter fix, downgrade compatibility and historical records).
- Broker budget mode clamps legacy progress fields to `min(8, len(slices))` and `min(reads, repeats)` — since they describe "unique slices in prompt snapshot (capped display)", never exceed 8. Authoritative byte budget values travel in:
  - `payload['readBudget']` delivered to the model on every request in budget mode (`remainingBytes`, `slicesBytes`, `status`, guidance);
  - v2 `Inspection` `remaining.repositoryBytes` (already rendered/validated by `lib/vm-work.ts` `WorkRemaining` and `Inspection.balances()`);
  - `renderProgress` in `lib/vm-progress.ts` optionally displays `work.remaining.repositoryBytes` when non-null on non-legacy inspection snapshots without changing any persisted schema or legacy rendering output (keep legacy rendering byte-identical for legacy runs — do not alter `renderProgress` if existing tests pin string equality; verify `test/vm-progress-limits.test.ts` first and only add additive rendering for v2 `remaining.repositoryBytes` already covered).

## 4. Acceptance criteria

- [x] PRD and plan-of-record updates (`specification.md`, `product.md`, package README) written before implementation.
- [x] Scope boundary explicitly documented for review confirmation (Section 2 marks proposed scope clearly as pending user confirmation: legacy `indexed` replacement, v2 `Inspection` reuse, adaptive `Control`/`ChainVerifier` byte ceilings included, `maxItems` 8 per call preserved, legacy `/8` kept for unmarked and `readPolicy: false` runs).
- [x] RED tests written and run failing before product code, then GREEN after implementation (RED logs in `agent-output/read-budget/red-py.log` and `red-node.log`):
  - `store.initRun` freezes `readPolicy: {version:1, repositoryBytes}` into hashed `definition_json` (default 131072, custom 32768/65536, omitted on `readPolicy:false` and independent review, invalid ranges rejected with `[read_policy_invalid]`); mid-run env changes never alter `readBudgetForRun`; `op=dispatch` `startArgs` carries `--vm-read-budget` only for non-excluded marked runs (proven through real `index.ts` tool dispatch).
  - `delegate_core.py` `parse_vm_read_budget` and `vm_dispatch.py` `read_policy_from_config`/`apply_read_policy` validate and propagate `readPolicy` into `config`, `spec` and adaptive `plan['readBudgetBytes']` with no host environment fallback.
  - Legacy broker budget mode: >8 distinct slices across multiple `read_files` batches succeed within byte budget; duplicate slices cost 0 bytes and never duplicate in `payload.slices`; byte-budget exhaustion and context-headroom exhaustion (`providerContext`) emit non-fatal typed `payload.readBudget` `budget_exhausted` with `remainingBytes`/`resource` and loop reaches final proposal without raising; repeat streak reports `warning` on 1–2 and non-fatal `repeat_limit` on 3+; unmarked legacy runs still enforce exact `/8` (`ValueError`).
  - `Inspection`: custom `repository_bytes` honored with atomic non-fatal `blocked('budget_exhausted')` and `remaining.repositoryBytes`; exact request replay 0 bytes; justified rereads with fresh IDs allowed and charged within budget; zero-novelty rereads surface non-blocking `note` without breaking `test_serial_last_bytes`.
  - Adaptive `Control` and `ChainVerifier`: `debit_ceilings(plan)` uses `plan['readBudgetBytes']` as byte ceiling when present (default 8 otherwise) in both `Control.debit` and `ChainVerifier`; ledger debit records carry byte `count` and `resource='reads'`; `_preview_repair` prices UTF-8 bytes (>8 slices within byte budget succeed, over-budget raises `adaptive_insufficient_repair_capacity`) while legacy pricing stays unchanged without budget marker.
  - Legacy `lib/vm-progress.ts` `0..8` schema compatibility proven with a real budget-mode broker run: `test/read-budget.test.ts` runs the Python broker under `tracking(...)` and parses the written `vm-progress.json` through `readProgress`, asserting `0 <= reads <= 8` and `0 <= repeats <= reads`.
- [x] Existing contracts preserved: `maxItems: 8` per `read_files` call unchanged, independent `evidenceOnly` review unmarked (`readBudgetForRun` null), VM-only execution unchanged, zero AgentFS usage.
- [x] Offline gates pass with exact commands and counts recorded in `agent-output/read-budget/evidence.md` and Section 5 below.

## 5. Offline verification summary (verified)

- New Python suite: `(cd extensions/pi-agent-wave && python3 -I -B test/support/vm/test_read_budget.py -v)` — 15 tests, OK.
- New Node suite: `TMPDIR=/tmp node --experimental-strip-types --test extensions/pi-agent-wave/test/read-budget.test.ts` — 4 tests, 4 pass, 0 fail.
- Regression batch (full logs and counts in `agent-output/read-budget/evidence.md`): 13 Python suites / 246 tests all OK (including `test_dispatch` 116 tests with 28 opt-in skips, `test_inspection` 3, `test_parallel_runner` 7, progress suites) plus 16 progress-remediation/workspace-broker tests via `unittest discover` OK; Node batch 11 files 76 pass / 0 fail / 0 skipped; `npm run typecheck` exit 0; `git diff --check` exit 0.
- No live provider runs, no git commit/push/merge, no npm publish, zero AgentFS usage.
