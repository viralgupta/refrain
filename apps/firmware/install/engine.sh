#!/bin/sh
# Chooses which lyric engine the Car Thing's screen uses.
#
#   sh /usr/share/refrain/engine.sh lite       the screen's own engine (default)
#   sh /usr/share/refrain/engine.sh braccato   Better Lyrics' own renderer
#
# "braccato" is the renderer Better Lyrics itself uses (@braccato/core), built
# for this device's old browser. It needs three of that browser's experimental
# features and, on this hardware, runs a full song at 13 frames a second with
# every effect on and about 30 with the glow and the word wobble off, which is
# how it is started here. The built-in engine runs at 58-60.
#
# install.sh also sources this file for the one function below.

REFRAIN_UI_URL=file:///usr/share/refrain/ui/index.html
REFRAIN_FEATURES=WebAnimationsAPI,CSSIndependentTransformProperties,CSSAdditiveAnimations,StackedCSSPropertyAnimations

# refrain_chrome_command "<the firmware's own browser command>" <engine>
# Prints that command with every flag kept and only the page (and, for
# braccato, the feature switch) changed.
refrain_chrome_command() {
    before=${1%%--app=*}
    rest=${1#*--app=}
    case "$rest" in
        *" "*) after=" ${rest#* }" ;;
        *) after="" ;;
    esac
    if [ "$2" = braccato ]; then
        printf '%s--enable-blink-features=%s --app=%s?engine=braccato&off=wobble,glow%s\n' \
            "$before" "$REFRAIN_FEATURES" "$REFRAIN_UI_URL" "$after"
    else
        printf '%s--app=%s%s\n' "$before" "$REFRAIN_UI_URL" "$after"
    fi
}

# Everything below runs only when this file is executed, not when it is sourced.
case "$0" in
    *engine.sh) ;;
    *) return 0 2>/dev/null || exit 0 ;;
esac

ENGINE=$1
case "$ENGINE" in
    lite|braccato) ;;
    *) echo "usage: sh $0 lite|braccato" >&2; exit 2 ;;
esac
DROPIN=/etc/supervisor.d/refrain.conf
SUPERVISOR=/etc/supervisord.conf
[ -f "$DROPIN" ] || { echo "Refrain is not installed" >&2; exit 1; }
if [ "$ENGINE" = braccato ] && [ ! -s /usr/share/refrain/ui/engine/braccato.js ]; then
    echo "this build of Refrain does not include the braccato engine" >&2; exit 1
fi
STOCK=$(sed -n '/^\[program:chromium\]/,/^\[/{s/^command=//p;}' "$SUPERVISOR" | head -n 1)
[ -n "$STOCK" ] || { echo "cannot find the firmware's browser command" >&2; exit 1; }
NEW=$(refrain_chrome_command "$STOCK" "$ENGINE")

mount -o remount,rw / || { echo "cannot make the system partition writable" >&2; exit 1; }
awk -v cmd="command=$NEW" '
    /^\[program:chromium\]/ { inside = 1; print; next }
    /^\[/ { inside = 0 }
    inside && /^command=/ { print cmd; next }
    { print }
' "$DROPIN" > "$DROPIN.new" && mv -f "$DROPIN.new" "$DROPIN"
sync
mount -o remount,ro / 2>/dev/null
supervisorctl update >/dev/null 2>&1
supervisorctl restart chromium >/dev/null 2>&1
echo "REFRAIN_ENGINE $ENGINE"
