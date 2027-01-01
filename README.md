# Refrain

Turns a Spotify Car Thing into a now-playing display for YouTube Music: album
art and time-synced lyrics on the screen, the knob for volume, the button under
it for play/pause (twice for the next song, three times for the previous one),
and the two left buttons on top for the screen's brightness. One screen,
nothing to configure.

![The Car Thing's screen: album art on the left, the song's title and the lyrics on the right, with the word being sung lit](docs/images/screen.png)

*The screen, playing a made-up song. This is the firmware's own page drawn at the device's 800×480, not a photo.*

```
 YouTube Music tab                 USB cable                  Car Thing
┌────────────────────────┐   newline-delimited JSON   ┌─────────────────────────┐
│ Better Lyrics extension │ ───── track, lyrics, ────▶ │ refraind  ──▶  kiosk UI │
│  (Web Serial sender)    │       art, position        │ (serial ⇄ WebSocket)    │
│                         │ ◀──── volume, play/pause ─ │ knob + button (evdev)   │
└────────────────────────┘                             └─────────────────────────┘
```

The Car Thing has no Wi-Fi radio (Bluetooth only), so the device never goes
online. Everything it shows arrives over the USB cable from the browser tab
that is playing the music: the lyrics Better Lyrics already fetched, the cover
scaled down to 480 px, and the playback position. A full song is 50–120 KB.

## What is in this repository

A [Turborepo](https://turborepo.com) workspace on pnpm.

| path | what |
|---|---|
| [`apps/firmware/`](apps/firmware/) | What runs on the Car Thing: the daemon (`bridge/`, Go), the screen (`ui/`, plain HTML/CSS/JS for the device's Chromium 69), the two kernel modules that give the device a USB serial port (`kmod/`), and the installer (`install/`). Builds the payload the website serves. |
| [`apps/extension/`](apps/extension/) | Better Lyrics with the change that sends the data: their repository at the commit named in [`docs/upstream/`](docs/upstream/), plus `src/modules/serialDisplay/` and the few places that hook it in. |
| [`apps/web/`](apps/web/) | Landing page with a browser-based installer (WebUSB + ADB). |
| [`packages/lyric-engine/`](packages/lyric-engine/) | Better Lyrics' own renderer (`@braccato/core`) built for the device's old browser. Goes into the firmware as its second engine. |
| [`packages/device-fonts/`](packages/device-fonts/) | Noto fonts for the scripts the screen's main font does not cover, from pinned packages. Goes into the firmware. |
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md) | The serial protocol. Device-agnostic; anything that reads lines of JSON from a serial port can be a display. |
| [`docs/upstream/`](docs/upstream/) | Where `apps/extension/` stands against Better Lyrics' repository, and drafts of the feature request and pull-request text. |

Two git-ignored folders belong to one machine and are not part of the project:
`.local/` (the extension build the browser loads, backups of the test device,
Better Lyrics' git history for `apps/extension/`) and `.archive/` (old scratch
work and reference clones of other projects; safe to delete).

## Working on it

Needs Node 22.12 or newer, pnpm 11 and, for the firmware, Go 1.22 or newer.
On Windows the firmware's build scripts run in the bash that comes with Git for
Windows, which is found automatically. Working with a device needs `adb`.

```sh
pnpm install
pnpm build          # everything, in order and cached: fonts and lyric engine, firmware payload, extension, website
pnpm test           # website unit tests, daemon checks, the extension feature's self-checks
pnpm check-types    # TypeScript, for the website and the extension
pnpm dev            # the website's dev server
```

| command | what it does |
|---|---|
| `pnpm firmware:publish` | Builds the firmware and copies the payload and its manifest to `apps/web/public/firmware/`, which the site serves as it is. Building alone never changes what the site hands out: publish after the build has run on a device. |
| `pnpm extension:stage` | Builds the extension and copies the Chrome build to `.local/extension`, the folder to choose with "Load unpacked". Builds never write there, so a build cannot change the extension under a running browser. Restart the browser afterwards. |
| `pnpm test:device` | Runs the daemon's tests on a connected Car Thing (they need Linux, so they do not run on the computer). |
| `pnpm upstream status` | `git`, against Better Lyrics' own history for `apps/extension/` (see [`docs/upstream/`](docs/upstream/)). |

One package at a time: `pnpm --filter web build`, `pnpm --filter better-lyrics build`,
`pnpm --filter firmware... build` (the dots add the two packages it takes files from).

The firmware payload is reproducible: the same sources give the same bytes, so
its checksum says whether a build is the released one.

## Requirements

* A Car Thing running the **Thing Labs 8.9.2** firmware (the one DeskThing and
  [terbium.app](https://terbium.app) install). Refrain is installed on top of
  it and can be removed again; it does not replace the system image.
* A Chromium-based browser (Chrome, Edge, Brave…) for Web Serial. Brave keeps it
  off until "Web Serial API" is enabled on `brave://flags`.
* Better Lyrics with the serial-display feature (see `apps/extension/`). It
  adds one setting, off by default:

  ![The "External display" setting in Better Lyrics' options](docs/images/extension-setting.png)

## Install

From the website: open the installer page, connect the Car Thing, press
Install.

![The website's landing page](docs/images/website.png)

![The installer on the website, with the browser and the firmware checked and the Car Thing still to be chosen](docs/images/website-installer.png)

Or by hand, with `adb`:

```sh
pnpm install && pnpm build
adb push apps/firmware/dist/refrain-0.2.3.tgz /tmp/refrain.tar.gz
adb shell "rm -rf /tmp/refrain && tar -xzf /tmp/refrain.tar.gz -C /tmp && sh /tmp/refrain/install.sh"
adb reboot
```

The installer checks everything first (including test-loading the kernel
modules) and prints `REFRAIN_INSTALL_OK <version>` or
`REFRAIN_INSTALL_FAILED <reason>`. After the reboot the device shows
"Waiting for YouTube Music" and appears on the computer as a USB serial port
plus ADB (no drivers needed on Windows 11, macOS or Linux).

Remove it again:

```sh
adb shell "sh /usr/share/refrain/uninstall.sh" && adb reboot
```

That restores the firmware's own USB script and deletes everything Refrain
added; the device boots back into whatever it ran before (DeskThing, say).

## Try it without the extension

`apps/firmware/tools/host_sim.py` plays the sender's part from a terminal:

```sh
pip install pyserial
python apps/firmware/tools/host_sim.py --artist "Rick Astley" --title "Never Gonna Give You Up" --words
```

It looks up lyrics on LRCLIB and a cover on the iTunes Search API, streams
them to the device, and obeys the knob and button.

## What has been verified, and what has not

Verified on one Car Thing (Thing Labs 8.9.2, kernel 4.9.113) from Windows 11:

* The kernel modules: every one of the stock kernel's 8,869 exported symbol
  versions is reproduced by our build of the kernel source, and both modules
  load without tainting or forcing.
* Install, reinstall over itself, and uninstall, each followed by a reboot:
  the installed system comes up on its own in under 30 seconds, and after an
  uninstall the device is back to exactly what it was (the restored USB script
  is byte-identical to the original).
* The serial link (2 MB test file, checksum-identical, about 14 MB/s),
  handshake, snapshot, pings, daemon-restart recovery.
* Rendering: artwork (wide video covers shown whole), backdrop, lyrics in
  seventeen languages' scripts (a sample of each checked on the screen), word-by-word
  lyrics, lines that overlap and background vocals on their own rows (following
  the rules in Better Lyrics' renderer), instrumental breaks, paused state,
  volume overlay, idle screen. The waiting screen leaves the CPU 99% idle.
* Better Lyrics' word wobble and glow in the built-in engine: on the device,
  56-58 frames a second on a full word-timed song and 57-59 on a line-timed
  one, the same as with both switched off; the glow compared frame by frame
  with the renderer's own (`apps/firmware/README.md`, "Word effects").
* Knob → volume and button → play/pause, with the real controls and with
  events injected into the device's input nodes. A tap on the touchscreen
  reaches nothing.
* The counting of single, double and triple presses (tests run on the
  device), and the `next` and `previous` they send, from a simulated display
  on live YouTube Music: `next` changed the song; `previous` went back to the
  song before or, a few seconds into a song, to its start, as YouTube Music's
  own button does. A double and a triple press of the real button, by hand.
* End to end with the real sender: the Better Lyrics build from `apps/extension/`
  on live YouTube Music in Brave (Chromium 159).
  * By hand, on the classic player bar: song, cover, word-timed lyrics with
    background vocals and theme arrive, and the knob moves YouTube Music's own
    volume. The screen ran at 58 frames a second with about 37% of the CPU
    busy on a word-synced song.
  * Scripted, on the newer player bar Google serves some sessions, with only
    the browser's serial-port object replaced by a relay to the device:
    connecting from the lyrics dock, the device's clock within a few
    milliseconds of the page's, volume, mute, play/pause, seek, next.

* The website's installer on the real device, once: from Brave on Windows, a
  reinstall over Refrain 0.2.1. It found and checked the device, copied the
  11 MB package, ran the install commands and restarted it; afterwards all 48
  installed files matched the package. (DeskThing had to be quit first: it
  keeps an `adb` running that holds the same USB interface.)

* Staying installed across restarts. The device has two copies of its system,
  and until 0.2.3 its bootloader went back to the other copy on the eighth
  restart, because the stock app that tells it "this start-up worked" is one
  Refrain switches off. That happened on the test device. `refraind` now does
  the telling; on the device the bootloader's record was read before and
  after on two restarts (`apps/firmware/README.md`).
* A first install, by the device-side installer over `adb`, on a copy of the
  system that had never had Refrain.
* Installing onto the slot that is not running
  (`apps/firmware/tools/install-other-slot.sh`): afterwards all 52 of its Refrain
  files matched the package and its settings matched the running slot's.
* Going quiet when nothing plays (0.2.4), with the real sender connected and
  the music paused: the device asked for the playback state every 30 seconds
  instead of every 2, the link held, and after five paused minutes the
  backlight was switched off. Without a computer it went off after two
  minutes. Switching it back on was seen with a test copy of the daemon.
* A steady brightness: the firmware's auto-brightness service stays stopped
  after a restart and the screen keeps its level, also after having been
  switched off and on.
* The brightness buttons, by hand and with presses injected into the device's
  input node: the leftmost top button takes the level down 10% a press and the
  one next to it up, the bar on screen shows the level, the other top buttons
  do nothing, and each level is saved. 0.2.4 had the scale upside down (its
  100% was the dimmest the screen goes, which its owner saw at once); on this
  backlight a higher number is a dimmer screen. With 0.2.5 the driver's own
  readout of the backlight's duty falls as the percentage rises.
* The start-up picture: on the test device Refrain's "Starting…" screen shows
  where the firmware's DeskThing picture was (seen by eye; nothing on the
  device can capture the screen before the browser starts).

Not verified:

* Starting from the spare slot after that. It was made startable again in the
  bootloader's record, but the device has not been made to start from it.
* The screen coming back on by itself when paused music is played again, and
  an uninstall handing the brightness back to the firmware's service.
* A changed brightness level surviving a real restart of the device (a
  separately started daemon did take a saved level up).
* A first install through the website on a device that has no Refrain yet,
  and the website's uninstall. The device-side scripts they run were verified
  by hand.

* Other Car Thing firmware builds. The installer refuses anything whose kernel
  rejects the modules, so the failure mode is "does not install", not "bricks".
* A YouTube Music tab left in the background for a long time.
* macOS and Linux hosts, and browsers other than Brave.

## Credits and licences

* Lyrics, timing model and look come from [Better Lyrics](https://github.com/better-lyrics/better-lyrics).
  The screen's default lyric engine is a from-scratch reimplementation of its
  floating lyrics window for the device's 2018 browser, checked moment by
  moment against Better Lyrics' own renderer. That renderer (`@braccato/core`,
  MIT) is also in the firmware as a second engine; on this hardware it runs at
  a quarter to half the frame rate (see [apps/firmware/README.md](apps/firmware/README.md)).
* The Satoshi typeface (`apps/firmware/ui/fonts/`) is by Indian Type Foundry via
  Fontshare, bundled the same way Better Lyrics bundles it. Check the Fontshare
  licence before redistributing the firmware.
* Lyrics in other scripts are drawn with Noto fonts (SIL Open Font License
  1.1), collected at build time by `packages/device-fonts/` from the packages
  pinned there; each package's licence text ships next to the fonts. Covered: Latin Extended, Vietnamese, Cyrillic, Greek,
  Devanagari, Gurmukhi, Gujarati, Bengali, Tamil, Telugu, Kannada, Malayalam,
  Arabic, Hebrew, Thai, Japanese, Korean and both kinds of Chinese.
* `apps/firmware/kmod/prebuilt/*.ko` are built from the GPL-2.0 Linux kernel
  source published for the Car Thing (`spsgsb/kernel-common`);
  `apps/firmware/kmod/build.sh` reproduces them.
* The base firmware is [Thing Labs](https://github.com/ThingLabsOSS)' work.
* Not affiliated with Spotify, Google or Better Lyrics.

`apps/extension/` is Better Lyrics' own code and stays under its licence
(GPL-3.0, `apps/extension/LICENSE`). No licence has been chosen yet for the
rest of this repository.
