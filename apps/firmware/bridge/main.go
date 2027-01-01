// refraind is the on-device half of Refrain.
//
// It owns the three things the kiosk browser cannot do on its own:
//
//  1. the USB serial link to the computer (a CDC-ACM gadget, /dev/ttyGS0),
//     which carries newline-delimited JSON in both directions;
//  2. the hardware controls (knob, buttons), read straight from evdev so they
//     keep working even if the browser is busy or restarting;
//  3. a tiny localhost HTTP/WebSocket endpoint the on-screen UI connects to.
//
// The daemon is deliberately a thin pipe. It understands just enough of the
// protocol to cache the latest snapshot (so a UI that reconnects is redrawn
// immediately) and to reassemble album art; everything else is forwarded
// verbatim.
package main

import (
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"
)

var version = "dev"

func main() {
	var (
		ttyPath   = flag.String("tty", "/dev/ttyGS0", "serial device connected to the computer")
		listen    = flag.String("listen", "127.0.0.1:8137", "address for the UI's HTTP/WebSocket endpoint")
		uiDir     = flag.String("ui", "/usr/share/refrain/ui", "directory with the UI files (also served over HTTP)")
		name      = flag.String("name", "Car Thing", "device name announced to the computer")
		invert    = flag.Bool("invert-knob", false, "swap the knob's direction")
		volStep   = flag.Int("volume-step", 2, "volume change, in percent, per knob detent")
		multi     = flag.Duration("multi-press", 350*time.Millisecond, "how long to wait for another press of the button below the knob: two presses skip to the next track, three go to the previous one (0: every press is play/pause, at once)")
		noInput   = flag.Bool("no-input", false, "do not read hardware controls (for running off-device)")
		noGrab    = flag.Bool("no-grab", false, "do not take exclusive access to input devices")
		noMark    = flag.Bool("no-boot-mark", false, "do not tell the bootloader that this start-up worked (see bootmark.go)")
		showVer   = flag.Bool("version", false, "print version and exit")
		artWidth  = flag.Int("art-size", 480, "album art edge length, in pixels, requested from the computer")
		linkGrace = flag.Duration("link-timeout", defaultLinkTimeout, "consider the computer gone after this long without data")
		pingEvery = flag.Duration("ping", defaultPingInterval, "how often to ask the computer for a fresh playback state while music plays (0 disables)")
		idlePing  = flag.Duration("idle-ping", defaultIdlePing, "how often to ask while nothing is playing: each ping wakes the browser on the computer")
		offPaused = flag.Duration("screen-off-paused", defaultScreenOffPaused, "switch the screen off after this long with nothing playing (0: never)")
		offNoHost = flag.Duration("screen-off-idle", defaultScreenOffNoHost, "switch the screen off after this long without a computer (0: never)")
		bright    = flag.Int("brightness", defaultBrightness, "screen brightness in percent until another is chosen with the two left buttons on top (0: leave the brightness to the firmware's light-sensor service, if that is running)")
		brightAt  = flag.String("brightness-file", defaultBrightnessFile, "where the chosen brightness is kept across restarts (empty: it is not kept)")
		brightInv = flag.Bool("backlight-inverted", true, "the backlight's own number runs from bright (low) to dim (high), as it does on the Car Thing")
	)
	flag.Parse()
	if *showVer {
		println("refraind " + version)
		return
	}
	log.SetFlags(log.Ltime | log.Lmicroseconds)
	log.Printf("refraind %s starting (tty=%s listen=%s)", version, *ttyPath, *listen)

	var brightness *brightnessControl
	if *bright > 0 {
		if light := findBacklight(*brightInv); light != nil {
			brightness = newBrightness(light, *bright, *brightAt)
			brightness.apply()
			log.Printf("screen: brightness %d%% (%d of %d)", brightness.current(), light.level(brightness.current()), light.max)
		} else {
			log.Printf("screen: no brightness control found; the brightness is left alone")
		}
	}
	var screen screenPower
	if *offPaused > 0 || *offNoHost > 0 {
		if found := findScreen(); found != nil {
			screen = found
			if brightness != nil {
				screen = steadyScreen{screenPower: found, restore: brightness.apply}
			}
		}
	}
	b := newBridge(bridgeConfig{
		DeviceName:  *name,
		ArtSize:     *artWidth,
		LinkTimeout: *linkGrace,
		Pace:        pacing{Ping: *pingEvery, IdlePing: *idlePing, ScreenOffPaused: *offPaused, ScreenOffNoHost: *offNoHost},
		Screen:      screen,
		OnFirstUI: func() {
			if *noMark {
				return
			}
			// Without this the bootloader abandons this copy of the system
			// after seven start-ups: the firmware's app that used to say
			// "this start-up worked" is one Refrain switches off.
			note, err := markBootSuccessful("/dev/misc", "/proc/cmdline")
			if err != nil {
				log.Printf("boot: could not mark this start-up as successful: %v", err)
				return
			}
			log.Printf("boot: %s", note)
		},
	})

	link := newSerialLink(*ttyPath, b)
	b.setSender(link.send)
	go link.run()
	go b.watchLink()
	go b.pingLoop()

	if !*noInput {
		in := &inputReader{
			bridge:     b,
			grab:       !*noGrab,
			invertKnob: *invert,
			volumeStep: *volStep,
			brightness: brightness,
		}
		in.back = &pressCounter{window: *multi, act: in.backPresses}
		go in.run()
	}

	go func() {
		if err := serveHTTP(*listen, *uiDir, b); err != nil {
			log.Fatalf("http: %v", err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Printf("refraind stopping")
	if screen != nil {
		// never leave the device dark with nothing running to light it again
		_ = screen.set(true)
	}
}
