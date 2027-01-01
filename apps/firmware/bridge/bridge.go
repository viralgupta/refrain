package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"strconv"
	"sync"
	"time"
)

const (
	protocolVersion     = 1
	defaultLinkTimeout  = 7 * time.Second
	defaultPingInterval = 2 * time.Second
	maxArtBytes         = 4 << 20 // refuse absurd artwork sizes
	maxLyricLines       = 4000
)

var pingMessage = []byte(`{"type":"ping"}`)

type bridgeConfig struct {
	DeviceName  string
	ArtSize     int
	LinkTimeout time.Duration
	// Pace decides how often to ping and when the screen may go dark (idle.go).
	// Its LinkTimeout is taken from the one above.
	Pace pacing
	// Screen switches the backlight; nil leaves the screen alone.
	Screen screenPower
	// OnFirstUI runs once, when the screen's page first connects: the moment
	// the whole chain (system, daemon, browser, page) is known to have come up.
	OnFirstUI func()
}

// envelope is the small part of every message the daemon needs to look at.
type envelope struct {
	Type string `json:"type"`
	// hello
	Session string `json:"session"`
	// track / lyrics / artwork
	ID string `json:"id"`
	// state
	Playing *bool `json:"playing"`
	// artwork header
	Mime   string `json:"mime"`
	Size   int    `json:"size"`
	Chunks int    `json:"chunks"`
	// artwork chunk
	Seq  int    `json:"seq"`
	Data string `json:"data"`
}

type artwork struct {
	trackID string
	mime    string
	data    []byte
	serial  int // changes whenever new art is stored; used as a cache-busting URL part
}

type artAssembly struct {
	trackID string
	mime    string
	size    int
	chunks  int
	next    int
	buf     []byte
}

// bridge holds the last known snapshot and fans messages out to UI clients.
type bridge struct {
	cfg bridgeConfig

	mu       sync.Mutex
	uiOnce   sync.Once
	clients  map[*uiClient]struct{}
	send     func([]byte) bool // to the computer
	session  string            // session id from the computer's last hello
	linkUp   bool
	lastRx   time.Time
	track    []byte
	trackID  string
	state    []byte
	theme    []byte
	lyrics   [][]byte // header, lines..., end - replayed in order
	lyricsOn bool     // between a lyrics header for the current track and its end
	art      *artwork
	pending  *artAssembly
	artCount int

	playing    bool      // the last state said music is playing
	lastActive time.Time // music last played, or the device was last touched
	lastPing   time.Time
	screenOff  bool
}

func newBridge(cfg bridgeConfig) *bridge {
	if cfg.LinkTimeout <= 0 {
		cfg.LinkTimeout = defaultLinkTimeout
	}
	return &bridge{cfg: cfg, clients: make(map[*uiClient]struct{}), lastActive: time.Now()}
}

// markActive notes that somebody is using the device, which keeps (or turns)
// the screen on.
func (b *bridge) markActive() {
	b.mu.Lock()
	b.lastActive = time.Now()
	b.mu.Unlock()
	b.updateScreen()
}

// screenIsOff says whether the idle policy has the screen switched off.
func (b *bridge) screenIsOff() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.screenOff
}

// updateScreen applies the screen policy. Safe to call from anywhere.
func (b *bridge) updateScreen() {
	b.mu.Lock()
	on := b.cfg.Pace.screenOn(b.linkUp, b.playing, time.Since(b.lastActive))
	changed := on == b.screenOff
	if changed {
		b.screenOff = !on
	}
	screen := b.cfg.Screen
	b.mu.Unlock()
	if !changed || screen == nil {
		return
	}
	if err := screen.set(on); err != nil {
		log.Printf("screen: %v", err)
	} else if on {
		log.Printf("screen: on")
	} else {
		log.Printf("screen: off (nothing playing)")
	}
}

func (b *bridge) setSender(f func([]byte) bool) {
	b.mu.Lock()
	b.send = f
	b.mu.Unlock()
}

// helloMessage is what the device announces about itself.
func (b *bridge) helloMessage(session string) []byte {
	msg := map[string]interface{}{
		"type":     "hello",
		"protocol": protocolVersion,
		"device":   b.cfg.DeviceName,
		"firmware": "refrain " + version,
		"screen":   map[string]int{"width": 800, "height": 480},
		"want": map[string]interface{}{
			"lyrics":  "words",
			"theme":   true,
			"artwork": map[string]interface{}{"size": b.cfg.ArtSize, "mime": "image/jpeg"},
		},
	}
	if session != "" {
		msg["session"] = session
	}
	out, _ := json.Marshal(msg)
	return out
}

// onSerialOpen runs each time the serial device is (re)opened.
func (b *bridge) onSerialOpen() {
	b.mu.Lock()
	send := b.send
	b.mu.Unlock()
	if send != nil {
		// Unsolicited hello: asks the computer to start a session with us.
		send(b.helloMessage(""))
	}
}

// onSerialLine handles one line received from the computer.
func (b *bridge) onSerialLine(line []byte) {
	if len(line) == 0 || line[0] != '{' {
		return // not a protocol message
	}
	var env envelope
	if err := json.Unmarshal(line, &env); err != nil || env.Type == "" {
		return
	}
	// The caller's slice points into its read buffer and is overwritten by the
	// next read. Everything below keeps or queues the message, so take one
	// private copy here and share that.
	line = clone(line)
	now := time.Now()

	b.mu.Lock()
	b.lastRx = now
	wasUp := b.linkUp
	b.linkUp = true
	if !wasUp {
		b.lastActive = now
	}
	send := b.send
	var forward []byte
	var extra [][]byte

	switch env.Type {
	case "hello":
		// A new session: drop everything we knew, acknowledge, wait for the snapshot.
		b.session = env.Session
		b.resetSnapshotLocked()
		b.lastActive = now
		forward = line
		if send != nil {
			ack := b.helloMessage(env.Session)
			b.mu.Unlock()
			send(ack)
			b.mu.Lock()
		}
	case "track":
		if env.ID != b.trackID {
			b.trackID = env.ID
			b.lyrics = nil
			b.lyricsOn = false
			b.art = nil
			b.pending = nil
			b.state = nil
			b.lastActive = now
		}
		b.track = line
		forward = line
	case "state":
		// Stamp arrival time so the UI can extrapolate playback position
		// without depending on how long the message sat in a queue.
		stamped := stamp(line, now)
		b.state = stamped
		forward = stamped
		// The screen's countdown starts when the music stops, and is not
		// restarted by the states that merely answer a ping while paused.
		playing := env.Playing != nil && *env.Playing
		if playing || b.playing {
			b.lastActive = now
		}
		b.playing = playing
	case "lyrics":
		// Only lyrics for the track on screen are kept for replay; a late
		// answer for the previous track must not replace them.
		b.lyricsOn = env.ID == b.trackID
		if b.lyricsOn {
			b.lyrics = [][]byte{line}
		}
		forward = line
	case "line":
		if b.lyricsOn && len(b.lyrics) < maxLyricLines {
			b.lyrics = append(b.lyrics, line)
		}
		forward = line
	case "lyrics_end":
		if b.lyricsOn {
			b.lyrics = append(b.lyrics, line)
			b.lyricsOn = false
		}
		forward = line
	case "pong":
		// proof of life only; lastRx is already updated
	case "bye":
		// The computer is leaving on purpose: go idle now, not after the timeout.
		b.linkUp = false
		b.resetSnapshotLocked()
		b.lastActive = now
		clients := b.clientListLocked()
		b.mu.Unlock()
		if wasUp {
			broadcast(clients, linkMessage(false))
		}
		return
	case "theme":
		b.theme = line
		forward = line
	case "artwork":
		b.pending = nil
		if env.Size > 0 && env.Size <= maxArtBytes && env.Chunks > 0 {
			b.pending = &artAssembly{
				trackID: env.ID, mime: env.Mime, size: env.Size, chunks: env.Chunks,
				buf: make([]byte, 0, env.Size),
			}
		} else if env.Size == 0 {
			// explicit "no artwork for this track"
			b.art = nil
			forward = []byte(`{"type":"artwork_ready","id":` + strconv.Quote(env.ID) + `,"url":null}`)
		}
	case "artwork_chunk":
		if p := b.pending; p != nil && env.Seq == p.next {
			raw, err := base64.StdEncoding.DecodeString(env.Data)
			if err != nil || len(p.buf)+len(raw) > p.size {
				b.pending = nil
				break
			}
			p.buf = append(p.buf, raw...)
			p.next++
			if p.next == p.chunks {
				b.pending = nil
				if len(p.buf) == p.size {
					b.artCount++
					b.art = &artwork{trackID: p.trackID, mime: p.mime, data: p.buf, serial: b.artCount}
					forward = b.artReadyLocked()
				}
			}
		} else if p != nil {
			b.pending = nil // out of order: give up on this image
		}
	default:
		forward = line // unknown types go to the UI untouched
	}

	resync := false
	if !wasUp {
		extra = append(extra, linkMessage(true))
		// The computer went quiet for long enough that we forgot what it had
		// sent (it slept, say), and is now carrying on mid-session. It will not
		// repeat the track or lyrics by itself, so ask for a fresh session.
		resync = env.Type != "hello"
	}
	clients := b.clientListLocked()
	b.mu.Unlock()

	for _, m := range extra {
		broadcast(clients, m)
	}
	if forward != nil {
		broadcast(clients, forward)
	}
	if resync && send != nil {
		send(b.helloMessage(""))
	}
	b.updateScreen()
}

func (b *bridge) resetSnapshotLocked() {
	b.track, b.trackID, b.state, b.theme = nil, "", nil, nil
	b.lyrics, b.lyricsOn, b.art, b.pending = nil, false, nil, nil
	b.playing = false
}

func (b *bridge) artReadyLocked() []byte {
	if b.art == nil {
		return nil
	}
	return []byte(fmt.Sprintf(`{"type":"artwork_ready","id":%s,"url":"/art/%d"}`,
		strconv.Quote(b.art.trackID), b.art.serial))
}

func (b *bridge) currentArt() *artwork {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.art
}

// watchLink notices when the computer stops talking (unplugged, tab closed).
func (b *bridge) watchLink() {
	t := time.NewTicker(500 * time.Millisecond)
	defer t.Stop()
	for range t.C {
		b.mu.Lock()
		pace := b.cfg.Pace
		pace.LinkTimeout = b.cfg.LinkTimeout
		if timeout := pace.linkTimeout(b.playing); b.linkUp && time.Since(b.lastRx) > timeout {
			b.linkUp = false
			b.resetSnapshotLocked()
			b.lastActive = time.Now()
			clients := b.clientListLocked()
			b.mu.Unlock()
			log.Printf("link: no data for %s, marking computer as disconnected", timeout)
			broadcast(clients, linkMessage(false))
			continue
		}
		b.mu.Unlock()
		b.updateScreen()
	}
}

// pingLoop asks the computer for a fresh state at a steady pace while a
// session is live. The computer answers each ping at once, so the display
// stays in sync even when the sending browser tab is in the background, where
// its own timers are slowed to a crawl. While nobody is listening the device
// stays silent rather than filling the serial buffer with stale pings.
//
// While nothing plays there is no clock to keep in step, and the computer
// reports a change of its own accord, so the pings drop to a slow check that
// it is still there: each one wakes the browser, which costs a laptop battery.
func (b *bridge) pingLoop() {
	pace := b.cfg.Pace
	if pace.Ping <= 0 {
		return
	}
	t := time.NewTicker(pace.Ping)
	defer t.Stop()
	for range t.C {
		b.mu.Lock()
		up, send := b.linkUp, b.send
		// The ticker is never exactly on time, so a ping counts as due a
		// little early. Before the first ping the time since the last one is
		// the largest there is, and adding to that would wrap around.
		since := time.Since(b.lastPing)
		if !b.lastPing.IsZero() {
			since += pace.Ping / 10
		}
		due := pace.pingDue(b.playing, since)
		if up && send != nil && due {
			b.lastPing = time.Now()
		}
		b.mu.Unlock()
		if up && send != nil && due {
			send(pingMessage)
		}
	}
}

// onSerialClosed is called when the serial device goes away (cable pulled).
func (b *bridge) onSerialClosed() {
	b.mu.Lock()
	wasUp := b.linkUp
	b.linkUp = false
	b.resetSnapshotLocked()
	if wasUp {
		b.lastActive = time.Now()
	}
	clients := b.clientListLocked()
	b.mu.Unlock()
	if wasUp {
		broadcast(clients, linkMessage(false))
	}
}

// command sends a control request to the computer, but only while a session
// is live: a command queued while nobody is listening would otherwise be
// delivered minutes later, when the port is next opened.
func (b *bridge) command(action string, fields map[string]interface{}) bool {
	b.mu.Lock()
	up, send := b.linkUp, b.send
	b.mu.Unlock()
	if !up || send == nil {
		return false
	}
	msg := map[string]interface{}{"type": "command", "action": action}
	for k, v := range fields {
		msg[k] = v
	}
	out, _ := json.Marshal(msg)
	return send(out)
}

// notifyUI tells the on-screen UI about something that happened on the device.
func (b *bridge) notifyUI(msg []byte) {
	b.mu.Lock()
	clients := b.clientListLocked()
	b.mu.Unlock()
	broadcast(clients, msg)
	// Everything reported this way is somebody using the knob or a button.
	b.markActive()
}

// --- UI clients -------------------------------------------------------------

func (b *bridge) addClient(c *uiClient) {
	b.mu.Lock()
	b.clients[c] = struct{}{}
	// Replay the snapshot so a freshly loaded UI is correct immediately.
	replay := [][]byte{linkMessage(b.linkUp)}
	if b.theme != nil {
		replay = append(replay, b.theme)
	}
	if b.track != nil {
		replay = append(replay, b.track)
	}
	if ready := b.artReadyLocked(); ready != nil {
		replay = append(replay, ready)
	}
	replay = append(replay, b.lyrics...)
	if b.state != nil {
		replay = append(replay, b.state)
	}
	// Queued while still holding the lock, so nothing broadcast from the
	// serial side can slip in ahead of the snapshot. enqueue never blocks.
	for _, m := range replay {
		c.enqueue(m)
	}
	b.mu.Unlock()
	if b.cfg.OnFirstUI != nil {
		b.uiOnce.Do(func() { go b.cfg.OnFirstUI() })
	}
}

func (b *bridge) removeClient(c *uiClient) {
	b.mu.Lock()
	delete(b.clients, c)
	b.mu.Unlock()
}

func (b *bridge) clientListLocked() []*uiClient {
	out := make([]*uiClient, 0, len(b.clients))
	for c := range b.clients {
		out = append(out, c)
	}
	return out
}

// onUIMessage handles a message sent by the on-screen UI.
func (b *bridge) onUIMessage(msg []byte) {
	var env envelope
	if json.Unmarshal(msg, &env) != nil {
		return
	}
	switch env.Type {
	case "command", "request":
		// forwarded to the computer as-is (subject to the same link gating)
		b.mu.Lock()
		up, send := b.linkUp, b.send
		b.mu.Unlock()
		if up && send != nil {
			send(msg)
		}
	}
}

// --- helpers ----------------------------------------------------------------

func broadcast(clients []*uiClient, msg []byte) {
	for _, c := range clients {
		c.enqueue(msg)
	}
}

func linkMessage(up bool) []byte {
	if up {
		return []byte(`{"type":"link","connected":true}`)
	}
	return []byte(`{"type":"link","connected":false}`)
}

func clone(b []byte) []byte {
	out := make([]byte, len(b))
	copy(out, b)
	return out
}

// stamp inserts "rx":<unix ms> as the first member of a JSON object line.
func stamp(line []byte, t time.Time) []byte {
	prefix := `{"rx":` + strconv.FormatInt(t.UnixNano()/int64(time.Millisecond), 10)
	out := make([]byte, 0, len(line)+len(prefix)+1)
	out = append(out, prefix...)
	rest := line[1:]
	// `{}` would become `{"rx":1}`; anything else needs a comma.
	trimmed := rest
	for len(trimmed) > 0 && (trimmed[0] == ' ' || trimmed[0] == '\t') {
		trimmed = trimmed[1:]
	}
	if len(trimmed) > 0 && trimmed[0] != '}' {
		out = append(out, ',')
	}
	out = append(out, rest...)
	return out
}
