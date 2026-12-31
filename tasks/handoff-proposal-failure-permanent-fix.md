# P0 handoff: stop `snapshot.unknown-key then blocks` from killing implementation attempts

**Status: steps 1–3 and supervisor guidance committed in `51d1b65`; proposal deadline follow-up implemented locally; live acceptance pending.** Step 4 is not approved. The incident analysis below describes the pre-fix behavior. Two separate runs died with the identical error on the same model. This is a recurring class, not bad luck.

**Audit update (2026-12-31, offline):** Decision 4 **single-action decoding** (one native `toolCall` plus one string commentary block, two tool calls rejected, JSON path unchanged) is implemented and recorded in `product.md`, `specification.md` and `AGENTS.md`; box 73 is now ticked. **Separate correction budgets** (Decision 4 second bullet) remain unapproved and unimplemented — the "Step 4 is not approved" line above applies to that unimplemented remainder and Decision 3, not to single-action decoding. The live Legal Assistant US-006 dispatch in box 74 remains unperformed.

- `run_671ba9e0-4951-4b5b-8b56-cef8efa9ace4` / `op_80b264ac-8082-4ef1-8df6-a434d5fd6b64`
- `run_65568024-06f2-480f-8508-eef101982464` / `op_790121b4-89f5-46d2-8ec8-2b8489f47d94` (Legal Assistant US-006, `alibaba/deepseek-v4.1-flash`)

Both: `VM provider invalid proposal (snapshot.unknown-key then blocks)`, no candidate, no `.execution`, run parked.

## Verified mechanism

Reproduced deterministically against the real loop by stubbing `ask` in `vm_broker.proposal` — no VM, no provider:

| Sequence | Outcome |
|---|---|
| unknown key → `blocks` | `ProviderFailure: ... (snapshot.unknown-key then blocks)` — exact match |
| unknown key → valid | accepted |
| `blocks` → valid | accepted |
| `blocks` → `blocks` | fails |

1. **One shared correction budget.** [vm_broker.py:183](../extensions/pi-agent-wave/scripts/vm_broker.py#L183) sets a single `corrected` flag; [:196](../extensions/pi-agent-wave/scripts/vm_broker.py#L196) and [:214](../extensions/pi-agent-wave/scripts/vm_broker.py#L214) both terminate when it is already set.
2. **This is intended, recorded and test-locked — not an oversight.** [AGENTS.md](../AGENTS.md) says preserve the "single correction budget"; [product.md:7](../product.md#L7) says "Share the existing single correction and read budgets"; [specification.md:13](../specification.md#L13) says "spend the same single correction"; `test/support/vm/test_dispatch.py:315-319` asserts this exact failure string. **Do not silently weaken it.** An earlier supervisor report called this "the real defect"; that framing was wrong.
3. **`blocks`** = more than one non-thinking block ([vm_proposal.py:59-61](../extensions/pi-agent-wave/scripts/vm_proposal.py#L59-L61)). Verified: `text + toolCall` and `text + text` are rejected; thinking blocks are excluded.
4. **Named inputs are not snapshot keys.** Inventory is built only from `spec['source']` ([vm_broker.py:150,160](../extensions/pi-agent-wave/scripts/vm_broker.py#L150)); the payload sends input *names* only ([:177](../extensions/pi-agent-wave/scripts/vm_broker.py#L177)). Contents exist host-side (`vm_dispatch.validate_inputs`) and are materialised in the guest at `/inputs/<name>` ([guest.py:87-95](../extensions/pi-agent-wave/lib/vm/guest.py#L87-L95)). The snapshot is HEAD-only in a linked build worktree, so untracked files are absent too.
5. **`FileNotFoundError` is a correct symptom, not a bug.** `.execution` is written only after a proposal succeeds ([vm_broker.py:315](../extensions/pi-agent-wave/scripts/vm_broker.py#L315)); `collect` reads it (`vm_dispatch.py:249`) and `delegate_core.py:2549-2554` already maps the missing file to a provider failure. An earlier report listed this as needing a fix; that was wrong.
6. **The failure is classified permanent, so nothing recovers.** `VM provider invalid proposal (...)` matches no pattern in [retry.ts:18-45](../extensions/pi-agent-wave/retry.ts#L18-L45) and falls through to `{kind: "permanent", reason: "unclassified"}` ([:80](../extensions/pi-agent-wave/retry.ts#L80)). Chain advance requires `transient` ([:109](../extensions/pi-agent-wave/retry.ts#L109)). A same-model retry therefore replays identical conditions and never falls back — matching the observed repetition.

**Unverified:** the exact key the model requested. The run directory and implementer settlement record were not retained and `observation_json` is empty. `/inputs/journeys` and the untracked `e2e/tests/documents.spec.ts` produce the identical error; the specific trigger is a hypothesis.

## Root cause

The worker is told to read something it cannot read with the tool it reaches for. The task text said "Read ... `/inputs/journeys`", but `read_files` accepts only inventory keys. Named inputs are inspectable at proposal time **only** through `run_check` (up to three, `vm_broker.py:167-175`). The generic hint does not teach that mapping. The first rejection is therefore *manufactured by the affordance gap*; the shared budget then makes any later formatting slip fatal; the classifier then refuses to route around it.

Fix the cause and the routing first. Neither requires weakening a recorded invariant.

## Ordered plan

### 1. Make the affordance explicit (no invariant change)

- In the indexed-read rejection path, detect that the requested key names a declared input (bare name or `/inputs/<name>`) and emit a **targeted** correction: this is a named input, available to the program at `/inputs/<name>`, inspect it with `run_check`, not `read_files`. Keep the existing generic hint for genuinely unknown keys.
- Add an explicit runtime-only marker for input names in the payload so the distinction is stated before the first mistake, not only after it.
- Never echo input contents, host paths or draft text into hints, telemetry or decisions. Preserve redaction-before-truncation and the atomic, fully-charged read batch.

### 2. Classify proposal-format failures so the frozen chain can advance

- Add a bounded transient class (e.g. `provider-proposal-invalid`) for `VM provider invalid proposal (...)` in `retry.ts`, matched before the permanent fallthrough. Keep ownership escapes, approval denials and unlaunched-command rules ahead of it and unchanged.
- Keep the frozen same-model budget, then allow chain fallback per the existing rules. Never infinite retry, never a host fallback, never a picker during resume.
- Pin that both classification lanes agree (`retry.ts` and `lib/model-failover-native.mjs`), as `test/approval-block-routing.test.ts` already does for denials.
- **Fixed locally — proposal deadline.** Before the fix, verified by calling `classifyFailure` directly: `VM proposal deadline exceeded` (`vm_broker.py:70,103`) returns `{kind: "permanent", reason: "unclassified"}`, while `worker timeout` returns transient `timeout`. A slow provider therefore gets no bounded retry and no chain fallback. The proposal deadline is 3300 s (`vm_broker.py:157`), so one slow call can hold an attempt for most of an hour and then fail permanently. Classify it as a bounded transient timeout.

### 3. Retain diagnosable failure metadata

Record only *categories*: which namespace the rejected key belonged to (declared input / tracked-but-absent / unknown), and the rejected block shape (e.g. `text+toolCall`). No draft content, no raw key text if it could carry payload. Today an operator cannot tell these apart after cleanup. This is what made the current investigation inconclusive.

### 4. Explicit product decisions — propose, do not assume

Each amends a recorded rule; update `product.md` and `specification.md` first, then the locking test, then the code.

- **Single-action decoding.** Accept exactly one *action* block on the native path and ignore accompanying commentary text; still reject two actions, and still require exactly one text block on the JSON path. Rationale: with one tool call there is no ambiguity, and commentary is the most common model shape. Keep drafts display-only.
- **Separate correction budgets** for read-batch errors versus proposal-format errors, each bounded with a total cap. Lower priority than 1–3: it increases tolerance instead of removing the cause. Only do this if 1–3 leave a measured residual failure rate.

### 5. Supervisor-side, immediately

Stop writing "Read `/inputs/<name>`" in worker tasks; say "inspect with `run_check`; the file is at `/inputs/<name>` inside your program". Split oversized slices — US-006 is an entire screen in one worker. Per the standing attempt-count rule, three attempts on one story means split or simplify, not retry again.

## Acceptance

- [x] Regression matrix over the real `proposal` loop: {unknown key, invalid offset, `blocks`, `syntax`} × {first, second} × {valid follow-up, invalid follow-up}, asserting the intended outcome for each, including the atomic no-slices-published rule and the fully-charged batch. Mutation-test the budget guards.
- [x] A task whose only extra reading is a declared input completes without spending a correction: the targeted hint or the pre-stated affordance prevents the invalid `read_files` call. Assert no input content appears in any hint, mark or retained record.
- [x] A `provider-proposal-invalid` failure advances the frozen chain within budget and never loops; ownership, approval and unlaunched-command classifications are unchanged.
- [x] Retained metadata distinguishes input-namespace misses from unknown keys and records block shape, with a redaction test proving no draft text or credentials survive.
- [x] `VM proposal deadline exceeded` classifies as a bounded transient timeout and advances the frozen chain, asserted through `classifyFailure` rather than by reading the pattern list.
- [x] If decision 4 is approved: `text+toolCall` accepted, two tool calls rejected, JSON path unchanged, and the amended invariant updated in both records and the locking test in the same change.
  - Audit note (2026-12-31, offline on `3d4801e`): Records updated (`product.md` commentary rule, `specification.md` `proposal.decode` rule, `AGENTS.md` accompanying-text rule). Locking test `MandatoryVM.test_native_commentary_never_selects_an_ambiguous_or_invalid_call` now also asserts native positive acceptance of `[text, tool]` and `[tool, text]` plus unchanged JSON two-text rejection — 1/1 OK (`agent-output/task-audit/native-commentary.log`). Separate correction budgets remain untouched/unapproved.
- [ ] Offline VM gate per [AGENTS.md](../AGENTS.md) reported separately from the full suite, then one real Legal Assistant US-006 dispatch with retained evidence of worker start, proposal acceptance, settlement and integration. Dispatch alone is not success.
  - Audit note (2026-12-31, offline on `3d4801e`): Offline VM gate (`scripts/test-vm.sh`) was reported separately in `handoff-vm-golden-image.md` and is NOT re-run end-to-end in this audit; focused real VM offline loopback checks re-run today passed (`Dispatch.test_collection` and `Dispatch.test_applied_review`, 2 tests OK, 0 cloud-hypervisor processes left). The Legal Assistant US-006 live dispatch with retained start/acceptance/settlement/integration evidence still needs explicit operator authorization and the external repository.

## Deadline follow-up evidence

Working tree on `51d1b65`, logs `/tmp/wave-timeout.mGrG2hGl/`. The broker now reports a fixed deadline signal for exhausted time or a proposal subprocess timing out. The terminal reader preserves it without exposing argv. Direct classifier tests cover both lanes and graph-store tests verify bounded retries, fallback, then parking. No new unattended launch grants. Red tests: `red`, `redpy`; focused reruns: `green`, `greenpy`.

Combined gate with the rejection-feedback change and the concurrent boot-cache work (logs `/tmp/wave-feedback.mxkKuXVY/`): full `scripts/test-isolated.sh` (`full2`) 859 tests, 857 passed, 0 failed, 2 opt-in skips (live preflight, real Herdr); offline `scripts/test-vm.sh` (`vm4`) typecheck clean, 103 Node passed, all 8 Python suites OK including 46 dispatch tests with one network opt-in skip; `git diff --check` clean. The install rehearsal now supplies placeholder `PI_WAVE_VM_IMAGES` files to the doctor probe because the isolated home has no image cache; digest verification stays at dispatch. No live US-006 dispatch.

- Full `scripts/test-isolated.sh` with pinned `PI_WAVE_VM_IMAGES` (`full2`): 853 passed, 0 failed, 2 skipped (live preflight and Herdr). The first run exceeded the existing 30-second wrapper bound; matching URL credentials from the delimiter instead of rescanning long prefixes fixed the slowdown without extending that bound.
- Offline `scripts/test-vm.sh` (`vm`): typecheck passed, 103 Node passed, 70 Python passed, 1 network opt-in skip. No live US-006 dispatch.

## Implementation evidence

Working tree on `5e2c163`, logs `/tmp/wave-proposal.5U1bIHrQ/`: `scripts/test-vm.sh` (`vm`) passed 103 Node and 67 Python, one network opt-in skip. `scripts/test-isolated.sh` (`full-pinned`) passed 851 of 853, zero failures, live preflight and real Herdr skipped. Initial `full` had seven doctor/install failures without `PI_WAVE_VM_IMAGES` in the isolated home; reran with that path set to the pinned images. Package-local Bun (`bun2`) passed 50; the root filter also selected archived fixtures and is not the package gate. Typecheck, pack/publish dry-runs and diff checks passed. No live dispatch or integration claimed.

- `test/support/vm/test_dispatch.py` exercises first and second turns, including mixed-category failures, charging and atomicity. In-memory mutations to `vm_broker.proposal` disabling each correction guard produced 16 assertion failures each; undercharging reads or exposing pending slices produced 20 each. The unchanged matrix passed. `Dispatch.test_applied_review` used real ACPX and a disposable VM with a synthetic provider that required `runtimeOnlyInputs`, inspected `/inputs/sample` with `run_check` and refused correction prompts.
- `test/runtime-results.test.ts` exercises both frozen models through exhaustion and parking. `test/approval-block-routing.test.ts` checks both classifiers and permanent guards. No new automatic launch authorization; a local validator failure is not a provider formatting failure.
- `test/run-directory-finalization.test.ts` checks bounded, attempt-bound manual projection and rejects tampering. The broker tests exercise private failure bundle retention, not just progress output. `tracked-but-absent` means known to the frozen source but not its text inventory; no claim about missing host files. The original requested key remains unknown.
- Keep one correction, strict single-block decoding and the existing read budget. For US-006, split the oversized task before a fresh authorized live run; do not replay either incident.
