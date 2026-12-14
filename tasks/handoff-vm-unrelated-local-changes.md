# Wave handoff: dispatch a VM without stashing unrelated local changes

**Status: scoped admission and placement implemented locally on `0d2f2c4`. Live US-006 remains parked; no operator action taken.**

### Offline evidence

- Compared the archived revision's `vm_snapshot.snapshot(..., clean=True)` with the working version using temporary Git repositories. Staged-only, unstaged-only, untracked-only and combined edits each reproduced `VM requires a clean repository` on the old version. With `build_owned=[]` and with `['frontend/src', 'locales/messages.json']`, each returned exactly the committed UI and test bytes. A newly created untracked owned directory was refused, as intended.
- From `extensions/pi-agent-wave`: `PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/{dispatch-workspace-preparation,vm-snapshot,runtime-integration,vm-staging,package-artifact,package-docs}.test.ts` — 54 passed, no skips. `npm run typecheck` and `git diff --check` passed. Real VM `Dispatch.test_collection` completed with unrelated staged/unstaged/untracked work, a frozen sample and an owned edit. `Dispatch.test_applied_review` checked the accepted projection. Integration tests check late conflicts, index, stash list and unrelated bytes separately. No proof of the complete named journeys workflow in one graph.
- Offline gate details in [golden image](handoff-vm-golden-image.md#offline-evidence). Separate `PI_WAVE_VM_IMAGES="$HOME/.cache/pi-agent-wave" PI_TEST_SCRATCH="$HOME" scripts/test-isolated.sh test/run-inputs.test.ts` failed the delivery fixture (`requires tokens.access_token`) on both the archived baseline and working copy. The fixture uses an API key rather than subscription credentials. Do not treat it as passing or weaken preflight. Full suite not run. No live model call, graph resolution, integration into Legal Assistant or stash change.

The operator should be able to write a failing browser test, attach that test explicitly, and delegate the UI without committing or hiding the test. The VM must not inherit the rest of the operator’s checkout.

## Reproduction and evidence

- Repository: `/Users/davidepugliese/projects/legal-assistant`, branch `feature/matter-documents/us-006`.
- Build `run_65568024-06f2-480f-8508-eef101982464`, `thinker_plan` operation `op_6fec5b6c-09fe-4a2a-b7d9-460fb8b25d2b`. Dispatch returned `dispatched: false`, `awaiting_user`, `[dispatch_precondition] VM preparation refused: VM requires a clean repository`. No planner ran. This is not a provider failure.
- `git status -sb` showed tracked edits to `e2e/checks/component.spec.ts`, `e2e/seed_matters.py`, `scripts/check-e2e.sh` and untracked `e2e/seed_documents.py`, `e2e/tests/documents.spec.ts`. The latter was explicitly attached as `journeys`. Requested UI ownership: `frontend/src` and `locales/messages.json`. The planner itself has no write ownership yet.
- Host Docker/Playwright run of `matters.spec.ts` and `documents.spec.ts`: 13 passed, 7 failed, 5 did not run. Failures were confined to the new documents journeys (missing matter links and `matter_not_found`). Both TypeScript checks passed. This is the intended red baseline, not a completed story.

Earlier runs used temporary stashes to get a clean checkout. That hides test context and adds restoration work. For this run the supervisor repaired the fixtures locally, separated the two mockup corpora, ran the browser tests and attached the red spec by name. Dispatch still refused. **No new stash, commit, reset or cleanup was performed to bypass this refusal.** Leave the existing stashes alone.

## Why it happens

[VM dispatch](../extensions/pi-agent-wave/scripts/vm_dispatch.py#L154) requests `clean=True`. [Snapshot validation](../extensions/pi-agent-wave/scripts/vm_snapshot.py#L123-L126) rejects index divergence, unrelated nonignored untracked entries or tracked checkout mismatches. A named input does not exempt its source path. This is intentional under [product.md](../product.md#L37) and [specification.md](../specification.md#L63), not just an overly strict error handler.

[Automatic workspace preparation](handoff-automatic-workspace-preparation.md) already addresses journaled applied output. Here the changes are operator-owned and the refusal precedes planning. Do not misclassify them as an accepted integration. Update the product and technical records first, including the scope of any exception, before changing behavior.

## Proposed implementation order

1. **Separate snapshot content from checkout admission.** For ordinary repository builds, plan against the pinned Git tree plus explicitly frozen named inputs. Report that unrelated local edits are excluded. Never copy a dirty tree, feed a live path to the model, or use `clean=False` as a blanket fix. Keep unsupported trees, unresolved merges, unsafe paths and HEAD drift fail-closed. Preserve independent review and existing digest-checked read-only successor rules.
2. **Check write ownership when known.** After planning, validate canonical file/directory ownership against both index and checkout. Reject overlaps including additions, deletions, both sides of renames, file/directory collisions, ignored files at write destinations and unsafe ancestors. Keep the existing journaled-output gate. Identify the conflicting paths privately and explain the next action without exposing contents. A planner must not grant itself permission to overwrite local work.
3. **Revalidate at integration.** Bind the base revision, frozen input identities and owned preimages to the candidate. Recheck under the integration guard before writing; if a destination changed, refuse without partial placement. Preserve unrelated edits, staged state and stash list. Never auto-stash, reset, clean, commit or run host workers. Keep verification of the frozen candidate distinct from tests on a mixed local checkout.
4. **Recover through the graph.** A preflight refusal is not a model turn. Preserve the frozen route and retry budgets. Give a specific remediation for real conflicts; do not loop on unchanged preconditions. For the parked run, verify the installed fix and retained inputs first, then use `resolve` with `retry` if eligible, followed by `next` and its returned dispatch. If the run cannot adopt the fix, report why before replacing it.

## Acceptance tests — disposable repositories first

Extend [VM snapshot tests](../extensions/pi-agent-wave/test/vm-snapshot.test.ts) and [dispatch tests](../extensions/pi-agent-wave/test/support/vm/test_dispatch.py). Exercise real integration as well as dispatch.

- [ ] Reproduce the exact refusal on the old build. With the fix, planning and a disjoint UI implementation dispatch succeed with the local files above, without human preparation. Test staged, unstaged and untracked cases separately and together.
- [ ] Put unique synthetic markers in unrelated edits and the explicitly attached test. Only the attached marker appears in the named input; none appear in the Git snapshot. Changing the attachment source after freezing cannot silently change the worker input.
- [ ] Owned-path conflicts block before launch; edits introduced after dispatch block placement. Cover deletion, rename, executable-bit change, symlink substitution, ignored destination, prefix collision and HEAD movement. No partial integration or discarded edits.
- [ ] A successful placement changes only owned destinations. Compare unrelated file bytes, modes, index entries and stash refs before and after. Read-only successors can inspect the accepted UI through retained evidence without importing unrelated changes. Independent review stays isolated.
- [ ] Run the offline VM gate per [AGENTS.md](../AGENTS.md) and report it separately from the full suite. Then reproduce the Legal Assistant workflow with explicit operator authorization. Record run/operation IDs, actual worker start, settlement, integration and host verification separately; dispatch alone is not success.

## Separate follow-ups — verify before reopening

- Prior `run_671ba9e0-4951-4b5b-8b56-cef8efa9ace4` reported `VM provider invalid proposal (snapshot.unknown-key then blocks)`. Test the current broker’s bounded correction path with that sequence. Preserve the single correction budget and strict validation. Do not assume the previous failure persists or that it caused this refusal.
- Verify [VM progress visibility](handoff-vm-progress-visibility.md) on a worker that actually starts. A preflight refusal cannot establish whether streaming works. Keep progress observational and separate from authoritative completion.
- Use [unattended run reliability](handoff-unattended-run-reliability.md) for broader recovery work. Do not expand this change into general retry policy or bypass decision gates.
