#!/bin/sh
# Runs the package tests with HOME and TMPDIR inside a throwaway directory, and with removals of anything
# at or above them refused (test/support/fs-tripwire.mjs).
#
#   scripts/test-isolated.sh                         # the whole suite
#   scripts/test-isolated.sh test/store.test.ts      # chosen files
#
# Use this by default. A test that needs the operator's real ~/.pi/agent or a real provider login cannot
# pass here; run that file on its own, on purpose, outside this script.
set -eu
unset PI_WAVE_VM_GENERATION PI_WAVE_VM_GENERATIONS

PACKAGE=$(cd "$(dirname "$0")/.." && pwd)
# PI_TEST_SCRATCH moves the throwaway directory. The AgentFS sandbox passes writes through to /tmp, so a
# test that must observe a refused write needs a scratch outside it, for example a folder made for this
# purpose under the home directory.
SCRATCH=${PI_TEST_SCRATCH:-/tmp}
mkdir -p "$SCRATCH"
ROOT=$(mktemp -d "$SCRATCH/pi-agent-wave-test.XXXXXX")
# Spare levels above HOME and TMPDIR: a path derived by walking up from either one stays inside ROOT.
mkdir -p "$ROOT/home/a/b/c/user" "$ROOT/tmp/a/b/c/T"

PI_TEST_REAL_HOME=$HOME
HOME=$ROOT/home/a/b/c/user
TMPDIR=$ROOT/tmp/a/b/c/T
PI_TEST_PROTECTED=${PI_TEST_PROTECTED:+$PI_TEST_PROTECTED:}$ROOT/home:$ROOT/tmp:$PACKAGE
NODE_OPTIONS="${NODE_OPTIONS:-} --import=$PACKAGE/test/support/fs-tripwire.mjs"
export PI_TEST_REAL_HOME HOME TMPDIR PI_TEST_PROTECTED NODE_OPTIONS

cd "$PACKAGE"
if [ "$#" -eq 0 ]; then set -- test/*.test.ts; fi
status=0
node --experimental-strip-types --test "$@" || status=$?
# Left in place on purpose: this script removes nothing. It is all scratch; delete it when you are done.
echo "isolated test scratch: $ROOT" >&2
exit "$status"
