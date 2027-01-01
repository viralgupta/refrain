package main

import (
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The Car Thing is powered by the computer's USB port, and every ping it
// sends wakes the browser tab on the other end. Neither matters while music
// plays. Both are pure cost while it does not, on a laptop running on its
// battery: so while nothing plays the device asks rarely, and after a while
// it switches its screen off.

const (
	defaultIdlePing        = 30 * time.Second
	defaultScreenOffPaused = 5 * time.Minute
	defaultScreenOffNoHost = 2 * time.Minute
	// The brightness a device starts with, in percent, until its owner picks
	// another with the buttons. The firmware's own service follows the room's
	// light instead; Refrain's installer switches that service off.
	defaultBrightness     = 60
	defaultBrightnessFile = "/var/lib/refrain/brightness"
)

// pacing is the policy, kept apart from the daemon so it can be tested.
type pacing struct {
	Ping            time.Duration // between pings while music plays
	IdlePing        time.Duration // between pings while it does not
	LinkTimeout     time.Duration // silence that means the computer is gone, on top of the current ping pace
	ScreenOffPaused time.Duration // paused (or nothing loaded) this long: screen off. 0: never
	ScreenOffNoHost time.Duration // no computer this long: screen off. 0: never
}

func (p pacing) pingInterval(playing bool) time.Duration {
	if playing || p.IdlePing < p.Ping {
		return p.Ping
	}
	return p.IdlePing
}

// pingDue says whether to ask the computer for its state now.
func (p pacing) pingDue(playing bool, sinceLastPing time.Duration) bool {
	return p.Ping > 0 && sinceLastPing >= p.pingInterval(playing)
}

// linkTimeout is how long the computer may stay silent before it counts as
// gone. While paused it is only heard from when it is asked, so the wait
// stretches with the ping pace. Without pings nothing is expected at all
// while paused; the cable being pulled is noticed separately.
func (p pacing) linkTimeout(playing bool) time.Duration {
	if playing || p.Ping <= 0 {
		return p.LinkTimeout
	}
	return p.pingInterval(false) + p.LinkTimeout
}

// screenOn says whether the screen should be lit. sinceActive is the time
// since music last played or somebody last touched the device.
func (p pacing) screenOn(linkUp, playing bool, sinceActive time.Duration) bool {
	if playing {
		return true
	}
	limit := p.ScreenOffPaused
	if !linkUp {
		limit = p.ScreenOffNoHost
	}
	return limit <= 0 || sinceActive < limit
}

// screenPower switches the screen's backlight.
type screenPower interface {
	set(on bool) error
}

// sysfsScreen switches the backlight through a file the kernel offers.
//
// On the Car Thing that is the Amlogic driver's own /sys/class/aml_bl/power
// (1 on, 0 off). The standard backlight class's bl_power is there too, but
// this driver ignores it. The brightness is a separate setting and keeps its
// value while the power is off.
type sysfsScreen struct{ path, on, off string }

func findScreen() screenPower {
	if _, err := os.Stat("/sys/class/aml_bl/power"); err == nil {
		return sysfsScreen{path: "/sys/class/aml_bl/power", on: "1", off: "0"}
	}
	if matches, _ := filepath.Glob("/sys/class/backlight/*/bl_power"); len(matches) > 0 {
		return sysfsScreen{path: matches[0], on: "0", off: "4"}
	}
	log.Printf("screen: no backlight control found; the screen stays on")
	return nil
}

func (s sysfsScreen) set(on bool) error {
	value := s.off
	if on {
		value = s.on
	}
	return os.WriteFile(s.path, []byte(value), 0o644)
}

// backlight sets how bright the screen is, through the kernel's backlight
// class (brightness, out of max_brightness).
//
// On the Car Thing the number runs the other way: 255 is the dimmest the
// screen goes and 1 the brightest. (The driver turns the number straight into
// a PWM duty, and on this board a longer duty is a darker backlight. The
// firmware's own light-sensor service follows the same rule: it writes about
// 180 in a dim room and about 110 in a bright one.) Refrain 0.2.4 had this
// upside down.
type backlight struct {
	path     string
	max      int
	inverted bool // a higher number is a dimmer screen
}

func findBacklight(inverted bool) *backlight {
	matches, _ := filepath.Glob("/sys/class/backlight/*/brightness")
	if len(matches) == 0 {
		return nil
	}
	return openBacklight(filepath.Dir(matches[0]), inverted)
}

func openBacklight(dir string, inverted bool) *backlight {
	raw, err := os.ReadFile(filepath.Join(dir, "max_brightness"))
	max, convErr := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || convErr != nil || max <= 0 {
		return nil
	}
	return &backlight{path: filepath.Join(dir, "brightness"), max: max, inverted: inverted}
}

// level turns a percentage of full brightness into the driver's own number.
// It never comes out as 0: this driver takes 0 as "backlight off", whichever
// way the scale runs.
func (b *backlight) level(percent int) int {
	if percent > 100 {
		percent = 100
	}
	if percent < 0 {
		percent = 0
	}
	if b.inverted {
		percent = 100 - percent
	}
	level := (percent*b.max + 50) / 100
	if level < 1 {
		level = 1
	}
	return level
}

func (b *backlight) setPercent(percent int) error {
	return os.WriteFile(b.path, []byte(strconv.Itoa(b.level(percent))), 0o644)
}

// steadyScreen is a screen whose brightness is put back each time it is
// switched on.
type steadyScreen struct {
	screenPower
	restore func()
}

func (s steadyScreen) set(on bool) error {
	err := s.screenPower.set(on)
	if on && err == nil {
		s.restore()
	}
	return err
}

// brightnessControl holds the screen at one brightness, lets the two left
// buttons on top move it a step at a time, and remembers the choice across
// restarts: the Car Thing is powered by the computer's USB port, so it starts
// afresh every time the computer has slept.
type brightnessControl struct {
	mu      sync.Mutex
	light   *backlight
	percent int
	file    string // where the chosen level is kept; "" keeps it nowhere
}

const (
	brightnessStep = 10
	brightnessMin  = 10 // never dark enough to look switched off
	brightnessMax  = 100
)

func clampBrightness(percent int) int {
	if percent < brightnessMin {
		return brightnessMin
	}
	if percent > brightnessMax {
		return brightnessMax
	}
	return percent
}

// newBrightness starts from the level chosen earlier, if one was saved and
// makes sense, and from fallback otherwise.
func newBrightness(light *backlight, fallback int, file string) *brightnessControl {
	c := &brightnessControl{light: light, percent: clampBrightness(fallback), file: file}
	if file != "" {
		if raw, err := os.ReadFile(file); err == nil {
			if saved, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && saved >= 1 && saved <= 100 {
				c.percent = clampBrightness(saved)
			}
		}
	}
	return c
}

func (c *brightnessControl) current() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.percent
}

// apply sets the screen to the chosen level.
func (c *brightnessControl) apply() {
	c.mu.Lock()
	percent := c.percent
	c.mu.Unlock()
	if err := c.light.setPercent(percent); err != nil {
		log.Printf("screen: could not set the brightness: %v", err)
	}
}

// adjust moves the level by delta percent, within its limits, and returns
// where it ended up.
func (c *brightnessControl) adjust(delta int) int {
	c.mu.Lock()
	next := clampBrightness(c.percent + delta)
	changed := next != c.percent
	c.percent = next
	c.mu.Unlock()
	if changed {
		c.apply()
		c.save(next)
	}
	return next
}

// save keeps the level for the next start. Written to a second file and
// moved into place, so a power cut cannot leave half a number behind.
func (c *brightnessControl) save(percent int) {
	if c.file == "" {
		return
	}
	if err := os.MkdirAll(filepath.Dir(c.file), 0o755); err != nil {
		log.Printf("screen: could not keep the brightness: %v", err)
		return
	}
	tmp := c.file + ".tmp"
	if err := os.WriteFile(tmp, []byte(strconv.Itoa(percent)+"\n"), 0o644); err != nil {
		log.Printf("screen: could not keep the brightness: %v", err)
		return
	}
	if err := os.Rename(tmp, c.file); err != nil {
		log.Printf("screen: could not keep the brightness: %v", err)
	}
}
