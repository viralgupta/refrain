package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// harness wires a bridge to an in-memory "computer" and one in-memory UI client.
type harness struct {
	b    *bridge
	sent []string // what the device wrote to the computer
	ui   *uiClient
}

func newHarness() *harness {
	h := &harness{}
	h.b = newBridge(bridgeConfig{DeviceName: "Test Thing", ArtSize: 480, LinkTimeout: time.Hour})
	h.b.setSender(func(m []byte) bool {
		h.sent = append(h.sent, string(m))
		return true
	})
	h.ui = &uiClient{out: make(chan []byte, uiQueue)}
	h.b.addClient(h.ui)
	h.drain() // the initial link:false
	return h
}

// feed delivers lines the way the serial reader does: every line in the SAME
// buffer, overwritten by the next one. Anything the bridge keeps must be a copy.
func (h *harness) feed(lines ...string) {
	buf := make([]byte, 0, 64<<10)
	for _, l := range lines {
		buf = append(buf[:0], l...)
		h.b.onSerialLine(buf)
		for i := range buf {
			buf[i] = '#'
		}
	}
}

func (h *harness) drain() []string {
	var out []string
	for {
		select {
		case m := <-h.ui.out:
			out = append(out, string(m))
		default:
			return out
		}
	}
}

func types(msgs []string) string {
	var t []string
	for _, m := range msgs {
		var e struct {
			Type string `json:"type"`
		}
		if json.Unmarshal([]byte(m), &e) != nil {
			t = append(t, "INVALID("+m+")")
			continue
		}
		t = append(t, e.Type)
	}
	return strings.Join(t, " ")
}

const hello = `{"type":"hello","protocol":1,"app":"t","version":"0","session":"s1"}`

func TestHelloIsAcknowledgedWithTheSameSession(t *testing.T) {
	h := newHarness()
	h.feed(hello)
	if len(h.sent) != 1 {
		t.Fatalf("want one reply, got %v", h.sent)
	}
	var ack struct {
		Type, Session, Device string
		Protocol              int
		Want                  struct {
			Lyrics  string
			Theme   bool
			Artwork struct {
				Size int
				Mime string
			}
		}
	}
	if err := json.Unmarshal([]byte(h.sent[0]), &ack); err != nil {
		t.Fatal(err)
	}
	if ack.Type != "hello" || ack.Session != "s1" || ack.Protocol != 1 || ack.Device != "Test Thing" {
		t.Fatalf("bad ack: %s", h.sent[0])
	}
	if ack.Want.Lyrics != "words" || !ack.Want.Theme || ack.Want.Artwork.Size != 480 || ack.Want.Artwork.Mime != "image/jpeg" {
		t.Fatalf("bad want: %s", h.sent[0])
	}
	if got := types(h.drain()); got != "link hello" {
		t.Fatalf("ui saw %q", got)
	}
}

func TestBurstOfLinesSurvivesBufferReuse(t *testing.T) {
	h := newHarness()
	lines := []string{hello, `{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`,
		`{"type":"lyrics","id":"a","status":"ok","sync":"line","count":50}`}
	for i := 0; i < 50; i++ {
		lines = append(lines, fmt.Sprintf(`{"type":"line","index":%d,"start":%d,"end":%d,"text":"line number %d"}`, i, i*100, i*100+90, i))
	}
	lines = append(lines, `{"type":"lyrics_end","id":"a"}`)
	h.feed(lines...)
	got := h.drain()
	if want := 1 + len(lines); len(got) != want { // + link:true
		t.Fatalf("ui got %d messages, want %d", len(got), want)
	}
	for i := 0; i < 50; i++ {
		var l struct {
			Index int
			Text  string
		}
		if err := json.Unmarshal([]byte(got[4+i]), &l); err != nil {
			t.Fatalf("line %d is not valid JSON any more: %q", i, got[4+i])
		}
		if l.Index != i || l.Text != fmt.Sprintf("line number %d", i) {
			t.Fatalf("line %d arrived as %q", i, got[4+i])
		}
	}
}

func TestStateIsStampedWithArrivalTime(t *testing.T) {
	h := newHarness()
	h.feed(hello, `{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`)
	h.drain()
	before := time.Now().UnixNano() / int64(time.Millisecond)
	h.feed(`{"type":"state","id":"a","playing":true,"position":1234}`)
	got := h.drain()
	var s struct {
		Rx       int64
		Position int
		Playing  bool
	}
	if len(got) != 1 || json.Unmarshal([]byte(got[0]), &s) != nil {
		t.Fatalf("bad state: %v", got)
	}
	if s.Rx < before || s.Rx > before+2000 || s.Position != 1234 || !s.Playing {
		t.Fatalf("bad stamp: %s", got[0])
	}
}

func TestArtworkIsReassembledEvenWithOtherMessagesBetweenChunks(t *testing.T) {
	h := newHarness()
	img := []byte(strings.Repeat("0123456789", 700)) // 7000 bytes -> 3 chunks of 3072
	var chunks []string
	for i := 0; i < len(img); i += 3072 {
		end := i + 3072
		if end > len(img) {
			end = len(img)
		}
		chunks = append(chunks, base64.StdEncoding.EncodeToString(img[i:end]))
	}
	h.feed(hello, `{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`,
		fmt.Sprintf(`{"type":"artwork","id":"a","mime":"image/jpeg","size":%d,"chunks":%d}`, len(img), len(chunks)),
		fmt.Sprintf(`{"type":"artwork_chunk","seq":0,"data":%q}`, chunks[0]),
		`{"type":"state","id":"a","playing":true,"position":5}`,
		fmt.Sprintf(`{"type":"artwork_chunk","seq":1,"data":%q}`, chunks[1]),
		fmt.Sprintf(`{"type":"artwork_chunk","seq":2,"data":%q}`, chunks[2]))
	if got := types(h.drain()); got != "link hello track state artwork_ready" {
		t.Fatalf("ui saw %q", got)
	}
	art := h.b.currentArt()
	if art == nil || string(art.data) != string(img) || art.trackID != "a" || art.mime != "image/jpeg" {
		t.Fatalf("artwork not stored correctly")
	}
}

func TestBrokenArtworkIsDropped(t *testing.T) {
	h := newHarness()
	h.feed(hello, `{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`,
		`{"type":"artwork","id":"a","mime":"image/jpeg","size":6,"chunks":2}`,
		`{"type":"artwork_chunk","seq":1,"data":"QUJD"}`) // out of order
	if h.b.currentArt() != nil {
		t.Fatalf("out-of-order chunk must not produce artwork")
	}
	h.feed(`{"type":"artwork","id":"a","mime":"image/jpeg","size":0,"chunks":0}`)
	got := h.drain()
	if last := got[len(got)-1]; last != `{"type":"artwork_ready","id":"a","url":null}` {
		t.Fatalf("explicit no-artwork was forwarded as %q", last)
	}
}

func TestLateLyricsForThePreviousTrackAreNotReplayed(t *testing.T) {
	h := newHarness()
	h.feed(hello,
		`{"type":"track","id":"new","title":"New","artist":"A","duration":1000}`,
		`{"type":"lyrics","id":"new","status":"ok","sync":"line","count":1}`,
		`{"type":"line","index":0,"start":0,"end":10,"text":"right"}`,
		`{"type":"lyrics_end","id":"new"}`,
		// a provider answering late for the track before this one
		`{"type":"lyrics","id":"old","status":"ok","sync":"line","count":1}`,
		`{"type":"line","index":0,"start":0,"end":10,"text":"wrong"}`,
		`{"type":"lyrics_end","id":"old"}`)
	late := &uiClient{out: make(chan []byte, uiQueue)}
	h.b.addClient(late)
	var replay []string
	for len(late.out) > 0 {
		replay = append(replay, string(<-late.out))
	}
	joined := strings.Join(replay, "\n")
	if got := types(replay); got != "link track lyrics line lyrics_end" {
		t.Fatalf("replay was %q", got)
	}
	if !strings.Contains(joined, `"right"`) || strings.Contains(joined, `"wrong"`) {
		t.Fatalf("replay carries the wrong lyrics:\n%s", joined)
	}
}

func TestReplayOrderForAFreshUI(t *testing.T) {
	h := newHarness()
	h.feed(hello,
		`{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`,
		`{"type":"state","id":"a","playing":true,"position":1}`,
		`{"type":"lyrics","id":"a","status":"none","sync":"none","count":0}`,
		`{"type":"theme","vars":{"--x":"1"}}`,
		`{"type":"artwork","id":"a","mime":"image/png","size":3,"chunks":1}`,
		`{"type":"artwork_chunk","seq":0,"data":"QUJD"}`)
	late := &uiClient{out: make(chan []byte, uiQueue)}
	h.b.addClient(late)
	var replay []string
	for len(late.out) > 0 {
		replay = append(replay, string(<-late.out))
	}
	if got := types(replay); got != "link theme track artwork_ready lyrics state" {
		t.Fatalf("replay order was %q", got)
	}
}

func TestTrackChangeForgetsTheOldTrack(t *testing.T) {
	h := newHarness()
	h.feed(hello,
		`{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`,
		`{"type":"state","id":"a","playing":true,"position":1}`,
		`{"type":"lyrics","id":"a","status":"none","sync":"none","count":0}`,
		`{"type":"artwork","id":"a","mime":"image/png","size":3,"chunks":1}`,
		`{"type":"artwork_chunk","seq":0,"data":"QUJD"}`,
		`{"type":"track","id":"b","title":"U","artist":"B","duration":2000}`)
	late := &uiClient{out: make(chan []byte, uiQueue)}
	h.b.addClient(late)
	var replay []string
	for len(late.out) > 0 {
		replay = append(replay, string(<-late.out))
	}
	if got := types(replay); got != "link track" {
		t.Fatalf("after a track change the replay was %q", got)
	}
}

func TestCommandsOnlyFlowWhileTheComputerIsThere(t *testing.T) {
	h := newHarness()
	if h.b.command("playPause", nil) {
		t.Fatalf("command sent with no computer attached")
	}
	h.feed(hello)
	h.sent = nil
	if !h.b.command("volume", map[string]interface{}{"delta": 4}) {
		t.Fatalf("command refused while linked")
	}
	var c struct {
		Type, Action string
		Delta        int
	}
	if json.Unmarshal([]byte(h.sent[0]), &c) != nil || c.Type != "command" || c.Action != "volume" || c.Delta != 4 {
		t.Fatalf("bad command on the wire: %v", h.sent)
	}
	h.feed(`{"type":"bye"}`)
	if h.b.command("playPause", nil) {
		t.Fatalf("command sent after bye")
	}
	if got := types(h.drain()); !strings.HasSuffix(got, "link") {
		t.Fatalf("ui was not told the link dropped: %q", got)
	}
}

func TestSilenceDropsTheLinkAndTrafficAfterwardsAsksForANewSession(t *testing.T) {
	h := newHarness()
	setTimeout := func(d time.Duration) {
		h.b.mu.Lock()
		h.b.cfg.LinkTimeout = d
		h.b.mu.Unlock()
	}
	setTimeout(30 * time.Millisecond)
	go h.b.watchLink()
	h.feed(hello, `{"type":"track","id":"a","title":"T","artist":"A","duration":1000}`)
	time.Sleep(700 * time.Millisecond) // watchLink polls every 500 ms
	msgs := h.drain()
	if last := msgs[len(msgs)-1]; last != `{"type":"link","connected":false}` {
		t.Fatalf("link did not drop: %v", msgs)
	}
	setTimeout(time.Hour)
	h.sent = nil
	// the computer wakes up and carries on as if nothing happened
	h.feed(`{"type":"state","id":"a","playing":true,"position":5}`)
	if len(h.sent) != 1 || !strings.Contains(h.sent[0], `"type":"hello"`) || strings.Contains(h.sent[0], `"session"`) {
		t.Fatalf("expected an unsolicited hello asking for a fresh session, got %v", h.sent)
	}
}

func TestGarbageIsIgnored(t *testing.T) {
	h := newHarness()
	h.feed("", "AT+GMR", "{not json", `{"no":"type"}`, `{"type":""}`)
	if got := h.drain(); len(got) != 0 {
		t.Fatalf("garbage reached the ui: %v", got)
	}
	if len(h.sent) != 0 {
		t.Fatalf("garbage produced a reply: %v", h.sent)
	}
}

func TestStamp(t *testing.T) {
	at := time.Unix(1, 5e6) // 1005 ms
	for in, want := range map[string]string{
		`{"type":"state"}`: `{"rx":1005,"type":"state"}`,
		`{}`:               `{"rx":1005}`,
		`{ }`:              `{"rx":1005 }`,
	} {
		if got := string(stamp([]byte(in), at)); got != want {
			t.Errorf("stamp(%s) = %s, want %s", in, got, want)
		}
		var v map[string]interface{}
		if err := json.Unmarshal(stamp([]byte(in), at), &v); err != nil {
			t.Errorf("stamp(%s) is not valid JSON: %v", in, err)
		}
	}
}
