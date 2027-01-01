/**
 * The two things the installer does to a device: install and uninstall.
 *
 * Both run only commands taken verbatim from the manifest, in order, and both
 * decide success from the marker line the last command prints, not from an
 * exit status. Failures come back as data; turning them into sentences is the
 * job of `messages.ts`.
 */
import type { FirmwareManifest, ScriptSpec } from "./manifest.ts";
import { cleanLine, MarkerScanner } from "./markers.ts";
import type { DeviceSession, ShellResult } from "./session.ts";
import { ConnectionError } from "./session.ts";
import { LineSplitter } from "./shell-output.ts";

/** `transfer` only happens when installing. */
export type OperationStage = "transfer" | "commands";

export type OperationFailure =
  /** The device went away, or stopped answering, part-way through. */
  | { readonly kind: "connection-lost"; readonly stage: OperationStage }
  /** The device refused the file. */
  | { readonly kind: "transfer-failed"; readonly detail: string }
  /** A command before the last one exited with an error, so the rest did not run. */
  | {
      readonly kind: "command-failed";
      readonly command: string;
      readonly exitCode: number;
      readonly lastLine: string | null;
    }
  /** A command printed the failure marker. */
  | { readonly kind: "reported"; readonly reason: string | null }
  /** The last command ended without printing the success marker. */
  | { readonly kind: "no-marker"; readonly exitCode: number; readonly lastLine: string | null };

export type OperationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: OperationFailure };

export interface OperationHooks {
  /** A stage has started. */
  onStage?(stage: OperationStage): void;
  /** A command is about to run on the device. `index` counts from zero. */
  onCommand?(cmd: string, index: number, total: number): void;
  /** Output from the device, as it arrives. */
  onOutput?(text: string): void;
  /** Something worth a line in the log that the device did not say itself. */
  onNote?(message: string): void;
  /** Bytes of the payload copied so far. */
  onProgress?(sent: number, total: number): void;
}

function describeError(error: unknown): string {
  if (error instanceof ConnectionError) return error.detail;
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Runs the commands of a script in order and reads the verdict from its markers. */
async function runScript(session: DeviceSession, script: ScriptSpec, hooks: OperationHooks): Promise<OperationResult> {
  hooks.onStage?.("commands");

  const total = script.commands.length;
  for (const [index, cmd] of script.commands.entries()) {
    const isLast = index === total - 1;

    const scanner = new MarkerScanner({ success: script.success, failure: script.failure });
    const seen: { lastLine: string | null } = { lastLine: null };
    const lines = new LineSplitter((rawLine) => {
      const line = cleanLine(rawLine).trim();
      const isMarker = line.startsWith(script.success) || line.includes(script.failure);
      if (line !== "" && !isMarker) seen.lastLine = line;
    });

    hooks.onCommand?.(cmd, index, total);
    let result: ShellResult | null;
    try {
      result = await session.shell(cmd, (text) => {
        scanner.push(text);
        lines.push(text);
        hooks.onOutput?.(text);
      });
    } catch (error) {
      // The command could not even be started: the link is gone.
      hooks.onOutput?.(`${describeError(error)}\n`);
      result = null;
    }
    lines.flush();

    // The markers are the contract. They are honoured wherever they appear,
    // and a printed success line counts even if the cable is pulled right after it.
    const verdict = scanner.finish();
    if (verdict.outcome === "failure") {
      return { ok: false, failure: { kind: "reported", reason: verdict.reason } };
    }
    if (isLast && verdict.outcome === "success") {
      return { ok: true };
    }

    if (result === null) {
      return { ok: false, failure: { kind: "connection-lost", stage: "commands" } };
    }
    if (result.exitCode === null) {
      // The output ended before the exit status arrived.
      if (isLast) return { ok: false, failure: { kind: "connection-lost", stage: "commands" } };
      // For a preparation command that alone decides nothing: the exit status
      // is advisory, the last command's marker is the verdict. If the link
      // really is gone, the next command cannot be started and says so.
      hooks.onNote?.(`No exit status arrived for "${cmd}". Carrying on with the next command.`);
      continue;
    }
    if (isLast) {
      return { ok: false, failure: { kind: "no-marker", exitCode: result.exitCode, lastLine: seen.lastLine } };
    }
    if (result.exitCode !== 0) {
      return {
        ok: false,
        failure: { kind: "command-failed", command: cmd, exitCode: result.exitCode, lastLine: seen.lastLine },
      };
    }
  }

  // Unreachable for a validated manifest, which always has at least one command.
  return { ok: false, failure: { kind: "no-marker", exitCode: 0, lastLine: null } };
}

/**
 * Copies the verified payload to the device and runs the install commands.
 * `payload` must already have passed `verifyPayload`.
 */
export async function installFirmware(
  session: DeviceSession,
  manifest: FirmwareManifest,
  payload: Uint8Array,
  hooks: OperationHooks = {},
): Promise<OperationResult> {
  hooks.onStage?.("transfer");
  try {
    await session.push(manifest.install.pushTo, payload, hooks.onProgress);
  } catch (error) {
    if (error instanceof ConnectionError && error.code === "disconnected") {
      return { ok: false, failure: { kind: "connection-lost", stage: "transfer" } };
    }
    return { ok: false, failure: { kind: "transfer-failed", detail: describeError(error) } };
  }

  return runScript(session, manifest.install, hooks);
}

/** Runs the uninstall commands, which call the uninstaller Refrain left on the device. */
export async function uninstallFirmware(
  session: DeviceSession,
  manifest: FirmwareManifest,
  hooks: OperationHooks = {},
): Promise<OperationResult> {
  return runScript(session, manifest.uninstall, hooks);
}
