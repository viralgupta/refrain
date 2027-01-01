/**
 * The one interface the installer uses to talk to a device.
 *
 * There are two implementations: `tango-session.ts` (ADB over WebUSB, the real
 * thing) and `fake-session.ts` (scripted, used by the tests and by the
 * dev-only demo mode). Everything above this interface is plain logic that
 * never touches USB.
 */

export interface ShellResult {
  /**
   * The command's exit status, or `null` when the device closed the stream
   * before reporting one (for example because it was unplugged).
   */
  readonly exitCode: number | null;
  /** stdout and stderr interleaved, with `\r\n` normalised to `\n`. */
  readonly output: string;
}

export interface DeviceSession {
  /**
   * Runs `cmd` in the device's shell and resolves when it has finished.
   * `onOutput` receives the output as it arrives, in arbitrary pieces.
   */
  shell(cmd: string, onOutput?: (text: string) => void): Promise<ShellResult>;

  /** Writes `data` to the file at `path` on the device, replacing it. */
  push(path: string, data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void>;

  /**
   * Asks the device to restart. A connection that drops while doing so is the
   * expected outcome, not an error; this rejects only when the device answered
   * that it will not restart.
   */
  reboot(): Promise<void>;

  /** Releases the device. Safe to call more than once, and after the device has gone. */
  close(): Promise<void>;

  /**
   * Settles (never rejects) once the connection is gone, whether through
   * `close()`, a restart, or the cable being pulled.
   */
  readonly disconnected: Promise<void>;
}

/** A device the user picked in the browser's chooser but that is not open yet. */
export interface PendingDevice {
  /** Product name reported by the device, for display. May be empty. */
  readonly name: string;
  readonly serial: string;
  /** Claims the ADB interface and completes the ADB handshake. */
  open(): Promise<DeviceSession>;
}

export interface DeviceConnector {
  /**
   * Shows the browser's device chooser. Must be called from a click.
   * Resolves to `null` when the user closes the chooser without picking.
   */
  request(): Promise<PendingDevice | null>;
}

export type ConnectionErrorCode =
  /** The ADB interface is held by another program (adb server, DeskThing, another tab). */
  | "busy"
  /** The device did not complete the ADB handshake in time. */
  | "no-response"
  /** The device went away. */
  | "disconnected"
  /** Anything else; see `detail`. */
  | "failed";

/** A failure to reach the device, already classified for the UI. */
export class ConnectionError extends Error {
  override readonly name = "ConnectionError";
  readonly code: ConnectionErrorCode;
  /** Technical detail for the log panel. */
  readonly detail: string;

  constructor(code: ConnectionErrorCode, detail: string) {
    super(detail);
    this.code = code;
    this.detail = detail;
  }
}
