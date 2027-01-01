#!/usr/bin/env python3
"""
A stand-in for the Better Lyrics sender, for testing a device without a browser.

It speaks the host side of docs/PROTOCOL.md over a serial port: session
handshake, track, state (also as the answer to every ping), lyrics, artwork,
and it obeys the device's commands by changing its own pretend player.

Lyrics come from LRCLIB (https://lrclib.net) and artwork from the iTunes
Search API, both public and key-less. With --offline nothing is fetched and a
built-in test pattern is used instead.

    python host_sim.py --port COM3 --artist "Rick Astley" --title "Never Gonna Give You Up"
    python host_sim.py --port COM3 --offline --start 20

Needs pyserial (pip install pyserial).
"""
import argparse
import base64
import json
import random
import re
import string
import sys
import threading
import time
import urllib.parse
import urllib.request

import serial  # pyserial
from serial.tools import list_ports

UA = "host-sim/0.1 (protocol test tool)"
CHUNK = 3072


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def http_json(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def http_bytes(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


LRC_RE = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\]\s?(.*)$")


def parse_lrc(text):
    out = []
    for raw in text.splitlines():
        m = LRC_RE.match(raw.strip())
        if not m:
            continue
        ms = int(round((int(m.group(1)) * 60 + float(m.group(2))) * 1000))
        out.append((ms, m.group(3).strip()))
    out.sort(key=lambda x: x[0])
    return out


def synth_words(start, end, text):
    """Spread a line's duration over its words in proportion to their length."""
    parts = text.split(" ")
    weights = [max(1, len(p)) + 1 for p in parts]
    span = max(400, min(end - start, 350 * len(parts) + 600))
    total = float(sum(weights))
    words, t = [], float(start)
    for i, p in enumerate(parts):
        dur = span * weights[i] / total
        words.append([int(round(t)), int(round(dur)), p + (" " if i < len(parts) - 1 else "")])
        t += dur
    return words


def build_lines(lrc, duration, want_words):
    """LRC rows -> protocol `line` messages. Empty LRC rows become instrumental breaks."""
    lines = []
    for i, (start, text) in enumerate(lrc):
        end = lrc[i + 1][0] if i + 1 < len(lrc) else duration
        if end <= start:
            end = start + 3000
        if not text:
            if end - start >= 5000:
                lines.append({"start": start, "end": end, "text": "", "instrumental": True})
            continue
        line = {"start": start, "end": end, "text": text}
        if want_words:
            line["words"] = synth_words(start, end, text)
        lines.append(line)
    if lines and lines[0]["start"] >= 5000 and not lines[0].get("instrumental"):
        lines.insert(0, {"start": 0, "end": lines[0]["start"], "text": "", "instrumental": True})
    for i, line in enumerate(lines):
        line["index"] = i
        line["type"] = "line"
    return lines


OFFLINE_LRC = [
    (4000, "This is a test of the lyric display"),
    (8000, "Each word should light up in turn"),
    (12000, "Lines scroll into place just before they are sung"),
    (17000, ""),
    (24000, "After a break the dots have counted down"),
    (28500, "A long line that has to wrap onto a second row to prove wrapping works"),
    (34000, "Short one"),
    (37000, "Turn the knob to change the volume"),
    (41000, "Press the button under it to pause"),
    (45000, "And that is the whole show"),
]


class Sim:
    def __init__(self, args):
        self.args = args
        self.port = None
        self.wlock = threading.Lock()
        self.session = None
        self.acked = False
        self.want = {}
        self.track = None
        self.lines = []
        self.sync = "line"
        self.art = None
        # pretend player
        self.playing = True
        self.base_pos = args.start * 1000.0
        self.base_t = time.monotonic()
        self.volume = 60
        self.stats = {"rx": 0, "tx": 0, "pings": 0, "commands": 0}

    # ---- pretend player ----------------------------------------------------
    def position(self):
        pos = self.base_pos
        if self.playing:
            pos += (time.monotonic() - self.base_t) * 1000.0
        dur = self.track["duration"] if self.track else 0
        if dur and pos >= dur:
            if self.args.loop:
                self.base_pos, self.base_t = 0.0, time.monotonic()
                return 0
            pos = dur
        return int(pos)

    def set_playing(self, playing):
        self.base_pos = float(self.position())
        self.base_t = time.monotonic()
        self.playing = playing

    def seek(self, ms):
        self.base_pos = float(max(0, ms))
        self.base_t = time.monotonic()

    # ---- wire ---------------------------------------------------------------
    def send(self, obj):
        data = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self.wlock:
            self.port.write(data)
        self.stats["tx"] += 1
        if self.args.verbose and obj.get("type") not in ("artwork_chunk", "line"):
            log("->", data[:200].decode("utf-8", "replace").rstrip())

    def send_hello(self):
        self.session = "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(8))
        self.acked = False
        self.send({"type": "hello", "protocol": 1, "app": "host-sim", "version": "0.1", "session": self.session})

    def send_state(self):
        if not self.track:
            self.send({"type": "pong"})
            return
        self.send({"type": "state", "id": self.track["id"], "playing": self.playing,
                   "position": self.position(), "rate": 1, "volume": self.volume, "muted": False})

    def send_snapshot(self):
        t = self.track
        self.send({"type": "track", "id": t["id"], "title": t["title"], "artist": t["artist"],
                   "album": t.get("album", ""), "duration": t["duration"]})
        self.send_state()
        want_lyrics = self.want.get("lyrics", "lines")
        if want_lyrics != "none":
            if not self.lines:
                self.send({"type": "lyrics", "id": t["id"], "status": "none", "sync": "none", "count": 0})
            else:
                sync = self.sync if want_lyrics == "words" or self.sync != "word" else "line"
                self.send({"type": "lyrics", "id": t["id"], "status": "ok", "sync": sync,
                           "count": len(self.lines), "source": t.get("source", "host-sim")})
                for line in self.lines:
                    out = dict(line)
                    if want_lyrics != "words":
                        out.pop("words", None)
                    self.send(out)
                self.send({"type": "lyrics_end", "id": t["id"]})
        if self.want.get("artwork"):
            if self.art:
                chunks = [self.art[i:i + CHUNK] for i in range(0, len(self.art), CHUNK)]
                self.send({"type": "artwork", "id": t["id"], "mime": "image/jpeg",
                           "size": len(self.art), "chunks": len(chunks)})
                for seq, c in enumerate(chunks):
                    self.send({"type": "artwork_chunk", "seq": seq, "data": base64.b64encode(c).decode("ascii")})
            else:
                self.send({"type": "artwork", "id": t["id"], "mime": "image/jpeg", "size": 0, "chunks": 0})
        log("snapshot sent: %d lyric lines, artwork %s bytes" % (len(self.lines), len(self.art) if self.art else 0))

    def on_message(self, msg):
        typ = msg.get("type")
        self.stats["rx"] += 1
        if typ == "hello":
            if msg.get("session") == self.session and self.session:
                if not self.acked:
                    self.acked = True
                    self.want = msg.get("want") or {}
                    log("device: %s (%s) wants %s" % (msg.get("device"), msg.get("firmware"), json.dumps(self.want)))
                    self.send_snapshot()
            elif not msg.get("session"):
                log("device announced itself; starting a new session")
                self.send_hello()
        elif typ == "ping":
            self.stats["pings"] += 1
            if self.acked:
                self.send_state()
        elif typ == "command":
            if not self.acked:
                return
            self.stats["commands"] += 1
            action = msg.get("action")
            log("command:", json.dumps(msg))
            if action == "playPause":
                self.set_playing(not self.playing)
            elif action == "play":
                self.set_playing(True)
            elif action == "pause":
                self.set_playing(False)
            elif action == "volume":
                if "value" in msg:
                    self.volume = int(msg["value"])
                else:
                    self.volume += int(msg.get("delta", 0))
                self.volume = max(0, min(100, self.volume))
            elif action == "seek":
                if "position" in msg:
                    self.seek(int(msg["position"]))
                else:
                    self.seek(self.position() + int(msg.get("delta", 0)))
            self.send_state()

    def reader(self):
        buf = b""
        while True:
            try:
                data = self.port.read(4096)
            except (serial.SerialException, OSError, TypeError, AttributeError):
                return  # port closed under us: we are shutting down, or the device was unplugged
            if not data:
                continue
            buf += data
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                raw = raw.strip()
                if not raw.startswith(b"{"):
                    continue
                try:
                    msg = json.loads(raw.decode("utf-8"))
                except ValueError:
                    continue
                if self.args.verbose:
                    log("<-", raw[:200].decode("utf-8", "replace"))
                self.on_message(msg)

    # ---- content ------------------------------------------------------------
    def load_content(self):
        a = self.args
        if a.fixture:
            with open(a.fixture, encoding="utf-8") as fh:
                doc = json.load(fh)
            self.track = doc["track"]
            self.sync = doc.get("sync", "word")
            self.lines = [dict(ln, type="line", index=i) for i, ln in enumerate(doc["lines"])]
            log("  fixture %s: %d lines, sync=%s" % (a.fixture, len(self.lines), self.sync))
            return
        if a.offline:
            dur = 50000
            self.track = {"id": "offline-test", "title": a.title or "Test Pattern", "artist": a.artist or "Refrain",
                          "album": "Bench Tests", "duration": dur}
            self.lines = build_lines(OFFLINE_LRC, dur, True)
            self.sync = "word"
            return
        q = urllib.parse.urlencode({"artist_name": a.artist, "track_name": a.title})
        log("looking up lyrics on LRCLIB...")
        rec = None
        try:
            rec = http_json("https://lrclib.net/api/get?" + q)
        except Exception as e:  # noqa: BLE001 - a test tool, report and carry on
            log("  exact lookup failed (%s), trying search" % e)
            try:
                hits = http_json("https://lrclib.net/api/search?" + q)
                rec = next((h for h in hits if h.get("syncedLyrics")), hits[0] if hits else None)
            except Exception as e2:  # noqa: BLE001
                log("  search failed: %s" % e2)
        dur = int(round(float(rec.get("duration", 0)) * 1000)) if rec else 0
        if not dur:
            dur = 240000
        title = (rec or {}).get("trackName") or a.title
        artist = (rec or {}).get("artistName") or a.artist
        album = (rec or {}).get("albumName") or ""
        self.track = {"id": a.id or re.sub(r"[^a-z0-9]+", "-", (artist + "-" + title).lower()).strip("-"),
                      "title": title, "artist": artist, "album": album, "duration": dur, "source": "LRCLIB"}
        if rec and rec.get("syncedLyrics") and not a.plain:
            self.lines = build_lines(parse_lrc(rec["syncedLyrics"]), dur, a.words)
            self.sync = "word" if a.words else "line"
        elif rec and rec.get("plainLyrics"):
            self.lines = [{"type": "line", "index": i, "text": t}
                          for i, t in enumerate(x for x in rec["plainLyrics"].splitlines() if x.strip())]
            self.sync = "none"
        log("  %s - %s, %d lines, sync=%s" % (artist, title, len(self.lines), self.sync))
        if a.no_art:
            return
        try:
            term = urllib.parse.urlencode({"term": artist + " " + title, "entity": "song", "limit": 1})
            res = http_json("https://itunes.apple.com/search?" + term)
            if res.get("results"):
                url = res["results"][0]["artworkUrl100"].replace("100x100bb", "480x480bb")
                self.art = http_bytes(url)
                log("  artwork: %d bytes" % len(self.art))
        except Exception as e:  # noqa: BLE001
            log("  artwork lookup failed: %s" % e)

    # ---- main ---------------------------------------------------------------
    def run(self):
        self.load_content()
        self.port = serial.Serial(self.args.port, self.args.baud, timeout=0.2, write_timeout=5)
        log("opened", self.args.port)
        threading.Thread(target=self.reader, daemon=True).start()
        deadline = time.monotonic() + self.args.seconds if self.args.seconds else None
        last_hello = 0.0
        try:
            while deadline is None or time.monotonic() < deadline:
                if not self.acked and time.monotonic() - last_hello > 2.0:
                    self.send_hello()
                    last_hello = time.monotonic()
                time.sleep(0.1)
        except KeyboardInterrupt:
            pass
        finally:
            try:
                if not self.args.no_bye:
                    self.send({"type": "bye"})
                self.port.flush()
            except Exception:  # noqa: BLE001
                pass
            self.port.close()
            log("done. stats:", json.dumps(self.stats))


def find_port():
    for p in list_ports.comports():
        if p.vid == 0x1D6B and p.pid == 0x0104:
            return p.device
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", help="serial port (default: the first Refrain device found)")
    ap.add_argument("--baud", type=int, default=115200)
    ap.add_argument("--artist", default="Rick Astley")
    ap.add_argument("--title", default="Never Gonna Give You Up")
    ap.add_argument("--id", help="track id to announce (default: derived from artist and title)")
    ap.add_argument("--start", type=float, default=0, help="start playback at this many seconds")
    ap.add_argument("--seconds", type=float, default=0, help="stop after this long (default: run until Ctrl+C)")
    ap.add_argument("--words", action="store_true", help="synthesise word timings from line timings")
    ap.add_argument("--plain", action="store_true", help="send unsynced lyrics")
    ap.add_argument("--no-art", action="store_true")
    ap.add_argument("--no-bye", action="store_true", help="vanish without saying bye (tests the device timeout)")
    ap.add_argument("--offline", action="store_true", help="use the built-in test pattern, fetch nothing")
    ap.add_argument("--fixture", help="play a JSON file of protocol lines instead of looking a song up (see fixtures/)")
    ap.add_argument("--loop", action="store_true", help="restart the track when it ends")
    ap.add_argument("--verbose", "-v", action="store_true")
    args = ap.parse_args()
    if not args.port:
        args.port = find_port()
        if not args.port:
            sys.exit("no Refrain device found; pass --port")
    Sim(args).run()


if __name__ == "__main__":
    main()
