/**
 * A scripted stand-in for a device.
 *
 * Used by the unit tests and by the dev-only demo mode (`?demo=...` while
 * running `npm run dev`). A production build never loads it.
 *
 * It imitates what the real session sees on the wire: every command's raw
 * output ends with the `__RC=<status>` trailer, lines end in `\r\n` like the
 * pseudo terminal of the Car Thing's adbd, and the stream can be cut into
 * arbitrary chunks. That raw text goes through the same `ShellOutputParser`
 * the real session uses.
 */
import { GADGET_SCRIPT_COMMAND, KERNEL_COMMAND } from "./identify.ts";
import type { FirmwareManifest } from "./manifest.ts";
import type { DeviceConnector, DeviceSession, PendingDevice, ShellResult } from "./session.ts";
import { ConnectionError } from "./session.ts";
import { ShellOutputParser } from "./shell-output.ts";

export interface FakeCommand {
  /** What the command prints (stdout and stderr), using `\n` line endings. */
  readonly output?: string;
  /**
   * Exit status. `null` cuts the stream before the status arrives, as when
   * the cable is pulled. Defaults to 0.
   */
  readonly exitCode?: number | null;
  /** Raw chunks exactly as the device would send them. Replaces `output`/`exitCode`. */
  readonly rawChunks?: readonly string[];
  /** Reject instead of answering. */
  readonly error?: Error;
}

export interface FakeSessionOptions {
  /** Answers by exact command string. Unknown commands answer like a shell: "not found", status 127. */
  readonly commands?: Readonly<Record<string, FakeCommand>>;
  /** Send `\r\n` line endings, as the device's pseudo terminal does. Default `true`. */
  readonly crlf?: boolean;
  /** Cut raw output into chunks of this many characters. Default: one chunk per command. */
  readonly chunkSize?: number;
  /** Reject `push` with this error. */
  readonly pushError?: Error;
  /** Reject `reboot` with this error (the device refused to restart). */
  readonly rebootError?: Error;
  /** Pause between chunks and progress reports, to make the demo watchable. Default 0. */
  readonly stepDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class FakeSession implements DeviceSession {
  /** Every command passed to `shell`, in order. */
  readonly commands: string[] = [];
  readonly pushes: { path: string; data: Uint8Array }[] = [];
  rebootRequested = false;
  closed = false;

  readonly disconnected: Promise<void>;
  #markDisconnected!: () => void;
  #gone = false;
  readonly #options: FakeSessionOptions;

  constructor(options: FakeSessionOptions = {}) {
    this.#options = options;
    this.disconnected = new Promise<void>((resolve) => {
      this.#markDisconnected = resolve;
    });
  }

  /** Simulates the cable being pulled. */
  unplug(): void {
    this.#gone = true;
    this.#markDisconnected();
  }

  async shell(cmd: string, onOutput?: (text: string) => void): Promise<ShellResult> {
    if (this.#gone) throw new ConnectionError("disconnected", "The device is no longer connected.");
    this.commands.push(cmd);

    const command: FakeCommand = this.#options.commands?.[cmd] ?? {
      output: `sh: ${cmd.split(" ")[0] ?? cmd}: not found\n`,
      exitCode: 127,
    };
    if (command.error !== undefined) throw command.error;

    const parser = new ShellOutputParser(onOutput);
    for (const chunk of this.#rawChunks(command)) {
      await this.#pause();
      parser.push(chunk);
    }
    return parser.end();
  }

  async push(path: string, data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void> {
    if (this.#gone) throw new ConnectionError("disconnected", "The device is no longer connected.");
    if (this.#options.pushError !== undefined) throw this.#options.pushError;

    const total = data.byteLength;
    const steps = 8;
    for (let step = 1; step <= steps; step++) {
      await this.#pause();
      onProgress?.(Math.round((total * step) / steps), total);
    }
    this.pushes.push({ path, data });
  }

  async reboot(): Promise<void> {
    if (this.#gone) return;
    this.rebootRequested = true;
    if (this.#options.rebootError !== undefined) throw this.#options.rebootError;
    await this.#pause();
    this.unplug();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unplug();
  }

  #rawChunks(command: FakeCommand): readonly string[] {
    if (command.rawChunks !== undefined) return command.rawChunks;

    let raw = command.output ?? "";
    const exitCode = command.exitCode === undefined ? 0 : command.exitCode;
    if (exitCode !== null) raw += `__RC=${exitCode}\n`;
    if (this.#options.crlf !== false) raw = raw.replaceAll("\n", "\r\n");

    const size = this.#options.chunkSize;
    if (size === undefined || size <= 0) return [raw];
    const chunks: string[] = [];
    for (let offset = 0; offset < raw.length; offset += size) {
      chunks.push(raw.slice(offset, offset + size));
    }
    return chunks;
  }

  async #pause(): Promise<void> {
    const delay = this.#options.stepDelayMs ?? 0;
    if (delay > 0) await sleep(delay);
  }
}

export interface FakeCarThingOptions extends Omit<FakeSessionOptions, "commands"> {
  /** What `uname -r` prints. Default: the kernel the manifest requires. */
  readonly kernel?: string;
  /** Whether `/etc/init.d/S49usbgadget` exists. Default `true`. */
  readonly hasGadgetScript?: boolean;
  /** Installed Refrain version; `null` when it is not installed. Default `null`. */
  readonly installedVersion?: string | null;
  /** Answer of the last install command. Default: the lines the real installer prints, ending in the success marker. */
  readonly install?: FakeCommand;
  /** Answer of the last uninstall command. Default: a few lines ending in the success marker. */
  readonly uninstall?: FakeCommand;
  /** Answers for any other command, by exact command string. */
  readonly overrides?: Readonly<Record<string, FakeCommand>>;
}

/** A fake session that answers like a Car Thing on the Thing Labs 8.9.2 firmware. */
export function createFakeCarThing(manifest: FirmwareManifest, options: FakeCarThingOptions = {}): FakeSession {
  const {
    kernel = manifest.requires.kernel,
    hasGadgetScript = true,
    installedVersion = null,
    install,
    uninstall,
    overrides,
    ...rest
  } = options;

  const commands: Record<string, FakeCommand> = {
    [KERNEL_COMMAND]: { output: `${kernel}\n` },
    [GADGET_SCRIPT_COMMAND]: { exitCode: hasGadgetScript ? 0 : 1 },
    [manifest.installedVersionCommand]: installedVersion === null ? { exitCode: 1 } : { output: `${installedVersion}\n` },
    reboot: {},
  };

  // Every command but the last succeeds silently; the last one prints the marker.
  for (const cmd of manifest.install.commands) commands[cmd] = {};
  const lastInstall = manifest.install.commands.at(-1);
  if (lastInstall !== undefined) {
    commands[lastInstall] = install ?? {
      output: [
        "refrain: copying files",
        "refrain: configuring services",
        "refrain: installing the USB script",
        `${manifest.install.success} ${manifest.version}`,
        "",
      ].join("\n"),
    };
  }

  for (const cmd of manifest.uninstall.commands) commands[cmd] = {};
  const lastUninstall = manifest.uninstall.commands.at(-1);
  if (lastUninstall !== undefined) {
    commands[lastUninstall] = uninstall ?? {
      // The real uninstaller prints nothing but its marker.
      output: `${manifest.uninstall.success}\n`,
    };
  }

  return new FakeSession({ ...rest, commands: { ...commands, ...overrides } });
}

export interface FakeConnectorOptions {
  /** Produces the session `open()` resolves with. Called once per successful `open()`. */
  readonly session?: () => DeviceSession;
  /** Resolve `request()` with `null`, as when the chooser is dismissed. */
  readonly cancel?: boolean;
  /** Reject `request()`. */
  readonly requestError?: Error;
  /** Reject `open()`, for example with a `ConnectionError("busy", ...)`. */
  readonly openError?: Error;
  readonly name?: string;
  readonly serial?: string;
  /** Pause before answering, to make the demo watchable. Default 0. */
  readonly stepDelayMs?: number;
}

/** A connector that hands out prepared sessions instead of opening a USB device. */
export class FakeConnector implements DeviceConnector {
  requests = 0;
  opens = 0;
  /** Change between calls to script a sequence (for example: cancel first, then connect). */
  options: FakeConnectorOptions;

  constructor(options: FakeConnectorOptions) {
    this.options = options;
  }

  async request(): Promise<PendingDevice | null> {
    this.requests += 1;
    const { cancel, requestError, stepDelayMs = 0 } = this.options;
    if (stepDelayMs > 0) await sleep(stepDelayMs);
    if (requestError !== undefined) throw requestError;
    if (cancel === true) return null;

    return {
      name: this.options.name ?? "Superbird",
      serial: this.options.serial ?? "FAKE0000",
      open: async () => {
        this.opens += 1;
        const { openError, session, stepDelayMs: openDelay = 0 } = this.options;
        if (openDelay > 0) await sleep(openDelay);
        if (openError !== undefined) throw openError;
        if (session === undefined) throw new ConnectionError("failed", "No fake session was provided.");
        return session();
      },
    };
  }
}
