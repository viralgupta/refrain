# Now-playing serial protocol, version 1

A small protocol for showing what a music player is playing — track, artwork,
time-synced lyrics, playback position — on an external display connected over
a serial port, and for letting that display send a few transport controls back.

It is not specific to any device. The reference sender is the Better Lyrics
browser extension (through the browser's Web Serial API); the reference
receiver is the Refrain firmware for the Spotify Car Thing. Anything that can
read lines of JSON from a serial port can be a receiver: a USB gadget, an
ESP32 with a small screen, a desktop program on a virtual serial port.

Terms: the **host** is the computer running the player. The **device** is the
display.

## 1. Transport and framing

* Any serial byte stream. On USB CDC-ACM the baud rate is ignored; on a real
  UART both ends must agree on it (115200 8N1 is the default).
* UTF-8 text. One JSON object per line, terminated by `\n`. No pretty-printing.
* A receiver must ignore empty lines, lines that do not start with `{`, lines
  that are not valid JSON, messages whose `type` it does not know, and fields
  it does not know. That is the whole forward-compatibility story.
* A sender should keep lines under 8 KiB. A receiver must accept at least
  16 KiB per line.
* All times are integers in **milliseconds**.
* Every message has a string `type`.
* The host writes messages one after another and waits for each write to be
  accepted, so a slow device applies back-pressure instead of losing data.

## 2. Session

```
host                                        device
 |  hello {session:"k3f9"}  ------------->   |
 |  <-------------  hello {session:"k3f9", want:{...}}
 |  track, state, lyrics..., artwork..., theme   (the snapshot)
 |  ...                                      |
 |  <-------------  ping                     |   every ~2 s
 |  state  ------------------------------>   |   answered at once
 |  <-------------  command {action:"playPause"}
 |  state  ------------------------------>   |
```

1. After opening the port the host sends `hello` with a fresh random `session`.
2. The device answers with its own `hello`, echoing `session` and saying what
   it wants (section 5). If nothing comes back the host repeats its `hello`
   every 2 seconds for as long as the port is open.
3. The host sends a snapshot of everything it knows: `track`, `state`, then
   lyrics, artwork and theme as the device asked for them.
4. From then on the host sends a message whenever the thing it describes
   changes. It never needs a timer of its own.
5. While it believes a host is there, the device sends `ping` about every two
   seconds. The host answers **immediately** with `state` (or `pong` when no
   track is loaded). This keeps the device's clock honest, tells it the host
   is alive, and — because the reply is triggered by incoming data rather than
   by a timer — keeps working when the sender is a background browser tab
   whose timers are throttled.
6. A device that has heard nothing for about 7 seconds treats the host as gone,
   shows its idle screen and stops pinging. A device that does not need a
   liveness check or resyncs may simply never ping.
7. Pings are only needed while music plays, to keep the device's clock in
   step. A device should slow them down while nothing is playing (the
   reference firmware asks every 30 seconds then): each one wakes the
   sender, which costs a laptop its battery, and the host reports a change
   of its own accord anyway. It then has to allow for the longer silence
   before treating the host as gone.

Restarts:

* A device `hello` **without** `session` means "I just started and know
  nothing". The host begins again at step 1 with a new session id.
* A device `hello` whose `session` is not the host's current one is stale and
  is ignored.
* The host ignores every `command` that arrives before the device has
  acknowledged the current session. Bytes can sit in a serial buffer for a
  long time; a button press from an hour ago must not pause the music now.
  For the same reason a device should not send commands while it believes the
  host is gone.

## 3. Host → device

### `hello`

| field | type | |
|---|---|---|
| `protocol` | integer | `1` |
| `app` | string | sender name, e.g. `"better-lyrics"` |
| `version` | string | sender version |
| `session` | string | random, new for every attempt |

### `track`

Sent when the track changes. Everything received earlier for another track
(lyrics, artwork, state) is void once this arrives.

| field | type | |
|---|---|---|
| `id` | string | Opaque and unique per track. The YouTube video id on YouTube Music. |
| `title` | string | |
| `artist` | string | |
| `album` | string, optional | |
| `duration` | integer | 0 if unknown |
| `artworkUrl` | string, optional | For devices that prefer to fetch the cover themselves. |

### `state`

Sent on play, pause, seek, rate, volume or mute changes, and as the answer to
every `ping`. The device extrapolates the position between messages.

| field | type | |
|---|---|---|
| `id` | string | track this state belongs to |
| `playing` | boolean | false while paused **or buffering** |
| `position` | integer | playback position when the message was written |
| `rate` | number, optional | playback rate, default 1 |
| `volume` | integer, optional | player volume, 0–100 |
| `muted` | boolean, optional | |

### `lyrics`, `line`, `lyrics_end`

A block of lyrics: one `lyrics` header, then, when `status` is `"ok"`, `count`
`line` messages and a closing `lyrics_end`. A new `lyrics` header replaces
whatever was sent before for that track — the host resends the whole block
when a better source, a translation or a romanisation turns up.

`lyrics`:

| field | type | |
|---|---|---|
| `id` | string | track id |
| `status` | string | `"loading"` (still looking), `"ok"`, `"none"` (this track has none), `"error"` |
| `sync` | string | `"word"`, `"line"` or `"none"` (plain text without timing) |
| `count` | integer | number of `line` messages that follow |
| `source` | string, optional | where the lyrics came from, for display |
| `language` | string, optional | BCP 47 tag |
| `rtl` | boolean, optional | default direction of the lines |

`line`:

| field | type | |
|---|---|---|
| `index` | integer | 0-based position in the block |
| `start`, `end` | integer | the line's own times; absent or 0 when `sync` is `"none"`. `end` is when this line stops being sung, background vocals included, not when the next line starts. |
| `text` | string | the full line |
| `words` | array, optional | `[startMs, durationMs, "text"]` per word or syllable, in the order they appear in `text`. Each entry carries its own trailing space, so joining the texts gives `text`. A fourth element marks a background vocal: `1` for the line's first group of background vocals, `2` for its second, and so on. Only sent to devices that asked for `"words"`. |
| `translation` | string, optional | |
| `romanization` | string, optional | |
| `agent` | string, optional | singer, as in TTML: `"v1"`, `"v2"`, `"v3"`, `"v1000"` (group). Displays conventionally put `v2`/`v3` on the opposite side. |
| `background` | boolean, optional | the whole line is a background vocal |
| `instrumental` | boolean, optional | no words: an instrumental break from `start` to `end` |
| `rtl` | boolean, optional | overrides the block default |

`lyrics_end`: `{ "type": "lyrics_end", "id": "<track id>" }`.

Lines are sent in order of `start`. They may overlap: when a line starts
before the previous one has ended, both are being sung, and a display shows
both as active rather than cutting the first one short. A line is active from
its `start` until the next line's `start` or its own `end`, whichever is later.

Background vocals are timed on their own. They are often sung over the lead
vocal rather than after it, and may run past the end of the lead, so a display
should not assume the entries of `words` follow one another in time: it tracks
the lead words and each background group separately. Better Lyrics shows each
background group on its own smaller row under the line.

### `artwork`, `artwork_chunk`

Only sent to devices that asked for artwork. The image is scaled by the host to
fit the requested size and encoded in the requested format.

`artwork`:

| field | type | |
|---|---|---|
| `id` | string | track id |
| `mime` | string | e.g. `"image/jpeg"` |
| `width`, `height` | integer, optional | pixels |
| `size` | integer | bytes of the encoded image; `0` means "this track has no artwork" |
| `chunks` | integer | number of `artwork_chunk` messages that follow |

`artwork_chunk`: `{ "type": "artwork_chunk", "seq": 0, "data": "<base64>" }`,
`seq` counting from 0. Standard base64 with padding; the decoded chunks
concatenated in order are the image file. Other messages (a `state`, say) may
appear between chunks. A new `artwork` header abandons an unfinished transfer.

### `theme`

Only sent to devices that asked for it, at the start of a session and whenever
the user changes theme.

| field | type | |
|---|---|---|
| `name` | string, optional | |
| `vars` | object | Style tokens: CSS custom property names and their **resolved** values. A device uses the ones it understands and ignores the rest. |

Values are resolved by the host so that a device needs no CSS engine, and so
that an old one is not handed syntax it cannot parse: no `var()`, no `calc()`,
colours as `rgb()`/`rgba()` in sRGB, lengths in `px`, times in `ms` or `s`,
plain numbers otherwise. Absolute sizes describe the host's own window, so a
device should use them as proportions of each other, not as pixels.

The tokens Better Lyrics sends, under its own variable names:

| token | example | |
|---|---|---|
| `--blyrics-ui-text-color` | `rgba(255, 255, 255, 1)` | title and other interface text |
| `--blyrics-lyric-active-color` | `rgba(255, 255, 255, 1)` | sung text |
| `--blyrics-lyric-inactive-color` | `rgba(255, 255, 255, 0.3)` | text not yet sung |
| `--blyrics-translated-color` | `rgba(255, 255, 255, 0.6)` | translations and romanisations |
| `--blyrics-font-family` | `Satoshi, "Noto Sans", sans-serif` | |
| `--blyrics-font-weight` | `700` | |
| `--blyrics-font-size` | `48px` | |
| `--blyrics-line-height` | `1.333` | |
| `--blyrics-translated-font-size` | `32px` | |
| `--blyrics-translated-font-weight` | `600` | |
| `--blyrics-scale` | `0.95` | size of a line that is not being sung |
| `--blyrics-active-scale` | `1` | size of the line being sung |
| `--blyrics-timing-offset` | `115ms` | lead applied to line-synced lyrics |
| `--blyrics-richsync-timing-offset` | `150ms` | lead applied to word-synced lyrics |
| `--blyrics-scroll-timing-offset` | `500ms` | how far ahead of the lyrics the list scrolls |
| `--blyrics-animate-word-wobble` | `1` | `0` when the theme turns the word wobble off |
| `--blyrics-animate-highlight-glow` | `1` | `0` when the theme turns the glow off |
| `--blyrics-glow-color` | `rgba(255, 255, 255, 0.5)` | colour of the glow around a word as it is sung |
| `--blyrics-highlight-glow-radius-from` | `8px` | the glow's starting blur; it shrinks to nothing. A share of `--blyrics-font-size`, like every size here |

### `pong`

`{ "type": "pong" }` — the answer to `ping` when there is no track to report.

### `bye`

`{ "type": "bye" }` — the host is disconnecting on purpose. The device may go
idle at once instead of waiting for its timeout.

## 4. Device → host

### `hello`

| field | type | |
|---|---|---|
| `protocol` | integer | `1` |
| `device` | string | name shown to the user |
| `firmware` | string, optional | |
| `session` | string | echoed from the host's `hello`; absent in an unsolicited hello |
| `screen` | object, optional | `{ "width": 800, "height": 480 }` |
| `want` | object, optional | see section 5 |

### `ping`

`{ "type": "ping" }` — see section 2.

### `command`

| `action` | extra fields | |
|---|---|---|
| `playPause` | | toggle |
| `play`, `pause` | | |
| `next`, `previous` | | |
| `volume` | `delta` (± percent) or `value` (0–100) | changes the **player's** volume, not the system's |
| `seek` | `position` (ms) or `delta` (± ms) | |

The host answers a command that changed something the way it reports any
change: with a `state` message. There is no separate acknowledgement.

## 5. What a device asks for

`want` in the device's `hello`:

| field | values | default | |
|---|---|---|---|
| `lyrics` | `"words"`, `"lines"`, `"none"` | `"lines"` | `"words"` adds the `words` array to each line |
| `artwork` | `false` or `{ "size": 480, "mime": "image/jpeg" }` | `false` | `size` is the longest edge in pixels |
| `theme` | boolean | `false` | |

A device on a slow UART should ask for little: `"lines"` and no artwork is
about 3–6 KB per song.

Typical sizes, measured against the reference implementation: a `state`
message is about 90 bytes; word-synced lyrics for a four-minute song 25–60 KB;
a 480 px JPEG cover 25–50 KB (35–70 KB as base64).

## 6. Example

```
→ {"type":"hello","protocol":1,"app":"better-lyrics","version":"2.4.0","session":"k3f9x2"}
← {"type":"hello","protocol":1,"device":"Car Thing","firmware":"refrain 0.1.0","session":"k3f9x2","screen":{"width":800,"height":480},"want":{"lyrics":"words","theme":true,"artwork":{"size":480,"mime":"image/jpeg"}}}
→ {"type":"track","id":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","artist":"Rick Astley","album":"Whenever You Need Somebody","duration":213000}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":18250,"rate":1,"volume":70,"muted":false}
→ {"type":"lyrics","id":"dQw4w9WgXcQ","status":"ok","sync":"word","count":58,"source":"Better Lyrics"}
→ {"type":"line","index":0,"start":18800,"end":22100,"text":"We're no strangers to love","words":[[18800,420,"We're "],[19220,310,"no "],[19530,880,"strangers "],[20410,300,"to "],[20710,1390,"love"]]}
→ …
→ {"type":"lyrics_end","id":"dQw4w9WgXcQ"}
→ {"type":"artwork","id":"dQw4w9WgXcQ","mime":"image/jpeg","width":480,"height":480,"size":31337,"chunks":11}
→ {"type":"artwork_chunk","seq":0,"data":"/9j/4AAQSkZJRgABAQ…"}
→ …
← {"type":"ping"}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":20260,"rate":1,"volume":70,"muted":false}
← {"type":"command","action":"volume","delta":-4}
→ {"type":"state","id":"dQw4w9WgXcQ","playing":true,"position":20391,"rate":1,"volume":66,"muted":false}
```
