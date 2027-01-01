package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"strings"
)

// The Car Thing has two copies of its system, slots A and B, and its
// bootloader keeps a small record of them in the "misc" partition (the AVB
// A/B layout: a priority, a number of tries left and a "successful" flag per
// slot).
//
// On this device the bootloader takes one try off the slot it starts and
// clears its flag on every start-up, and expects the system to put both back
// once it is up. The firmware's own app does that. Refrain switches that app
// off, so unless Refrain does the same the slot runs out after seven
// start-ups and the bootloader quietly goes back to the other slot - the one
// without Refrain. (Observed on a real device: seven restarts, then DeskThing.)
//
// What the stock app writes was read off that device: after the bootloader
// leaves "priority 15, tries 6, not successful", the app leaves "priority 15,
// tries 7, successful", touching those two bytes and nothing else, not even
// the record's checksum. markRecord does exactly that and no more.
const (
	abRecordOffset = 2048 // where the record sits in the misc partition
	abRecordSize   = 32
	abSlotsOffset  = 8 // two slots of four bytes: priority, tries, successful, reserved
	abFullTries    = 7
)

var abMagic = []byte{0, 'A', 'B', '0'}

// currentSlot reads which slot the system was started from out of the kernel
// command line: 0 for A, 1 for B.
func currentSlot(cmdline string) (int, bool) {
	for _, field := range strings.Fields(cmdline) {
		switch field {
		case "androidboot.slot_suffix=_a":
			return 0, true
		case "androidboot.slot_suffix=_b":
			return 1, true
		}
	}
	return 0, false
}

// markRecord marks `slot` as started successfully in the 32-byte record and
// reports whether it changed anything. It refuses a record it does not
// recognise, and a slot the bootloader has given up on.
func markRecord(rec []byte, slot int) (bool, error) {
	if len(rec) != abRecordSize {
		return false, fmt.Errorf("record is %d bytes, want %d", len(rec), abRecordSize)
	}
	if !bytes.Equal(rec[:4], abMagic) {
		return false, errors.New("no A/B record here (wrong magic)")
	}
	if rec[4] != 1 {
		return false, fmt.Errorf("A/B record version %d is not one this knows", rec[4])
	}
	if slot != 0 && slot != 1 {
		return false, fmt.Errorf("no slot %d", slot)
	}
	at := abSlotsOffset + 4*slot
	if rec[at] == 0 {
		return false, errors.New("the bootloader has marked this slot unbootable")
	}
	if rec[at+1] == abFullTries && rec[at+2] == 1 {
		return false, nil
	}
	rec[at+1] = abFullTries
	rec[at+2] = 1
	return true, nil
}

// markBootSuccessful does for the running slot what the firmware's own app
// does on every start-up. It writes two bytes, only when they need changing,
// and only into a record it has checked. The text it returns is for the log.
func markBootSuccessful(miscPath, cmdlinePath string) (string, error) {
	cmdline, err := os.ReadFile(cmdlinePath)
	if err != nil {
		return "", err
	}
	slot, ok := currentSlot(string(cmdline))
	if !ok {
		return "this system does not say which slot it started from; nothing to mark", nil
	}
	f, err := os.OpenFile(miscPath, os.O_RDWR, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()

	rec := make([]byte, abRecordSize)
	if _, err := f.ReadAt(rec, abRecordOffset); err != nil {
		return "", err
	}
	before := fmt.Sprintf("tries %d, successful %d", rec[abSlotsOffset+4*slot+1], rec[abSlotsOffset+4*slot+2])
	changed, err := markRecord(rec, slot)
	name := string(rune('A' + slot))
	if err != nil {
		return "", fmt.Errorf("slot %s: %w", name, err)
	}
	if !changed {
		return fmt.Sprintf("slot %s was already marked (%s)", name, before), nil
	}
	at := int64(abRecordOffset + abSlotsOffset + 4*slot + 1)
	if _, err := f.WriteAt(rec[abSlotsOffset+4*slot+1:abSlotsOffset+4*slot+3], at); err != nil {
		return "", err
	}
	if err := f.Sync(); err != nil {
		return "", err
	}
	check := make([]byte, abRecordSize)
	if _, err := f.ReadAt(check, abRecordOffset); err != nil {
		return "", err
	}
	if !bytes.Equal(check, rec) {
		return "", errors.New("the record did not read back as written")
	}
	return fmt.Sprintf("slot %s marked as started successfully (was %s)", name, before), nil
}
