/**
 * Every sentence the installer can show, in one place.
 *
 * The rule for this file: say what happened and what to do next, in plain
 * words. Stack traces, error names and raw output belong in the log panel.
 *
 * Text may use two bits of inline markup that the view renders safely:
 * `code` in backticks, and [link text](https://...) links.
 */
import type { BundleErrorCode } from "./bundle.ts";
import { GADGET_SCRIPT_PATH } from "./identify.ts";
import type { DeviceIdentity, Support } from "./identify.ts";
import type { FirmwareManifest } from "./manifest.ts";
import type { OperationFailure } from "./operations.ts";
import type { ConnectionErrorCode } from "./session.ts";

export type Tone = "info" | "success" | "warning" | "error";

export interface Notice {
  readonly tone: Tone;
  readonly title: string;
  /** Paragraphs. */
  readonly body: readonly string[];
  /** Things for the user to do, shown as a numbered list. */
  readonly steps: readonly string[];
}

export type Operation = "install" | "uninstall";

/** The Thing Labs flasher, for devices that are not on the required firmware yet. */
export const FLASHER_URL = "https://terbium.app";
/** The USB product name the Car Thing shows up under once Refrain is installed. */
export const INSTALLED_DEVICE_NAME = "Car Thing (Refrain)";
/** How long to wait after `reboot`. On the one unit measured, ADB was back after about 16 seconds. */
const RESTART_WAIT = "about half a minute";

const BUSY_STEPS: readonly string[] = [
  "Run `adb kill-server` in a terminal.",
  "Quit DeskThing.",
  "Unplug the Car Thing, plug it back in, then press Connect again.",
];

function notice(tone: Tone, title: string, body: readonly string[], steps: readonly string[] = []): Notice {
  return { tone, title, body, steps };
}

/** Text that came from the device, made safe to sit in a sentence: it can never turn into code or a link. */
function plain(text: string): string {
  return text.replaceAll("`", "'").replaceAll("[", "(").replaceAll("]", ")");
}

/** Device output, quoted inside a sentence. */
function quote(text: string): string {
  return `“${plain(text)}”`;
}

/** Shows a command as inline code, or quoted when it contains a backtick itself. */
function code(text: string): string {
  return text.includes("`") ? quote(text) : `\`${text}\``;
}

export function unsupportedBrowser(): Notice {
  return notice("error", "This browser can't talk to USB devices", [
    "The installer reaches the Car Thing over WebUSB, which this browser does not provide. Open this page in Chrome, Edge or Brave on a desktop computer.",
  ]);
}

export function insecureContext(): Notice {
  return notice("error", "This page needs a secure connection", [
    "Browsers only allow WebUSB on pages served over HTTPS (or from localhost). Open the site over https:// in Chrome, Edge or Brave on a desktop computer.",
  ]);
}

export function notPublished(): Notice {
  return notice("info", "Firmware bundle not published yet", [
    "The installer stays switched off until a firmware bundle is published on this site. There is nothing to fix on your side.",
  ]);
}

export function bundleProblem(code: Exclude<BundleErrorCode, "not-published">): Notice {
  switch (code) {
    case "manifest-unavailable":
      return notice("error", "Couldn't load the firmware manifest", [
        "The page could not download the firmware manifest from this site. Check your internet connection, then try again.",
      ]);
    case "manifest-invalid":
      return notice("error", "The firmware manifest on this site is not valid", [
        "The installer is switched off because it cannot trust the manifest. This is a problem with the site, not with your Car Thing. The log below lists what is wrong.",
      ]);
    case "payload-unavailable":
      return notice("error", "Couldn't download the firmware bundle", [
        "The download from this site failed or was cut short. Check your internet connection, then try again.",
      ]);
    case "payload-mismatch":
      return notice("error", "The firmware bundle failed verification", [
        "The file this site served does not match the size and SHA-256 checksum in its manifest, so the installer will not use it. Nothing was sent to your Car Thing.",
        "Try again in a moment. If it keeps failing, the site is probably being updated.",
      ]);
  }
}

export function installerCodeFailed(): Notice {
  return notice("error", "Couldn't load the installer", [
    "Part of this page failed to download. Check your internet connection and reload the page.",
  ]);
}

export function chooserFailed(): Notice {
  return notice("error", "The browser didn't open its device list", [
    "Press Connect again. If it keeps happening, reload the page. The log below has the details.",
  ]);
}

export function chooserDismissed(manifest: FirmwareManifest): Notice {
  return notice("info", "No device selected", [
    "Press Connect again and pick your Car Thing in the browser's device list.",
    `Not in the list? Check the USB cable and wait until the Car Thing has finished starting up. A Car Thing without ADB-enabled firmware (a factory-stock unit, for example) is never listed: it needs the ${manifest.requires.firmware} firmware first, see “Before you start”.`,
  ]);
}

export function connectionFailed(code: ConnectionErrorCode): Notice {
  switch (code) {
    case "busy":
      return notice(
        "error",
        "Something else is using the Car Thing",
        [
          "The browser found the device but could not claim its ADB interface. That happens when a local adb server or DeskThing is holding it.",
        ],
        BUSY_STEPS,
      );
    case "no-response":
      return notice(
        "error",
        "The Car Thing did not answer",
        ["The USB connection opened, but the device did not complete the ADB handshake."],
        [
          "Unplug the Car Thing and plug it back in.",
          "Wait until it has finished starting up, then press Connect again.",
        ],
      );
    case "disconnected":
      return notice("error", "The Car Thing was disconnected", [
        "The connection dropped while it was being opened. Check the cable, then press Connect again.",
      ]);
    case "failed":
      return notice(
        "error",
        "Couldn't connect to the Car Thing",
        [
          "The browser reported an error while opening the device; the log below has the details. Most often another program is holding the ADB interface.",
        ],
        BUSY_STEPS,
      );
  }
}

export function identifyFailed(connectionLost: boolean): Notice {
  return notice("error", "Couldn't identify the device", [
    connectionLost
      ? "The device stopped answering during the version checks."
      : "The device did not answer the version checks as expected. The log below has the details.",
    "Nothing was installed. Unplug the Car Thing, plug it back in, and press Connect again.",
  ]);
}

function unsupportedReason(
  reason: Exclude<Support, { ok: true }>["reason"],
  identity: DeviceIdentity,
  manifest: FirmwareManifest,
): string {
  const { firmware, kernel } = manifest.requires;
  if (reason === "kernel") {
    return `It reports kernel ${plain(identity.kernel)}. Refrain's kernel modules only load on kernel ${kernel}, the one in the ${firmware} firmware.`;
  }
  return `Its firmware has no \`${GADGET_SCRIPT_PATH}\`, the USB start-up script of the ${firmware} firmware that Refrain builds on.`;
}

/** The device failed the up-front checks. Nothing is run on it. */
export function unsupportedDevice(
  reason: Exclude<Support, { ok: true }>["reason"],
  identity: DeviceIdentity,
  manifest: FirmwareManifest,
): Notice {
  const { firmware } = manifest.requires;
  if (identity.installedVersion !== null) {
    return notice("warning", "Refrain can't be installed on this device as it is", [
      unsupportedReason(reason, identity, manifest),
      `Refrain ${plain(identity.installedVersion)} is on it, so you can still uninstall it. To install again, flash the ${firmware} firmware with [terbium.app](${FLASHER_URL}) first.`,
    ]);
  }
  return notice("error", `This device needs the ${firmware} firmware first`, [
    unsupportedReason(reason, identity, manifest),
    `Flash the ${firmware} firmware with [terbium.app](${FLASHER_URL}), then come back and connect again. Nothing was changed on this device.`,
  ]);
}

export function connected(identity: DeviceIdentity, manifest: FirmwareManifest): Notice {
  if (identity.installedVersion === null) {
    return notice("success", "Car Thing connected and ready", [
      "Refrain is not installed on it yet. Installing copies the firmware bundle over USB, runs the installer on the device, then restarts the Car Thing.",
    ]);
  }
  const comparison =
    identity.installedVersion === manifest.version
      ? "That is the version on this site: you can reinstall it or uninstall it."
      : `This site has ${manifest.version}: you can update to it or uninstall Refrain.`;
  return notice("success", "Car Thing connected", [
    `Refrain ${plain(identity.installedVersion)} is installed on it. ${comparison}`,
  ]);
}

export function working(operation: Operation): Notice {
  return notice("info", operation === "install" ? "Installing Refrain" : "Uninstalling Refrain", [
    "Keep the Car Thing plugged in and this tab open until it finishes.",
  ]);
}

export function operationFailed(operation: Operation, failure: OperationFailure): Notice {
  const noun = operation === "install" ? "install" : "uninstall";
  const script = operation === "install" ? "installer" : "uninstaller";

  switch (failure.kind) {
    case "connection-lost":
      return notice("error", `The connection was lost during the ${noun}`, [
        failure.stage === "transfer"
          ? "The Car Thing stopped answering while the firmware bundle was being copied. Plug it back in, press Connect and run the install again."
          : `The Car Thing stopped answering while the ${script} was running. Plug it back in and press Connect to see what state it is in before trying again.`,
      ]);
    case "transfer-failed":
      return notice("error", "Couldn't copy the firmware bundle to the Car Thing", [
        "The device did not accept the file, so nothing was installed. The log below has the details.",
      ]);
    case "command-failed":
      return notice("error", `The ${noun} stopped at a preparation step`, [
        `${code(failure.command)} exited with code ${failure.exitCode}${
          failure.lastLine === null ? "." : ` and said: ${quote(failure.lastLine)}`
        }`,
        `The commands after it, including the ${script} itself, were not run. The full output is in the log below.`,
      ]);
    case "reported":
      return notice("error", `The ${script} on the Car Thing reported a problem`, [
        failure.reason === null ? "It did not give a reason." : `It said: ${quote(failure.reason)}`,
        "The full output is in the log below.",
      ]);
    case "no-marker":
      return notice("error", `The ${noun} did not finish`, [
        `The ${script} on the Car Thing ended without reporting success (exit code ${failure.exitCode}).${
          failure.lastLine === null ? "" : ` Its last line was: ${quote(failure.lastLine)}`
        }`,
        "The full output is in the log below.",
      ]);
  }
}

/** The operation succeeded and the device was told to restart. */
export function finished(operation: Operation, manifest: FirmwareManifest, restarted: boolean): Notice {
  const what = operation === "install" ? `Refrain ${manifest.version} is installed` : "Refrain was uninstalled";
  if (!restarted) {
    return notice("warning", `${what}, but the Car Thing did not restart`, [
      operation === "install"
        ? "Unplug the Car Thing and plug it back in to restart it. Refrain starts after that."
        : "Unplug the Car Thing and plug it back in to restart it.",
    ]);
  }
  const restarting = `The Car Thing is restarting now; give it ${RESTART_WAIT}. It drops off this page while it does, which is expected.`;
  return notice(
    "success",
    what,
    operation === "install"
      ? [
          restarting,
          `To confirm the result, press Check installation once it is back and pick “${INSTALLED_DEVICE_NAME}” in the browser's device list.`,
        ]
      : [restarting],
  );
}

export function disconnected(): Notice {
  return notice("warning", "The Car Thing was disconnected", ["Plug it back in and press Connect to carry on."]);
}
