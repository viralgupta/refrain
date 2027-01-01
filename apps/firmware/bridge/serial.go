package main

import (
	"bufio"
	"errors"
	"io"
	"log"
	"os"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// Longest protocol line we accept. Senders keep lines far shorter than
	// this; the limit only stops a garbage stream from eating memory.
	maxLineBytes = 256 << 10
	// Outbound queue. Commands are tiny and rare; if the computer is not
	// reading we drop rather than block.
	txQueue = 64
)

type serialLink struct {
	path   string
	bridge *bridge

	mu sync.Mutex
	tx chan []byte // nil while the port is closed
}

func newSerialLink(path string, b *bridge) *serialLink {
	return &serialLink{path: path, bridge: b}
}

// send queues one message (without trailing newline). It never blocks.
func (s *serialLink) send(msg []byte) bool {
	s.mu.Lock()
	tx := s.tx
	s.mu.Unlock()
	if tx == nil {
		return false
	}
	line := make([]byte, len(msg)+1)
	copy(line, msg)
	line[len(msg)] = '\n'
	select {
	case tx <- line:
		return true
	default:
		return false
	}
}

func (s *serialLink) run() {
	announced := false
	for {
		f, err := os.OpenFile(s.path, os.O_RDWR|unix.O_NOCTTY, 0)
		if err != nil {
			if !announced {
				log.Printf("serial: waiting for %s (%v)", s.path, err)
				announced = true
			}
			time.Sleep(time.Second)
			continue
		}
		announced = false
		if err := makeRaw(int(f.Fd())); err != nil {
			// Not fatal: a pipe or pty used for testing has no termios quirks to fix.
			log.Printf("serial: could not set raw mode on %s: %v", s.path, err)
		}
		log.Printf("serial: %s open", s.path)
		s.session(f)
		f.Close()
		s.bridge.onSerialClosed()
		log.Printf("serial: %s closed, reopening", s.path)
		time.Sleep(500 * time.Millisecond)
	}
}

func (s *serialLink) session(f *os.File) {
	tx := make(chan []byte, txQueue)
	done := make(chan struct{})
	s.mu.Lock()
	s.tx = tx
	s.mu.Unlock()

	go func() {
		for {
			select {
			case line := <-tx:
				if _, err := f.Write(line); err != nil {
					return
				}
			case <-done:
				return
			}
		}
	}()

	s.bridge.onSerialOpen()

	r := bufio.NewReaderSize(f, 64<<10)
	var long []byte // accumulates a line longer than the reader's buffer
	for {
		chunk, err := r.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			if len(long)+len(chunk) > maxLineBytes {
				long = long[:0]
				discardLine(r)
				continue
			}
			long = append(long, chunk...)
			continue
		}
		if err != nil {
			if err != io.EOF {
				log.Printf("serial: read: %v", err)
			}
			break
		}
		line := chunk
		if len(long) > 0 {
			long = append(long, chunk...)
			line = long
		}
		s.bridge.onSerialLine(trimLine(line))
		long = long[:0]
	}

	s.mu.Lock()
	s.tx = nil
	s.mu.Unlock()
	close(done)
}

func discardLine(r *bufio.Reader) {
	for {
		_, err := r.ReadSlice('\n')
		if !errors.Is(err, bufio.ErrBufferFull) {
			return
		}
	}
}

func trimLine(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r') {
		b = b[:len(b)-1]
	}
	for len(b) > 0 && (b[0] == ' ' || b[0] == '\t' || b[0] == '\r') {
		b = b[1:]
	}
	return b
}

// makeRaw puts the tty in raw 8-bit mode: no echo (the default would send the
// computer's own data back to it), no CR/LF translation, no signals.
func makeRaw(fd int) error {
	t, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err != nil {
		return err
	}
	t.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP |
		unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON | unix.IXOFF | unix.IXANY
	t.Oflag &^= unix.OPOST
	t.Lflag &^= unix.ECHO | unix.ECHOE | unix.ECHOK | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	t.Cflag &^= unix.CSIZE | unix.PARENB
	t.Cflag |= unix.CS8 | unix.CREAD | unix.CLOCAL
	t.Cc[unix.VMIN] = 1
	t.Cc[unix.VTIME] = 0
	return unix.IoctlSetTermios(fd, unix.TCSETS, t)
}
