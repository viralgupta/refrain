package main

import (
	"bytes"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Records read off a real Car Thing's misc partition (offset 2048, 32 bytes),
// on a start-up from slot B.
const (
	// as the bootloader leaves it: A given up on, B with one try taken and not yet successful
	recFromBootloader = "00414230" + "01000000" + "0e000000" + "0f060000" + "000000000000000000000000" + "413b1fcb"
	// the same record twenty seconds later, after the firmware's own app has marked the start-up
	recFromStockApp = "00414230" + "01000000" + "0e000000" + "0f070100" + "000000000000000000000000" + "413b1fcb"
)

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != abRecordSize {
		t.Fatalf("bad fixture: %v (%d bytes)", err, len(b))
	}
	return b
}

func TestMarkingLeavesExactlyWhatTheStockAppLeaves(t *testing.T) {
	rec := unhex(t, recFromBootloader)
	changed, err := markRecord(rec, 1)
	if err != nil || !changed {
		t.Fatalf("changed=%v err=%v, want a change and no error", changed, err)
	}
	if want := unhex(t, recFromStockApp); !bytes.Equal(rec, want) {
		t.Fatalf("record is\n%x, the stock app left\n%x", rec, want)
	}
}

func TestAnAlreadyMarkedSlotIsLeftAlone(t *testing.T) {
	rec := unhex(t, recFromStockApp)
	changed, err := markRecord(rec, 1)
	if err != nil || changed {
		t.Fatalf("changed=%v err=%v, want no change and no error", changed, err)
	}
}

func TestASlotTheBootloaderGaveUpOnIsRefused(t *testing.T) {
	rec := unhex(t, recFromBootloader)
	rec[abSlotsOffset] = 0 // slot A: priority 0
	before := append([]byte(nil), rec...)
	if changed, err := markRecord(rec, 0); err == nil || changed {
		t.Fatalf("changed=%v err=%v, want a refusal", changed, err)
	}
	if !bytes.Equal(rec, before) {
		t.Fatal("a refused record was modified")
	}
}

func TestAnUnknownRecordIsRefusedUntouched(t *testing.T) {
	for name, damage := range map[string]func([]byte){
		"wrong magic":   func(r []byte) { r[1] = 'X' },
		"newer version": func(r []byte) { r[4] = 2 },
	} {
		rec := unhex(t, recFromBootloader)
		damage(rec)
		before := append([]byte(nil), rec...)
		if changed, err := markRecord(rec, 1); err == nil || changed {
			t.Fatalf("%s: changed=%v err=%v, want a refusal", name, changed, err)
		}
		if !bytes.Equal(rec, before) {
			t.Fatalf("%s: a refused record was modified", name)
		}
	}
	if _, err := markRecord(make([]byte, 16), 0); err == nil {
		t.Fatal("a short record was accepted")
	}
}

func TestSlotComesFromTheKernelCommandLine(t *testing.T) {
	for cmdline, want := range map[string]int{
		"rootfstype=ext4 root=/dev/mmcblk0p14 androidboot.hardware=amlogic androidboot.slot_suffix=_a": 0,
		"root=/dev/mmcblk0p15 androidboot.slot_suffix=_b\n":                                            1,
	} {
		if got, ok := currentSlot(cmdline); !ok || got != want {
			t.Fatalf("%q: slot %d ok=%v, want %d", cmdline, got, ok, want)
		}
	}
	if _, ok := currentSlot("root=/dev/sda1 quiet"); ok {
		t.Fatal("found a slot on a command line that names none")
	}
}

// A stand-in for the misc partition: the record at its real offset, with
// other data before and after it that must not be disturbed.
func fakeMisc(t *testing.T, record string) (path string, original []byte) {
	t.Helper()
	original = bytes.Repeat([]byte{0xA5}, 8192)
	copy(original[abRecordOffset:], unhex(t, record))
	path = filepath.Join(t.TempDir(), "misc")
	if err := os.WriteFile(path, original, 0o600); err != nil {
		t.Fatal(err)
	}
	return path, original
}

func TestOnlyTwoBytesOfThePartitionChange(t *testing.T) {
	misc, original := fakeMisc(t, recFromBootloader)
	cmdline := filepath.Join(t.TempDir(), "cmdline")
	if err := os.WriteFile(cmdline, []byte("console=ttyS0 androidboot.slot_suffix=_b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	note, err := markBootSuccessful(misc, cmdline)
	if err != nil || !strings.Contains(note, "slot B marked") {
		t.Fatalf("note=%q err=%v", note, err)
	}
	after, err := os.ReadFile(misc)
	if err != nil {
		t.Fatal(err)
	}
	var changedAt []int
	for i := range original {
		if original[i] != after[i] {
			changedAt = append(changedAt, i)
		}
	}
	if len(changedAt) != 2 || changedAt[0] != abRecordOffset+13 || changedAt[1] != abRecordOffset+14 {
		t.Fatalf("bytes changed at %v, want only the tries and successful bytes of slot B", changedAt)
	}
	if !bytes.Equal(after[abRecordOffset:abRecordOffset+abRecordSize], unhex(t, recFromStockApp)) {
		t.Fatal("the record on disk is not what the stock app leaves")
	}

	// a second run has nothing to do and writes nothing
	note, err = markBootSuccessful(misc, cmdline)
	if err != nil || !strings.Contains(note, "already marked") {
		t.Fatalf("second run: note=%q err=%v", note, err)
	}
}

func TestNothingIsWrittenWithoutASlotOrARecord(t *testing.T) {
	misc, original := fakeMisc(t, recFromBootloader)
	noSlot := filepath.Join(t.TempDir(), "cmdline")
	if err := os.WriteFile(noSlot, []byte("root=/dev/sda1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if note, err := markBootSuccessful(misc, noSlot); err != nil || !strings.Contains(note, "nothing to mark") {
		t.Fatalf("note=%q err=%v", note, err)
	}

	blank := filepath.Join(t.TempDir(), "blank")
	if err := os.WriteFile(blank, make([]byte, 8192), 0o600); err != nil {
		t.Fatal(err)
	}
	slotA := filepath.Join(t.TempDir(), "cmdline-a")
	if err := os.WriteFile(slotA, []byte("androidboot.slot_suffix=_a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := markBootSuccessful(blank, slotA); err == nil {
		t.Fatal("a partition with no record was accepted")
	}
	// slot A in the real record has no tries left but a priority: the stock app would mark it, so do we
	if note, err := markBootSuccessful(misc, slotA); err != nil || !strings.Contains(note, "slot A marked") {
		t.Fatalf("slot A: note=%q err=%v", note, err)
	}
	after, _ := os.ReadFile(misc)
	if bytes.Equal(after, original) {
		t.Fatal("slot A was reported marked but nothing changed")
	}
	for _, p := range []string{blank} {
		b, _ := os.ReadFile(p)
		if !bytes.Equal(b, make([]byte, 8192)) {
			t.Fatalf("%s was modified", p)
		}
	}
}
