import { describe, expect, it } from "vitest";

import { exampleManifest } from "./fixtures.ts";
import * as messages from "./messages.ts";

const manifest = exampleManifest();
/** What the view turns into a link or into inline code. */
const INLINE_MARKUP = /`[^`]+`|\[[^\]]+\]\(https:\/\/[^\s)]+\)/g;

function markup(notice: messages.Notice): string[] {
  return [...notice.body, ...notice.steps].flatMap((text) => text.match(INLINE_MARKUP) ?? []);
}

describe("installer messages", () => {
  it("links an unsupported device to the flasher, and to nothing else", () => {
    const notice = messages.unsupportedDevice(
      "kernel",
      { kernel: "5.4.0", hasGadgetScript: true, installedVersion: null },
      manifest,
    );
    expect(markup(notice)).toEqual(["[terbium.app](https://terbium.app)"]);
  });

  it("never lets text from the device become a link or code", () => {
    const hostile = "[free firmware](https://evil.example) `rm -rf /`";

    const notices = [
      messages.unsupportedDevice("kernel", { kernel: hostile, hasGadgetScript: true, installedVersion: null }, manifest),
      messages.unsupportedDevice("kernel", { kernel: hostile, hasGadgetScript: true, installedVersion: hostile }, manifest),
      messages.connected({ kernel: "4.9.113", hasGadgetScript: true, installedVersion: hostile }, manifest),
      messages.operationFailed("install", { kind: "reported", reason: hostile }),
      messages.operationFailed("install", { kind: "no-marker", exitCode: 1, lastLine: hostile }),
      messages.operationFailed("uninstall", { kind: "command-failed", command: "true", exitCode: 1, lastLine: hostile }),
    ];

    for (const notice of notices) {
      const found = markup(notice).filter((piece) => piece !== "[terbium.app](https://terbium.app)" && piece !== "`true`");
      expect(found, notice.title).toEqual([]);
      expect(JSON.stringify(notice)).toContain("(free firmware)(https://evil.example)");
    }
  });

  it("shows a command as code, or quoted when it contains a backtick itself", () => {
    const simple = messages.operationFailed("install", { kind: "command-failed", command: "tar -xzf x", exitCode: 2, lastLine: null });
    expect(simple.body[0]).toBe("`tar -xzf x` exited with code 2.");

    const tricky = messages.operationFailed("install", { kind: "command-failed", command: "echo `id`", exitCode: 2, lastLine: null });
    expect(tricky.body[0]).toBe("“echo 'id'” exited with code 2.");
  });

  it("gives the adb fix for a busy device", () => {
    expect(messages.connectionFailed("busy").steps[0]).toBe("Run `adb kill-server` in a terminal.");
  });

  it("says after an install what the device is called when it comes back", () => {
    const notice = messages.finished("install", manifest, true);
    expect(notice.tone).toBe("success");
    expect(notice.body.join(" ")).toContain(`“${messages.INSTALLED_DEVICE_NAME}”`);
    expect(messages.finished("uninstall", manifest, true).body.join(" ")).not.toContain(messages.INSTALLED_DEVICE_NAME);
  });
});
