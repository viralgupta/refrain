<!--
DRAFT. Not sent anywhere. Laid out to match .github/PULL_REQUEST_TEMPLATE.md.
Fill in the two placeholders in the disclosure line, the issue number, the screenshots and the
manual test results before using it.
-->

# Description

> Opened by <model name> working on behalf of @<github-handle>.

Adds an opt-in **external display** output. While YouTube Music plays, Better Lyrics can stream the
track, the playback state, the lyrics with their word timing, the album art and the theme's style
tokens to a display connected by USB or a serial port, through the browser's Web Serial API, and
carry out the few transport commands the display may send back (play, pause, next, previous,
volume, seek).

It is off by default, needs no manifest permission, and nothing in it is specific to one device: any
device that speaks the small line-delimited JSON protocol in `docs/serial-display-protocol.md`
works. In browsers without Web Serial neither the setting nor the button is shown.

## What changed

**New: `src/modules/serialDisplay/`**

| file | role |
|---|---|
| `protocol.ts` | Pure. The wire format: parses a device's lines, encodes the host's, splits incoming text into lines with a length cap, keeps every outgoing line under 8 KiB. |
| `lyricsBlock.ts` | Pure. Maps `Lyric` / `LyricPart` to `line` messages: lines in start order with their own end, one `words` entry per timed part, background groups, translation, romanisation, singer, direction, instrumental breaks. |
| `session.ts` | Pure. The handshake as a state machine: hello repeated until acknowledged, restart on an unsolicited device hello, stale hellos and early commands ignored. |
| `writeQueue.ts` | Pure. One slot per kind of message, written by priority; a track change voids the previous track's unsent lyrics and artwork; `state` is rate limited to about ten a second, except the answer to a ping. |
| `serialLink.ts` | An open port: lines in, lines out, each write awaited, clean close with a farewell. Takes the port as an argument. |
| `connection.ts` | Opens the port, greets, writes the queue, reconnects (`getPorts()`, `connect` / `disconnect` events, backoff from 1 s to 30 s). Takes its port source, version and logging as arguments. |
| `serialDisplay.ts` | The glue with the page: follows the player snapshots and `publishSecondaryViews()`, builds the messages, runs the device's commands, exposes the status for the dock button. |
| `artwork.ts` | Fetches the cover, scales it to fit the size the device asked for (never up), encodes it in the type it asked for. |
| `themeTokens.ts` | Resolves nineteen `--blyrics-*` tokens to plain values (`rgba()`, `px`, `ms`, numbers). |
| `defaults.ts` | The two settings' defaults and the baud rates offered. |
| `*.selfcheck.ts` (4) | Wire format, lyrics mapping, write queue, and the whole host side driven through a stand-in port. |

**Hooks in existing code** (217 lines across 13 files)

* `src/modules/ui/secondaryViews.ts`: `publishSecondaryViews()` also tells the display, and
  `isLyricsWantedOffTab()` is true while a connected display wants lyrics.
* `src/modules/ui/styleInjector.ts`: `applyAlbumColors()` tells the display, for themes whose colours
  follow the cover.
* `src/modules/settings/settings.ts`: two settings, `isSerialDisplayEnabled` (false) and
  `serialDisplayBaudRate` (115200), applied in `applyPlaybackSettings()`.
* `src/modules/ui/lyricsDock/controls.ts`, `icons.ts`, `public/css/blyrics/components.css`: the
  connect button at the end of the dock, with idle, connecting and connected states and the device's
  name in its label.
* `src/options/options.html`, `options.ts`, `popup.css`: an "External display" row under
  **Display → Lyrics** that opens a small modal (same pattern as the floating window's) with the
  switch and the baud rate. The row is hidden without Web Serial.
* `src/index.ts`: teardown.
* `public/script.js`, `src/core/appState.ts`: the player snapshot also carries the player's own
  `volume` and `muted`, and `blyrics-set-volume` works without the classic volume slider (see "The
  newer player bar" below).
* `_locales/en/messages.json`: nine strings. Other locales fall back to English.
* `docs/serial-display-protocol.md`: the protocol and how Better Lyrics fills it in.

No change to `manifest.json` or to the version. The MAIN-world bridge gains the two small things
above and is otherwise untouched.

## Notes for review

* **Cost when off.** Nothing is listened to and nothing is created until a device is connected: the
  player-time listener, the volume observers and the storage listener are attached when a device
  acknowledges a session and removed when it goes. `publishSecondaryViews()` gains one call that
  returns at once without a device.
* **Bundle size.** `content_scripts/content-1.js` goes from 528.1 KB to 550.0 KB in the Chrome build
  (it was already over the 512 KB budget warning). Loading the feature only when the setting is on
  would avoid that, if you have a preferred way to split the content script.
* **Hidden tabs.** Nothing polls. A device's `ping` makes the glue ask the player bridge for a
  snapshot (`blyrics-request-player-time`, answered synchronously) and write a `state` from the read
  loop, so the display keeps time while the tab is in the background.
* **Lyrics load in the background while a display is connected**, exactly as they do while the
  floating window is open. PRIVACY.md may want a line under "Optional features"; I left the policy
  alone. Suggested wording: "**External display** is off by default. If you enable it and connect a
  display, Better Lyrics sends the song's title, artist, playback position, lyrics, album art and
  theme colors to that device over USB or a serial port, and loads lyrics for every song that plays
  while it is connected."
* **The newer player bar.** YouTube Music serves some sessions a player bar built from
  `ytmusic-miniplayer` and `slider-shape` instead of `ytmusic-player-bar`. It has no
  `#volume-slider`, so `getVolume()` returns null there and `blyrics-set-volume` did nothing, which
  also leaves the extension's own volume control without a level. For the display, the snapshot
  now carries `player.getVolume()` and `player.isMuted()`, which the glue uses when the slider is
  absent, and the bridge's volume handler falls back to that bar's range input (set like a drag, so
  the bar keeps showing the level) and then to `player.setVolume()`. The classic path is unchanged.
  `isAdPlaying()` also keys on the classic bar; I left that alone.
* **Disconnecting gives the port's permission back** (`SerialPort.forget()`), so "disconnected"
  survives a reload without a stored flag. Switching the setting off only closes the port.
* **The connect button is not part of the dock's control picker.** It is shown by its own setting
  and keeps the last place. It needs the dock, because `requestPort()` has to be called from a click
  in the page: with the dock switched off a first connection is not possible, though a port granted
  earlier still reconnects.
* **A track may be sent twice.** When the queue's title, artist or album arrive after the first
  `track`, the track is sent again under the same id and its lyrics and artwork follow again, since a
  receiver is free to start a track over when it hears of it.
* **Sync offsets are baked into the times** sent to the device (global, per song and per sync type,
  positive meaning later, as in the dock). The theme's lead is sent as a token instead.
* **Self-checks.** AGENTS.md asks for restraint here. The four added ones cover a parser, a mapping
  with a sort, a rate limiter and a state machine, all pure; nothing is checked that needs a
  browser. I would also have asserted the three small CSS value parsers in `themeTokens.ts`
  (`rgb()` normalisation, alpha splitting, seconds to milliseconds) but left that to your call.

## How this was tested

Automated, on Windows with Node 26.6:

| command | result |
|---|---|
| `npm run typecheck` | pass |
| `npm run selfcheck` | 77 of 79 pass. The four new ones pass. The two that fail, `tooling/bundle-sizes.selfcheck.ts` and `tooling/ui-guards.selfcheck.ts`, fail the same way on an untouched checkout on Windows (they compare paths with `\` against `/`). With the separators normalised the UI guard passes with this change. |
| `npx biome lint .` and `npx biome format` on the changed files | clean |
| `npm run knip` | clean |
| `npm run check:i18n-brand`, `tooling/check-i18n-format.ts` | pass |
| `npm run check:provider-streams` | pass |
| `npm run theme:test` | fails on this Windows checkout at the `STYLING.md` table comparison because the file is checked out with CRLF; passes when the file is read with LF. Not touched by this change. |
| `npm run build` | pass for Chrome, Edge and Firefox |

`connection.selfcheck.ts` runs the real connection, link, session and queue code against a stand-in
port in Node: the host greets first; noise, a stale hello and a command from before the
acknowledgement are ignored; the snapshot leaves in order; a ping is answered with a state; an
unsolicited hello starts a new session under a new id with a full snapshot; disconnecting says `bye`
and closes the port.

The same host-side code (connection, link, session, queue, lyrics mapping and encoder) was also run
from Node against a real display over its USB serial port, through a small TCP-to-serial relay: the
device acknowledged the session in about 70 ms, received the snapshot (track, state, theme and a
word-timed lyrics block with background-vocal groups), had each of its 2-second pings answered with
a `state`, and after a restart of its own software was given a new session and a full snapshot.

On the live site, in Brave 1.101 (Chromium 159) with the Web Serial flag on, against that display:

* By hand, classic player bar: the setting, the dock button and the port chooser; track, cover,
  word-timed lyrics with background vocals and theme tokens arrived; the display's knob moved
  YouTube Music's volume and the display showed each new level.
* Scripted through the DevTools protocol, newer player bar, with only `navigator.serial` replaced by
  a relay to the display or to a simulated one: connect from the dock button; the display's clock
  within a few milliseconds of the page's; volume by delta, by value and as a burst of five knob
  steps; a change made on the page; mute and unmute; play/pause with the position holding while
  paused; seek; next, with lyrics and cover following; and the level surviving the track change.

* Unattended, on the same real browser and display: the queue played for five and a half minutes
  while being skipped and seeked from the display. The link never dropped, and apart from the seek
  and the song changes the display's clock was corrected once, by 82 ms. The display reconnected
  without a click after the browser was restarted and after the display itself was rebooted.

Not yet checked: a tab known to be in the background (the scripted browser was windowless, where
every tab counts as visible, and nobody was watching the unattended run), and Firefox.

Manual, in a browser with a device (to be filled in by the person opening this):

- [ ] The setting appears under Display → Lyrics → External display and is off by default.
- [ ] The dock button opens the port chooser, shows connecting, then connected with the device's name.
- [ ] Track, state, lyrics (word timing, background vocals, translation), artwork and theme arrive.
- [ ] Play/pause, next, previous, volume and seek from the device work, and the display follows.
- [ ] The display keeps time with the tab in the background and with the lyrics tab closed.
- [ ] Reloading the tab and replugging the device reconnect without a click; disconnecting stays disconnected.
- [ ] Firefox: no setting, no button, no errors.

## Type of change

- [x] New feature (non-breaking change which adds functionality)
- [x] This change requires a documentation update

## Related Issue (if applicable)

Fixes # (issue)

## Screenshots (if applicable)

| Before             | After              |
| ------------------ | ------------------ |
| [Paste Image Here] | [Paste Image Here] |

Wanted: the dock with the button idle, connecting and connected; the "External display" modal in the
options; a display showing a song.

## Authorship

Please tick one.

- [ ] I wrote this change myself. An AI agent may have assisted, but I understand every line and have tested it.
- [x] This PR was opened by an AI agent, disclosed below.

The disclosure line is at the top of this description.

## Checklist

- [ ] I have performed a self-review of my code
- [ ] Will this be part of a product update? If yes, please write one phrase about this update.
      Suggested phrase: "Show the current song and its lyrics on an external display over USB."
