/**
 * Demo mode: the real installer UI driven by a scripted, fake Car Thing.
 *
 * Development only. `main.ts` loads this file solely when the page runs under
 * `npm run dev` with a `?demo=<scenario>` query, and that branch is removed
 * from production builds. It exists so every state of the installer can be
 * looked at and clicked through without a device.
 *
 *   ?demo=ok           fresh device, install succeeds
 *   ?demo=installed    this version is already installed (reinstall / uninstall)
 *   ?demo=outdated     an older version is installed (update / uninstall)
 *   ?demo=busy         the ADB interface is held by another program
 *   ?demo=silent       the device never completes the ADB handshake
 *   ?demo=cancel       the device chooser is dismissed
 *   ?demo=kernel       wrong kernel
 *   ?demo=stock        no USB gadget script (not the Thing Labs firmware)
 *   ?demo=fail         the installer prints its failure marker
 *   ?demo=nomarker     the installer dies without printing a marker
 *   ?demo=tar          unpacking the bundle fails
 *   ?demo=unplug       the cable is pulled while the installer runs
 *   ?demo=noreboot     the device refuses to restart
 *   ?demo=unpublished  placeholder manifest
 *   ?demo=missing      manifest published, payload file missing
 *   ?demo=mismatch     payload does not match the manifest
 *   ?demo=offline      the manifest cannot be downloaded
 *   ?demo=nousb        browser without WebUSB
 */
import { BundleError } from "./bundle.ts";
import type { InstallerDeps } from "./controller.ts";
import { createFakeCarThing, FakeConnector } from "./fake-session.ts";
import type { FakeCarThingOptions, FakeSession } from "./fake-session.ts";
import { exampleManifest } from "./fixtures.ts";
import type { FirmwareManifest } from "./manifest.ts";
import { INSTALLED_DEVICE_NAME } from "./messages.ts";
import type { PayloadBytes } from "./payload.ts";
import { ConnectionError } from "./session.ts";
import type { DeviceConnector } from "./session.ts";

const STEP_DELAY_MS = 220;
/** A made-up USB product name for a device that does not have Refrain on it yet. */
const STOCK_DEVICE_NAME = "Superbird";

/** The example manifest, with the size of a real bundle so the progress bars have something to show. */
const DEMO_MANIFEST: FirmwareManifest = exampleManifest({ size: 2_443_768 });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDemoDeps(scenario: string, confirmUninstall: InstallerDeps["confirmUninstall"]): InstallerDeps {
  const manifest: FirmwareManifest =
    scenario === "unpublished" ? { ...DEMO_MANIFEST, size: 0, sha256: "" } : DEMO_MANIFEST;
  const [, tar = "", install = ""] = manifest.install.commands;

  let installed: string | null = scenario === "installed" ? "0.1.0" : scenario === "outdated" ? "0.0.9" : null;
  let lastSession: FakeSession | null = null;

  const deviceOptions = (): FakeCarThingOptions => {
    const base: FakeCarThingOptions = { stepDelayMs: STEP_DELAY_MS, installedVersion: installed, chunkSize: 24 };
    switch (scenario) {
      case "kernel":
        return { ...base, kernel: "4.9.113-g1234abcd" };
      case "stock":
        return { ...base, hasGadgetScript: false };
      case "fail":
        return {
          ...base,
          install: {
            output: `${manifest.install.failure} not enough free space on the system partition (812 kB free, 6204 kB needed)\n`,
            exitCode: 1,
          },
        };
      case "nomarker":
        return { ...base, install: { output: "refrain: copying files\ncp: write error: No space left on device\n", exitCode: 1 } };
      case "tar":
        return {
          ...base,
          overrides: { [tar]: { output: "tar: short read\ntar: Error is not recoverable: exiting now\n", exitCode: 1 } },
        };
      case "unplug":
        return { ...base, install: { output: "refrain: copying files\nrefrain: configuring serv", exitCode: null } };
      case "noreboot":
        return { ...base, rebootError: new Error("reboot: Operation not permitted") };
      default:
        return base;
    }
  };

  /** Takes over what the previous session did to the pretend device. */
  const settle = (): void => {
    if (lastSession === null || (!lastSession.rebootRequested && !lastSession.closed)) return;
    if (lastSession.commands.includes(install) && scenario !== "fail" && scenario !== "nomarker") {
      installed = manifest.version;
    }
    if (lastSession.commands.some((cmd) => manifest.uninstall.commands.includes(cmd))) installed = null;
    lastSession = null;
  };

  const fake = new FakeConnector({
    stepDelayMs: 500,
    serial: "DEMO0001",
    ...(scenario === "cancel" ? { cancel: true } : {}),
    ...(scenario === "busy"
      ? { openError: new ConnectionError("busy", "NetworkError: Failed to execute 'claimInterface' on 'USBDevice': Unable to claim interface.") }
      : {}),
    ...(scenario === "silent"
      ? { openError: new ConnectionError("no-response", "No answer to the ADB handshake within 15 s.") }
      : {}),
    session: () => {
      lastSession = createFakeCarThing(manifest, deviceOptions());
      return lastSession;
    },
  });

  // With Refrain on it, the device comes back from its restart under another name.
  const connector: DeviceConnector = {
    request: () => {
      settle();
      fake.options = { ...fake.options, name: installed === null ? STOCK_DEVICE_NAME : INSTALLED_DEVICE_NAME };
      return fake.request();
    },
  };

  return {
    environment: { hasWebUsb: scenario !== "nousb", isSecureContext: true },
    confirmUninstall,
    identifyTimeoutMs: 20_000,
    getConnector: () => Promise.resolve(connector),
    loadManifest: async () => {
      await sleep(400);
      if (scenario === "offline") {
        throw new BundleError("manifest-unavailable", "The firmware manifest could not be downloaded.", [
          "GET /firmware/manifest.json failed: TypeError: Failed to fetch",
        ]);
      }
      return manifest;
    },
    loadPayload: async (current, onProgress): Promise<PayloadBytes> => {
      const steps = 12;
      for (let step = 1; step <= steps; step++) {
        await sleep(120);
        onProgress(Math.round((current.size * step) / steps), current.size);
      }
      if (scenario === "missing") {
        throw new BundleError("not-published", "The firmware bundle named in the manifest is not on this site.", [
          `GET /firmware/${current.file} returned HTTP 404`,
        ]);
      }
      if (scenario === "mismatch") {
        throw new BundleError("payload-mismatch", "The firmware bundle does not match its manifest.", [
          `SHA-256 mismatch: the manifest says ${current.sha256}, the download hashes to 0000…`,
        ]);
      }
      // Stand-in bytes: the fake device does not unpack anything.
      return new Uint8Array(current.size);
    },
  };
}
