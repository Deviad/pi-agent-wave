# PRD: Fresh-device VM image bootstrap

**Status:** Approved for implementation (operator selected scope `bootstrapper_and_test_flag` and workflow `prd_then_implement` via questionnaire on 2026-12-28).
**Plan of record:** `specification.md` (§Restricted VM dispatch) and `product.md` (VM image paragraph) record the behavior and are updated with this PRD, per repository convention (`AGENTS.md`); this PRD is the implementation work order, not a competing plan of record.

## 1. Introduction

Wave's workers run only in disposable Linux VMs. Today an operator on a fresh Apple-silicon Mac must manually find and place kernel, rootfs and Node files in `~/.cache/pi-agent-wave`, and `test-vm.sh` additionally requires two undocumented-by-manual-step files (`node-v24.21.0-linux-arm64.tar.xz` and `pip.whl`) that cannot be sourced from their original upstreams by name alone: `pip.whl` is a locally built wheel with fixed zip metadata (the PyPI `pip` wheel has a different hash), and `Image` is extracted from a gzip-compressed kernel inside an Ubuntu `.deb`.

All five files' bytes are deterministically reproducible from five immutable, SHA-256-pinned upstream URLs (verified live on this host). This PRD adds an explicit, operator-initiated bootstrap command and a `test-vm.sh --prepare-images` flag that provision those five exact files without ever allowing implicit downloads during dispatch, retry, settlement or tests.

## 2. Goals

- A fresh machine gets all five required VM files byte-identical to production SHA-256 pins with one operator command (`python3 -I -B scripts/bootstrap_vm_images.py --apply`) or one test-gate flag (`scripts/test-vm.sh --prepare-images`).
- Eliminate manual file hunting and stale rolling-URL hazards (Ubuntu `current/` has already rotated from `b68ef044…` to `4d9ef4fc…`).
- Preserve the load-bearing safety invariants: no bundling in npm/Git, no automatic download in dispatch/retry/settlement/worker execution or default test runs, offline default, atomic publication, digest-verified trust.
- Make `test-vm.sh` work out of the box against `PI_WAVE_VM_IMAGES` or `~/.cache/pi-agent-wave` without manually exporting `WAVE_TEST_IMAGE_DIR`/`WAVE_TEST_RUNTIME_DIR`.

## 3. User Stories

### US-001: Dry-run and safe destination resolution

**Description:** As an operator on a new machine, I want to preview what bootstrap will do before it touches the network or disk, so that I can see exact sources, hashes and destination paths.

**Acceptance Criteria:**

- [x] Running `python3 -I -B scripts/bootstrap_vm_images.py` with no flags performs zero network requests, writes nothing, and prints per-artifact status (`valid` skip / `missing` or `mismatch` download+derive) plus source URLs, SHA-256s and target paths.
- [x] Destination precedence is `--destination` (absolute path) > non-empty `PI_WAVE_VM_IMAGES` (absolute path) > `$HOME/.cache/pi-agent-wave`. Empty or relative `PI_WAVE_VM_IMAGES` or relative `--destination` exits nonzero (exit code 2) with a clear message and zero network calls.
- [x] Running as root (`os.geteuid() == 0`) is refused in `--apply` mode with a clear message (never writes root-owned image caches or executes build steps as root).

### US-002: Hash-pinned fetch and derivation of all five artifacts

**Description:** As an operator, I want `--apply` to fetch only hash-verified HTTPS inputs and derive the exact five pinned files, so that the result is identical to the canonical cache.

**Acceptance Criteria:**

- [x] `scripts/bootstrap_vm_images.py` is stdlib-only at module scope and importable without side effects (`scripts/*.py` is packaged in npm).
- [x] Five upstream downloads with immutable URLs, exact byte sizes and SHA-256s:
  - Kernel deb: `https://ports.ubuntu.com/ubuntu-ports/pool/main/l/linux-signed/linux-image-6.8.0-147-generic_6.8.0-147.147_arm64.deb` (`75159df987469ba9feb93a638a7f2a42511802fbf0f06ff891d2702bd7d3b23c`, 18,313,352 bytes).
  - Rootfs tarball: `https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-arm64-root.tar.xz` (`b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652`, 216,215,656 bytes).
  - Node tarball: `https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-arm64.tar.xz` (`6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2`, 30,843,004 bytes).
  - pip sdist: `https://files.pythonhosted.org/packages/fa/e8/0842d757e483e895e670f655084cfe8b8c72580c6769a76b30b2789a0608/pip-26.2.2.tar.gz` (`3a8e5c800492787f33a4114ef54444546c340df428974ebba17e0fd47e11af2f`, 1,863,336 bytes).
  - flit_core wheel: `https://files.pythonhosted.org/packages/38/2a/8ea4bd54734f0fcbb507c28cb6b79d72f528e40498178a01cb35fc5d686f/flit_core-4.1.0-py3-none-any.whl` (`17398cdd2c38b24047a5a9c93089ec5c0bf12ec3d1469bbf69c27ed7965299db`, 45,622 bytes).
- [x] Downloads stream to files inside a private `0700` staging dir under the destination's filesystem, verify final URL is HTTPS (and refuse non-HTTPS start URLs), abort if stream exceeds expected byte size, and verify exact size and SHA-256 before any derivation.
- [x] Derived outputs and modes match the pins:
  - `Image` = gzip-decompressed `boot/vmlinuz-6.8.0-147-generic` from kernel deb (`ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f`, 59,079,048 bytes, mode `0600`).
  - `noble-server-cloudimg-arm64-root.tar.xz` = verified rootfs download (same SHA-256 above, mode `0600`).
  - `node-v24.21.0-linux-arm64.tar.xz` = verified Node tarball download (same SHA-256 above, mode `0600`).
  - `node` = regular file member `node-v24.21.0-linux-arm64/bin/node` from Node tarball (`0f8949d1028f6d61506b2d5bc57e7e6fe893d7b1997509b7847294fc9c616584`, 122,893,672 bytes, mode `0755`).
  - `pip.whl` = built from verified sdist via `flit_core` loaded from verified wheel in an isolated `python3 -I -B` subprocess (no network, `shell=False`, 120 s timeout), zip entries re-emitted in original order with `date_time=(2026, 10, 25, 18, 24, 36)`, original `compress_type`/`external_attr`/`create_system`/`extra`/`internal_attr`, `compresslevel=6` (`8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb`, 1,819,937 bytes, mode `0600`). Verified empirically on this host to reproduce the exact SHA-256.

### US-003: Atomic publication, idempotent skip and no partial clobbering

**Description:** As an operator whose laptop might sleep or lose network mid-download, I want existing good files never corrupted and staging always cleaned up, so that retrying bootstrap is safe.

**Acceptance Criteria:**

- [x] Each of the 5 target files in destination is checked by type and SHA-256 before downloading anything: a regular file with matching SHA-256 is reported `valid` and skipped (never re-downloaded, never re-written; inode and mtime unchanged).
- [x] Symlink targets at any of the 5 destination paths are refused with a clear error before network access or placement.
- [x] Newly built artifacts are fsync'd and moved into destination with same-filesystem atomic `os.replace` one at a time, then re-verified by SHA-256; destination directory is mode `0700` (`0o755`/`0o600` fallback if existing umask/permissions differ: `chmod` destination to `0700` on creation).
- [x] Staging directory is removed in a `finally` block on success and on every failure; on failure pre-existing valid files remain byte-identical and no partial file exists at a target path.
- [x] Per-artifact download laziness: only artifacts that are not already valid cause their source downloads (e.g. valid `pip.whl` skips pip sdist + flit_core wheel downloads; valid `node` and valid `node-…tar.xz` skip Node tarball download).
- [x] Exit code is 0 on success (dry-run or `--apply`); nonzero with actionable error message on any failure. No shell execution (`shell=False` everywhere) and no host package installation.

### US-004: `test-vm.sh` defaults and explicit `--prepare-images`

**Description:** As a developer running the offline VM gate, I want `test-vm.sh` to find my image directory automatically and optionally provision it via one explicit flag, so that I don't hand-export paths or get surprised by network downloads.

**Acceptance Criteria:**

- [x] When unset (or empty), `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` independently default to non-empty `PI_WAVE_VM_IMAGES` if set, else `$HOME/.cache/pi-agent-wave`. Both must resolve to absolute directories (`/*`), else exit 2 with a clear message.
- [x] Without `--prepare-images`, `test-vm.sh` never invokes bootstrap or downloads anything; if any of the 5 expected files (`Image`, `noble-server-cloudimg-arm64-root.tar.xz`, `node`, `node-v24.21.0-linux-arm64.tar.xz`, `pip.whl`) is missing in `WAVE_TEST_IMAGE_DIR` (or `node` missing in `WAVE_TEST_RUNTIME_DIR`), it exits nonzero with an actionable message naming `scripts/bootstrap_vm_images.py --apply` and `test-vm.sh --prepare-images`.
- [x] `scripts/test-vm.sh --prepare-images` runs `python3 -I -B scripts/bootstrap_vm_images.py --apply --destination "$WAVE_TEST_IMAGE_DIR"` before artifact preflight and then runs the normal gate; it refuses (exit 2) if `WAVE_TEST_RUNTIME_DIR` resolves to a different path from `WAVE_TEST_IMAGE_DIR`.
- [x] Unknown arguments to `test-vm.sh` are rejected with exit 2 and usage text.
- [x] Existing `scripts/test-isolated.sh …` and `python3 -I -B …` line-start invocation lines remain unchanged so `progress-discovery.test.ts` and `automatic-discovery.test.ts` pass unchanged.

### US-005: Documentation and end-to-end real-input verification

**Description:** As a fresh-device operator or contributor reading the READMEs, I want accurate instructions and a proven bootstrap, so that following the docs works on a clean machine.

**Acceptance Criteria:**

- [x] `extensions/pi-agent-wave/README.md` (`Restricted VM dispatch`) documents all five base files in one table with SHA-256s, immutable source URLs, how `Image` and `pip.whl` are derived, the bootstrap dry-run/`--apply` commands, the explicit non-goals (never bundled, never auto-fetched on dispatch/retry/tests) and `test-vm.sh` defaults / `--prepare-images`. Replaces "No images are bundled or fetched automatically" with wording that distinguishes *dispatch/test runtime* from the *explicit bootstrap command*.
- [x] Root `README.md` §`## 1. Install ACPX and configure VM images` replaces the `# Put both pinned files…` placeholder comment with the real bootstrap dry-run and `--apply` commands (and optional `test-vm.sh --prepare-images`), while preserving every string required by `package-docs.test.ts` (all headings, `PI_WAVE_VM_IMAGES`, `AgentFS is not required for new runs`, etc.).
- [x] `tasks/handoff-vm-golden-image.md` non-interference note added in README/PRD (or handoff note) clarifying that base-artifact bootstrap does not close the toolchain-generation work order.
- [x] One live end-to-end proof into a **temporary** `--destination` (never touching real `~/.cache/pi-agent-wave`) downloads all five upstream inputs, verifies all five output SHA-256s equal the production pins, and matches byte-for-byte (`cmp`) against `~/.cache/pi-agent-wave/{Image,pip.whl,node}`; a second `--apply` run against that destination makes **zero** network calls and leaves all five inodes/mtimes unchanged. Temporary destination deleted afterwards.

## 4. Functional Requirements

- **FR-1:** Add `extensions/pi-agent-wave/scripts/bootstrap_vm_images.py` (stdlib-only, Python 3.12+, module docstring stating usage and invariants, clean `main(argv=None, environ=None, opener=None, dest_override=None)` / importable pure helpers for test injection).
- **FR-2:** `PINNED_DOWNLOADS` and `PINNED_OUTPUTS` constants hold exact URLs, SHA-256 hex strings and byte sizes from US-002/US-003. No CLI flag can override SHA-256 pins in production. Test-only injection (`pins`/`downloader` parameters on helper functions, never CLI flags) allows fast offline unit tests with small synthetic `.deb`/`.tar.xz`/`.tar.gz`/`.whl` fixtures.
- **FR-3:** Pure stdlib `.deb` `ar` reader: validate `!<arch>\n` magic, 60-byte member headers with trailing `` `\n ``, odd-length newline padding, find `data.tar.*` member, open via `tarfile.open(fileobj=..., mode='r:*')`, extract exact member `boot/vmlinuz-6.8.0-147-generic` (regular file, `member.isfile()`), `gzip` decompress to output file and verify hash/size.
- **FR-4:** Safe archive member extraction for `Image` and `node`: never extract tar paths blindly to disk via `extractall` without filter (pip sdist extraction uses `filter='data'`); for `node` and kernel stream the single named regular member to the staging output file and verify size/hash.
- **FR-5:** HTTPS enforcement: reject any input URL whose scheme is not `https` and verify `response.geturl()` after redirects still has scheme `https`. Bound download bytes to expected size (`> expected` aborts immediately) and set per-read socket timeout (e.g. 60 s).
- **FR-6:** `pip.whl` derivation runs `subprocess.run([sys.executable, "-I", "-B", "-c", _FLIT_BUILD_CODE, str(flit_wheel), str(out_dir)], cwd=str(sdist_root), timeout=120, check=True, capture_output=True, text=True)` with `shell=False`, then normalizes zip entries with fixed `date_time` into staging `pip.whl` and verifies SHA-256/size. Extract sdist via `tarfile.open(...).extractall(src_dir, filter='data')` into staging so `src_dir/pip-26.2.2` is cwd.
- **FR-7:** `test-vm.sh` bash edits use `set -euo pipefail` style compatible with existing script, resolve repo root via existing `ROOT` variable (`cd "$ROOT"`), and keep line-start-anchored gate commands byte-identical.

## 5. Non-Goals (Out of Scope)

- Automatic download or rebuild during `delegate_graph` dispatch, retry, integration, settlement, doctor or ordinary test runs. `transfer.py` and `vm_dispatch.py` keep their fail-closed "missing images" behavior unchanged.
- Bundling VM images inside npm or Git.
- Toolchain generations, signed manifests, Go/uv/JVM/Rust/TS profiles or golden-image lifecycle (`tasks/handoff-vm-golden-image.md`) — unchanged and separate.
- Auto-updating image versions (Ubuntu kernel/rootfs, Node, pip, flit_core): changing a pin is a deliberate source-code edit with new SHA-256s.
- Non-Apple-silicon image architectures (only Linux ARM64 guests are supported by the current pins).
- npm scripts wrapper or new `package.json` `files` entries (`scripts/*.py` already ships; `package-manifest.test.ts` and `package-artifact.test.ts` stay unchanged).

## 6. Design Considerations

- Dry-run default mirrors repository safety rules (`AGENTS.md` System safety: "Migration and initialization default to dry-run. Never run `apply` against the real Pi installation without explicit authorization.").
- Downloads go to disk, not RAM, because rootfs is 216 MB and derived `node` is 123 MB. Use 1 MiB chunks.
- Output cleanliness: concise per-file lines (`keep Image (sha256 verified)`, `fetch …`, `ok …`), never print environment dictionaries, credentials or full tracebacks containing sensitive host paths on ordinary HTTP errors.

## 7. Technical Considerations

- Placement of new script: `extensions/pi-agent-wave/scripts/bootstrap_vm_images.py` → matches `"scripts/*.py"` in `package.json` `files`, and `package-portability.test.ts` forbids absolute host imports in shipped code.
- Unit tests (Python `unittest`, stdlib only, run in `test-isolated.sh`? Check how `test/runtime-v1-python.test.ts` or `test/python-test-files.test.ts` discovers Python tests — Node test runner discovers `*.test.ts`, so add a Node bridge `test/vm-image-bootstrap.test.ts` that runs `python3 -I -B -m unittest` on `test/support/vm/test_vm_image_bootstrap.py` OR runs pure `python3 -I -B` unit test script via `execFileSync` in a `test()` like existing Python bridge tests). Node bridge tests also test `test-vm.sh` flag parsing and preflight behavior with a fake `PATH` shim so `test-vm.sh` never boots a VM in ordinary unit tests (set fake preflight commands / or source-check script structure + run preflight with fake `npm`/`python3` stubs in temp `PATH` so gate exits early deterministically before VM steps). Ensure tests pass offline and use temporary directories only (and disposable `HOME` in env so real cache is never touched).
- `test-isolated.sh` unsets `PI_WAVE_VM_IMAGES` / `WAVE_TEST_*` and sets private `HOME`, so tests must pass `PI_WAVE_VM_IMAGES` or `--destination` explicitly and must never depend on the operator's real cache.

## 8. Success Metrics

- Fresh-machine bootstrap requires 1 command instead of manual multi-site hunting and wheel compilation guesswork; 100% of the 5 outputs match production SHA-256 on the first run.
- Default `test-vm.sh` with provisioned default cache requires 0 environment variables.
- 0 network calls during dry-run, during default `test-vm.sh`, or when all 5 files already verify valid under `--apply` (proven by injected counting opener / network trap).

## 9. Open Questions

None — scope and workflow resolved by operator questionnaire (m05646).

## 10. Quality Gates

Run from repository root (or `extensions/pi-agent-wave` where noted):

```sh
TMPDIR=/tmp node --experimental-strip-types --test extensions/pi-agent-wave/test/vm-image-bootstrap.test.ts extensions/pi-agent-wave/test/progress-discovery.test.ts extensions/pi-agent-wave/test/automatic-discovery.test.ts
cd extensions/pi-agent-wave && npm run typecheck
cd extensions/pi-agent-wave && bun test test/package-manifest.test.ts test/package-portability.test.ts test/package-artifact.test.ts test/package-docs.test.ts
extensions/pi-agent-wave/scripts/test-isolated.sh
git diff --check
```

Live end-to-end proof (operator-authorized in this task: downloads public upstream artifacts into a temporary directory, spends zero model credits):
`python3 -I -B extensions/pi-agent-wave/scripts/bootstrap_vm_images.py --apply --destination <fresh temp dir>` → verify all five SHA-256s and second-run zero-network skip, then delete `<fresh temp dir>`.

## Evidence record (filled after implementation)

Measured on branch `main` at base commit `0aa8b3a`, dated 2026-12-31, uncommitted. The working tree also holds the separate uncommitted `tasks/prd-vm-gate-test-speed.md` increment (preserved untouched in scope; shared `test-vm.sh`, `specification.md`, `AGENTS.md` and README edits are additive). No commit, push or merge was performed.

### Files

- Added shipped script: `extensions/pi-agent-wave/scripts/bootstrap_vm_images.py` (stdlib-only, `python3 -I -B` compatible, `shell=False` throughout, fsync + atomic `os.replace` publication after full derivation and SHA-256 verification).
- Added tests: `extensions/pi-agent-wave/test/support/vm/test_vm_image_bootstrap.py` (11 Python unit tests, all with injected `opener` fakes — zero real network in tests) and `extensions/pi-agent-wave/test/vm-image-bootstrap.test.ts` (3 Node tests wrapping the Python suite, isolated CLI dry-run checks and a stubbed mini-repo `test-vm.sh` contract test). Included in `test-vm.sh`'s Node phase (now 42 files, computed programmatically from `scripts/test-vm.sh`).
- Updated `extensions/pi-agent-wave/scripts/test-vm.sh` (default `WAVE_TEST_IMAGE_DIR` / `WAVE_TEST_RUNTIME_DIR`, `--prepare-images` flag, five-artifact preflight printing bootstrap remediation, never downloads without the flag).
- Docs synchronized: `specification.md` (line 324 image policy and `test-vm.sh` 42-file Node phase count — correcting the previously stale 46 count to the computed value), `product.md` (line 133), `extensions/pi-agent-wave/README.md` (five-file SHA-256/immutable-URL table, derivation notes, bootstrap dry-run/`--apply`, `test-vm.sh` defaults and `--prepare-images`) and root `README.md` (`## 1. Install ACPX and configure VM images` real commands replacing `# Put both pinned files…`).

### Defects found and fixed during verification

1. Real live `--apply` failed on the first download with `ports.ubuntu.com: HTTP Error 403: Forbidden` because Ubuntu Ports CDN rejects Python-urllib's default `User-Agent`. Fixed `_default_opener` to send `User-Agent: pi-agent-wave-bootstrap/1.0` (verified HTTP 206 on range probe) while keeping plain string URL args to injected `opener` fakes; pinned by `test_default_opener_sends_descriptive_user_agent_and_https_url` (passing run recorded in `live-proof.log` / `live-proof.json`).
2. Audit against AC 28 and `specification.md:324` found `PI_WAVE_VM_IMAGES=""` fell through to `$HOME/.cache/pi-agent-wave` instead of failing closed. Captured RED first (`agent-output/vm-image-bootstrap/red-empty-env.log`: `AssertionError: BootstrapError not raised`, 11 tests, 1 failure), fixed `resolve_destination` to refuse present-but-empty `PI_WAVE_VM_IMAGES`, then GREEN (`green-unit.log`: `Ran 11 tests ... OK`; real CLI `env PI_WAVE_VM_IMAGES="" python3 -I -B .../bootstrap_vm_images.py` exit code 2 with clear stderr).
3. Adding `test/vm-image-bootstrap.test.ts` to `test-vm.sh` collided with an over-broad test assertion `assert.doesNotMatch(log2, /bootstrap/)` because the `isolated ...` command line now names `test/vm-image-bootstrap.test.ts`. Narrowed assertion to `/bootstrap --apply/` (bootstrap command signature) and re-ran the exact extracted 42-file Node list.

### Measured gates and proof (logs in `agent-output/vm-image-bootstrap/`)

- Live end-to-end proof into a fresh temporary `--destination` (operator-authorized public downloads, zero model credits, real `~/.cache/pi-agent-wave` never written — read-only byte comparison only): dry-run exit 0 with zero writes, `--apply` exit 0 in **63.306 s**, all **5/5** SHA-256s match production pins and all **5/5** files are byte-identical to `~/.cache/pi-agent-wave` (`Image` 59,079,048 B; rootfs `216215656` B; `node` `122893672` B; `node-v24.21.0-linux-arm64.tar.xz` `30843004` B; `pip.whl` `1819937` B). Second `--apply` made **0** network calls (counting/trapping opener never invoked), left all five inodes and mtimes unchanged and left zero staging directories. Temp destination deleted. (`live-proof.json`, `live-proof.log`.)
- Python unit suite: `Ran 11 tests ... OK` (`green-unit.log`). Focused PRD Node gate (`vm-image-bootstrap.test.ts`, `progress-discovery.test.ts`, `automatic-discovery.test.ts`): **8 tests, 8 pass, 0 fail, 0 skipped** (`focused-node-final.log`).
- Full isolated suite on final tree (`full-isolated-final.log`): `scripts/test-isolated.sh` exit **0**, **1828** tests, **1821** pass, **0** fail, **7** skipped, 115 suites, `isolated test scratch removed (pass)`, **155 s** wall. All 7 skips confirmed by name: `accepted-files-write-fix` x2 (pinned VM images not present in isolated HOME), Python seal guest recovery x2 (`# SKIP`), live credential preflight (`PI_RUN_LIVE_PREFLIGHT`), real Herdr tabs (`# SKIP`), and `M30 packaged Coder` (`requires WAVE_TEST_IMAGE_DIR`).
- Offline VM gate `test-vm.sh` with default paths (`env -u WAVE_TEST_IMAGE_DIR -u WAVE_TEST_RUNTIME_DIR scripts/test-vm.sh`, run before adding `vm-image-bootstrap.test.ts` to the Node list): exit **0** in **715 s**; Node phase **531 pass, 0 fail, 0 skipped** (531 tests); Python VM suites **39/39** units passed in 639.2 s (`vm-gate-defaults.log`). After adding `test/vm-image-bootstrap.test.ts` to the Node list, ran that exact 42-file list programmatically extracted from `test-vm.sh` via `scripts/test-isolated.sh`: exit **0**, **534** tests, **532** pass, **0** fail, **2** skips, scratch removed `(pass)` in 58.36 s (`vm-gate-node-phase.log`). Python VM suites were not re-run after that Node-list-only edit.
- Package checks: `npm run typecheck` exit 0; Bun 4 package files (`package-manifest`, `package-portability`, `package-artifact`, `package-docs`) **25 pass, 0 fail** (`package-bun.log`); `npm pack --dry-run` **245** entries and `scripts/bootstrap_vm_images.py` is included (`pack-dry-run.json`); `npm publish --dry-run --json --ignore-scripts` exit **0** (`publish-dry-run.json`); Node-only installation rehearsal (`package-install-rehearsal.test.ts`) **2 pass, 0 fail** (`install-rehearsal.log`); `git diff --check` clean.

All 22 acceptance criteria above are checked against the passing tests and proofs listed here. Remaining non-AC work: commit/push/merge only on explicit user authorization.

