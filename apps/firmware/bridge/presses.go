package main

import (
	"sync"
	"time"
)

// pressCounter turns the presses of one button into single, double and triple
// presses.
//
// A press is only known to be the last of its group once `window` has passed
// without another, so a single or double press is acted on that much after
// it. A third press is acted on at once, and presses arriving within `window`
// of it are dropped: a fourth quick press must not start a new count.
//
// With a window of zero nothing is counted and every press acts as a single.
type pressCounter struct {
	window time.Duration
	act    func(presses int)

	mu    sync.Mutex
	count int
	timer *time.Timer
	quiet time.Time // presses before this moment are dropped
}

func (p *pressCounter) press() {
	p.mu.Lock()
	if p.window <= 0 {
		p.mu.Unlock()
		p.act(1)
		return
	}
	now := time.Now()
	if now.Before(p.quiet) {
		p.mu.Unlock()
		return
	}
	if p.timer != nil {
		p.timer.Stop()
	}
	p.count++
	if p.count >= 3 {
		p.count = 0
		p.quiet = now.Add(p.window)
		p.mu.Unlock()
		p.act(3)
		return
	}
	p.timer = time.AfterFunc(p.window, p.settle)
	p.mu.Unlock()
}

// settle runs when the window has passed with no further press.
func (p *pressCounter) settle() {
	p.mu.Lock()
	n := p.count
	p.count = 0
	p.mu.Unlock()
	if n > 0 {
		p.act(n)
	}
}
