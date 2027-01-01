import { describe, expect, it } from "vitest";

import { createFakeCarThing, FakeSession } from "./fake-session.ts";
import { exampleManifest } from "./fixtures.ts";
import { checkSupport, GADGET_SCRIPT_COMMAND, identifyDevice, IdentifyError, KERNEL_COMMAND } from "./identify.ts";

const manifest = exampleManifest();
const VERSION_COMMAND = "cat /usr/share/refrain/VERSION 2>/dev/null";

describe("identifyDevice", () => {
  it("identifies a Car Thing on the supported firmware without Refrain", async () => {
    const device = createFakeCarThing(manifest);

    const identity = await identifyDevice(device, manifest);

    expect(identity).toEqual({ kernel: "4.9.113", hasGadgetScript: true, installedVersion: null });
    expect(checkSupport(identity, manifest.requires)).toEqual({ ok: true });
  });

  it("runs exactly the three look-only commands, and writes nothing", async () => {
    const device = createFakeCarThing(manifest);

    await identifyDevice(device, manifest);

    expect(device.commands).toEqual(["uname -r", "test -e /etc/init.d/S49usbgadget", VERSION_COMMAND]);
    expect(device.commands).toEqual([KERNEL_COMMAND, GADGET_SCRIPT_COMMAND, manifest.installedVersionCommand]);
    expect(device.pushes).toEqual([]);
    expect(device.rebootRequested).toBe(false);
  });

  it("reports the installed Refrain version", async () => {
    const device = createFakeCarThing(manifest, { installedVersion: "0.1.0" });

    const identity = await identifyDevice(device, manifest);

    expect(identity.installedVersion).toBe("0.1.0");
    expect(checkSupport(identity, manifest.requires)).toEqual({ ok: true });
  });

  it("refuses a different kernel, even one that only adds a suffix", async () => {
    for (const kernel of ["4.9.113-g1234abcd", "4.9.112", "5.15.0"]) {
      const identity = await identifyDevice(createFakeCarThing(manifest, { kernel }), manifest);
      expect(identity.kernel).toBe(kernel);
      expect(checkSupport(identity, manifest.requires)).toEqual({ ok: false, reason: "kernel" });
    }
  });

  it("refuses a firmware without the USB gadget script", async () => {
    const identity = await identifyDevice(createFakeCarThing(manifest, { hasGadgetScript: false }), manifest);

    expect(identity).toEqual({ kernel: "4.9.113", hasGadgetScript: false, installedVersion: null });
    expect(checkSupport(identity, manifest.requires)).toEqual({ ok: false, reason: "gadget-script" });
  });

  it("checks the kernel before the gadget script", async () => {
    const identity = await identifyDevice(
      createFakeCarThing(manifest, { kernel: "3.10.0", hasGadgetScript: false }),
      manifest,
    );
    expect(checkSupport(identity, manifest.requires)).toEqual({ ok: false, reason: "kernel" });
  });

  it("treats a version file that cannot be read as not installed", async () => {
    // stderr is not suppressed here, so the failing `cat` prints an error: that is not a version.
    const device = createFakeCarThing(manifest, {
      overrides: {
        [VERSION_COMMAND]: { output: "cat: can't open '/usr/share/refrain/VERSION': Permission denied\n", exitCode: 1 },
      },
    });
    expect((await identifyDevice(device, manifest)).installedVersion).toBeNull();
  });

  it("treats an empty version file as not installed", async () => {
    const device = createFakeCarThing(manifest, { overrides: { [VERSION_COMMAND]: { output: "\n" } } });
    expect((await identifyDevice(device, manifest)).installedVersion).toBeNull();
  });

  it("reads through CRLF line endings and arbitrary chunking", async () => {
    for (const chunkSize of [1, 2, 3, 5, 100]) {
      const device = createFakeCarThing(manifest, { installedVersion: "0.1.0", crlf: true, chunkSize });
      expect(await identifyDevice(device, manifest)).toEqual({
        kernel: "4.9.113",
        hasGadgetScript: true,
        installedVersion: "0.1.0",
      });
    }
  });

  it("reports the commands and their output to the log hooks", async () => {
    const commands: string[] = [];
    let output = "";
    await identifyDevice(createFakeCarThing(manifest, { installedVersion: "0.1.0" }), manifest, {
      onCommand: (cmd) => commands.push(cmd),
      onOutput: (text) => {
        output += text;
      },
    });
    expect(commands).toEqual([KERNEL_COMMAND, GADGET_SCRIPT_COMMAND, VERSION_COMMAND]);
    expect(output).toBe("4.9.113\n0.1.0\n");
  });

  it("fails when the device stops answering", async () => {
    const device = createFakeCarThing(manifest, { overrides: { [GADGET_SCRIPT_COMMAND]: { exitCode: null } } });

    const error = await identifyDevice(device, manifest).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IdentifyError);
    expect((error as IdentifyError).connectionLost).toBe(true);
    expect(device.commands).toEqual([KERNEL_COMMAND, GADGET_SCRIPT_COMMAND]);
  });

  it("fails when uname is not there to answer", async () => {
    // An empty fake knows no commands: every one answers "not found" with status 127.
    const error = await identifyDevice(new FakeSession(), manifest).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IdentifyError);
    expect((error as IdentifyError).connectionLost).toBe(false);
  });
});
