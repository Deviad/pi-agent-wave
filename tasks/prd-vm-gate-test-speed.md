# PRD: VM Gate Parallel Execution and Rootfs Template Cache

Plan of record synchronization: `specification.md` §9 records the binding technical contract for
both changes and must be updated before implementation, per `AGENTS.md`. This PRD is the
actionable work order (`tasks/prd-*.md` convention); the `prd` skill's default "do not implement"
step is superseded by the user's explicit instruction (`Capture this in a prd then implement`,
m05390) and scope selection (`Parallel runner + rootfs template cache`, m05377).

## 1. Introduction/Overview

`extensions/pi-agent-wave/scripts/test-vm.sh` currently takes roughly 40–45 minutes on a
10-core / 64 GB Apple Silicon Mac. Measured profiling (2026-12 session, tool-verified):

- The isolated Node suite (`scripts/test-isolated.sh`) takes ~2.5 minutes on its own; the Node
  portion inside `test-vm.sh` (46 files) takes ~83 seconds, 531/531 passing.
- The Python real-VM suites consume ~38 minutes because `test-vm.sh` runs them in strictly serial
  `python3 -I -B ... -m unittest` / script invocations, one VM at a time, while ~9 of 10 CPU cores
  sit idle. Each VM is a separate process with its own temporary root and serial stdio pipe
  (`OfflineLinux.swift` opens no shared TCP ports, vsock sockets or shared host files).
- `lib/vm/transfer.py` `prepare()` costs ~11.9 seconds per attempt root. Profiling a single call
  showed **11.1s** inside the `noble-server-cloudimg-arm64-root.tar.xz` `.tar.xz` streaming loop
  (47,170 entries scanned by Python `tarfile`), ~0.12s to hash the 216 MB archive, and ~1.7s for
  npm extraction from `node-v24.21.0-linux-arm64.tar.xz`. `test_review` alone spent ~60s, largely
  across 6 sequential worker subprocess attempts each calling `prepare()`.
- Deliberate cold Swift boot compilation tests (`AutomaticBoot` ~221s,
  `Journey.test_replay_and_repair` ~253s, `test_bootcache.py` ~179s) have genuine single-test
  durations that cannot be parallelized away internally, so they must run alongside independent
  work rather than serially end-to-end.

## 2. Goals

- Cut end-to-end `extensions/pi-agent-wave/scripts/test-vm.sh` wall time from ~40+ minutes to an
  estimated **~7–9 minutes** on a 10-core / 64 GB Mac (target upper bound: **< 15 minutes**), without
  dropping, weakening or skipping any test or assertion.
- Cut warm `transfer.prepare()` wall time from ~11.9s to **< 2s** on cache hits, while reducing it
  in production non-generation attempts (`vm_broker.py`, `vm_dispatch.py`, `source_checks.py`) too.
- Preserve opt-in serial reproducibility (`WAVE_TEST_VM_JOBS=1` runs the same units in fixed
  deterministic order).
- Keep fail-closed image integrity: pinned image hashes are verified on every `prepare()` call,
  including cache hits.

## 3. User Stories

### US-001: Cached rootfs template for `transfer.prepare()`

**Description:** As a Wave developer (and as a non-generation VM dispatch), I want the pinned
rootfs (and optional npm payload) unpacked once per pinned source digest into a private content-
verified template and cloned per attempt with copy-on-write, so that every `prepare()` does not
re-decompress a 216 MB `.tar.xz` archive.

**Acceptance Criteria:**

- [x] Template cache root is `bootcache.cache_directory() / 'rootfs-templates'` (so `PI_WAVE_VM_BOOT_CACHE` relocates it and the parent cache directory stays mode `0700`); template directories are built in a private temporary directory and published atomically; concurrent misses are safe (losing publisher discards its staging copy and uses the published winner).
- [x] Template key is a SHA-256 digest over `ROOTFS` and, when `runtime` is provided, `NODE` and `NODE_ARCHIVE` — independent of repository source files (`guest.py`, `bytecode_proof.py`, `init`).
- [x] On every `prepare()` call (hit or miss), `Image` and the rootfs archive are hash-verified via `checked()`; when `runtime` is provided, `node` (and `node-v24.21.0-linux-arm64.tar.xz` when present) is hash-verified too. A tampered source image always raises `ValueError('image digest mismatch')` even with a warm cache.
- [x] The cached template contains only deterministic archive-derived content: rootfs-extracted files and their `lib/` symlinks (with the extra node shared libraries when `runtime` is given), `usr/bin/node` (via `runtime(ram)` only inside template construction is NOT used — instead `usr/bin/node` and npm extraction come from the hash-checked pinned inputs inside template build; fresh per-attempt `runtime(ram)` is avoided so custom callables cannot poison a shared cache — see FR-5), and preserves original file modes (`0755` rootfs payload, `0644` npm).
- [x] Fresh per-attempt files (`dev`/`proc`/`tmp` dirs, `pip.whl`, `bin/sh`, `usr/bin/python3`, `dhcp`, `guest.py`, `bytecode_proof.py`, `init`, directory mode `0755` pass, `compiled_boot`) are materialized outside the template so edits to package source files always take effect immediately.
- [x] Cache hits verify the template's `manifest.json` (every listed regular file's SHA-256 and exact regular-file set) before cloning; a missing, corrupt or tampered template is rebuilt from the verified source archive, never served.
- [x] Cloning into `root/ram` uses `/bin/cp -cR` (APFS copy-on-write clones with distinct inodes, preserving symlinks and modes); `root/ram` must not exist beforehand (callers' existing contract).
- [x] Focused tests pass: cold vs hit output equivalence, distinct inodes and write isolation, `chmod` isolation, corrupt-template rebuild, tampered-source rejection on a warm cache, node and non-node variants.

### US-002: Parallel subprocess-isolated runner for `test-vm.sh` Python suites

**Description:** As a maintainer running the offline VM gate, I want the Python suites executed
concurrently in separate child processes under a bounded worker pool, so that independent VMs use
available CPU cores without sharing mutable process state.

**Acceptance Criteria:**

- [x] A test-only helper `extensions/pi-agent-wave/test/support/vm/parallel_runner.py` executes an explicit list of `(unit_id, argv)` units with `subprocess` children (`python3 -I -B` argv per unit) using a `ThreadPoolExecutor` (stdlib only), `WAVE_TEST_VM_JOBS` parallel workers (default `4`), and rejects non-integer or `< 1` values with exit code `2`.
- [x] `WAVE_TEST_VM_JOBS=1` executes every unit sequentially in manifest order.
- [x] Each unit runs in its own child process (never threads inside one Python process), so process-global mutations such as `os.chdir` in `test_dispatch.py` cannot leak between concurrent or sequential tests.
- [x] Units never split classes with shared `setUpClass` state: `AutomaticBoot`, `Journey.test_replay_and_repair`, `test_bootcache.py`, `test_service.py`, `test_transfer.py`, `test_workspace_boot.py`, `test_prepared.py` (incl. `ToolProbe`/`LanguageProfiles` classes in `test_dispatch.py` non-`Dispatch` group), and `test_replay.py` run as fixed file/class groups; `Dispatch` methods (from `test_dispatch.py`) are sharded one method per unit. Non-`Dispatch` classes of `test_dispatch.py` (`MandatoryVM`, `ProviderPreparation`, `StoppedCollection`) run together as one unit.
- [x] The unit manifest covers every test that the current serial `test-vm.sh` runs exactly once: verified by a focused test that enumerates `test_*` leaf test IDs from the real test modules in a child `python3 -I -B` process and compares against the manifest's enumerated test IDs.
- [x] Runner captures each unit's combined stdout/stderr into a per-unit log file, prints one flushed progress line per completion (`PASS`/`FAIL` with unit id and elapsed seconds) plus a final wall-time and pass/fail summary, prints failed units' log tails and paths, and exits non-zero if any unit failed or timed out. Timed-out units are terminated cleanly (process group kill) and reported failed.
- [x] `scripts/test-vm.sh` keeps its `npm run typecheck` and `scripts/test-isolated.sh` Node phase unchanged, keeps its existing environment unsets, and invokes `python3 -I -B test/support/vm/run_parallel.py` (which supplies the manifest and calls `parallel_runner.run_units`) with inherited `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR`.

### US-003: Verification, documentation and measured speedup proof

**Description:** As a maintainer, I want focused unit/integration tests first (red then green) and
a real end-to-end `test-vm.sh` run with measured wall time, so that the speedup is proven and no
coverage was lost.

**Acceptance Criteria:**

- [x] `specification.md` §9 and `extensions/pi-agent-wave/README.md` updated before implementation to record the template cache and `WAVE_TEST_VM_JOBS` contract.
- [x] Focused tests written before code fail for the expected reason, then pass after implementation.
- [x] Existing `test_bootcache.py`, `test_prepared.py`, `test_transfer.py` pass unchanged.
- [x] Full `scripts/test-vm.sh` (with real `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR`, default `WAVE_TEST_VM_JOBS`) runs to completion offline with exit 0 and recorded wall time; all Python tests from the serial gate are accounted for in the runner summary.
- [x] `npm run typecheck` and `git diff --check` pass; no packaged file list change (new Python files live under `test/support/vm/` which is not packaged; `lib/vm/transfer.py` is already packaged).
- [x] No live provider calls, no network NAT tests enabled, no commit/push/migration.

## 4. Functional Requirements

- **FR-1:** Template directory layout: `<cache>/rootfs-templates/<key>/manifest.json` plus `<cache>/rootfs-templates/<key>/ram-base/...`. `manifest.json` is `{"version": 1, "files": {relative_posix_path: sha256_hex}}` covering every regular file under `ram-base/` (symlinks are reconstructed from a fixed formula, not trusted from disk without check — verify symlink targets in manifest too via a `"links"` map or include symlinks in verification so a swapped symlink fails verification and triggers rebuild).
- **FR-2:** Template construction extracts from the `checked(..., ROOTFS)` bytes in memory once (or streams `BytesIO(archive)` exactly as today) the exact file set and destination mapping of the existing `prepare()` loop, applies `chmod(0o755)` to extracted rootfs files, and creates the exact `lib/` symlinks (`libexpat.so.1`, `libz.so.1`, `libbz2.so.1.0`, `liblzma.so.5`, `libzstd.so.1`, plus `libstdc++.so.6` when `with_node`). For `with_node`, template also installs hash-checked `usr/bin/node` (`0755`) and npm files from the hash-checked `NODE_ARCHIVE` (paths validated non-absolute without `..`, mode `0644`).
- **FR-3:** Fresh `prepare()` never calls the caller's `runtime` closure on the cached path; `prepare()` computes `with_node = bool(runtime)` and, when `with_node`, writes `usr/bin/node` fresh via the same bytes as `node_runtime(images)` (hash-checked `images / 'node'`) — identical output without executing arbitrary closures into or out of cache. (Verified all repository callers pass only `None` or `node_runtime(...)`.)
- **FR-4:** Template hit check requires `manifest.json` present and valid JSON, every listed file hash matches on disk, and symlink map matches exactly; any mismatch, extra/missing regular file or broken symlink rebuilds the template from the verified archive. Rebuilt template publishes by building into `<parent>/.tmp-<pid>-<token>` then `os.rename` to final `<key>` only if `<key>` does not already exist (handle concurrent winner via `OSError` `EEXIST`/`ENOTEMPTY` fallback after validating the winner).
- **FR-5:** Per-attempt `root/ram` is produced by `subprocess.run(['/bin/cp', '-cR', str(template_ram), str(ram)], check=True)` where `ram` did not exist before; then `dev`/`proc`/`tmp` created, `pip.whl` (if present, hash-checked, `0644`), `bin/sh` -> `/busybox`, `usr/bin/python3` -> `python3.12`, `dhcp` (`0755`), `guest.py`, `bytecode_proof.py`, `init` (`0755`) written fresh, non-symlink directories set `0755`, and `compiled_boot(root, HERE)` called.
- **FR-6:** `parallel_runner.py` uses `concurrent.futures.ThreadPoolExecutor(max_workers=jobs)`, launches each unit with `subprocess.Popen(argv, cwd=repo_package_dir, env=passed_env, stdout=log_file, stderr=subprocess.STDOUT, start_new_session=True)`, enforces a per-unit timeout (default 1800s, configurable only via parameter for tests), and on timeout sends `SIGKILL` to the child's process group (`os.killpg`) after collecting return code, cleaning up its log handle.
- **FR-7:** `parallel_runner.py` validates `jobs` from `WAVE_TEST_VM_JOBS` (strip whitespace, must parse as integer `>= 1`, else `SystemExit(2)` or `ValueError` mapped to exit `2` by `run_parallel.py`).

## 5. Non-Goals (Out of Scope)

- No weakening, deleting, merging-away or skipping any existing test or assertion; no change to `AutomaticBoot`/`test_bootcache.py` cold Swift compile coverage (cold compilation coverage stays intact).
- No parallelizing inside a single VM or changing `OfflineLinux.swift` networking/stdio model.
- No caching of `guest.py`, `bytecode_proof.py`, `init` or `boot` inside the rootfs template (`boot` already has its own content-addressed cache).
- No prepared-generation format or protocol change (`prepared.identity()` hashes `transfer.py` source bytes, so a fresh `prepared.prepare()` seals a new generation pin once; already-sealed pinned generations are untouched and never rebuilt on dispatch).
- No Bun matrix or full Node suite parallelism change (`test-isolated.sh` already runs in ~2.5 min).
- No live provider checks, commits, pushes or real migrations.

## 6. Design Considerations

- Test-only Python helpers live under `extensions/pi-agent-wave/test/support/vm/` (`parallel_runner.py`, `run_parallel.py`, `test_transfer_cache.py`, `test_parallel_runner.py`). `test/` is excluded from the npm package `files` list, so package artifact entry count stays unchanged.
- Serial order fallback (`WAVE_TEST_VM_JOBS=1`) uses the manifest's deterministic unit order.

## 7. Technical Considerations

- `test_dispatch.py` calls `os.chdir(repo)` inside `run_attempt` (`addCleanup(os.chdir, ...)`). Subprocess isolation per unit prevents cross-test CWD leakage and `mock.patch` collisions.
- `test_bootcache.py` shares compiled state via `setUpClass` and mocks `subprocess.run` in `setUp` — never shard its methods across processes.
- Memory: 4 concurrent VMs configured with 2 GiB guest RAM fit comfortably in 64 GB host RAM. Cold Swift compiles run concurrently in separate `-module-cache-path` dirs already (`bootcache.py` and `AutomaticBoot` temp roots).
- `prepared.py` `prepare()` calls `transfer.prepare(work, images, transfer.node_runtime(images))`; template cache speeds its base-ram build too, and `pack` (cpio) runs unchanged from the freshly materialized `ram`.

## 8. Success Metrics

- `transfer.prepare()` warm hit measured at **< 2s** vs ~11.9s before (at least 5x faster; expected ~10x).
- Full `scripts/test-vm.sh` wall time **< 15 minutes** (target ~7–9 minutes) vs ~40+ minutes serial baseline, with exit 0 and identical Python test count.
- Zero weakened assertions, zero lost test cases, zero orphaned VM processes after completion.

## 9. Open Questions

- None for implementation scope: user explicitly chose option 2 (`parallel-and-cache`) at m05377 and instructed `Capture this in a prd then implement` at m05390. Optimal `WAVE_TEST_VM_JOBS` beyond default 4 (e.g. 5 or 6 on 10-core hosts) can be tuned later by operators via env var without code changes.

## 10. Quality Gates

Run from repository root (VM gate needs the operator's `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` paths):

```sh
python3 -I -B extensions/pi-agent-wave/test/support/vm/test_parallel_runner.py -v
WAVE_TEST_IMAGE_DIR="$WAVE_TEST_IMAGE_DIR" WAVE_TEST_RUNTIME_DIR="$WAVE_TEST_RUNTIME_DIR" PI_WAVE_VM_BOOT_CACHE="$(mktemp -d)" python3 -I -B extensions/pi-agent-wave/test/support/vm/test_transfer_cache.py -v
(cd extensions/pi-agent-wave && npm run typecheck)
WAVE_TEST_IMAGE_DIR="$WAVE_TEST_IMAGE_DIR" WAVE_TEST_RUNTIME_DIR="$WAVE_TEST_RUNTIME_DIR" extensions/pi-agent-wave/scripts/test-vm.sh
git diff --check
```

## 11. Execution Record (2026-12-31)

Status: implemented and verified offline. Base revision `0aa8b3a7a1fb7e26be8112e8456cd9a5534f5a47`
(HEAD unchanged; no commit, push, live provider call, NAT test or migration). Evidence files are in
`agent-output/vm-gate-speedup/`.

### RED then GREEN

- `test_transfer_cache.py` RED (`red-transfer.log`): 4 tests, `FAILED (failures=2, errors=1)` in
  136.610s before template caching existed (including `caller runtime closure must not be executed
  on cached path`). GREEN (`green-transfer.log`): 4/4 `OK` in 180.446s, covering node and non-node
  variants, cold/warm equivalence, distinct inodes, write/chmod isolation, template corruption
  (file bytes, symlink, extra file, manifest) rebuild, tampered source rejection on a warm cache,
  and runtime closure skip on hit.
- `test_parallel_runner.py` RED (`red-parallel.log`): `ModuleNotFoundError: No module named
  'parallel_runner'`. GREEN (`green-parallel.log` and inside full gate run 2): 7/7 `OK` in 4.056s,
  covering job validation and exit 2, concurrency vs `WAVE_TEST_VM_JOBS=1` serial manifest order,
  subprocess cwd/mock isolation, failure reporting while other units finish, process-group timeout
  kill, exact serial manifest leaf-ID equality without duplicates, and `--dry-run`.

### Full offline `test-vm.sh` gate

- Run 1 (`/tmp/vm-gate-parallel-full.log`): exposed one stale test pin in
  `test/automatic-discovery.test.ts:18` (pinned the old literal serial Python lines in
  `test-vm.sh`); updated that test to assert `test-vm.sh` runs `test_parallel_runner.py` and
  `run_parallel.py` and to verify `run_parallel.py --dry-run` still selects `AutomaticBoot` and
  `Journey.test_replay_and_repair`.
- Run 2 (`test-vm-full.log`, metadata `returncode: 0, wall_s: 733.477`):
  - Total wall time: **733.477s (12.225 min)** — **< 15 min** upper-bound target met, ~72.8% below
    the ~45 min serial baseline (short of the ~7–9 min point estimate because the three cold Swift
    boot-compilation suites (`AutomaticBoot`, `Journey.test_replay_and_repair`, `test_bootcache.py`)
    run concurrently under load and take longer individually than on an idle host).
  - `npm run typecheck` passed; Node isolated phase: **531 tests, 531 passed, 0 failed, 0 skipped**,
    `duration_ms 75304.013167`, `isolated test scratch removed (pass)`.
  - `test_parallel_runner.py` preflight guard inside `test-vm.sh`: 7/7 `OK`.
  - Python parallel VM units: **39/39 units passed, 0 failed** in **652.7s**; per-unit logs summed
    (`python-gate-details.json`, `verified-metrics.json`) = **146 Python test methods**, identical
    to the serial gate's 146-method selection (also proven independently by
    `test_manifest_covers_exact_serial_selection_without_duplicates`).
  - Note: `test-vm.sh` runs `test_parallel_runner.py` (about 4s) before `run_parallel.py` so manifest
    coverage and runner contracts self-check inside the gate on every run.

### Warm `prepare()` timing and packaging checks

- Warm rootfs template + warm boot cache, 3 runs (`transfer.prepare` with
  `transfer.node_runtime(images)`): **1.222s, 1.151s, 1.156s** — **< 2s** target met (~10.3x faster
  than ~11.9s before, ~90% reduction).
- Warm rootfs template + cold boot cache: **54.863s** (Swift `boot` compile for a fresh cache root
  dominates; rootfs unpacking cost is still saved).
- `git diff --check`: exit 0. `npm pack --dry-run --json --ignore-scripts`: **244** packaged files,
  **0** under `test/`, `lib/vm/transfer.py` included — packaged file list unchanged.
