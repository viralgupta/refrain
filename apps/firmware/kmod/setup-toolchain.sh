#!/bin/bash
# One-time setup of the kernel-module build environment.
# Run as root inside Ubuntu 18.04 (a throwaway WSL distro or a container).
#
# Ubuntu 18.04 is used on purpose: the stock kernel was built in 2020 with
# GCC 6.3 (see its `Linux version` banner). 18.04 still ships a GCC 6 cross
# compiler and a host GCC old enough to build the 4.9 kernel's host tools
# unpatched.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y --no-install-recommends \
    build-essential bc bison flex libssl-dev git ca-certificates wget xz-utils \
    python python3 kmod cpio rsync file

# Prefer GCC 6 (closest to the Linaro 6.3.1 the stock kernel was built with).
if apt-get install -y --no-install-recommends gcc-6-aarch64-linux-gnu; then
    ln -sf "$(command -v aarch64-linux-gnu-gcc-6)" /usr/local/bin/aarch64-linux-gnu-gcc
    apt-get install -y --no-install-recommends binutils-aarch64-linux-gnu
else
    echo "gcc-6 cross compiler not available, falling back to the default one" >&2
    apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu
fi

aarch64-linux-gnu-gcc --version | head -1
aarch64-linux-gnu-ld --version | head -1
gcc --version | head -1
echo "toolchain ready"
