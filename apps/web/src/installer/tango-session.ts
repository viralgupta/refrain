/**
 * The real `DeviceSession`: ADB over WebUSB, using the Tango libraries.
 *
 * This file is the only one that touches USB, and so the only part of the
 * installer that cannot be unit-tested. It is kept deliberately thin:
 * everything it does with what the device says (exit codes, line endings,
 * markers) lives in modules that are tested with a fake.
 *
 * Assumptions about the Car Thing's adbd, which is an old one:
 *   - no "shell v2" protocol, so no exit status on the wire: commands are
 *     sent as `<cmd>; echo __RC=$?` and parsed by `ShellOutputParser`;
 *   - the plain `shell:` service is used rather than `exec:`, because
 *     `exec:` only exists in daemons from Android 5 on, while `shell:`
 *     exists in all of them. On old daemons it runs on a pseudo terminal, so
 *     stderr is mixed into stdout and lines end in `\r\n`;
 *   - file transfer uses the original sync `SEND` request, which every
 *     daemon understands, and never runs a helper command.
 */
import { Adb, AdbDaemonTransport, AdbSyncError, AdbSyncSocket, LinuxFileType, adbSyncPushV1 } from "@yume-chan/adb";
import type { AdbSocket } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import type { AdbDaemonWebUsbConnection } from "@yume-chan/adb-daemon-webusb";
import { Consumable } from "@yume-chan/stream-extra";

import { ConnectionError } from "./session.ts";
import type { DeviceConnector, DeviceSession, PendingDevice, ShellResult } from "./session.ts";
import { ShellOutputParser, withExitCode } from "./shell-output.ts";

/** The ADB interface, as defined by Google. Vendor and product ids are deliberately not filtered. */
const ADB_INTERFACE_FILTER: USBDeviceFilter = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x01 };

/** Name under which the browser-stored ADB key introduces itself to a device. */
const CREDENTIAL_NAME = "Refrain";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 3_000;
/** How long to wait for `reboot` to answer before assuming the device is already going down. */
const REBOOT_WAIT_MS = 5_000;
/** The largest data block of the sync protocol; progress is reported once per block. */
const PUSH_CHUNK_SIZE = 64 * 1024;

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.name}: ${error.cause.message})` : "";
  return `${error.name}: ${error.message}${cause}`;
}

function errorName(error: unknown): string {
  return typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeUsbDevice(device: USBDevice): Promise<void> {
  try {
    if (device.opened) await device.close();
  } catch {
    // Already gone.
  }
}

/** Classifies a failure to open the device or claim its ADB interface. */
function classifyOpenError(error: unknown): ConnectionError {
  const detail = describeError(error);
  if (error instanceof AdbDaemonWebUsbDevice.DeviceBusyError) {
    return new ConnectionError("busy", detail);
  }
  switch (errorName(error)) {
    // Chrome reports an interface held by another program as a NetworkError
    // ("Unable to claim interface"), or as a SecurityError ("Access denied")
    // when it cannot open the device at all.
    case "NetworkError":
    case "SecurityError":
      return new ConnectionError("busy", detail);
    // The device was unplugged between choosing it and opening it.
    case "NotFoundError":
      return new ConnectionError("disconnected", detail);
    default:
      return new ConnectionError("failed", detail);
  }
}

class TangoSession implements DeviceSession {
  readonly disconnected: Promise<void>;

  readonly #adb: Adb;
  readonly #usbDevice: USBDevice;
  #markDisconnected!: () => void;
  #gone = false;
  #closed = false;

  constructor(adb: Adb, usbDevice: USBDevice) {
    this.#adb = adb;
    this.#usbDevice = usbDevice;
    this.disconnected = new Promise<void>((resolve) => {
      this.#markDisconnected = () => {
        this.#gone = true;
        resolve();
      };
    });

    // Tango settles this when the link goes away: resolved on a clean close,
    // rejected when a USB transfer fails because the device was unplugged.
    adb.disconnected.then(this.#markDisconnected, this.#markDisconnected);
  }

  async shell(cmd: string, onOutput?: (text: string) => void): Promise<ShellResult> {
    const socket = await this.#openSocket(`shell:${withExitCode(cmd)}`);
    const parser = new ShellOutputParser(onOutput);
    const decoder = new TextDecoder();
    const reader = socket.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
    } catch {
      // The stream broke off. What arrived so far still counts; the missing
      // exit status tells the caller that the command did not finish.
    } finally {
      reader.releaseLock();
      await Promise.resolve(socket.close()).catch(() => undefined);
    }
    return parser.end();
  }

  async push(path: string, data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void> {
    const socket = await this.#openSocket("sync:");
    const sync = new AdbSyncSocket(socket, this.#adb.maxPayloadSize);
    const total = data.byteLength;

    // Each chunk resolves once Tango has written it to the device, so the
    // progress reported here is what has actually left the computer.
    const file = new Consumable.ReadableStream<Uint8Array>({
      async start(controller) {
        for (let offset = 0; offset < total; offset += PUSH_CHUNK_SIZE) {
          const end = Math.min(offset + PUSH_CHUNK_SIZE, total);
          await controller.enqueue(data.subarray(offset, end));
          onProgress?.(end, total);
        }
        controller.close();
      },
    });

    try {
      await this.#guard(
        adbSyncPushV1({ socket: sync, filename: path, file, type: LinuxFileType.File, permission: 0o644 }),
      );
      onProgress?.(total, total);
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      if (this.#gone) throw new ConnectionError("disconnected", describeError(error));
      if (error instanceof AdbSyncError) {
        throw new Error(`The device rejected ${path}: ${error.message}`, { cause: error });
      }
      throw new Error(`Writing ${path} failed: ${describeError(error)}`, { cause: error });
    } finally {
      await sync.close().catch(() => undefined);
    }
  }

  async reboot(): Promise<void> {
    let result: ShellResult | null;
    try {
      result = await Promise.race([this.shell("reboot"), sleep(REBOOT_WAIT_MS).then(() => null)]);
    } catch {
      // The connection dropped while asking: that is a restart.
      return;
    }
    if (result !== null && result.exitCode !== null && result.exitCode !== 0) {
      throw new Error(result.output.trim() || `reboot exited with code ${result.exitCode}`);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await Promise.race([this.#adb.close(), sleep(CLOSE_TIMEOUT_MS)]);
    } catch {
      // The device may already be gone; closing is best effort.
    }
    // Make sure the interface is released for adb and DeskThing either way.
    await closeUsbDevice(this.#usbDevice);
    this.#markDisconnected();
  }

  async #openSocket(service: string): Promise<AdbSocket> {
    if (this.#gone || this.#closed) {
      throw new ConnectionError("disconnected", "The device is no longer connected.");
    }
    const opening = this.#adb.createSocket(service);
    try {
      return await this.#guard(opening, SOCKET_OPEN_TIMEOUT_MS);
    } catch (error) {
      // If the socket still opens after we gave up on it, do not leave it dangling.
      opening.then(
        (socket) => void Promise.resolve(socket.close()).catch(() => undefined),
        () => undefined,
      );
      if (error instanceof ConnectionError) throw error;
      const name = service.slice(0, service.indexOf(":") + 1);
      throw new ConnectionError("failed", `The device refused to open the "${name}" service: ${describeError(error)}`);
    }
  }

  /** Rejects as soon as the device disconnects, or after `timeoutMs`, instead of waiting forever. */
  #guard<T>(operation: Promise<T>, timeoutMs?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        finish();
      };

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          settle(() => reject(new ConnectionError("no-response", `The device did not answer within ${timeoutMs / 1000} s.`)));
        }, timeoutMs);
      }
      void this.disconnected.then(() => {
        settle(() => reject(new ConnectionError("disconnected", "The device disconnected.")));
      });
      operation.then(
        (value) => settle(() => resolve(value)),
        (error: unknown) => settle(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
    });
  }
}

class WebUsbPendingDevice implements PendingDevice {
  readonly name: string;
  readonly serial: string;
  readonly #device: AdbDaemonWebUsbDevice;
  readonly #credentialStore: AdbWebCredentialStore;

  constructor(device: AdbDaemonWebUsbDevice, credentialStore: AdbWebCredentialStore) {
    this.#device = device;
    this.#credentialStore = credentialStore;
    this.name = device.raw.productName ?? "";
    this.serial = device.serial;
  }

  async open(): Promise<DeviceSession> {
    const usbDevice = this.#device.raw;

    let connection: AdbDaemonWebUsbConnection;
    try {
      connection = await this.#device.connect();
    } catch (error) {
      await closeUsbDevice(usbDevice);
      throw classifyOpenError(error);
    }

    // The ADB handshake. If the device asks for authentication, Tango signs
    // with the key kept in this browser's IndexedDB, creating one on first use.
    const handshake = AdbDaemonTransport.authenticate({
      serial: this.#device.serial,
      connection,
      credentialStore: this.#credentialStore,
    });
    const transport = await Promise.race([
      handshake.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      sleep(HANDSHAKE_TIMEOUT_MS).then(() => null),
    ]);

    if (transport === null) {
      // Closing the device makes the abandoned handshake fail; keep that quiet.
      handshake.catch(() => undefined);
      await closeUsbDevice(usbDevice);
      throw new ConnectionError("no-response", `No answer to the ADB handshake within ${HANDSHAKE_TIMEOUT_MS / 1000} s.`);
    }
    if (!transport.ok) {
      await closeUsbDevice(usbDevice);
      const unplugged = errorName(transport.error) === "NetworkError" || errorName(transport.error) === "NotFoundError";
      throw new ConnectionError(unplugged ? "disconnected" : "failed", describeError(transport.error));
    }

    return new TangoSession(new Adb(transport.value), usbDevice);
  }
}

/**
 * Creates the connector that shows the browser's USB device chooser.
 * Throws when the browser has no WebUSB; the installer checks that earlier.
 */
export function createWebUsbConnector(): DeviceConnector {
  const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
  if (manager === undefined) {
    throw new ConnectionError("failed", "WebUSB is not available in this browser.");
  }
  const credentialStore = new AdbWebCredentialStore(CREDENTIAL_NAME);

  return {
    async request(): Promise<PendingDevice | null> {
      const device = await manager.requestDevice({ filters: [ADB_INTERFACE_FILTER] });
      return device === undefined ? null : new WebUsbPendingDevice(device, credentialStore);
    },
  };
}
