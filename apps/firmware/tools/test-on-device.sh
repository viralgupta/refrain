#!/usr/bin/env bash
# Runs the daemon's tests on a connected Car Thing: builds the test program for
# the device, copies it to /tmp there, runs it and removes it again. The tests
# work on their own temporary files; the running daemon is not touched.
#
# Needs: bash, Go 1.22+, adb, a Car Thing connected over USB.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
command -v adb >/dev/null || { echo "error: adb is not on the PATH" >&2; exit 1; }

# Paths are relative on purpose: Go and adb are native Windows programs under
# Git Bash, and /tmp/... below must reach the device unchanged.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
cd "$here"
mkdir -p dist
trap 'rm -f dist/refraind.test' EXIT
( cd bridge && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go test -c -o ../dist/refraind.test . )

adb push dist/refraind.test /tmp/refraind.test >/dev/null
# This device's adb does not pass exit codes on, so the result travels as text.
out=$(adb shell 'chmod +x /tmp/refraind.test; cd /tmp && ./refraind.test -test.v 2>&1; echo "__RC=$?"; rm -f /tmp/refraind.test' | tr -d '\r')
printf '%s\n' "$out" | grep -v '^__RC='
passed=$(printf '%s\n' "$out" | grep -c '^--- PASS' || true)
failed=$(printf '%s\n' "$out" | grep -c '^--- FAIL' || true)
echo "== $passed passed, $failed failed"
printf '%s\n' "$out" | grep -q '^__RC=0$'
