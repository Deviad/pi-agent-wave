#!/bin/sh
# Offline release checks for the supported VM path. No real provider credentials.
set -eu
cd "$(dirname "$0")/.."
: "${WAVE_TEST_IMAGE_DIR:?Set an absolute path to the pinned kernel and root archive}"
: "${WAVE_TEST_RUNTIME_DIR:?Set an absolute path to the pinned Linux ARM64 node directory}"
for dir in "$WAVE_TEST_IMAGE_DIR" "$WAVE_TEST_RUNTIME_DIR"; do
    case "$dir" in /*) ;; *) echo 'VM test directories must be absolute' >&2; exit 2 ;; esac
done
for file in "$WAVE_TEST_IMAGE_DIR/Image" "$WAVE_TEST_IMAGE_DIR/noble-server-cloudimg-arm64-root.tar.xz" "$WAVE_TEST_RUNTIME_DIR/node"; do
    test -f "$file" || { echo "Missing VM test artifact: $file" >&2; exit 2; }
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
    test/dispatch-workspace-preparation.test.ts test/runtime-settle.test.ts \
    test/build-worktree.test.ts test/runtime-integration.test.ts test/auto-collect.test.ts
python3 -I -B test/support/vm/test_automatic_controls.py AutomaticBoot -v
python3 -I -B test/support/vm/test_automatic_journey.py Journey.test_replay_and_repair -v
python3 -I -B -m unittest discover -s test/support/vm -p test_service.py -v
for suite in test_prepared test_tools_probe test_language_profiles test_replay test_transfer test_workspace_boot test_dispatch test_bootcache; do
    python3 -I -B "test/support/vm/$suite.py" -v
done
