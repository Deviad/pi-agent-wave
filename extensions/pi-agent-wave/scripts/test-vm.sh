#!/bin/sh
# Offline release checks for the supported VM path. No real provider credentials.
# Never downloads by default; `--prepare-images` explicitly runs the operator bootstrap first.
set -eu
cd "$(dirname "$0")/.."
PREPARE_IMAGES=0
for arg in "$@"; do
    case "$arg" in
        --prepare-images) PREPARE_IMAGES=1 ;;
        *) echo "Usage: scripts/test-vm.sh [--prepare-images] (unknown argument: $arg)" >&2; exit 2 ;;
    esac
done
DEFAULT_IMAGES="${PI_WAVE_VM_IMAGES:-$HOME/.cache/pi-agent-wave}"
WAVE_TEST_IMAGE_DIR="${WAVE_TEST_IMAGE_DIR:-$DEFAULT_IMAGES}"
WAVE_TEST_RUNTIME_DIR="${WAVE_TEST_RUNTIME_DIR:-$DEFAULT_IMAGES}"
export WAVE_TEST_IMAGE_DIR WAVE_TEST_RUNTIME_DIR
for dir in "$WAVE_TEST_IMAGE_DIR" "$WAVE_TEST_RUNTIME_DIR"; do
    case "$dir" in /*) ;; *) echo 'VM test directories must be absolute' >&2; exit 2 ;; esac
done
if [ "$PREPARE_IMAGES" -eq 1 ]; then
    if [ "$WAVE_TEST_IMAGE_DIR" != "$WAVE_TEST_RUNTIME_DIR" ]; then
        echo 'test-vm.sh --prepare-images requires WAVE_TEST_IMAGE_DIR and WAVE_TEST_RUNTIME_DIR to be the same directory' >&2
        exit 2
    fi
    python3 -I -B scripts/bootstrap_vm_images.py --apply --destination "$WAVE_TEST_IMAGE_DIR"
fi
for file in \
    "$WAVE_TEST_IMAGE_DIR/Image" \
    "$WAVE_TEST_IMAGE_DIR/noble-server-cloudimg-arm64-root.tar.xz" \
    "$WAVE_TEST_IMAGE_DIR/node-v24.21.0-linux-arm64.tar.xz" \
    "$WAVE_TEST_IMAGE_DIR/pip.whl" \
    "$WAVE_TEST_RUNTIME_DIR/node"; do
    if [ ! -f "$file" ]; then
        echo "Missing VM test artifact: $file" >&2
        echo "Provision first with: python3 -I -B scripts/bootstrap_vm_images.py --apply   (or: scripts/test-vm.sh --prepare-images)" >&2
        exit 2
    fi
done
unset RUN_REAL_ACPX_MATRIX PI_CLAUDE_OAUTH_TOKEN_FILE PI_WAVE_VM_IMAGES PI_WAVE_VM_NETWORK PI_WAVE_VM_DNS WAVE_TEST_ONLINE_IMAGES
npm run typecheck
scripts/test-isolated.sh test/implementation-spec.test.ts test/implementation-spec-ordinary.test.ts test/spec-experiment.test.ts \
    test/capability-workspace.test.ts test/capability-checkpoint-retry.test.ts \
    test/acpx-doctor.test.ts test/claude-vm-oauth.test.mjs test/vm-providers.test.ts test/vm-tools.test.ts test/vm-snapshot.test.ts test/vm-staging.test.ts test/vm-catalog.test.ts test/live-view.test.ts \
    test/progress-discovery.test.ts test/progress-anomaly.test.ts test/progress-episodes.test.ts \
    test/vm-progress-compat.test.ts test/vm-progress-limits.test.ts test/worker-progress-wiring.test.ts \
    test/vm-work-adaptive.test.ts test/vm-work-detail.test.ts \
    test/adaptive-build.test.ts test/adaptive-plan.test.ts test/adaptive-repair.test.ts \
    test/automatic-discovery.test.ts test/automatic-approval.test.ts test/automatic-build-flow.test.ts \
    test/automatic-checks.test.ts test/automatic-display.test.ts test/automatic-mode.test.ts \
    test/automatic-planning.test.ts test/automatic-stories.test.ts test/automatic-replay-grant.test.ts \
    test/automatic-dispatch.test.ts test/automatic-entry.test.ts test/automatic-status.test.ts \
    test/automatic-failure-notice.test.ts \
    test/dispatch-workspace-preparation.test.ts test/runtime-settle.test.ts \
    test/build-worktree.test.ts test/runtime-integration.test.ts test/auto-collect.test.ts \
    test/submission-verification.test.ts test/vm-image-bootstrap.test.ts
python3 -I -B test/support/vm/test_parallel_runner.py -v
python3 -I -B test/support/vm/run_parallel.py
