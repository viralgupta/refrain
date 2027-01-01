package main

import (
	"testing"
	"time"
)

// counted returns a counter with a short window and the channel its results arrive on.
func counted(window time.Duration) (*pressCounter, chan int) {
	got := make(chan int, 16)
	return &pressCounter{window: window, act: func(n int) { got <- n }}, got
}

func expectPresses(t *testing.T, got chan int, want int, within time.Duration) {
	t.Helper()
	select {
	case n := <-got:
		if n != want {
			t.Fatalf("acted on %d presses, want %d", n, want)
		}
	case <-time.After(within):
		t.Fatalf("nothing happened within %v, want %d presses", within, want)
	}
}

func expectNothing(t *testing.T, got chan int, during time.Duration) {
	t.Helper()
	select {
	case n := <-got:
		t.Fatalf("acted on %d presses, want nothing", n)
	case <-time.After(during):
	}
}

func TestOnePressWaitsForTheWindowThenActsOnce(t *testing.T) {
	p, got := counted(80 * time.Millisecond)
	start := time.Now()
	p.press()
	expectNothing(t, got, 50*time.Millisecond)
	expectPresses(t, got, 1, 300*time.Millisecond)
	if waited := time.Since(start); waited < 80*time.Millisecond {
		t.Fatalf("acted after %v, before the window had passed", waited)
	}
	expectNothing(t, got, 150*time.Millisecond)
}

func TestTwoQuickPressesAreOneDoublePress(t *testing.T) {
	p, got := counted(80 * time.Millisecond)
	p.press()
	time.Sleep(30 * time.Millisecond)
	p.press()
	expectPresses(t, got, 2, 400*time.Millisecond)
	expectNothing(t, got, 150*time.Millisecond)
}

func TestThirdPressActsAtOnceAndAFourthIsDropped(t *testing.T) {
	p, got := counted(120 * time.Millisecond)
	p.press()
	time.Sleep(20 * time.Millisecond)
	p.press()
	time.Sleep(20 * time.Millisecond)
	p.press()
	expectPresses(t, got, 3, 40*time.Millisecond) // well inside the window: it did not wait
	time.Sleep(20 * time.Millisecond)
	p.press() // a fourth, still in the run
	expectNothing(t, got, 300*time.Millisecond)
	p.press() // and later the button works again
	expectPresses(t, got, 1, 400*time.Millisecond)
}

func TestPressesFurtherApartThanTheWindowAreSeparate(t *testing.T) {
	p, got := counted(60 * time.Millisecond)
	p.press()
	expectPresses(t, got, 1, 300*time.Millisecond)
	p.press()
	expectPresses(t, got, 1, 300*time.Millisecond)
}

func TestWithoutAWindowEveryPressActs(t *testing.T) {
	p, got := counted(0)
	p.press()
	p.press()
	expectPresses(t, got, 1, 50*time.Millisecond)
	expectPresses(t, got, 1, 50*time.Millisecond)
	expectNothing(t, got, 100*time.Millisecond)
}
