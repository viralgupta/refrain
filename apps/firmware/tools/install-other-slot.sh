#!/bin/sh
# Installs Refrain onto the Car Thing's OTHER system slot - the copy of the
# system that is not running - so that a fallback to it still has Refrain.
#
# Runs ON the device, as root, with the payload already unpacked:
#
#     tar -xzf refrain-x.y.z.tgz -C /tmp && sh install-other-slot.sh
#
# It mounts the other slot and runs the payload's own install.sh with that
# slot as its root directory, so the result is an ordinary install: same
# checks, same backups, same files. The running system is not changed, and
# neither is the bootloader's record of the slots (see apps/firmware/README.md,
# "Telling the bootloader the start-up worked"): a slot the bootloader has
# given up on stays given up on until its tries are set again.
#
# The last line printed is REFRAIN_OTHER_SLOT_OK <slot> or
# REFRAIN_OTHER_SLOT_FAILED <reason>.

SRC=/tmp/refrain
MNT=/tmp/refrain-other-slot

mounted=""
cleanup() {
    sync
    # in reverse order of mounting
    for m in $mounted; do
        umount "$m" 2>/dev/null || umount -l "$m" 2>/dev/null
    done
    mounted=""
    rmdir "$MNT" 2>/dev/null
}
fail() {
    cleanup
    echo "REFRAIN_OTHER_SLOT_FAILED $*"
    exit 1
}
bind() {
    mount -o bind "$1" "$2" || fail "could not make $1 available inside the other slot"
    mounted="$2 $mounted"
}

[ "$(id -u)" = 0 ] || fail "must run as root"
[ -f "$SRC/install.sh" ] || fail "no unpacked payload at $SRC"

case " $(cat /proc/cmdline) " in
    *" androidboot.slot_suffix=_a "*) OTHER=/dev/system_b; NAME=B ;;
    *" androidboot.slot_suffix=_b "*) OTHER=/dev/system_a; NAME=A ;;
    *) fail "this system does not say which slot it started from" ;;
esac
[ -b "$OTHER" ] || fail "$OTHER is not there"
grep -q "^$OTHER " /proc/mounts && fail "$OTHER is mounted already"
[ -e "$MNT" ] && fail "$MNT exists already (an earlier run did not finish?)"

mkdir -p "$MNT" || fail "could not create $MNT"
mount -t ext4 -o rw "$OTHER" "$MNT" || fail "could not mount slot $NAME"
mounted="$MNT"

# install.sh expects a running system around it: the kernel's views of
# processes, devices and loaded modules, and the payload in /tmp.
for d in proc sys dev tmp; do
    [ -d "$MNT/$d" ] || fail "slot $NAME has no /$d"
done
bind /proc "$MNT/proc"
bind /sys "$MNT/sys"
bind /sys/kernel/config "$MNT/sys/kernel/config"
bind /dev "$MNT/dev"
bind /tmp "$MNT/tmp"

echo "refrain: installing onto slot $NAME ($OTHER)"
chroot "$MNT" sh "$SRC/install.sh"
rc=$?
version=$(cat "$MNT/usr/share/refrain/VERSION" 2>/dev/null)

cleanup
grep -q "^$OTHER " /proc/mounts && { echo "REFRAIN_OTHER_SLOT_FAILED slot $NAME is still mounted"; exit 1; }
[ "$rc" = 0 ] || { echo "REFRAIN_OTHER_SLOT_FAILED the installer reported a failure on slot $NAME"; exit 1; }
echo "REFRAIN_OTHER_SLOT_OK $NAME $version"
exit 0
