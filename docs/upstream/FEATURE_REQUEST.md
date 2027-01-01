<!--
DRAFT. Not sent anywhere. Text for a feature request on github.com/better-lyrics/better-lyrics,
laid out to match the fields of .github/ISSUE_TEMPLATE/FEATURE_REQUEST.yml.
-->

**Title:** 💡 [REQUEST] - Show the current song and its lyrics on an external display over USB / serial (Web Serial)

## Summary

I would like Better Lyrics to be able to drive a small external display: a second screen on the
desk that shows the current track, album art and the time-synced lyrics, and whose buttons or knob
can play/pause, skip and change the volume.

Better Lyrics already has everything such a display needs: the right lyrics from the right
provider, word and syllable timing, background vocals, translations and romanisations, the theme's
colours, and an exact playback clock. What is missing is a way to get that out of the tab. The
browser already ships one that needs no server, no native helper and no extra permission in the
manifest: the [Web Serial API](https://developer.mozilla.org/docs/Web/API/Web_Serial_API). A USB
gadget, an ESP32 or Pico with a small panel, a retired car dashboard display or a program listening
on a virtual serial port can all read lines of JSON from a serial port.

The proposal:

* An opt-in setting, off by default: **Display → Lyrics → External display → Send lyrics to a
  connected display**, with a baud rate for devices on a real UART.
* When it is on, a connect button appears in the lyrics dock. Clicking it opens the browser's own
  port chooser; the button then shows whether a display is connected and the name the display gave
  itself. A port that was picked before is reopened on its own on the next visit and when the
  device is plugged back in.
* While connected, the extension streams the track, the playback state, the lyrics, the album art
  and the theme's style tokens to the device, and carries out the few commands the device may send
  back (play, pause, next, previous, volume, seek).
* Nothing is device specific. Any device that speaks the protocol below works.
* Nothing leaves the computer except to the port the user picked. In browsers without Web Serial
  (Firefox, Safari) neither the setting nor the button is shown.

Scope:

* In: YouTube Music in Chromium-based browsers, one display at a time, everything behind the opt-in
  setting, a documented and versioned wire protocol.
* Out: firmware or software for any particular display, other transports (Bluetooth, WebUSB,
  network), and browsers without Web Serial.

## Basic Example

The wire format is one JSON object per line, UTF-8, `\n` terminated. The host (Better Lyrics) says
hello, the device answers and says what it wants, the host sends a snapshot and then a message
whenever something changes.

```
→ {"type":"hello","protocol":1,"app":"better-lyrics","version":"3.2.0.4","session":"k3f9x2"}
← {"type":"hello","protocol":1,"device":"Desk display","session":"k3f9x2","want":{"lyrics":"words","theme":true,"artwork":{"size":480,"mime":"image/jpeg"}}}
→ {"type":"track","id":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","artist":"Rick Astley","album":"Whenever You Need Somebody","duration":213000}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":18250,"rate":1,"volume":70,"muted":false}
→ {"type":"lyrics","id":"dQw4w9WgXcQ","status":"ok","sync":"word","count":58,"source":"Better Lyrics"}
→ {"type":"line","index":0,"start":18800,"end":22100,"text":"We're no strangers to love","words":[[18800,420,"We're "],[19220,310,"no "],[19530,880,"strangers "],[20410,300,"to "],[20710,1390,"love"]]}
→ …
→ {"type":"lyrics_end","id":"dQw4w9WgXcQ"}
← {"type":"ping"}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":20260,"rate":1,"volume":70,"muted":false}
← {"type":"command","action":"volume","delta":-4}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":20391,"rate":1,"volume":66,"muted":false}
```

Protocol in short:

| direction | message | purpose |
|---|---|---|
| host → device | `hello` | start of a session, with a fresh random session id |
| device → host | `hello` | acknowledges the session; `want` says what the device can use: lyrics as `"words"`, `"lines"` or `"none"`, artwork as `{size, mime}`, theme tokens |
| host → device | `track` | id, title, artist, album, duration |
| host → device | `state` | playing, position, rate, volume, muted; on every change and as the answer to every `ping` |
| host → device | `lyrics` + `line`… + `lyrics_end` | status (`loading`, `ok`, `none`, `error`) and the lines: start/end, text, per-word timing, translation, romanisation, singer, background vocals, instrumental breaks, text direction |
| host → device | `artwork` + `artwork_chunk`… | the cover, scaled and encoded as the device asked, in base64 chunks |
| host → device | `theme` | a handful of `--blyrics-*` style tokens, resolved to plain `rgba()` / `px` / `ms` values so a device needs no CSS engine |
| host → device | `pong`, `bye` | answer to `ping` without a track; deliberate disconnect |
| device → host | `ping` | about every 2 s; the host answers at once with `state` |
| device → host | `command` | `playPause`, `play`, `pause`, `next`, `previous`, `volume` (the YouTube Music volume, not the system's), `seek` |

Two properties were designed in from the start because the sender is a browser tab:

* **No timers on the host.** Chrome throttles timers and stops animation frames in a hidden tab.
  Liveness is driven by the device's `ping`, which the host answers from the serial read loop, so
  the display keeps time while YouTube Music is in a background tab.
* **Stale input is harmless.** Bytes can sit in a serial buffer for a long time. Commands are
  ignored until the device has acknowledged the current session, so a button pressed an hour ago
  cannot pause the music now.

Receivers must ignore unknown message types and fields, which is the forward-compatibility story.
The full specification is about 280 lines.

## Reference Issues

None found. The closest existing features are the floating lyrics window (Document
Picture-in-Picture) and the karaoke view: other views of the same lyrics. This would be one more,
outside the browser.

## Unresolved questions

* **Is this in scope for Better Lyrics?** It is a niche feature, but it is opt-in, adds nothing to
  the manifest and costs nothing while it is off.
* **Bundle size.** The implementation adds about 22 KB to the YouTube Music content script
  (550.0 KB against 528.1 KB). If that is too much, the feature could be loaded only when the
  setting is on.
* **Where the connect control belongs.** In the implementation it sits at the end of the lyrics
  dock and is shown by its own setting, not by the dock's control picker. It could instead be an
  entry in that picker, or live in the popup.
* **Lyrics load in the background while a display is connected**, as they do for the floating
  window, so providers are asked about every song that plays even with the lyrics tab closed. That
  probably wants a line in PRIVACY.md under "Optional features", along with what is sent to the
  device.
* **Protocol ownership.** The protocol is small and versioned. It could live in this repository as
  a document (the implementation adds `docs/serial-display-protocol.md`) or in a repository of its
  own if other players want to speak it.
* **Naming.** The setting is called "External display" in the implementation.

## Would you like to work on this feature?

- [x] I would like to work on this feature

An implementation already exists on a local branch (`feat/serial-display`, based on 3.2.0-canary 4):
about 1,900 lines in a new `src/modules/serialDisplay/` directory, with small hooks in the secondary
views, the dock, the settings and the options page, English strings only, self-checks for the pure
parts (wire format, lyrics mapping, write queue, and the handshake driven through a stand-in port),
and a contributor document. `npm run typecheck`, `npm run knip`, Biome and `npm run build` pass. I am
aware of the policy on AI-generated pull requests from outside contributors, which is why this is a
feature request first: the code was written with an AI agent, and I would rather ask how you want
to proceed (review the branch, have it rewritten, or decline) than open a pull request unasked.
