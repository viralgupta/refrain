# Refrain firmware

What Refrain puts on a Car Thing. It is an add-on to the Thing Labs 8.9.2
firmware, not a system image: a daemon, a web page for the kiosk browser, two
kernel modules, and three small configuration changes.

## Parts

### `bridge/` — `refraind`

A static Go binary (about 6 MB, linux/arm64). It

* owns the USB serial port (`/dev/ttyGS0`) and speaks
  [the protocol](../../docs/PROTOCOL.md) to the computer;
* reads the knob and buttons straight from evdev and takes exclusive hold of
  every input device, which is also what disables the touchscreen — the
  compositor and browser never see a touch;
* serves the screen a WebSocket on `127.0.0.1:8137`, replays the latest
  snapshot to a freshly loaded page, and reassembles album art into
  `http://127.0.0.1:8137/art/<n>`.

Knob turn → `command volume {delta: ±2 per detent}`. The back button (below
the knob) is counted: one press → `command playPause`, two → `next`, three →
`previous`. A press is only known to be the last of its group once 350 ms
have passed without another, so a single or double press acts that much after
it; the third acts at once. `-multi-press 0` turns the counting off (every
press is play/pause, immediately), `-multi-press 500ms` widens the window.
`previous` is YouTube Music's own: a few seconds into a song it goes back to
the song's start, before that to the song before. The page shows a skip icon
over the artwork at once, and holds the pause icon back for a second and a
half after a skip or a new song: the player reports "not playing" for a few
tenths of a second at each.
The two left buttons on top change the screen's brightness (see
"Brightness" below). The other buttons are reported to the page and otherwise
ignored.
`refraind -h` lists the flags (`-invert-knob`, `-volume-step`, …).

#### Telling the bootloader the start-up worked

The Car Thing has two copies of its system, slots A and B, and the bootloader
keeps a record of them in the `misc` partition (the AVB A/B layout at offset
2048: per slot a priority, tries left, and a "successful" flag). On every
start-up this bootloader takes one try off the slot it starts and clears the
flag, and expects the system to put both back. The firmware's own app
(`qt-superbird-app`) does that about twenty seconds in, and it is one of the
programs Refrain keeps from starting.

Before 0.2.3 nothing did it, and a device running Refrain went back to the
other slot, the one without Refrain, on its eighth restart. (Found the hard
way on the test device: slot A at "tries 0", and DeskThing on the screen.)

`refraind` now does what the stock app does, once per start-up, when the
screen's page first connects to it (`bootmark.go`): it sets the running
slot's tries to 7 and its flag to 1. Those two bytes are all it writes, and
only into a record whose magic and version it recognises; the stock app
leaves the record's checksum stale and this bootloader does not mind, so the
checksum is left alone as well. The log says what it did:

```
boot: slot B marked as started successfully (was tries 6, successful 0)
```

`-no-boot-mark` turns it off. Refrain is installed on whichever slot is
running, and only there.

#### The other slot

If the running slot ever fails seven start-ups in a row, the bootloader goes
to the other one, which has whatever was flashed there: normally the plain
firmware. `tools/install-other-slot.sh` puts Refrain there too, without
starting it: run on the device with the payload unpacked in `/tmp/refrain`,
it mounts the other slot and runs the payload's own `install.sh` with that
slot as the root directory, so the result is an ordinary install.

It does not touch the bootloader's record. A slot the bootloader has already
given up on (tries 0) stays that way until its tries are set again, which is
one byte of the record: offset 2048 + 9 for slot A, 2048 + 13 for slot B, to
`07`. That byte is outside what the firmware's own app ever writes, so save
the `misc` partition first and check the record before and after. On the
test device this was done for slot A (record `0e 00 00 00` to `0e 07 00 00`,
one byte changed in the partition); the device kept starting from slot B.
Slot A has not been started since, so "a fallback would work" rests on its
files matching the package, not on having watched it start.

### `ui/` — the screen

Plain ES2017, no build step, written for the device's Chromium 69 (no optional
chaining, no flex `gap`, no `backdrop-filter`). The layout and the timing
constants follow Better Lyrics' floating lyrics window. Everything that moves
is a compositor-only transform or opacity change; the blurred backdrop is
painted once per track on a 64 px canvas instead of using a live CSS blur.

`index.html?offline=1` skips the daemon so a test can feed the page itself
(`tools/cdp.mjs feed <fixture.json>`).

#### Word effects

Better Lyrics gives each word two effects as it starts, and the built-in
engine has both, with its numbers:

* the **wobble**: the word moves 0.05em sideways and stretches 2.5%, then
  settles, within 447 ms;
* the **glow**: a halo around the letters already sung, which tightens into
  them and is gone after 0.84 s (longer for a long word).

The renderer draws its glow as a drop shadow whose blur is animated from
0.8rem to nothing, which this browser can only do by redrawing the shadow on
every frame. Here the glow is two copies of the word's shadow, a wide one and
a tight one, each drawn once and then only cross-faded; the weights are a
least-squares fit to the shrinking blur, and against the renderer's own
frames at six moments of a short and a long word the halo's total brightness
came out between 0.88 and 1.24 times the renderer's. A long word's glow is
lit in up to four stretches as the fill reaches them.

What made this affordable was not the drawing but the bookkeeping: this
browser re-plans and repaints far more than the element concerned whenever
the set of compositor layers changes. So none changes per word. A line and
each of its words become layers together about a third of a second before
the line is sung and stay layers until it has faded (`.is-held`); the glow
copies are a fixed set of 32 layers made once (`#rf-glows`) and lent from
word to word; and each word's effects are set up 70 ms before it starts and
only let go on the beat.

A theme can switch either effect off, recolour the glow and resize it
(`--blyrics-animate-word-wobble`, `--blyrics-animate-highlight-glow`,
`--blyrics-glow-color`, `--blyrics-highlight-glow-radius-from`).
`index.html?fx=none` (or `fx=glow`, `fx=wobble`) overrides the theme, for
measuring. Text with right-to-left letters, and any "word" over 20
characters, flows as ordinary text and gets neither effect; Better Lyrics'
third effect, the wave through the letters of a held word, is not here.

#### Fonts

Satoshi covers Latin only. [`packages/device-fonts`](../../packages/device-fonts/)
collects Noto fonts for the other scripts lyrics come in from the packages
pinned there; the build copies them to `ui/fonts/noto/` and `ui/fonts/noto.css`
(both generated, not in git).
Han characters get a family per language, ordered by the lyrics' language.
The device is offline, so what is not shipped cannot be drawn.

#### Two lyric engines

| | built-in (`lite`, the default) | Better Lyrics' own (`braccato`) |
|---|---|---|
| what it is | the lyric code in `ui/refrain.js` | `@braccato/core` 1.22.0, unmodified, built by `packages/lyric-engine` |
| full word-timed song on the device | 56-58 frames a second with wobble and glow, about 40% of the CPU busy | 13 frames a second with every effect on; 30 with glow and word wobble off; CPU 43-85% busy |
| line-timed song | 57-59, about 30% of the CPU busy | 16 |

[`packages/lyric-engine`](../../packages/lyric-engine/) wraps the renderer for
this browser without changing what it does: newer syntax rewritten, `\p{...}` regular expressions spelled out (this
Chromium has no ICU data), a few CSS constructs rewritten, small stand-ins for
missing browser functions, and two substitutions for things the browser lacks
outright (it has no `content-visibility`, and its `IntersectionObserver`
reports every line as on screen), without which every line of a song stays
live. It also needs three of the browser's experimental features, which is why
the choice lives in the browser's start command:

```sh
adb shell sh /usr/share/refrain/engine.sh braccato   # or: lite
```

A test rig that plays one fixture through both engines in the same page
compares what is visible. On the test patterns and a real
line-timed song the built-in engine zooms lines in and out within 17 ms of the
renderer (median 1-4 ms) and starts words within 19 ms; the list sits about
10 px lower.

### `kmod/` — USB serial for a kernel that has none

The stock kernel has no CDC-ACM gadget function, so the device could only be
an ADB or network device. `u_serial.ko` and `usb_f_acm.ko` are built from the
kernel source Spotify published, with the stock kernel's exact symbol
versions, so they load without `--force` and without tainting the kernel.

`kmod/build.sh` reproduces them (Ubuntu 18.04, `gcc-6-aarch64-linux-gnu`): it
checks out the exact commit, builds `vmlinux`, proves that all 8,869 exported
symbol CRCs equal the ones extracted from the device's own kernel image
(`kmod/stock/Module.symvers`), then builds and verifies the modules.
`kmod/prebuilt/` holds the result.

### `install/`

* `install.sh` — runs on the device. Checks first, changes second; see the
  header comment for the exact list.
* `uninstall.sh` — puts the original USB script and start-up picture setting
  back and removes everything.
* `splash.png` — the picture shown while the browser starts: a capture of the
  screen's own "Starting…" state, taken on the device
  (`tools/cdp.mjs navigate file:///usr/share/refrain/ui/index.html?offline=1`,
  then `screenshot`), so the page appears over an identical picture.
* `S49usbgadget` — replaces the firmware's script of the same name. ADB is
  configured exactly as before; the serial function is added only if the
  modules load, otherwise the device comes up as it always did.

What changes on the device:

| path | |
|---|---|
| `/usr/share/refrain/` | new: `bin/refraind`, `ui/`, `modules/`, `splash.png`, `backup/`, `uninstall.sh`, `engine.sh`, `VERSION` |
| `/etc/supervisor.d/refrain.conf` | new: starts `refraind`, points the kiosk browser at the Refrain page, and keeps `superbird`, `bluetoothd`, `swupdate` and `backlight` (the firmware's auto-brightness) from starting |
| `/etc/init.d/S49usbgadget` | replaced (original in `backup/`) |
| `/etc/aml-weston.ini` | two lines changed (original in `backup/`): the window system's background picture and colour, which the firmware sets to a DeskThing picture. Skipped, with a note, on a firmware that has no such line |
| `misc` partition | not by the installer: `refraind` writes two bytes of the bootloader's slot record on each start-up (see above), as the firmware's own app does |

USB identity after install: `1d6b:0104`, "Car Thing (Refrain)", a composite
device with a CDC-ACM serial port (interfaces 0–1) and ADB (interface 2).

## Build

From the repository root:

```sh
pnpm --filter firmware... build   # → apps/firmware/dist/refrain-<version>.tgz + manifest.json
pnpm firmware:publish             # the same, then copied to apps/web/public/firmware/ for the site
pnpm --filter firmware test       # gofmt and go vet for the device's platform
pnpm test:device                  # the daemon's tests, run on a connected Car Thing
```

The workspace builds `packages/device-fonts` and `packages/lyric-engine`
first; `build.sh` copies their output into `ui/fonts/` and `ui/engine/` and
packs the payload. Needs Go 1.22+, GNU tar and `sha256sum`. On Windows the
scripts run in Git for Windows' bash, which `tools/run-bash.mjs` finds (plain
`bash` there is usually the WSL launcher).

The payload is reproducible: the same sources give the same bytes, so its
checksum says whether a build is the published one
(`apps/web/public/firmware/manifest.json`).

### Going quiet when nothing plays

The Car Thing is powered by the computer's USB port, and every ping it sends
wakes the browser tab at the other end. Since 0.2.4 (`bridge/idle.go`):

* While music plays, a ping every 2 seconds keeps the screen in time, as
  before. While it does not, one every 30 seconds only checks the computer is
  still there; a change (play, a new song, the volume) still arrives at once,
  because the computer reports those by itself. Silence counts as "gone" after
  7 seconds while playing and 37 while paused.
* The screen's backlight is switched off after 5 minutes with nothing playing,
  and after 2 minutes without a computer (asleep, unplugged from the browser).
  Music starting, a computer appearing, the knob or a button light it again.
  It is switched through the Amlogic driver's `/sys/class/aml_bl/power` (the
  standard `bl_power` is ignored by this driver).

`-idle-ping`, `-screen-off-paused` and `-screen-off-idle` change the three
times; `0` for either screen time keeps the screen on.

### Brightness

The firmware's own `backlight` service (`sp-als-backlight`) changes the
screen's brightness with the light in the room. Refrain's installer keeps it
from starting, and `refraind` holds the brightness steady instead.

It starts at 60%. The leftmost button on top makes the screen 10% dimmer and
the one next to it 10% brighter, between 10% and 100%; the bar that shows the
volume shows the new level. A press that finds the screen switched off only
lights it. The level is set when `refraind` starts and again each time the
screen is switched back on.

The percentage is of full brightness. The backlight's own number runs the
other way on this hardware: the driver turns it straight into a PWM duty, and
a longer duty is a darker screen, so 255 is the dimmest and 1 the brightest
(0 switches the backlight off, and is never written). The firmware's own
service follows the same rule: about 180 in a dim room, about 110 in a bright
one. Refrain 0.2.4 wrote the percentage straight through and so had the scale
upside down; 0.2.5 corrects it. `-backlight-inverted=false` is there for a
screen that runs the usual way.

The chosen level is kept in `/var/lib/refrain/brightness`, on a partition that
survives restarts and is shared by both system slots: the Car Thing loses
power whenever the computer sleeps, and should come back as it was left.

`-brightness <percent>` on `refraind`'s command line in
`/etc/supervisor.d/refrain.conf` changes the level a device starts with;
`-brightness 0` leaves the brightness alone and the two buttons unused, for a
device where the firmware's service is left running. Uninstalling removes the
saved level and gives the brightness back to that service.

## Working on it

```sh
adb forward tcp:2222 tcp:2222
node apps/firmware/tools/cdp.mjs screenshot shot.png          # what the device is showing
node apps/firmware/tools/cdp.mjs eval "__refrain.state.track"  # poke at the page
adb shell tail -f /var/log/refraind.log
adb shell supervisorctl status

# push a changed UI without reinstalling
adb shell mount -o remount,rw / && adb push apps/firmware/ui/. /usr/share/refrain/ui/ && adb shell mount -o remount,ro /
node apps/firmware/tools/cdp.mjs reload
```

`tools/host_sim.py` is a stand-in sender; `--offline` uses a built-in test
pattern, `--fixture tools/fixtures/overlap.json` plays a file of protocol
lines, `-v` prints the traffic. `tools/cdp.mjs` also has `shots` (capture at
given playback positions), `feed`, `profile`, `trace`, `layers` and `until`.

`tools/bench.mjs <url> <fixture.json> [startMs] [seconds]` plays a fixture in
the device's page with no computer attached and reports the processor's idle
share, the page's frames a second with its slow frames, and where each
thread's time went. The figures in the table above come from it
(`file:///usr/share/refrain/ui/index.html?offline=1`, `fixtures/long-words.json`
from 20 s, and a captured line-timed song); they move by about a frame a
second from run to run.
