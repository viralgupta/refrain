package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeScreen struct{ calls []bool }

func (f *fakeScreen) set(on bool) error { f.calls = append(f.calls, on); return nil }

func testPace() pacing {
	return pacing{Ping: 2 * time.Second, IdlePing: 30 * time.Second, LinkTimeout: 7 * time.Second,
		ScreenOffPaused: 5 * time.Minute, ScreenOffNoHost: 2 * time.Minute}
}

func TestPingsSlowDownWhileNothingPlays(t *testing.T) {
	p := testPace()
	if !p.pingDue(true, 2*time.Second) {
		t.Fatal("playing: a ping is due every 2 s")
	}
	if p.pingDue(false, 2*time.Second) || p.pingDue(false, 29*time.Second) {
		t.Fatal("paused: no ping before 30 s")
	}
	if !p.pingDue(false, 30*time.Second) {
		t.Fatal("paused: a ping is due after 30 s")
	}
	if (pacing{}).pingDue(true, time.Hour) {
		t.Fatal("pings switched off must stay off")
	}
}

func TestSilenceIsToleratedLongerWhilePaused(t *testing.T) {
	p := testPace()
	if got := p.linkTimeout(true); got != 7*time.Second {
		t.Fatalf("playing: %s", got)
	}
	if got := p.linkTimeout(false); got != 37*time.Second {
		t.Fatalf("paused: %s", got)
	}
}

func TestScreenPolicy(t *testing.T) {
	p := testPace()
	cases := []struct {
		linkUp, playing bool
		idle            time.Duration
		want            bool
	}{
		{true, true, time.Hour, true},          // music: always on
		{true, false, 4 * time.Minute, true},   // paused, not long enough
		{true, false, 5 * time.Minute, false},  // paused for five minutes
		{false, false, time.Minute, true},      // no computer, not long enough
		{false, false, 2 * time.Minute, false}, // no computer for two minutes
	}
	for _, c := range cases {
		if got := p.screenOn(c.linkUp, c.playing, c.idle); got != c.want {
			t.Errorf("linkUp=%v playing=%v idle=%s: got %v", c.linkUp, c.playing, c.idle, got)
		}
	}
	if !(pacing{}).screenOn(false, false, 24*time.Hour) {
		t.Error("with no limits set the screen never goes off")
	}
}

func TestScreenGoesOffWhenPausedAndBackOnForMusicOrATouch(t *testing.T) {
	screen := &fakeScreen{}
	b := newBridge(bridgeConfig{LinkTimeout: time.Hour, Pace: testPace(), Screen: screen})
	b.setSender(func([]byte) bool { return true })
	age := func(d time.Duration) {
		b.mu.Lock()
		b.lastActive = time.Now().Add(-d)
		b.mu.Unlock()
	}
	b.onSerialLine([]byte(`{"type":"hello","session":"s1"}`))
	b.onSerialLine([]byte(`{"type":"track","id":"a","title":"T"}`))
	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":true,"position":0}`))
	age(time.Hour)
	b.updateScreen()
	if len(screen.calls) != 0 {
		t.Fatalf("playing: the screen must be left alone, got %v", screen.calls)
	}

	// pausing starts the countdown; the states that answer pings do not restart it
	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":false,"position":5000}`))
	age(6 * time.Minute)
	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":false,"position":5000}`))
	if len(screen.calls) != 1 || screen.calls[0] {
		t.Fatalf("paused for six minutes: want one switch-off, got %v", screen.calls)
	}

	// a touch of the knob lights it again
	b.notifyUI([]byte(`{"type":"input","control":"knob"}`))
	if len(screen.calls) != 2 || !screen.calls[1] {
		t.Fatalf("after a touch: want on, got %v", screen.calls)
	}
	age(6 * time.Minute)
	b.updateScreen()

	// and so does the music
	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":true,"position":5000}`))
	want := []bool{false, true, false, true}
	if len(screen.calls) != len(want) {
		t.Fatalf("got %v, want %v", screen.calls, want)
	}
	for i := range want {
		if screen.calls[i] != want[i] {
			t.Fatalf("got %v, want %v", screen.calls, want)
		}
	}
}

func TestScreenGoesOffSoonerWithoutAComputer(t *testing.T) {
	screen := &fakeScreen{}
	b := newBridge(bridgeConfig{LinkTimeout: time.Hour, Pace: testPace(), Screen: screen})
	b.mu.Lock()
	b.lastActive = time.Now().Add(-3 * time.Minute)
	b.mu.Unlock()
	b.updateScreen()
	if len(screen.calls) != 1 || screen.calls[0] {
		t.Fatalf("no computer for three minutes: want off, got %v", screen.calls)
	}
	b.onSerialLine([]byte(`{"type":"hello","session":"s1"}`))
	if len(screen.calls) != 2 || !screen.calls[1] {
		t.Fatalf("a computer appearing: want on, got %v", screen.calls)
	}
}

// The loop itself, with short times: it must ping from the very first tick
// (0.2.4 was first built with a loop that never sent one), keep pinging while
// music plays, and nearly stop while it does not.
func TestPingLoopPingsAtOnceThenFollowsThePlayingState(t *testing.T) {
	var mu sync.Mutex
	pings := 0
	b := newBridge(bridgeConfig{LinkTimeout: time.Hour, Pace: pacing{Ping: 20 * time.Millisecond, IdlePing: 400 * time.Millisecond}})
	b.setSender(func(m []byte) bool {
		if strings.Contains(string(m), `"ping"`) {
			mu.Lock()
			pings++
			mu.Unlock()
		}
		return true
	})
	count := func() int { mu.Lock(); defer mu.Unlock(); return pings }
	go b.pingLoop()

	b.onSerialLine([]byte(`{"type":"hello","session":"s1"}`))
	b.onSerialLine([]byte(`{"type":"track","id":"a","title":"T"}`))
	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":true,"position":0}`))
	time.Sleep(210 * time.Millisecond)
	playing := count()
	if playing < 6 {
		t.Fatalf("playing for 210 ms at a 20 ms pace: want about ten pings, got %d", playing)
	}

	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":false,"position":0}`))
	time.Sleep(210 * time.Millisecond)
	if paused := count() - playing; paused > 2 {
		t.Fatalf("paused for 210 ms at a 400 ms pace: want at most a ping or two, got %d", paused)
	}

	b.onSerialLine([]byte(`{"type":"state","id":"a","playing":true,"position":0}`))
	before := count()
	time.Sleep(120 * time.Millisecond)
	if again := count() - before; again < 3 {
		t.Fatalf("playing again: pings must resume, got %d", again)
	}
}

func TestBrightnessIsAPercentageOfWhatTheDriverAllows(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "max_brightness"), []byte("255\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	written := func() string {
		raw, _ := os.ReadFile(filepath.Join(dir, "brightness"))
		return string(raw)
	}
	// a screen whose number rises with its brightness
	light := openBacklight(dir, false)
	if light == nil {
		t.Fatal("the backlight was not found")
	}
	for percent, want := range map[int]string{60: "153", 100: "255", 250: "255", 1: "3"} {
		if err := light.setPercent(percent); err != nil {
			t.Fatal(err)
		}
		if written() != want {
			t.Errorf("%d%%: wrote %q, want %q", percent, written(), want)
		}
	}
	if (&backlight{max: 20}).level(1) != 1 {
		t.Error("a small percentage of a short scale must not come out as 0: that is a black screen")
	}
	if openBacklight(t.TempDir(), false) != nil {
		t.Error("a folder without max_brightness is not a backlight")
	}
}

// The Car Thing's own screen: 255 is dimmest, 1 is brightest, 0 is off.
// Refrain 0.2.4 wrote the percentage straight through, so its "100%" was the
// dimmest the screen goes.
func TestOnTheCarThingBrighterIsALowerNumber(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "max_brightness"), []byte("255\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	light := openBacklight(dir, true)
	for percent, want := range map[int]int{100: 1, 90: 26, 60: 102, 50: 128, 10: 230} {
		if got := light.level(percent); got != want {
			t.Errorf("%d%%: level %d, want %d", percent, got, want)
		}
	}
	for percent := brightnessMin; percent < brightnessMax; percent += brightnessStep {
		if light.level(percent+brightnessStep) >= light.level(percent) {
			t.Errorf("%d%% must be a lower number than %d%%", percent+brightnessStep, percent)
		}
	}
	for percent := 0; percent <= 100; percent++ {
		if light.level(percent) < 1 {
			t.Fatalf("%d%% came out as 0, which switches the backlight off", percent)
		}
	}
}

func TestBrightnessIsPutBackWhenTheScreenComesOn(t *testing.T) {
	inner := &fakeScreen{}
	restored := 0
	screen := steadyScreen{screenPower: inner, restore: func() { restored++ }}
	_ = screen.set(false)
	if restored != 0 {
		t.Fatal("switching off must not touch the brightness")
	}
	_ = screen.set(true)
	if restored != 1 || len(inner.calls) != 2 {
		t.Fatalf("switching on: restored %d times, screen calls %v", restored, inner.calls)
	}
}

// a stand-in for the kernel's backlight folder
func testLight(t *testing.T) (*backlight, func() string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "max_brightness"), []byte("255\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	light := openBacklight(dir, true) // as on the device: a lower number is brighter
	return light, func() string {
		raw, _ := os.ReadFile(filepath.Join(dir, "brightness"))
		return string(raw)
	}
}

func TestBrightnessStepsStayWithinLimitsAndAreRemembered(t *testing.T) {
	light, written := testLight(t)
	file := filepath.Join(t.TempDir(), "state", "brightness")

	c := newBrightness(light, 60, file)
	if c.current() != 60 {
		t.Fatalf("nothing saved: want the default 60, got %d", c.current())
	}
	c.apply()
	if written() != "102" {
		t.Fatalf("60%% bright is 102 on this screen, wrote %q", written())
	}
	if got := c.adjust(-brightnessStep); got != 50 || written() != "128" {
		t.Fatalf("one step down: %d%%, wrote %q", got, written())
	}
	for i := 0; i < 10; i++ {
		c.adjust(-brightnessStep)
	}
	if c.current() != brightnessMin {
		t.Fatalf("stepping down must stop at %d%%, got %d", brightnessMin, c.current())
	}
	for i := 0; i < 20; i++ {
		c.adjust(brightnessStep)
	}
	if c.current() != 100 || written() != "1" {
		t.Fatalf("stepping up must stop at 100%%, the brightest, got %d (%q)", c.current(), written())
	}
	c.adjust(-3 * brightnessStep)

	// a restart finds the level that was chosen
	again := newBrightness(light, 60, file)
	if again.current() != 70 {
		t.Fatalf("after a restart: want 70, got %d", again.current())
	}
	// rubbish in the file means the default
	if err := os.WriteFile(file, []byte("bright"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := newBrightness(light, 60, file).current(); got != 60 {
		t.Fatalf("an unreadable saved level: want the default, got %d", got)
	}
}

func TestLeftTopButtonsChangeTheBrightness(t *testing.T) {
	light, written := testLight(t)
	h := newHarness()
	in := &inputReader{bridge: h.b, brightness: newBrightness(light, 60, "")}

	in.button(key1, 1) // leftmost: dimmer
	in.button(key1, 0)
	if in.brightness.current() != 50 || written() != "128" {
		t.Fatalf("leftmost button: want 50%%, got %d (%q)", in.brightness.current(), written())
	}
	msgs := strings.Join(h.drain(), "\n")
	if !strings.Contains(msgs, `"control":"brightness","percent":50`) {
		t.Fatalf("the page was not told the new level: %s", msgs)
	}
	in.button(key2, 1) // second from the left: brighter
	in.button(key2, 2) // held down: the repeats do nothing
	in.button(key2, 2)
	in.button(key2, 1)
	if in.brightness.current() != 70 {
		t.Fatalf("second button twice: want 70%%, got %d", in.brightness.current())
	}
	in.button(key3, 1) // the others still do nothing
	in.button(key4, 1)
	in.button(keyM, 1)
	if in.brightness.current() != 70 {
		t.Fatalf("other buttons changed the brightness: %d", in.brightness.current())
	}
}

func TestAPressOnADarkScreenOnlyLightsIt(t *testing.T) {
	light, _ := testLight(t)
	screen := &fakeScreen{}
	b := newBridge(bridgeConfig{LinkTimeout: time.Hour, Pace: testPace(), Screen: screen})
	in := &inputReader{bridge: b, brightness: newBrightness(light, 60, "")}
	b.mu.Lock()
	b.lastActive = time.Now().Add(-time.Hour)
	b.mu.Unlock()
	b.updateScreen()
	if !b.screenIsOff() {
		t.Fatal("the screen should be off after an idle hour")
	}
	in.button(key2, 1)
	if in.brightness.current() != 60 {
		t.Fatalf("a press on a dark screen changed the brightness to %d", in.brightness.current())
	}
	if b.screenIsOff() {
		t.Fatal("the press should have lit the screen")
	}
	in.button(key2, 1)
	if in.brightness.current() != 70 {
		t.Fatalf("the next press should change it: %d", in.brightness.current())
	}
}
