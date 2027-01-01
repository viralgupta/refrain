#!/bin/sh
# Refrain installer. Runs ON the Car Thing, as root, from the unpacked payload:
#
#     tar -xzf refrain-x.y.z.tar.gz -C /tmp && sh /tmp/refrain/install.sh
#
# It adds Refrain next to the firmware that is already on the device (Thing
# Labs 8.9.2) instead of replacing it:
#
#   /usr/share/refrain/            daemon, UI, kernel modules, uninstaller
#   /etc/supervisor.d/refrain.conf starts the daemon, points the kiosk browser
#                                  at the Refrain UI, stops the Spotify app
#   /etc/init.d/S49usbgadget       replaced (original kept in backup/) so the
#                                  device also appears as a USB serial port
#   /etc/aml-weston.ini            two lines changed (original kept in backup/):
#                                  the picture shown while the browser starts
#
# Nothing is changed until every check has passed, and the kernel modules are
# test-loaded first. The last line printed is one of
#     REFRAIN_INSTALL_OK <version>
#     REFRAIN_INSTALL_FAILED <reason>
# The change takes effect at the next boot; this script does not reboot unless
# called with --reboot.
#
# --engine=braccato draws the lyrics with Better Lyrics' own renderer instead
# of the screen's built-in one (the default, --engine=lite). It is the real
# thing, but this hardware runs it at about half the frame rate. It can be
# switched later without reinstalling:  sh /usr/share/refrain/engine.sh <name>

umask 022

SRC=$(cd "$(dirname "$0")" && pwd)
DEST=/usr/share/refrain
UI_URL=file://$DEST/ui/index.html
GADGET=/etc/init.d/S49usbgadget
SUPERVISOR=/etc/supervisord.conf
DROPIN=/etc/supervisor.d/refrain.conf
WESTON=/etc/aml-weston.ini

REBOOT=false
ENGINE=lite
for arg in "$@"; do
    case "$arg" in
        --reboot) REBOOT=true ;;
        --engine=lite|--engine=braccato) ENGINE=${arg#--engine=} ;;
    esac
done

RW=false
finish() {
    if [ "$RW" = true ]; then
        sync
        mount -o remount,ro / 2>/dev/null
    fi
}
fail() {
    finish
    echo "REFRAIN_INSTALL_FAILED $*"
    exit 1
}
say() { echo "refrain: $*"; }

# ---- checks: nothing below this block may run unless all of them pass --------

[ "$(id -u)" = 0 ] || fail "must run as root"

VERSION=$(cat "$SRC/VERSION" 2>/dev/null)
[ -n "$VERSION" ] || fail "the download is incomplete (no VERSION file)"
for f in bin/refraind modules/u_serial.ko modules/usb_f_acm.ko ui/index.html etc/S49usbgadget splash.png uninstall.sh engine.sh SHA256SUMS; do
    [ -f "$SRC/$f" ] || fail "the download is incomplete (missing $f)"
done
( cd "$SRC" && sha256sum -c SHA256SUMS >/dev/null 2>&1 ) || fail "the download is corrupted (checksum mismatch)"
sh -n "$SRC/etc/S49usbgadget" || fail "internal error: the USB script does not parse"

[ -f "$GADGET" ] || fail "unsupported firmware: $GADGET not found (install the Thing Labs 8.9.2 firmware first)"
[ -f "$SUPERVISOR" ] || fail "unsupported firmware: $SUPERVISOR not found (install the Thing Labs 8.9.2 firmware first)"
[ -d /etc/supervisor.d ] && grep -q '^files *= */etc/supervisor\.d/' "$SUPERVISOR" ||
    fail "unsupported firmware: supervisord does not read /etc/supervisor.d"
[ -d /sys/kernel/config/usb_gadget ] || fail "unsupported firmware: USB gadget configfs is not available"
[ -x /usr/bin/adbd ] || fail "unsupported firmware: adbd not found"

# The kiosk browser keeps every flag the firmware gave it; only the page changes.
CHROME_CMD=$(sed -n '/^\[program:chromium\]/,/^\[/{s/^command=//p;}' "$SUPERVISOR" | head -n 1)
case "$CHROME_CMD" in
    *--app=*) ;;
    *) fail "unsupported firmware: no kiosk browser entry in $SUPERVISOR" ;;
esac
. "$SRC/engine.sh"
NEW_CHROME_CMD=$(refrain_chrome_command "$CHROME_CMD" "$ENGINE")

# Which of the firmware's own programs to stop. Only ones that exist are named.
# "backlight" is the service that changes the screen's brightness with the
# light in the room; refraind keeps it steady instead.
STOP=""
for p in superbird bluetoothd swupdate backlight; do
    grep -q "^\[program:$p\]" "$SUPERVISOR" && STOP="$STOP $p"
done

# The kernel modules must load on this exact kernel. This is the one thing that
# cannot be known in advance for a firmware build we have not seen.
for m in u_serial usb_f_acm; do
    if [ ! -d /sys/module/$m ]; then
        err=$(insmod "$SRC/modules/$m.ko" 2>&1) ||
            fail "this kernel ($(uname -r)) rejected the $m module: $err"
    fi
done

need=$(du -sk "$SRC" | awk '{print $1}')
free=$(df -k / | awk 'NR==2 {print $4}')
[ "$free" -gt $((need + 4096)) ] 2>/dev/null || fail "not enough free space on the system partition (${free} kB free, ${need} kB needed)"

# ---- install ----------------------------------------------------------------

mount -o remount,rw / || fail "could not make the system partition writable"
RW=true

mkdir -p $DEST/backup $DEST/bin $DEST/modules || fail "could not create $DEST"
chmod 755 $DEST $DEST/backup $DEST/bin $DEST/modules

# Keep the firmware's own USB script, exactly once. On a reinstall the file in
# place is ours, and the backup from the first install is the one to keep.
if ! grep -q '^# refrain-gadget' "$GADGET"; then
    cp -p "$GADGET" $DEST/backup/S49usbgadget || fail "could not back up $GADGET"
fi
[ -s $DEST/backup/S49usbgadget ] || fail "no backup of the original USB script; refusing to replace it"

say "copying files"
rm -rf $DEST/ui.new
cp -r "$SRC/ui" $DEST/ui.new || fail "could not copy the UI"
rm -rf $DEST/ui
mv $DEST/ui.new $DEST/ui || fail "could not install the UI"

cp "$SRC/bin/refraind" $DEST/bin/refraind.new && chmod 755 $DEST/bin/refraind.new &&
    mv -f $DEST/bin/refraind.new $DEST/bin/refraind || fail "could not install the daemon"
for m in u_serial usb_f_acm; do
    cp "$SRC/modules/$m.ko" $DEST/modules/$m.ko || fail "could not install $m.ko"
done
cp "$SRC/uninstall.sh" $DEST/uninstall.sh && chmod 755 $DEST/uninstall.sh || fail "could not install the uninstaller"
cp "$SRC/engine.sh" $DEST/engine.sh && chmod 755 $DEST/engine.sh || fail "could not install the engine switch"
cp "$SRC/VERSION" $DEST/VERSION
$DEST/bin/refraind -version >/dev/null 2>&1 || fail "the daemon does not run on this device"

say "configuring services"
{
    echo "; Refrain $VERSION - written by install.sh, removed by uninstall.sh."
    echo "; Sections here override the same-named ones in $SUPERVISOR."
    echo
    echo "[program:refraind]"
    echo "command=$DEST/bin/refraind -ui $DEST/ui"
    echo "priority=80"
    echo "numprocs=1"
    echo "autostart=true"
    echo "autorestart=true"
    echo "startsecs=1"
    echo "redirect_stderr=true"
    echo "stdout_logfile=/var/log/refraind.log"
    echo "stdout_logfile_maxbytes=256KB"
    echo "stdout_logfile_backups=1"
    echo
    echo "[program:chromium]"
    echo "command=$NEW_CHROME_CMD"
    for p in $STOP; do
        echo
        echo "[program:$p]"
        echo "autostart=false"
        echo "autorestart=false"
    done
} > $DROPIN.tmp || fail "could not write $DROPIN"
mv -f $DROPIN.tmp $DROPIN || fail "could not write $DROPIN"

# The picture on screen while the browser starts. Until the first page is up
# the window system (weston) shows its own background, which this firmware sets
# to a DeskThing picture; Refrain's "Starting..." screen goes there instead.
# It is cosmetic: if anything about it does not work out, the firmware's
# picture stays and the install carries on. The original settings file is
# kept, once, for the uninstaller, and nothing is changed without that copy.
set_startup_picture() {
    [ -f "$WESTON" ] && grep -q '^background-image=' "$WESTON" || return 1
    if ! grep -q "^background-image=$DEST/" "$WESTON"; then
        cp -p "$WESTON" $DEST/backup/aml-weston.ini || return 1
    fi
    [ -s $DEST/backup/aml-weston.ini ] || return 1
    cp "$SRC/splash.png" $DEST/splash.png && chmod 644 $DEST/splash.png || return 1
    # 0xff08080a is the colour at the picture's edges, for the moment before it is drawn
    if sed -e "s|^background-image=.*|background-image=$DEST/splash.png|" \
           -e "s|^background-color=.*|background-color=0xff08080a|" "$WESTON" > "$WESTON.refrain.tmp" &&
       grep -q "^background-image=$DEST/splash.png" "$WESTON.refrain.tmp" &&
       chmod 644 "$WESTON.refrain.tmp" && mv -f "$WESTON.refrain.tmp" "$WESTON"; then
        return 0
    fi
    rm -f "$WESTON.refrain.tmp"
    return 1
}
say "setting the start-up picture"
set_startup_picture || say "the start-up picture stays as the firmware has it"

# The USB script goes last: it is the one file that decides whether ADB comes
# back after the reboot. The temporary name does not match rcS's "S??*" glob.
say "installing the USB script"
cp "$SRC/etc/S49usbgadget" /etc/init.d/.refrain-usb.tmp && chmod 755 /etc/init.d/.refrain-usb.tmp &&
    mv -f /etc/init.d/.refrain-usb.tmp "$GADGET" || fail "could not install the USB script"

finish
RW=false
echo "REFRAIN_INSTALL_OK $VERSION"

if [ "$REBOOT" = true ]; then
    ( sleep 2; reboot ) >/dev/null 2>&1 &
fi
exit 0
