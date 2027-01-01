#!/usr/bin/env bash
# Builds the Refrain payload the installer pushes to a Car Thing:
#
#   dist/refrain-<version>.tgz   daemon, UI, kernel modules, install scripts
#   dist/manifest.json           what the web installer reads
#
# Run it through the workspace, which builds the two packages it takes files
# from first:
#
#   pnpm build                                 everything
#   pnpm --filter firmware... build   this and what it needs
#
# The website serves what was last published to it: `pnpm firmware:publish`
# builds this and copies both files to apps/web/public/firmware/.
#
# Needs: bash, Go 1.22+, GNU tar, sha256sum. Works in Git Bash on Windows.
# The kernel modules are prebuilt (kmod/prebuilt); kmod/build.sh rebuilds them
# from source.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
version=$(tr -d ' \r\n' < "$here/VERSION")
out="$here/dist"
stage_root="$out/.stage"
stage="$stage_root/refrain"

rm -rf "$stage_root"
mkdir -p "$stage/bin" "$stage/modules" "$stage/etc"
trap 'rm -rf "$stage_root"' EXIT

echo "== refraind $version (linux/arm64)"
# The output path is relative on purpose: Go is a native Windows program under
# Git Bash and does not understand /d/... style paths if path conversion is off.
( cd "$here/bridge" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 \
    go build -trimpath -ldflags "-s -w -X main.version=$version" -o ../dist/.stage/refrain/bin/refraind . )

echo "== kernel modules"
( cd "$here/kmod/prebuilt" && sha256sum -c SHA256SUMS )
cp "$here/kmod/prebuilt/u_serial.ko" "$here/kmod/prebuilt/usb_f_acm.ko" "$stage/modules/"

# Two parts of the screen's folder come from other packages of this
# repository, which the workspace builds before this script runs. They are
# copied in whole, so ui/ stays a complete copy of what the device gets.
fonts="$root/packages/device-fonts/dist"
engine="$root/packages/lyric-engine/dist"
for f in "$fonts/noto.css" "$engine/braccato.js" "$engine/braccato.css"; do
    if [ ! -s "$f" ]; then
        echo "error: ${f#"$root/"} is missing. Build through the workspace: pnpm --filter firmware... build" >&2
        exit 1
    fi
done

echo "== fonts"
# The screen's own font has Latin only; the rest are Noto, from pinned packages.
rm -rf "$here/ui/fonts/noto" "$here/ui/fonts/noto.css"
cp -r "$fonts/noto" "$here/ui/fonts/noto"
cp "$fonts/noto.css" "$here/ui/fonts/noto.css"

echo "== lyric engine"
# Better Lyrics' own renderer, made readable for the device's browser. The
# built-in engine is part of ui/ and needs no build.
rm -rf "$here/ui/engine"
mkdir -p "$here/ui/engine"
cp "$engine/braccato.js" "$engine/braccato.css" "$here/ui/engine/"

echo "== ui and scripts"
cp -r "$here/ui" "$stage/ui"
cp "$here/install/install.sh" "$here/install/uninstall.sh" "$here/install/engine.sh" "$stage/"
cp "$here/install/S49usbgadget" "$stage/etc/"
# the picture shown while the device's browser starts: a capture of the screen's own "Starting..." state
cp "$here/install/splash.png" "$stage/splash.png"
printf '%s\n' "$version" > "$stage/VERSION"

# Everything the installer expects must be here before it is packed.
for f in bin/refraind modules/u_serial.ko modules/usb_f_acm.ko ui/index.html ui/refrain.js ui/refrain.css \
         ui/fonts/Satoshi-Variable.woff2 ui/fonts/noto.css ui/fonts/noto/noto-sans-devanagari-devanagari-wght-normal.woff2 \
         ui/engine/braccato.js ui/engine/braccato.css etc/S49usbgadget splash.png install.sh uninstall.sh engine.sh VERSION; do
    if [ ! -s "$stage/$f" ]; then
        echo "error: $f is missing from the payload" >&2
        exit 1
    fi
done

# The device's shell cannot run scripts with Windows line endings.
for f in "$stage/install.sh" "$stage/uninstall.sh" "$stage/engine.sh" "$stage/etc/S49usbgadget"; do
    if grep -q $'\r' "$f"; then
        echo "error: $f has CRLF line endings" >&2
        exit 1
    fi
done

( cd "$stage" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | sed 's#^\./##' | while read -r f; do
      printf '%s  %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "$f"
  done > SHA256SUMS )

# A fixed, old timestamp: the build is reproducible, and the Car Thing (whose
# clock starts in 2015 at every boot) does not warn about files from the future.
# Named .tgz, not .tar.gz: some web servers label any ".gz" file as
# gzip-encoded content, and a browser then unpacks it on the way in, so the
# bytes no longer match the checksum the web installer verifies.
tarball="refrain-$version.tgz"
rm -f "$out"/refrain-*.tar.gz "$out"/refrain-*.tgz
tar --sort=name --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' \
    --mtime='2000-01-01 00:00:00Z' -C "$stage_root" -cf - refrain | gzip -n -9 > "$out/$tarball"

size=$(wc -c < "$out/$tarball" | tr -d ' ')
sum=$(sha256sum "$out/$tarball" | cut -d' ' -f1)
released=$(date -u +%Y-%m-%d)

cat > "$out/manifest.json" <<JSON
{
  "name": "Refrain",
  "version": "$version",
  "released": "$released",
  "file": "$tarball",
  "size": $size,
  "sha256": "$sum",
  "requires": { "firmware": "Thing Labs 8.9.2", "kernel": "4.9.113" },
  "install": {
    "pushTo": "/tmp/refrain.tar.gz",
    "commands": [
      "rm -rf /tmp/refrain",
      "tar -xzf /tmp/refrain.tar.gz -C /tmp",
      "sh /tmp/refrain/install.sh"
    ],
    "success": "REFRAIN_INSTALL_OK",
    "failure": "REFRAIN_INSTALL_FAILED"
  },
  "uninstall": {
    "commands": ["sh /usr/share/refrain/uninstall.sh"],
    "success": "REFRAIN_UNINSTALL_OK",
    "failure": "REFRAIN_UNINSTALL_FAILED"
  },
  "installedVersionCommand": "cat /usr/share/refrain/VERSION 2>/dev/null"
}
JSON

echo "== $out/$tarball ($size bytes, sha256 $sum)"
