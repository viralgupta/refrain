import { describe, expect, it } from "vitest";

import { createFakeCarThing } from "./fake-session.ts";
import { exampleManifest } from "./fixtures.ts";
import { installFirmware, uninstallFirmware } from "./operations.ts";
import type { OperationHooks, OperationStage } from "./operations.ts";
import { ConnectionError } from "./session.ts";

const manifest = exampleManifest();
const [RM, TAR, INSTALL] = manifest.install.commands as [string, string, string];
const [UNINSTALL] = manifest.uninstall.commands as [string];
const payload = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4]);

/** Hooks that record everything the operation reports. */
function recorder() {
  const record = { stages: [] as OperationStage[], commands: [] as string[], output: "", progress: [] as number[] };
  const hooks: OperationHooks = {
    onStage: (stage) => record.stages.push(stage),
    onCommand: (cmd, index, total) => record.commands.push(`${index + 1}/${total} ${cmd}`),
    onOutput: (text) => {
      record.output += text;
    },
    onProgress: (sent) => record.progress.push(sent),
  };
  return { record, hooks };
}

describe("installFirmware", () => {
  it("copies the payload, runs the commands in order and reports success", async () => {
    const device = createFakeCarThing(manifest);
    const { record, hooks } = recorder();

    const result = await installFirmware(device, manifest, payload, hooks);

    expect(result).toEqual({ ok: true });
    expect(device.pushes).toEqual([{ path: "/tmp/refrain.tar.gz", data: payload }]);
    expect(device.commands).toEqual([
      "rm -rf /tmp/refrain",
      "tar -xzf /tmp/refrain.tar.gz -C /tmp",
      "sh /tmp/refrain/install.sh",
    ]);
    expect(record.stages).toEqual(["transfer", "commands"]);
    expect(record.commands).toEqual([`1/3 ${RM}`, `2/3 ${TAR}`, `3/3 ${INSTALL}`]);
    expect(record.progress.at(-1)).toBe(payload.byteLength);
    expect(record.output).toContain("REFRAIN_INSTALL_OK 0.1.0\n");
  });

  it("does not restart the device: that is the caller's decision", async () => {
    const device = createFakeCarThing(manifest);
    await installFirmware(device, manifest, payload);
    expect(device.rebootRequested).toBe(false);
  });

  it.each([1, 2, 3, 7, 16])("recognises the success marker in %i-character chunks from a CRLF terminal", async (chunkSize) => {
    const device = createFakeCarThing(manifest, { crlf: true, chunkSize });
    expect(await installFirmware(device, manifest, payload)).toEqual({ ok: true });
  });

  it("reports the reason the installer printed with its failure marker", async () => {
    const device = createFakeCarThing(manifest, {
      chunkSize: 5,
      install: {
        output: "refrain: checking kernel\nREFRAIN_INSTALL_FAILED module vermagic does not match this kernel\n",
        exitCode: 1,
      },
    });

    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "reported", reason: "module vermagic does not match this kernel" },
    });
  });

  it("treats a failure marker as failure even when the script exits with 0", async () => {
    const device = createFakeCarThing(manifest, { install: { output: "REFRAIN_INSTALL_FAILED\n", exitCode: 0 } });
    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "reported", reason: null },
    });
  });

  it("fails when the installer ends without a marker, quoting its last line", async () => {
    const device = createFakeCarThing(manifest, {
      install: { output: "refrain: copying files\ncp: write error: No space left on device\n", exitCode: 1 },
    });

    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "no-marker", exitCode: 1, lastLine: "cp: write error: No space left on device" },
    });
  });

  it("does not accept a clean exit status in place of the success marker", async () => {
    const device = createFakeCarThing(manifest, { install: { output: "all good, probably\n", exitCode: 0 } });
    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "no-marker", exitCode: 0, lastLine: "all good, probably" },
    });
  });

  it("accepts the success marker even when the script then exits with an error", async () => {
    const device = createFakeCarThing(manifest, { install: { output: "REFRAIN_INSTALL_OK 0.1.0\n", exitCode: 3 } });
    expect(await installFirmware(device, manifest, payload)).toEqual({ ok: true });
  });

  it("stops at a preparation command that fails and runs nothing after it", async () => {
    const device = createFakeCarThing(manifest, {
      overrides: { [TAR]: { output: "tar: short read\ntar: Error is not recoverable: exiting now\n", exitCode: 1 } },
    });

    const result = await installFirmware(device, manifest, payload);

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: "command-failed",
        command: TAR,
        exitCode: 1,
        lastLine: "tar: Error is not recoverable: exiting now",
      },
    });
    expect(device.commands).toEqual([RM, TAR]);
  });

  it("does not look for a success marker in the output of preparation commands", async () => {
    const device = createFakeCarThing(manifest, {
      overrides: { [TAR]: { output: "REFRAIN_INSTALL_OK (from a file name)\n" } },
      install: { output: "nothing useful\n", exitCode: 1 },
    });
    expect(await installFirmware(device, manifest, payload)).toMatchObject({ ok: false, failure: { kind: "no-marker" } });
  });

  it("reports a lost connection while copying", async () => {
    const device = createFakeCarThing(manifest, { pushError: new ConnectionError("disconnected", "The device disconnected.") });

    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "connection-lost", stage: "transfer" },
    });
    expect(device.commands).toEqual([]);
  });

  it("reports a file the device refuses, and runs no command", async () => {
    const device = createFakeCarThing(manifest, {
      pushError: new Error("The device rejected /tmp/refrain.tar.gz: No space left on device"),
    });

    const result = await installFirmware(device, manifest, payload);

    expect(result).toMatchObject({ ok: false, failure: { kind: "transfer-failed" } });
    expect(result.ok === false && result.failure.kind === "transfer-failed" && result.failure.detail).toContain(
      "No space left on device",
    );
    expect(device.commands).toEqual([]);
  });

  it("reports a lost connection when the installer's output is cut off", async () => {
    const device = createFakeCarThing(manifest, {
      install: { output: "refrain: backing up system files\nrefrain: installing mod", exitCode: null },
    });

    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: { kind: "connection-lost", stage: "commands" },
    });
  });

  it("reports a lost connection when a command cannot even be started", async () => {
    const device = createFakeCarThing(manifest, {
      overrides: { [TAR]: { error: new ConnectionError("disconnected", "The device disconnected.") } },
    });
    const { record, hooks } = recorder();

    expect(await installFirmware(device, manifest, payload, hooks)).toEqual({
      ok: false,
      failure: { kind: "connection-lost", stage: "commands" },
    });
    expect(record.output).toContain("The device disconnected.");
    expect(device.commands).toEqual([RM, TAR]);
  });

  it("carries on when a preparation command's exit status never arrives, and lets the marker decide", async () => {
    const device = createFakeCarThing(manifest, { overrides: { [RM]: { exitCode: null }, [TAR]: { exitCode: null } } });
    const notes: string[] = [];

    const result = await installFirmware(device, manifest, payload, { onNote: (message) => notes.push(message) });

    expect(result).toEqual({ ok: true });
    expect(device.commands).toEqual([RM, TAR, INSTALL]);
    expect(notes).toEqual([
      `No exit status arrived for "${RM}". Carrying on with the next command.`,
      `No exit status arrived for "${TAR}". Carrying on with the next command.`,
    ]);
  });

  it("still fails when the exit status is missing and the installer then finds nothing to run", async () => {
    const device = createFakeCarThing(manifest, {
      overrides: { [TAR]: { output: "tar: short re", exitCode: null } },
      install: { output: "sh: can't open '/tmp/refrain/install.sh': No such file or directory\n", exitCode: 2 },
    });

    expect(await installFirmware(device, manifest, payload)).toEqual({
      ok: false,
      failure: {
        kind: "no-marker",
        exitCode: 2,
        lastLine: "sh: can't open '/tmp/refrain/install.sh': No such file or directory",
      },
    });
  });

  it("counts a printed success marker even if the cable is pulled right after it", async () => {
    const device = createFakeCarThing(manifest, { install: { output: "REFRAIN_INSTALL_OK 0.1.0\n", exitCode: null } });
    expect(await installFirmware(device, manifest, payload)).toEqual({ ok: true });
  });
});

describe("uninstallFirmware", () => {
  it("runs the uninstaller and reports success", async () => {
    const device = createFakeCarThing(manifest, { installedVersion: "0.1.0" });
    const { record, hooks } = recorder();

    expect(await uninstallFirmware(device, manifest, hooks)).toEqual({ ok: true });
    expect(device.commands).toEqual(["sh /usr/share/refrain/uninstall.sh"]);
    expect(device.pushes).toEqual([]);
    expect(record.stages).toEqual(["commands"]);
    expect(record.commands).toEqual([`1/1 ${UNINSTALL}`]);
  });

  it.each([1, 4, 9])("recognises REFRAIN_UNINSTALL_OK split across %i-character chunks", async (chunkSize) => {
    const device = createFakeCarThing(manifest, { chunkSize });
    expect(await uninstallFirmware(device, manifest)).toEqual({ ok: true });
  });

  it("reports the reason printed with the failure marker", async () => {
    const device = createFakeCarThing(manifest, {
      chunkSize: 3,
      uninstall: { output: "REFRAIN_UNINSTALL_FAILED backup of S49usbgadget is missing\n", exitCode: 1 },
    });
    expect(await uninstallFirmware(device, manifest)).toEqual({
      ok: false,
      failure: { kind: "reported", reason: "backup of S49usbgadget is missing" },
    });
  });

  it("fails with the shell's own words when the uninstaller is not on the device", async () => {
    const device = createFakeCarThing(manifest, {
      uninstall: {
        output: "sh: can't open '/usr/share/refrain/uninstall.sh': No such file or directory\n",
        exitCode: 2,
      },
    });
    expect(await uninstallFirmware(device, manifest)).toEqual({
      ok: false,
      failure: {
        kind: "no-marker",
        exitCode: 2,
        lastLine: "sh: can't open '/usr/share/refrain/uninstall.sh': No such file or directory",
      },
    });
  });

  it("does not take the install marker for an uninstall success", async () => {
    const device = createFakeCarThing(manifest, { uninstall: { output: "REFRAIN_INSTALL_OK 0.1.0\n" } });
    expect(await uninstallFirmware(device, manifest)).toMatchObject({ ok: false, failure: { kind: "no-marker" } });
  });
});
