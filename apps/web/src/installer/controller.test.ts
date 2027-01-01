import { describe, expect, it } from "vitest";

import { BundleError } from "./bundle.ts";
import { Installer } from "./controller.ts";
import type { InstallerDeps, InstallerState, LogEntry, StepId, StepStatus } from "./controller.ts";
import { createFakeCarThing, FakeConnector } from "./fake-session.ts";
import type { FakeCarThingOptions, FakeConnectorOptions, FakeSession } from "./fake-session.ts";
import { exampleManifest, placeholderManifest } from "./fixtures.ts";
import type { FirmwareManifest } from "./manifest.ts";
import type { PayloadBytes } from "./payload.ts";
import { ConnectionError } from "./session.ts";
import type { DeviceSession } from "./session.ts";

const PAYLOAD: PayloadBytes = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);
const IDENTIFY_COMMANDS = ["uname -r", "test -e /etc/init.d/S49usbgadget", "cat /usr/share/refrain/VERSION 2>/dev/null"];
const INSTALL_COMMANDS = ["rm -rf /tmp/refrain", "tar -xzf /tmp/refrain.tar.gz -C /tmp", "sh /tmp/refrain/install.sh"];
const UNINSTALL_COMMANDS = ["sh /usr/share/refrain/uninstall.sh"];

interface SetupOptions {
  manifest?: FirmwareManifest;
  environment?: Partial<InstallerDeps["environment"]>;
  /** Options for the fake Car Thing; a function receives how many sessions were opened before. */
  device?: FakeCarThingOptions | ((sessionsBefore: number) => FakeCarThingOptions);
  connector?: FakeConnectorOptions;
  loadManifest?: InstallerDeps["loadManifest"];
  loadPayload?: InstallerDeps["loadPayload"];
  /** What the user answers when asked to confirm an uninstall. Default: yes. */
  confirm?: boolean;
  identifyTimeoutMs?: number;
}

function setup(options: SetupOptions = {}) {
  const manifest = options.manifest ?? exampleManifest();
  const sessions: FakeSession[] = [];
  const log: LogEntry[] = [];
  const confirmations: string[] = [];
  let payloadDownloads = 0;

  const connector = new FakeConnector({
    session: () => {
      const deviceOptions = typeof options.device === "function" ? options.device(sessions.length) : options.device;
      const session = createFakeCarThing(manifest, deviceOptions);
      sessions.push(session);
      return session;
    },
    ...options.connector,
  });

  const installer = new Installer({
    environment: { hasWebUsb: true, isSecureContext: true, ...options.environment },
    loadManifest: options.loadManifest ?? (() => Promise.resolve(manifest)),
    loadPayload: (current, onProgress) => {
      payloadDownloads += 1;
      if (options.loadPayload !== undefined) return options.loadPayload(current, onProgress);
      onProgress(4, 8);
      onProgress(8, 8);
      return Promise.resolve(PAYLOAD);
    },
    getConnector: () => Promise.resolve(connector),
    confirmUninstall: (installedVersion) => {
      confirmations.push(installedVersion);
      return Promise.resolve(options.confirm ?? true);
    },
    ...(options.identifyTimeoutMs === undefined ? {} : { identifyTimeoutMs: options.identifyTimeoutMs }),
  });
  installer.onLog((entry) => log.push(entry));

  return {
    installer,
    connector,
    sessions,
    log,
    confirmations,
    manifest,
    payloadDownloads: () => payloadDownloads,
    /** Loads the manifest and the payload: the state a visitor sees with the installer on screen. */
    async ready() {
      installer.prepare();
      await installer.start();
    },
    state: () => installer.getState(),
    session(index = 0): FakeSession {
      const session = sessions[index];
      if (session === undefined) throw new Error(`No session #${index} was opened`);
      return session;
    },
  };
}

function statuses(state: InstallerState): Partial<Record<StepId, StepStatus>> {
  return Object.fromEntries(state.steps.map((step) => [step.id, step.status]));
}

function labels(state: InstallerState): string[] {
  return state.actions.map((action) => (action.disabled ? `(${action.label})` : action.label));
}

/** Resolves once the installer reaches a state that satisfies `predicate`. */
function until(installer: Installer, predicate: (state: InstallerState) => boolean): Promise<InstallerState> {
  return new Promise((resolve) => {
    if (predicate(installer.getState())) {
      resolve(installer.getState());
      return;
    }
    const stop = installer.subscribe((state) => {
      if (predicate(state)) {
        stop();
        resolve(state);
      }
    });
  });
}

describe("Installer: loading the firmware", () => {
  it("checks the browser, loads the manifest, then verifies the payload", async () => {
    const context = setup();
    await context.ready();

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ browser: "done", bundle: "done", select: "active", connect: "pending" });
    expect(state.manifest?.version).toBe("0.1.0");
    expect(labels(state)).toEqual(["Connect Car Thing"]);
    expect(state.notice).toBeNull();
    expect(context.payloadDownloads()).toBe(1);
  });

  it("does not download the payload until the installer is about to be seen", async () => {
    const context = setup();
    await context.installer.start();

    expect(context.state().phase).toBe("preparing");
    expect(context.payloadDownloads()).toBe(0);
    expect(labels(context.state())).toEqual(["(Connect Car Thing)"]);

    context.installer.prepare();
    await until(context.installer, (state) => state.phase === "ready");
    expect(context.payloadDownloads()).toBe(1);
  });

  it("shows download progress on the firmware step", async () => {
    const seen: (number | null)[] = [];
    const context = setup();
    context.installer.subscribe((state) => {
      const bundle = state.steps.find((step) => step.id === "bundle");
      if (bundle?.status === "active" && bundle.progress !== null) seen.push(bundle.progress);
    });
    await context.ready();

    expect(seen).toEqual([0, 0.5, 1]);
  });

  it("explains a browser without WebUSB and stays off, but still shows the version", async () => {
    const context = setup({ environment: { hasWebUsb: false } });
    await context.ready();

    const state = context.state();
    expect(state.phase).toBe("unsupported");
    expect(statuses(state)).toMatchObject({ browser: "failed", bundle: "pending" });
    expect(state.notice?.title).toBe("This browser can't talk to USB devices");
    expect(state.notice?.body.join(" ")).toContain("Chrome, Edge or Brave on a desktop computer");
    expect(state.actions).toEqual([]);
    expect(state.manifest?.version).toBe("0.1.0");
    expect(context.payloadDownloads()).toBe(0);
  });

  it("explains an insecure page", async () => {
    const context = setup({ environment: { isSecureContext: false } });
    await context.ready();

    expect(context.state().phase).toBe("unsupported");
    expect(context.state().notice?.title).toBe("This page needs a secure connection");
  });

  it("says the firmware is not published yet for a placeholder manifest", async () => {
    const context = setup({ manifest: placeholderManifest() });
    await context.ready();

    const state = context.state();
    expect(state.phase).toBe("unpublished");
    expect(state.notice?.title).toBe("Firmware bundle not published yet");
    expect(labels(state)).toEqual(["(Connect Car Thing)"]);
    expect(context.payloadDownloads()).toBe(0);

    await context.installer.run("connect");
    expect(context.connector.requests).toBe(0);
  });

  it("says the firmware is not published yet when the payload file is missing", async () => {
    const context = setup({
      loadPayload: () => Promise.reject(new BundleError("not-published", "The firmware bundle is not on this site.")),
    });
    await context.ready();

    expect(context.state().phase).toBe("unpublished");
    expect(context.state().notice?.title).toBe("Firmware bundle not published yet");
  });

  it("says the firmware is not published yet when there is no manifest at all", async () => {
    const context = setup({
      loadManifest: () => Promise.reject(new BundleError("not-published", "No firmware manifest is published.")),
    });
    await context.ready();

    expect(context.state().phase).toBe("unpublished");
    expect(context.state().manifest).toBeNull();
  });

  it("refuses a payload that fails verification, and recovers on retry", async () => {
    let attempt = 0;
    const context = setup({
      loadPayload: () => {
        attempt += 1;
        return attempt === 1
          ? Promise.reject(
              new BundleError("payload-mismatch", "The firmware bundle does not match its manifest.", [
                "SHA-256 mismatch: the manifest says aaaa, the download hashes to bbbb.",
              ]),
            )
          : Promise.resolve(PAYLOAD);
      },
    });
    await context.ready();

    let state = context.state();
    expect(state.phase).toBe("bundle-error");
    expect(statuses(state)).toMatchObject({ bundle: "failed" });
    expect(state.notice?.title).toBe("The firmware bundle failed verification");
    expect(state.notice?.body.join(" ")).toContain("Nothing was sent to your Car Thing");
    expect(labels(state)).toEqual(["Try again"]);
    expect(context.log.map((entry) => entry.text).join("\n")).toContain("SHA-256 mismatch");

    await context.installer.run("connect");
    expect(context.connector.requests).toBe(0);

    await context.installer.run("retry");
    state = context.state();
    expect(state.phase).toBe("ready");
    expect(state.notice).toBeNull();
  });

  it("switches off on an invalid manifest and logs what is wrong with it", async () => {
    const context = setup({
      loadManifest: () =>
        Promise.reject(
          new BundleError("manifest-invalid", "The firmware manifest is not valid.", [`"size" must be a number, but it is a string.`]),
        ),
    });
    await context.ready();

    expect(context.state().phase).toBe("bundle-error");
    expect(context.state().notice?.title).toBe("The firmware manifest on this site is not valid");
    expect(context.log).toContainEqual({ kind: "error", text: `"size" must be a number, but it is a string.` });
  });
});

describe("Installer: connecting", () => {
  it("connects, identifies the device and offers to install", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("connected");
    expect(statuses(state)).toMatchObject({ select: "done", connect: "done", identify: "done", transfer: "pending" });
    expect(state.device).toEqual({
      name: "Superbird",
      serial: "FAKE0000",
      identity: { kernel: "4.9.113", hasGadgetScript: true, installedVersion: null },
      support: { ok: true },
    });
    expect(labels(state)).toEqual(["Install Refrain 0.1.0", "Disconnect"]);
    expect(state.notice?.tone).toBe("success");
    expect(state.showNextSteps).toBe(false);
    expect(context.session().commands).toEqual(IDENTIFY_COMMANDS);
  });

  it("goes back to waiting when the device chooser is dismissed", async () => {
    const context = setup({ connector: { cancel: true } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(state.notice?.title).toBe("No device selected");
    expect(statuses(state)).toMatchObject({ select: "active", connect: "pending" });
    expect(context.connector.opens).toBe(0);
    expect(labels(state)).toEqual(["Connect Car Thing"]);
  });

  it("gives the adb fix when another program holds the ADB interface", async () => {
    const context = setup({
      connector: { openError: new ConnectionError("busy", "NetworkError: Unable to claim interface.") },
    });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ select: "done", connect: "failed" });
    expect(state.notice?.title).toBe("Something else is using the Car Thing");
    expect(state.notice?.steps).toEqual([
      "Run `adb kill-server` in a terminal.",
      "Quit DeskThing.",
      "Unplug the Car Thing, plug it back in, then press Connect again.",
    ]);
    // The raw browser error goes to the log, not into the notice.
    expect(JSON.stringify(state.notice)).not.toContain("NetworkError");
    expect(context.log.map((entry) => entry.text).join("\n")).toContain("NetworkError: Unable to claim interface.");
    expect(state.device).toBeNull();
  });

  it("reports a device that does not complete the handshake", async () => {
    const context = setup({ connector: { openError: new ConnectionError("no-response", "No answer within 15 s.") } });
    await context.ready();
    await context.installer.run("connect");

    expect(context.state().notice?.title).toBe("The Car Thing did not answer");
  });

  it("reports a browser error from the chooser without leaking it into the notice", async () => {
    const context = setup({ connector: { requestError: new Error("SecurityError: Must be handling a user gesture") } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ select: "failed" });
    expect(state.notice?.title).toBe("The browser didn't open its device list");
    expect(JSON.stringify(state.notice)).not.toContain("SecurityError");
  });

  it("turns away a device on the wrong kernel without running anything on it", async () => {
    const context = setup({ device: { kernel: "4.9.113-g1234abcd" } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ identify: "failed", transfer: "pending" });
    expect(state.notice?.tone).toBe("error");
    expect(state.notice?.title).toBe("This device needs the Thing Labs 8.9.2 firmware first");
    expect(state.notice?.body[0]).toContain("kernel 4.9.113-g1234abcd");
    expect(state.notice?.body[1]).toContain("[terbium.app](https://terbium.app)");
    expect(state.notice?.body[1]).toContain("Nothing was changed on this device.");
    expect(labels(state)).toEqual(["Connect Car Thing"]);

    const session = context.session();
    expect(session.commands).toEqual(IDENTIFY_COMMANDS);
    expect(session.pushes).toEqual([]);
    expect(session.closed).toBe(true);

    // The install action is not offered, and asking for it anyway does nothing.
    await context.installer.run("install");
    expect(session.commands).toEqual(IDENTIFY_COMMANDS);
    expect(session.pushes).toEqual([]);
  });

  it("turns away a firmware without the USB gadget script", async () => {
    const context = setup({ device: { hasGadgetScript: false } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(state.notice?.title).toBe("This device needs the Thing Labs 8.9.2 firmware first");
    expect(state.notice?.body[0]).toContain("`/etc/init.d/S49usbgadget`");
    expect(context.session().pushes).toEqual([]);
  });

  it("shows the installed version and offers reinstall and uninstall", async () => {
    const context = setup({ device: { installedVersion: "0.1.0" } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("connected");
    expect(state.device?.identity?.installedVersion).toBe("0.1.0");
    expect(labels(state)).toEqual(["Reinstall/Update", "Uninstall Refrain", "Disconnect"]);
    expect(state.notice?.body[0]).toContain("Refrain 0.1.0 is installed on it.");
    expect(state.steps.find((step) => step.id === "identify")?.detail).toBe("Kernel 4.9.113 · Refrain installed: 0.1.0");
    expect(state.showNextSteps).toBe(true);
  });

  it("says when the site has a newer version than the device", async () => {
    const context = setup({ device: { installedVersion: "0.0.9" } });
    await context.ready();
    await context.installer.run("connect");

    expect(context.state().notice?.body[0]).toBe(
      "Refrain 0.0.9 is installed on it. This site has 0.1.0: you can update to it or uninstall Refrain.",
    );
    expect(labels(context.state())).toContain("Reinstall/Update");
  });

  it("still lets an unsupported device with Refrain on it be uninstalled, but not installed", async () => {
    const context = setup({ device: { hasGadgetScript: false, installedVersion: "0.1.0" } });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("connected");
    expect(state.notice?.tone).toBe("warning");
    expect(labels(state)).toEqual(["Uninstall Refrain", "Disconnect"]);

    await context.installer.run("install");
    expect(context.session().pushes).toEqual([]);
  });

  it("gives up on a device that never answers the version checks", async () => {
    let closed = false;
    const silent: DeviceSession = {
      shell: () => new Promise(() => undefined),
      push: () => Promise.resolve(),
      reboot: () => Promise.resolve(),
      close: () => {
        closed = true;
        return Promise.resolve();
      },
      disconnected: new Promise(() => undefined),
    };
    const context = setup({ connector: { session: () => silent }, identifyTimeoutMs: 20 });
    await context.ready();
    await context.installer.run("connect");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ identify: "failed" });
    expect(state.notice?.title).toBe("Couldn't identify the device");
    expect(closed).toBe(true);
  });

  it("notices when the device is unplugged while it waits", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");

    context.session().unplug();
    const state = await until(context.installer, (current) => current.phase === "ready");

    expect(state.notice?.title).toBe("The Car Thing was disconnected");
    expect(state.device).toBeNull();
    expect(statuses(state)).toMatchObject({ select: "active", connect: "pending", identify: "pending" });
  });

  it("releases the device on Disconnect", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("disconnect");

    expect(context.state().phase).toBe("ready");
    expect(context.state().notice).toBeNull();
    expect(context.session().closed).toBe(true);
  });

  it("ignores a second click while the first is still being handled", async () => {
    const context = setup();
    await context.ready();

    await Promise.all([context.installer.run("connect"), context.installer.run("connect")]);

    expect(context.connector.requests).toBe(1);
    expect(context.sessions).toHaveLength(1);
  });
});

describe("Installer: installing", () => {
  it("installs, restarts the device and says what to do next", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("finished");
    expect(state.operation).toBe("install");
    expect(statuses(state)).toEqual({
      browser: "done",
      bundle: "done",
      select: "done",
      connect: "done",
      identify: "done",
      transfer: "done",
      run: "done",
      restart: "done",
    });
    expect(state.notice?.tone).toBe("success");
    expect(state.notice?.title).toBe("Refrain 0.1.0 is installed");
    expect(state.notice?.body[0]).toContain("give it about half a minute");
    expect(state.notice?.body[1]).toContain("pick “Car Thing (Refrain)”");
    expect(state.showNextSteps).toBe(true);
    expect(labels(state)).toEqual(["Check installation"]);
    expect(state.busy).toBe(false);

    // Everything that was done to the device, and nothing else.
    const session = context.session();
    expect(session.commands).toEqual([...IDENTIFY_COMMANDS, ...INSTALL_COMMANDS]);
    expect(session.pushes).toEqual([{ path: "/tmp/refrain.tar.gz", data: PAYLOAD }]);
    expect(session.rebootRequested).toBe(true);
    expect(session.closed).toBe(true);
  });

  it("logs each command and each line the device prints", async () => {
    const context = setup({ device: { chunkSize: 7 } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const commands = context.log.filter((entry) => entry.kind === "command").map((entry) => entry.text);
    expect(commands).toEqual([...IDENTIFY_COMMANDS, ...INSTALL_COMMANDS, "reboot"]);

    const output = context.log.filter((entry) => entry.kind === "output").map((entry) => entry.text);
    expect(output).toEqual([
      "4.9.113",
      "refrain: copying files",
      "refrain: configuring services",
      "refrain: installing the USB script",
      "REFRAIN_INSTALL_OK 0.1.0",
    ]);
    // The exit-status trailer never reaches the log.
    expect(context.log.map((entry) => entry.text).join("\n")).not.toContain("__RC");
  });

  it("shows copy progress and the running command while it works", async () => {
    const details: string[] = [];
    const context = setup();
    await context.ready();
    await context.installer.run("connect");
    context.installer.subscribe((state) => {
      if (state.phase !== "working") return;
      const active = state.steps.find((step) => step.status === "active");
      if (active?.detail != null && details.at(-1) !== active.detail) details.push(active.detail);
    });
    await context.installer.run("install");

    expect(details).toContain("4 B of 8 B");
    expect(details).toContain("Command 2 of 3: tar -xzf /tmp/refrain.tar.gz -C /tmp");
    expect(details.at(-1)).toBe("Sending the restart command…");
  });

  it("shows the installer's own reason when it reports a failure, and keeps the device connected", async () => {
    const context = setup({
      device: {
        install: { output: "REFRAIN_INSTALL_FAILED module vermagic does not match this kernel\n", exitCode: 1 },
      },
    });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("failed");
    expect(statuses(state)).toMatchObject({ transfer: "done", run: "failed", restart: "pending" });
    expect(state.notice?.title).toBe("The installer on the Car Thing reported a problem");
    expect(state.notice?.body[0]).toBe("It said: “module vermagic does not match this kernel”");
    expect(labels(state)).toEqual(["Try again", "Disconnect"]);
    expect(state.showNextSteps).toBe(false);

    const session = context.session();
    expect(session.rebootRequested).toBe(false);
    expect(session.closed).toBe(false);

    // "Try again" runs the same install again on the same connection.
    await context.installer.run("install");
    expect(session.commands).toEqual([...IDENTIFY_COMMANDS, ...INSTALL_COMMANDS, ...INSTALL_COMMANDS]);
    expect(session.pushes).toHaveLength(2);
  });

  it("fails when the installer never prints its success marker", async () => {
    const context = setup({ device: { install: { output: "refrain: copying files\n", exitCode: 0 } } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("failed");
    expect(state.notice?.title).toBe("The install did not finish");
    expect(state.notice?.body[0]).toContain("ended without reporting success (exit code 0)");
    expect(state.notice?.body[0]).toContain("“refrain: copying files”");
    expect(context.session().rebootRequested).toBe(false);
  });

  it("stops when unpacking fails and names the command", async () => {
    const context = setup({
      device: { overrides: { [INSTALL_COMMANDS[1] as string]: { output: "tar: short read\n", exitCode: 1 } } },
    });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("failed");
    expect(state.notice?.title).toBe("The install stopped at a preparation step");
    expect(state.notice?.body[0]).toBe("`tar -xzf /tmp/refrain.tar.gz -C /tmp` exited with code 1 and said: “tar: short read”");
    expect(context.session().commands).toEqual([...IDENTIFY_COMMANDS, ...INSTALL_COMMANDS.slice(0, 2)]);
  });

  it("reports a cable pulled while the installer runs and lets go of the device", async () => {
    const context = setup({ device: { install: { output: "refrain: installing mod", exitCode: null } } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("ready");
    expect(statuses(state)).toMatchObject({ run: "failed" });
    expect(state.notice?.title).toBe("The connection was lost during the install");
    expect(state.device).toBeNull();
    expect(labels(state)).toEqual(["Connect Car Thing"]);
    expect(context.session().closed).toBe(true);
  });

  it("reports a file the device will not accept", async () => {
    const context = setup({ device: { pushError: new Error("The device rejected /tmp/refrain.tar.gz: No space left on device") } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("failed");
    expect(statuses(state)).toMatchObject({ transfer: "failed", run: "pending" });
    expect(state.notice?.title).toBe("Couldn't copy the firmware bundle to the Car Thing");
    expect(context.log).toContainEqual({
      kind: "error",
      text: "Error: The device rejected /tmp/refrain.tar.gz: No space left on device",
    });
    expect(context.session().commands).toEqual(IDENTIFY_COMMANDS);
  });

  it("says so when the device will not restart after a successful install", async () => {
    const context = setup({ device: { rebootError: new Error("reboot: Operation not permitted") } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");

    const state = context.state();
    expect(state.phase).toBe("finished");
    expect(statuses(state)).toMatchObject({ run: "done", restart: "failed" });
    expect(state.notice?.tone).toBe("warning");
    expect(state.notice?.title).toBe("Refrain 0.1.0 is installed, but the Car Thing did not restart");
    expect(state.notice?.body[0]).toContain("Unplug the Car Thing and plug it back in");
    expect(state.showNextSteps).toBe(true);
    expect(context.session().closed).toBe(true);
  });

  it("confirms the result when the device is connected again after the restart", async () => {
    const context = setup({ device: (sessionsBefore) => (sessionsBefore === 0 ? {} : { installedVersion: "0.1.0" }) });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");
    await context.installer.run("connect"); // "Check installation"

    const state = context.state();
    expect(context.connector.requests).toBe(2);
    expect(state.phase).toBe("connected");
    expect(state.device?.identity?.installedVersion).toBe("0.1.0");
    expect(state.notice?.body[0]).toContain("Refrain 0.1.0 is installed on it.");
    expect(statuses(state)).toMatchObject({ identify: "done", transfer: "pending", run: "pending", restart: "pending" });
    expect(state.showNextSteps).toBe(true);
    expect(context.session(1).commands).toEqual(IDENTIFY_COMMANDS);
  });

  it("keeps the finished screen when the check's device chooser is dismissed", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("install");
    const finished = context.state();

    context.connector.options = { ...context.connector.options, cancel: true };
    await context.installer.run("connect");

    expect(context.state()).toEqual(finished);
  });
});

describe("Installer: uninstalling", () => {
  it("asks first, and does nothing when the answer is no", async () => {
    const context = setup({ device: { installedVersion: "0.1.0" }, confirm: false });
    await context.ready();
    await context.installer.run("connect");
    const before = context.state();

    await context.installer.run("uninstall");

    expect(context.confirmations).toEqual(["0.1.0"]);
    expect(context.state()).toEqual(before);
    expect(context.session().commands).toEqual(IDENTIFY_COMMANDS);
    expect(context.session().rebootRequested).toBe(false);
  });

  it("uninstalls after confirmation and restarts the device", async () => {
    const context = setup({ device: { installedVersion: "0.1.0" } });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("uninstall");

    const state = context.state();
    expect(context.confirmations).toEqual(["0.1.0"]);
    expect(state.phase).toBe("finished");
    expect(state.operation).toBe("uninstall");
    // Nothing is copied when uninstalling, so that step is not listed.
    expect(state.steps.map((step) => step.id)).toEqual(["browser", "bundle", "select", "connect", "identify", "run", "restart"]);
    expect(state.steps.find((step) => step.id === "run")?.title).toBe("Run the uninstaller");
    expect(statuses(state)).toMatchObject({ run: "done", restart: "done" });
    expect(state.notice?.title).toBe("Refrain was uninstalled");
    expect(state.notice?.body).toHaveLength(1);
    expect(state.showNextSteps).toBe(false);
    expect(labels(state)).toEqual(["Connect again"]);

    const session = context.session();
    expect(session.commands).toEqual([...IDENTIFY_COMMANDS, ...UNINSTALL_COMMANDS]);
    expect(session.pushes).toEqual([]);
    expect(session.rebootRequested).toBe(true);
  });

  it("is not available when Refrain is not installed", async () => {
    const context = setup();
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("uninstall");

    expect(context.confirmations).toEqual([]);
    expect(context.session().commands).toEqual(IDENTIFY_COMMANDS);
  });

  it("shows the uninstaller's reason when it fails, and offers to try again", async () => {
    const context = setup({
      device: {
        installedVersion: "0.1.0",
        uninstall: { output: "REFRAIN_UNINSTALL_FAILED backup of S49usbgadget is missing\n", exitCode: 1 },
      },
    });
    await context.ready();
    await context.installer.run("connect");
    await context.installer.run("uninstall");

    const state = context.state();
    expect(state.phase).toBe("failed");
    expect(state.notice?.title).toBe("The uninstaller on the Car Thing reported a problem");
    expect(state.notice?.body[0]).toBe("It said: “backup of S49usbgadget is missing”");
    expect(labels(state)).toEqual(["Try again", "Disconnect"]);
    expect(context.session().rebootRequested).toBe(false);
  });

  it("does not run the uninstaller if the device was unplugged while the question was open", async () => {
    const context = setup({ device: { installedVersion: "0.1.0" } });
    await context.ready();
    await context.installer.run("connect");

    const session = context.session();
    const uninstalling = context.installer.run("uninstall");
    session.unplug();
    await uninstalling;

    expect(session.commands).toEqual(IDENTIFY_COMMANDS);
    expect(context.state().phase).toBe("ready");
    expect(context.state().notice?.title).toBe("The Car Thing was disconnected");
  });
});
