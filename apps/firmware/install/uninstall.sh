#!/bin/sh
# Removes Refrain and puts the firmware's own USB script and start-up picture
# back. Runs on the Car Thing as root:  sh /usr/share/refrain/uninstall.sh
#
# Prints REFRAIN_UNINSTALL_OK or REFRAIN_UNINSTALL_FAILED <reason> as its last
# line. Takes effect at the next boot; pass --reboot to restart right away.

DEST=/usr/share/refrain
GADGET=/etc/init.d/S49usbgadget
DROPIN=/etc/supervisor.d/refrain.conf
WESTON=/etc/aml-weston.ini

RW=false
fail() {
    if [ "$RW" = true ]; then sync; mount -o remount,ro / 2>/dev/null; fi
    echo "REFRAIN_UNINSTALL_FAILED $*"
    exit 1
}

[ "$(id -u)" = 0 ] || fail "must run as root"

mount -o remount,rw / || fail "could not make the system partition writable"
RW=true

# The USB script first, and only from a backup that is really there: without
# it the device would boot with no ADB.
if grep -q '^# refrain-gadget' "$GADGET" 2>/dev/null; then
    [ -s $DEST/backup/S49usbgadget ] || fail "the backup of the original USB script is missing; nothing was removed"
    cp -p $DEST/backup/S49usbgadget /etc/init.d/.refrain-usb.tmp && chmod 755 /etc/init.d/.refrain-usb.tmp &&
        mv -f /etc/init.d/.refrain-usb.tmp "$GADGET" || fail "could not restore the original USB script"
fi

# The window system's settings, if they are ours: they name a picture that is
# about to be deleted.
if grep -q "^background-image=$DEST/" "$WESTON" 2>/dev/null && [ -s $DEST/backup/aml-weston.ini ]; then
    cp -p $DEST/backup/aml-weston.ini "$WESTON.refrain.tmp" && mv -f "$WESTON.refrain.tmp" "$WESTON" ||
        fail "could not restore $WESTON; nothing else was removed"
fi

rm -f $DROPIN $DROPIN.tmp
rm -rf $DEST
# the brightness chosen with the buttons
rm -rf /var/lib/refrain

sync
mount -o remount,ro / 2>/dev/null
RW=false
echo "REFRAIN_UNINSTALL_OK"

if [ "$1" = "--reboot" ]; then
    ( sleep 2; reboot ) >/dev/null 2>&1 &
fi
exit 0
