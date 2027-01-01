/**
 * Works out what is on the other end of the cable, and whether this firmware
 * bundle may be installed on it. Read-only: three commands that only look.
 *
 * This is a courtesy, not the safety net: the install script on the device
 * repeats these checks and fails safely. Checking here first just means an
 * unsupported device gets a clear explanation instead of a failed install.
 */
import type { FirmwareManifest } from "./manifest.ts";
import { cleanLine } from "./markers.ts";
import type { DeviceSession, ShellResult } from "./session.ts";

export const KERNEL_COMMAND = "uname -r";
/**
 * The USB gadget start-up script of the Thing Labs 8.9.2 firmware, which
 * Refrain's installer builds on. A firmware without it is not supported.
 */
export const GADGET_SCRIPT_PATH = "/etc/init.d/S49usbgadget";
export const GADGET_SCRIPT_COMMAND = `test -e ${GADGET_SCRIPT_PATH}`;

export interface DeviceIdentity {
  /** `uname -r`, trimmed. */
  readonly kernel: string;
  /** Whether {@link GADGET_SCRIPT_PATH} exists on the device. */
  readonly hasGadgetScript: boolean;
  /** Installed Refrain version, or `null` when Refrain is not installed. */
  readonly installedVersion: string | null;
}

export type Support =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "kernel" | "gadget-script" };

/** The device answered, but not in a way that identifies it. */
export class IdentifyError extends Error {
  override readonly name = "IdentifyError";
  /** `true` when the device stopped answering rather than answering strangely. */
  readonly connectionLost: boolean;

  constructor(message: string, connectionLost: boolean) {
    super(message);
    this.connectionLost = connectionLost;
  }
}

const MAX_VERSION_LENGTH = 64;

function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const cleaned = cleanLine(line).trim();
    if (cleaned !== "") return cleaned.slice(0, MAX_VERSION_LENGTH);
  }
  return "";
}

/**
 * Reads the kernel release, checks for the gadget script and asks for the
 * installed Refrain version. `onCommand` and `onOutput` feed the log panel.
 */
export async function identifyDevice(
  session: DeviceSession,
  manifest: FirmwareManifest,
  hooks: { onCommand?: (cmd: string) => void; onOutput?: (text: string) => void } = {},
): Promise<DeviceIdentity> {
  const run = async (cmd: string): Promise<ShellResult> => {
    hooks.onCommand?.(cmd);
    const result = await session.shell(cmd, hooks.onOutput);
    if (result.exitCode === null) {
      throw new IdentifyError(`The device stopped answering while running "${cmd}".`, true);
    }
    return result;
  };

  const kernelResult = await run(KERNEL_COMMAND);
  const kernel = firstLine(kernelResult.output);
  if (kernelResult.exitCode !== 0 || kernel === "") {
    throw new IdentifyError(
      `"${KERNEL_COMMAND}" did not print a kernel version (exit code ${kernelResult.exitCode}).`,
      false,
    );
  }

  const gadgetResult = await run(GADGET_SCRIPT_COMMAND);
  const hasGadgetScript = gadgetResult.exitCode === 0;

  // Empty output means "not installed". A failing command that printed
  // something printed an error, not a version.
  const versionResult = await run(manifest.installedVersionCommand);
  const version = firstLine(versionResult.output);
  const installedVersion = versionResult.exitCode === 0 && version !== "" ? version : null;

  return { kernel, hasGadgetScript, installedVersion };
}

/**
 * Refrain's kernel modules are built for one exact kernel release, and its
 * installer extends the gadget script of one firmware. Anything else is
 * turned away before the installer runs.
 */
export function checkSupport(identity: DeviceIdentity, requires: FirmwareManifest["requires"]): Support {
  if (identity.kernel !== requires.kernel) return { ok: false, reason: "kernel" };
  if (!identity.hasGadgetScript) return { ok: false, reason: "gadget-script" };
  return { ok: true };
}
