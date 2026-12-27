#!/bin/sh
# From the repository root: sh extensions/pi-agent-wave/test/support/progress-replay.sh NEW_EVIDENCE_DIRECTORY
set -eu
umask 077
mkdir "${1:?new output directory required}"
out=$(cd "$1" && pwd -P)
private=$(mktemp -d /tmp/wave-progress.XXXXXXXX)
trap 'rm -rf "$private"' EXIT
cd "$(dirname "$0")/../.."
for file in Image noble-server-cloudimg-arm64-root.tar.xz node; do
    cp "$HOME/.cache/pi-agent-wave/$file" "$private/$file"
done
(cd "$private" && shasum -a 256 Image noble-server-cloudimg-arm64-root.tar.xz node) > "$out/images.sha256"
source_id() {
    git rev-parse HEAD
    git ls-files -co --exclude-standard -- '*.ts' '*.py' '*.mjs' '*.swift' '*.sh' package.json package-lock.json | LC_ALL=C sort | xargs shasum -a 256
}
source_id > "$out/source.before"
env -i PATH="$PATH" HOME="$private" TMPDIR="$private" CLANG_MODULE_CACHE_PATH="$private/clang" \
    PI_CODING_AGENT_DIR="$private/agent" DELEGATE_GRAPH_DB="$private/default.db" GIT_CONFIG_NOSYSTEM=1 \
    WAVE_TEST_IMAGE_DIR="$private" WAVE_TEST_RUNTIME_DIR="$private" PI_WAVE_VM_IMAGES="$private" \
    node --experimental-strip-types test/support/progress-replay.ts "$out" > "$out/run.log" 2>&1 || {
    tail -30 "$out/run.log"; exit 1;
}
source_id > "$out/source.after"
tail -8 "$out/run.log"
cmp "$out/source.before" "$out/source.after" || { echo 'Source changed during replay: rerun on stable tree' >&2; exit 1; }
