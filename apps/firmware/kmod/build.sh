#!/bin/bash
# Build u_serial.ko + usb_f_acm.ko for the stock Car Thing kernel and prove
# they are ABI-compatible with it before anything is loaded on a device.
#
# How the proof works: the stock kernel has CONFIG_MODVERSIONS=y, so every
# exported symbol carries a CRC of its full C type signature. stock/Module.symvers
# holds the CRCs recovered from a real device's kernel image. We build the same
# source at the same commit with the same config; if our tree computes the same
# CRC for every symbol the modules import, the types match and the modules are
# safe to load - with no forcing, no CRC patching.
#
# Run inside the environment prepared by setup-toolchain.sh:
#   BUILD=/build ./build.sh            # full run
#   SKIP_KERNEL=1 ./build.sh           # reuse an already-built tree
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BUILD="${BUILD:-/build}"
OUT="${OUT:-$HERE/out}"
KSRC_REPO="${KSRC_REPO:-https://github.com/spsgsb/kernel-common.git}"
KSRC_BRANCH="${KSRC_BRANCH:-buildroot-openlinux-201904-g12a}"
# The stock 8.9.2 kernel banner reads 4.9.113-g9a2e9190b35c-dirty.
KSRC_SHA="${KSRC_SHA:-9a2e9190b35c15cff5c05d041716ff2adf46f3eb}"
# The only config in the tree that matches the shipped kernel
# (no kallsyms, no /proc/config.gz, KASLR on, same gadget functions).
DEFCONFIG="${DEFCONFIG:-superbird_evt_defconfig}"
JOBS="${JOBS:-$(nproc)}"

export ARCH=arm64
export CROSS_COMPILE="${CROSS_COMPILE:-aarch64-linux-gnu-}"

log() { printf '\n==> %s\n' "$*"; }

mkdir -p "$BUILD" "$OUT"
cd "$BUILD"

if [ ! -d kernel/.git ]; then
    log "cloning kernel source ($KSRC_BRANCH)"
    git clone --depth 1 --branch "$KSRC_BRANCH" "$KSRC_REPO" kernel
fi
cd kernel
HEAD_SHA="$(git rev-parse HEAD)"
if [ "$HEAD_SHA" != "$KSRC_SHA" ]; then
    echo "kernel HEAD is $HEAD_SHA, expected $KSRC_SHA" >&2
    exit 1
fi

if [ -z "${SKIP_KERNEL:-}" ]; then
    log "configuring ($DEFCONFIG)"
    make "$DEFCONFIG" >/dev/null
    log "building kernel objects with -j$JOBS (needed only for Module.symvers)"
    # The final vmlinux link is not needed; modpost writes Module.symvers
    # from vmlinux.o before it. Keep going if the link itself fails.
    if ! make -j"$JOBS" vmlinux >"$BUILD/kernel-build.log" 2>&1; then
        echo "note: 'make vmlinux' exited non-zero; see $BUILD/kernel-build.log"
        tail -n 15 "$BUILD/kernel-build.log"
    fi
    test -s Module.symvers || { echo "Module.symvers was not produced" >&2; exit 1; }
    cp Module.symvers "$BUILD/Module.symvers.built"
    make modules_prepare >/dev/null
fi

log "comparing our tree's symbol CRCs with the stock kernel's"
python3 "$HERE/compare_symvers.py" "$BUILD/Module.symvers.built" "$HERE/stock/Module.symvers" \
    | tee "$OUT/symvers-compare.txt"

log "building u_serial.ko and usb_f_acm.ko"
EXT="$BUILD/extmod"
rm -rf "$EXT"
mkdir -p "$EXT"
cp drivers/usb/gadget/function/f_acm.c \
   drivers/usb/gadget/function/u_serial.c \
   drivers/usb/gadget/function/u_serial.h "$EXT/"
cp "$HERE/Kbuild" "$EXT/Kbuild"
# modpost copies CRCs for imported symbols out of the tree's Module.symvers
# into each module's __versions section. Use the stock values there.
cp "$HERE/stock/Module.symvers" Module.symvers
make -j"$JOBS" M="$EXT" modules
cp "$BUILD/Module.symvers.built" Module.symvers

"${CROSS_COMPILE}strip" --strip-debug "$EXT/u_serial.ko" "$EXT/usb_f_acm.ko"
cp "$EXT/u_serial.ko" "$EXT/usb_f_acm.ko" "$OUT/"

log "verifying the built modules against the stock kernel"
python3 "$HERE/verify_modules.py" "$HERE/stock/Module.symvers" "$BUILD/Module.symvers.built" \
    "$OUT/u_serial.ko" "$OUT/usb_f_acm.ko" | tee "$OUT/modules-verify.txt"

( cd "$OUT" && sha256sum u_serial.ko usb_f_acm.ko > SHA256SUMS && cat SHA256SUMS )
log "done: $OUT"
