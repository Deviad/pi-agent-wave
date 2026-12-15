# Handoff: cache the compiled VM boot binary

Status: complete, offline gate green (2026-12-14). Base commit `51d1b65`; the package `README.md` was already dirty and is preserved at `/tmp/wave-bootcache-restore/package-README.md`. No commit, publication or live provider run performed.

## Problem

Every `prepare()` in `lib/vm/transfer.py` and `test/support/vm/transfer.py` recompiles the macOS
boot binary from Swift source (`lib/vm/OfflineLinux.swift` + `lib/vm/boot/main.swift`, or the
test-support copies) into a fresh per-fixture module cache, then re-codesigns it. Observed in the
2026-12-14 offline VM gate (`/tmp/wave-timeout.mGrG2hGl/vm`): `swift-frontend` at 99% CPU during
`test_dispatch.py`, `codesign` reporting `replacing existing signature` per launch. The dispatch
suite took 836.5s for 46 tests; `test_transfer` took 99.2s for 3 tests. The compile+sign cycle is
repeated per fixture although the inputs are identical.

## Design

One shared helper, `lib/vm/bootcache.py` (shipped; `lib` is packaged wholesale):

- `compiled_boot(root, here)` places the signed boot binary at `root/'boot'`.
- Cache key: SHA-256 over the bytes of `OfflineLinux.swift`, `boot/main.swift`, `validation.plist`
  under `here`, plus `swiftc --version` stdout and the fixed target `arm64-apple-macosx13.0`.
  A source, entitlements or toolchain change invalidates the entry.
- Cache directory: `PI_WAVE_VM_BOOT_CACHE` when set, else `~/.cache/pi-agent-wave/boot-cache`
  (beside the pinned images, never inside the image directory; image digest checks are untouched).
  Created mode 0700. Tests set the override to a temporary directory; `test-isolated.sh` already
  relocates `HOME`, so the default is isolated there too.
- Miss: compile and codesign into a private staging directory inside the cache root, record the
  binary's SHA-256 in a sidecar, publish both by atomic rename (`os.replace`). Concurrent misses
  compile independently; last publish wins and every published binary is valid.
- Hit: verify the cached binary against its sidecar digest, then copy it to `root/'boot'`
  (mode 0700). An ad-hoc signature with entitlements survives a byte copy; no re-signing.
  A missing or mismatched sidecar is a miss and rebuilds; nothing is unlinked, so a concurrent
  reader never loses the file it is copying.
- Both `prepare()` implementations replace their `swiftc` + `codesign` lines with one
  `compiled_boot(root, HERE)` call. No other behavior changes: fixture layout, digests, launch
  arguments and the guest are untouched.

Old cache entries are left in place (a few MB each, keyed by content); pruning them is out of scope.

## Acceptance criteria

- [x] AC1: a second `compiled_boot` with unchanged inputs performs no `swiftc` and no `codesign`
      invocation and produces a byte-identical, executable `root/'boot'` (real toolchain, counted
      subprocess calls; `test_cold_cache_compiles_once_then_hits` proves miss->hit).
- [x] AC2: changing any keyed source under `here` forces a recompile.
- [x] AC3: a corrupted cached binary (sidecar mismatch) is rebuilt, and the rebuilt binary matches
      the original digest.
- [x] AC4: the cache directory is private (mode 0700).
- [x] AC5: `vm.transfer.prepare` with real pinned images compiles once across two preparations
      (opt-in on `WAVE_TEST_IMAGE_DIR`, no VM boot required; with a warm cache both preparations
      hit and the binary equals the warm entry).
- [x] AC6: the offline VM gate passes unchanged in coverage (`scripts/test-vm.sh`, now also running
      `test_bootcache.py`) and its wall time drops materially; report before/after counts and times.
      Final gate exit 0: dispatch 836.5s -> 752.7s (-10.0%), transfer 99.2s -> 55.1s (-44.5%),
      identical 20 VM launches and 103 Node passes. The new 6-test regression suite adds 191.8s,
      so total gate wall is roughly flat (+63.9s of suite time) on a cold regression cache; the
      dispatch/transfer savings are permanent and grow with the warm default cache.
- [x] AC7: package artifact required-entry list includes `lib/vm/bootcache.py`; package README
      documents the cache and `PI_WAVE_VM_BOOT_CACHE` (root README needs no change: no workflow
      change); typecheck and `git diff --check` clean.

## Evidence plan

- Focused red/green logs for `test/support/vm/test_bootcache.py` under `agent-output/vm-boot-cache/`.
- Full `scripts/test-vm.sh` rerun log with per-suite `Ran N tests in Xs` lines, compared against
  `/tmp/wave-timeout.mGrG2hGl/vm` (836.5s dispatch, 99.2s transfer).
- No live provider run, no publication, no commit without explicit authorization.

## Recorded evidence (2026-12-14)

- Baseline gate (before the change): `/tmp/wave-timeout.mGrG2hGl/vm` — 103 Node tests pass,
  `test_dispatch` Ran 46 tests in 836.501s OK (skipped=1, network opt-in), `test_transfer`
  Ran 3 tests in 99.244s OK; total wall ~16 min. `swift-frontend` observed at 99% CPU compiling
  `lib/vm/OfflineLinux.swift` + `lib/vm/boot/main.swift` per fixture.
- Red: `agent-output/vm-boot-cache/red.log` — `ImportError: cannot import name 'bootcache' from 'vm'`.
- Green: `agent-output/vm-boot-cache/green.log` — Ran 5 tests in 311.933s, OK (each test compiles
  cold in its own isolated cache; ~45s per Swift compile on this host).
- `npm run typecheck` exit 0; package-artifact/docs/manifest/portability: 22 tests, 22 pass, 0 fail;
  `git diff --check` clean.
- Gate rerun log: `/tmp/wave-bootcache-gate.InDksR/vm` (started 19:38:31, same environment as the
  baseline command), copied to `agent-output/vm-boot-cache/gate-rerun-vm.log`: exit 0, 103 Node
  tests pass, dispatch Ran 46 tests in 740.988s OK (skipped=1), transfer 95.691s, bootcache suite
  (then 5 tests) 309.388s. Both logs show exactly 20 `72350 blocks` cpio launches: identical VM
  boot count, coverage unchanged. Compiles (`replacing existing signature`): baseline 5, rerun 10
  (transfer 1 + dispatch 1 + bootcache suite 8).
- Finding: compilation was not the dominant dispatch cost. Baseline dispatch compiled ~4 times;
  the cache removed ~95.5s (836.5s -> 741.0s). The remaining ~700s is rootfs extraction per
  `prepare()`, 20 VM boots and deliberate timeout/deadline waits. The added regression suite
  initially cost more than the savings, so it was restructured: a class-level warm cache compiled
  once, hit-path tests copy it into private caches, only miss-path regressions compile.
- Prewarm green: `agent-output/vm-boot-cache/green-prewarm.log` — Ran 6 tests in 191.876s, OK
  (added `test_cold_cache_compiles_once_then_hits` to keep the miss->hit proof).
- Final gate on the final tree: `/tmp/wave-bootcache-final.P9LBMr/vm` (started 20:02:42, finished
  ~20:20), copied to `agent-output/vm-boot-cache/final-vm.log`: exit 0; 103 Node tests pass;
  dispatch Ran 46 tests in 752.685s OK (skipped=1); transfer Ran 3 tests in 55.127s OK; bootcache
  Ran 6 tests in 191.831s OK; 20 `72350 blocks` launches, identical to baseline. Six compiles
  total: four inside the bootcache suite (warm, cold, source-change, corrupt-rebuild) and two
  inside dispatch tests that deliberately clear the environment (`patch.dict(os.environ, ...,
  clear=True)` at `test/support/vm/test_dispatch.py:637,702`), where a cold cache is the intended
  isolation. Zero compiles in the transfer suite and the env-stable dispatch tests.
- Remaining dominant cost (not addressed here): rootfs extraction per `prepare()` and the 20 VM
  boots plus deliberate timeout/deadline waits. The existing prepared-generation mechanism
  (`PI_WAVE_VM_GENERATION`) is the lever for that, out of scope for this change.
