#!/usr/bin/env bash
# Checks the daemon from the computer: formatting, and go vet for the device's
# platform (which type-checks the tests too). The daemon is Linux-only (serial
# port, input devices), so the tests themselves run here only on Linux;
# tools/test-on-device.sh runs them on a connected Car Thing.
#
# Needs: bash, Go 1.22+.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
cd "$here/bridge"

echo "== gofmt"
unformatted=$(gofmt -l .)
if [ -n "$unformatted" ]; then
    echo "error: not formatted with gofmt:" >&2
    echo "$unformatted" >&2
    exit 1
fi

echo "== go vet (linux/arm64)"
GOOS=linux GOARCH=arm64 go vet ./...

if [ "$(go env GOHOSTOS)" = "linux" ]; then
    echo "== go test"
    go test ./...
else
    echo "== go test: not run here (the daemon builds for Linux only)."
    echo "   On a connected Car Thing:  pnpm --filter firmware test:device"
fi
