package main

import (
	"encoding/binary"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Linux input constants (include/uapi/linux/input-event-codes.h).
const (
	evKey = 0x01
	evRel = 0x02

	relHWheel = 0x06 // the knob reports horizontal-wheel steps

	keyEsc   = 1 // "back" button, below the knob
	key1     = 2 // preset buttons along the top edge
	key2     = 3
	key3     = 4
	key4     = 5
	keyEnter = 28 // knob press
	keyM     = 50 // settings button, top right

	eviocgrab = 0x40044590 // _IOW('E', 0x90, int)
)

// eviocgname builds EVIOCGNAME(len): _IOC(_IOC_READ, 'E', 0x06, len).
func eviocgname(length uintptr) uintptr {
	return 0x80000000 | (length << 16) | ('E' << 8) | 0x06
}

type inputReader struct {
	bridge     *bridge
	grab       bool
	invertKnob bool
	volumeStep int
	back       *pressCounter // the button below the knob: counts single, double and triple presses
	brightness *brightnessControl

	mu       sync.Mutex
	knobAcc  int
	knobWake chan struct{}
}

// run finds the Car Thing's input devices and reads them forever.
//
// Every device is opened with an exclusive grab. That is what "disables" the
// touchscreen: the compositor and browser simply never see its events. The
// knob and buttons are grabbed for the same reason - the browser must not
// scroll or react to them on its own.
func (in *inputReader) run() {
	in.knobWake = make(chan struct{}, 1)
	go in.knobFlusher()

	started := map[string]bool{}
	for {
		paths, _ := filepath.Glob("/dev/input/event*")
		for _, p := range paths {
			in.mu.Lock()
			seen := started[p]
			in.mu.Unlock()
			if seen {
				continue
			}
			f, err := os.OpenFile(p, os.O_RDONLY, 0)
			if err != nil {
				continue
			}
			name := deviceName(f)
			role := classify(name)
			in.mu.Lock()
			started[p] = true
			in.mu.Unlock()
			log.Printf("input: %s is %q -> %s", p, name, role)
			if in.grab {
				if err := ioctlInt(f.Fd(), eviocgrab, 1); err != nil {
					log.Printf("input: could not grab %s: %v", p, err)
				}
			}
			go in.read(f, p, role, func() {
				// device vanished: allow it to be picked up again
				in.mu.Lock()
				delete(started, p)
				in.mu.Unlock()
			})
		}
		time.Sleep(5 * time.Second)
	}
}

func classify(name string) string {
	n := strings.ToLower(name)
	switch {
	case strings.Contains(n, "rotary"):
		return "knob"
	case strings.Contains(n, "gpio-keys"):
		return "buttons"
	case strings.Contains(n, "tlsc") || strings.Contains(n, "touch"):
		return "touch (ignored)"
	default:
		return "other (ignored)"
	}
}

func deviceName(f *os.File) string {
	buf := make([]byte, 128)
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), eviocgname(uintptr(len(buf))), uintptr(unsafe.Pointer(&buf[0])))
	if errno != 0 {
		return ""
	}
	if i := strings.IndexByte(string(buf), 0); i >= 0 {
		return string(buf[:i])
	}
	return string(buf)
}

func ioctlInt(fd uintptr, req uintptr, val int) error {
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, fd, req, uintptr(val))
	if errno != 0 {
		return errno
	}
	return nil
}

// struct input_event on a 64-bit kernel: timeval (2x int64), type, code, value.
const inputEventSize = 24

func (in *inputReader) read(f *os.File, path, role string, onGone func()) {
	defer f.Close()
	defer onGone()
	buf := make([]byte, inputEventSize*32)
	for {
		n, err := f.Read(buf)
		if err != nil {
			log.Printf("input: %s: %v", path, err)
			return
		}
		for off := 0; off+inputEventSize <= n; off += inputEventSize {
			typ := binary.LittleEndian.Uint16(buf[off+16:])
			code := binary.LittleEndian.Uint16(buf[off+18:])
			val := int32(binary.LittleEndian.Uint32(buf[off+20:]))
			switch role {
			case "knob":
				if typ == evRel && code == relHWheel && val != 0 {
					in.knobTurn(int(val))
				}
			case "buttons":
				if typ == evKey {
					in.button(code, val)
				}
			}
		}
	}
}

// knobTurn accumulates detents; knobFlusher sends them at most every 40 ms so
// a fast spin becomes a few larger steps instead of a burst of messages.
func (in *inputReader) knobTurn(steps int) {
	if in.invertKnob {
		steps = -steps
	}
	in.mu.Lock()
	in.knobAcc += steps
	in.mu.Unlock()
	select {
	case in.knobWake <- struct{}{}:
	default:
	}
}

func (in *inputReader) knobFlusher() {
	for range in.knobWake {
		time.Sleep(40 * time.Millisecond)
		in.mu.Lock()
		steps := in.knobAcc
		in.knobAcc = 0
		in.mu.Unlock()
		if steps == 0 {
			continue
		}
		delta := steps * in.volumeStep
		sent := in.bridge.command("volume", map[string]interface{}{"delta": delta})
		in.bridge.notifyUI([]byte(fmt.Sprintf(`{"type":"input","control":"knob","steps":%d,"delta":%d,"sent":%t}`, steps, delta, sent)))
	}
}

func (in *inputReader) button(code uint16, value int32) {
	name := ""
	switch code {
	case keyEsc:
		name = "back"
	case keyEnter:
		name = "select"
	case key1:
		name = "preset1"
	case key2:
		name = "preset2"
	case key3:
		name = "preset3"
	case key4:
		name = "preset4"
	case keyM:
		name = "settings"
	default:
		return
	}
	if value == 2 {
		return // key autorepeat
	}
	pressed := value == 1
	// The back button (below the knob): what it does is decided once its
	// presses have been counted (backPresses).
	if name == "back" && pressed && in.back != nil {
		in.back.press()
	}
	// The two left buttons on top: screen brightness, down and up.
	if pressed && in.brightness != nil && (name == "preset1" || name == "preset2") {
		in.brightnessButton(name == "preset2")
		return
	}
	// The other buttons are reported to the UI but intentionally do nothing.
	in.bridge.notifyUI([]byte(fmt.Sprintf(`{"type":"input","control":%q,"pressed":%t,"sent":false}`, name, pressed)))
}

// backPresses acts on the button below the knob: one press toggles playback,
// two skip to the next track, three go back to the previous one.
func (in *inputReader) backPresses(presses int) {
	action := "playPause"
	switch {
	case presses == 2:
		action = "next"
	case presses >= 3:
		action = "previous"
	}
	sent := in.bridge.command(action, nil)
	in.bridge.notifyUI([]byte(fmt.Sprintf(`{"type":"input","control":"back","presses":%d,"action":%q,"sent":%t}`, presses, action, sent)))
}

// brightnessButton makes the screen a step dimmer or brighter and has the
// page show the new level. A press that finds the screen switched off only
// lights it, as any other button does: nobody means to change a setting on a
// screen they cannot see.
func (in *inputReader) brightnessButton(up bool) {
	percent := in.brightness.current()
	if !in.bridge.screenIsOff() {
		step := -brightnessStep
		if up {
			step = brightnessStep
		}
		percent = in.brightness.adjust(step)
	}
	in.bridge.notifyUI([]byte(fmt.Sprintf(`{"type":"input","control":"brightness","percent":%d,"sent":false}`, percent)))
}
