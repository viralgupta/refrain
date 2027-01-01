import { describe, expect, it } from "vitest";

import { cleanLine, MarkerScanner } from "./markers.ts";
import type { MarkerVerdict } from "./markers.ts";

const INSTALL = { success: "REFRAIN_INSTALL_OK", failure: "REFRAIN_INSTALL_FAILED" };
const UNINSTALL = { success: "REFRAIN_UNINSTALL_OK", failure: "REFRAIN_UNINSTALL_FAILED" };

function scan(spec: { success: string; failure?: string }, chunks: readonly string[]): MarkerVerdict {
  const scanner = new MarkerScanner(spec);
  for (const chunk of chunks) scanner.push(chunk);
  return scanner.finish();
}

/** `text` cut into pieces of `size` characters. */
function pieces(text: string, size: number): string[] {
  const result: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) result.push(text.slice(offset, offset + size));
  return result;
}

describe("MarkerScanner", () => {
  const successfulInstall = "refrain: kernel 4.9.113 ok\nrefrain: installing modules\nREFRAIN_INSTALL_OK 0.1.0\n";

  it("reports success when a line starts with the success marker", () => {
    expect(scan(INSTALL, [successfulInstall])).toEqual({ outcome: "success" });
  });

  it("accepts the bare marker and a marker on the last line without a newline", () => {
    expect(scan(INSTALL, ["REFRAIN_INSTALL_OK\n"])).toEqual({ outcome: "success" });
    expect(scan(INSTALL, ["working\nREFRAIN_INSTALL_OK 0.1.0"])).toEqual({ outcome: "success" });
  });

  it("reports a missing marker when the script just stops", () => {
    expect(scan(INSTALL, ["refrain: kernel 4.9.113 ok\ncp: write error: No space left on device\n"])).toEqual({
      outcome: "missing",
    });
    expect(scan(INSTALL, [])).toEqual({ outcome: "missing" });
  });

  it("does not count a success marker in the middle of a line", () => {
    expect(scan(INSTALL, ["+ echo REFRAIN_INSTALL_OK 0.1.0\n"])).toEqual({ outcome: "missing" });
    expect(scan(INSTALL, ["  REFRAIN_INSTALL_OK\n"])).toEqual({ outcome: "missing" });
  });

  it("reports failure with the rest of the line as the reason", () => {
    expect(scan(INSTALL, ["refrain: checking\nREFRAIN_INSTALL_FAILED module vermagic does not match\n"])).toEqual({
      outcome: "failure",
      reason: "module vermagic does not match",
    });
  });

  it("strips separators in front of the reason", () => {
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAILED: not enough space\n"])).toEqual({
      outcome: "failure",
      reason: "not enough space",
    });
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAILED - not enough space\n"])).toEqual({
      outcome: "failure",
      reason: "not enough space",
    });
  });

  it("reports failure without a reason when the marker stands alone", () => {
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAILED\n"])).toEqual({ outcome: "failure", reason: null });
  });

  it("finds the failure marker anywhere in a line", () => {
    expect(scan(INSTALL, ["install.sh: REFRAIN_INSTALL_FAILED kernel mismatch\n"])).toEqual({
      outcome: "failure",
      reason: "kernel mismatch",
    });
  });

  it("lets a failure win over a success, in either order", () => {
    expect(scan(INSTALL, ["REFRAIN_INSTALL_OK 0.1.0\nREFRAIN_INSTALL_FAILED late error\n"])).toEqual({
      outcome: "failure",
      reason: "late error",
    });
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAILED early error\nREFRAIN_INSTALL_OK 0.1.0\n"])).toEqual({
      outcome: "failure",
      reason: "early error",
    });
  });

  it("keeps the first failure reason", () => {
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAILED first\nREFRAIN_INSTALL_FAILED second\n"])).toEqual({
      outcome: "failure",
      reason: "first",
    });
  });

  it.each([1, 2, 3, 5, 7, 11, 64])("finds a success marker split across chunks of %i characters", (size) => {
    expect(scan(INSTALL, pieces(successfulInstall, size))).toEqual({ outcome: "success" });
  });

  it.each([1, 2, 3, 5, 7, 11, 64])("finds a failure marker and its reason split across chunks of %i characters", (size) => {
    const output = "refrain: checking\nREFRAIN_INSTALL_FAILED module vermagic does not match\nrefrain: rolled back\n";
    expect(scan(INSTALL, pieces(output, size))).toEqual({
      outcome: "failure",
      reason: "module vermagic does not match",
    });
  });

  it("splits the marker exactly in two", () => {
    expect(scan(INSTALL, ["REFRAIN_INST", "ALL_OK 0.1.0\n"])).toEqual({ outcome: "success" });
    expect(scan(INSTALL, ["REFRAIN_INSTALL_FAI", "LED out of space\n"])).toEqual({
      outcome: "failure",
      reason: "out of space",
    });
  });

  it("copes with CRLF line endings and a break between CR and LF", () => {
    expect(scan(INSTALL, ["refrain: working\r", "\nREFRAIN_INSTALL_OK 0.1.0\r", "\n"])).toEqual({ outcome: "success" });
  });

  it("reads the uninstall markers the same way", () => {
    expect(scan(UNINSTALL, ["refrain: restoring system files\nREFRAIN_UNINSTALL_OK\n"])).toEqual({ outcome: "success" });
    expect(scan(UNINSTALL, pieces("REFRAIN_UNINSTALL_FAILED backup missing\n", 4))).toEqual({
      outcome: "failure",
      reason: "backup missing",
    });
    expect(scan(UNINSTALL, ["sh: can't open '/usr/share/refrain/uninstall.sh': No such file or directory\n"])).toEqual({
      outcome: "missing",
    });
  });

  it("does not confuse the install and uninstall markers", () => {
    expect(scan(UNINSTALL, ["REFRAIN_INSTALL_OK 0.1.0\n"])).toEqual({ outcome: "missing" });
  });

  it("works without a failure marker", () => {
    expect(scan({ success: "DONE" }, ["FAILED\n"])).toEqual({ outcome: "missing" });
    expect(scan({ success: "DONE" }, ["DONE\n"])).toEqual({ outcome: "success" });
  });

  it("sees through terminal colour codes", () => {
    expect(scan(INSTALL, ["\u001b[32mREFRAIN_INSTALL_OK 0.1.0\u001b[0m\n"])).toEqual({ outcome: "success" });
    expect(scan(INSTALL, ["\u001b[31mREFRAIN_INSTALL_FAILED no space\u001b[0m\n"])).toEqual({
      outcome: "failure",
      reason: "no space",
    });
  });

  it("can be asked for the verdict again", () => {
    const scanner = new MarkerScanner(INSTALL);
    scanner.push("REFRAIN_INSTALL_OK 0.1.0");
    expect(scanner.finish()).toEqual({ outcome: "success" });
    expect(scanner.finish()).toEqual({ outcome: "success" });
  });
});

describe("cleanLine", () => {
  it("removes colour sequences and control characters but keeps tabs", () => {
    expect(cleanLine("\u001b[1;31merror:\u001b[0m\tdisk\u0007 full")).toBe("error:\tdisk full");
  });
});
