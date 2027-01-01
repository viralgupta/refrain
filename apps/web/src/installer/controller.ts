/**
 * The installer's state machine.
 *
 * It owns the whole flow (browser check, firmware download, device chooser,
 * ADB connection, identification, install or uninstall, restart) and exposes
 * it as plain state: a list of steps with a status each, one notice, and the
 * buttons that make sense right now. It never touches the DOM or USB itself;
 * both arrive through `InstallerDeps`, which is what makes the flow testable
 * with a fake device.
 */
import { BundleError } from "./bundle.ts";
import type { BundleErrorCode } from "./bundle.ts";
import { formatBytes, shortHash } from "./format.ts";
import { checkSupport, identifyDevice, IdentifyError } from "./identify.ts";
import type { DeviceIdentity, Support } from "./identify.ts";
import { isPublished } from "./manifest.ts";
import type { FirmwareManifest } from "./manifest.ts";
import { cleanLine } from "./markers.ts";
import * as messages from "./messages.ts";
import type { Notice, Operation } from "./messages.ts";
import { installFirmware, uninstallFirmware } from "./operations.ts";
import type { OperationHooks, OperationResult } from "./operations.ts";
import type { PayloadBytes } from "./payload.ts";
import { ConnectionError } from "./session.ts";
import type { DeviceConnector, DeviceSession, PendingDevice } from "./session.ts";
import { LineSplitter } from "./shell-output.ts";

export type StepId = "browser" | "bundle" | "select" | "connect" | "identify" | "transfer" | "run" | "restart";
export type StepStatus = "pending" | "active" | "done" | "failed";

export interface Step {
  readonly id: StepId;
  readonly title: string;
  readonly status: StepStatus;
  /** One line of context under the title, such as a file size or a device name. */
  readonly detail: string | null;
  /** 0 to 1 while a download or a copy is running, otherwise `null`. */
  readonly progress: number | null;
}

export type Phase =
  /** Checking the browser and fetching the manifest. */
  | "loading"
  /** No WebUSB, or not a secure context. */
  | "unsupported"
  /** No firmware bundle on the site yet. */
  | "unpublished"
  /** The manifest or payload could not be loaded or verified. */
  | "bundle-error"
  /** A bundle is published; its payload is being (or about to be) downloaded and verified. */
  | "preparing"
  /** Payload verified. Waiting for the user to connect a device. */
  | "ready"
  /** Chooser open, connection being opened, or device being identified. */
  | "connecting"
  /** A device is open and identified. Waiting for the user to pick an action. */
  | "connected"
  /** Installing or uninstalling. */
  | "working"
  /** The install or uninstall failed; the device is still connected. */
  | "failed"
  /** The install or uninstall succeeded and the device was told to restart. */
  | "finished";

export type ActionId = "retry" | "connect" | "install" | "uninstall" | "disconnect";

export interface Action {
  readonly id: ActionId;
  readonly label: string;
  readonly kind: "primary" | "secondary" | "danger" | "quiet";
  readonly disabled: boolean;
}

export interface ConnectedDevice {
  /** Product name from the USB descriptor. May be empty. */
  readonly name: string;
  readonly serial: string;
  /** `null` until the device has been identified. */
  readonly identity: DeviceIdentity | null;
  readonly support: Support | null;
}

export interface InstallerState {
  readonly phase: Phase;
  /** What the `run` step is (or was last) doing. */
  readonly operation: Operation;
  readonly steps: readonly Step[];
  readonly notice: Notice | null;
  readonly actions: readonly Action[];
  /** The manifest, as soon as it has loaded, even when the installer cannot be used. */
  readonly manifest: FirmwareManifest | null;
  readonly device: ConnectedDevice | null;
  /** Whether to show "what to do next" (load the extension, connect from YouTube Music). */
  readonly showNextSteps: boolean;
  /** Something is in flight; closing the tab now could interrupt it. */
  readonly busy: boolean;
}

export interface LogEntry {
  readonly kind: "info" | "command" | "output" | "error";
  readonly text: string;
}

export interface InstallerDeps {
  readonly environment: { readonly hasWebUsb: boolean; readonly isSecureContext: boolean };
  /** Fetches and validates the manifest. Rejects with a `BundleError`. */
  readonly loadManifest: () => Promise<FirmwareManifest>;
  /** Downloads and verifies the payload. Rejects with a `BundleError`. */
  readonly loadPayload: (
    manifest: FirmwareManifest,
    onProgress: (received: number, total: number) => void,
  ) => Promise<PayloadBytes>;
  /** Provides the code that talks to USB. It is loaded lazily, so this can fail. */
  readonly getConnector: () => Promise<DeviceConnector>;
  /** Asks the user to confirm an uninstall. */
  readonly confirmUninstall: (installedVersion: string) => Promise<boolean>;
  /** Upper bound for identifying a device. Default 20 s. */
  readonly identifyTimeoutMs?: number;
}

const STEP_ORDER: readonly StepId[] = [
  "browser",
  "bundle",
  "select",
  "connect",
  "identify",
  "transfer",
  "run",
  "restart",
];
/** Steps that belong to one connected device and start over with the next one. */
const DEVICE_STEPS: readonly StepId[] = ["select", "connect", "identify", "transfer", "run", "restart"];

const DEFAULT_IDENTIFY_TIMEOUT_MS = 20_000;

interface StepData {
  status: StepStatus;
  detail: string | null;
  progress: number | null;
}

interface Snapshot {
  readonly phase: Phase;
  readonly operation: Operation;
  readonly steps: Record<StepId, StepData>;
  readonly notice: Notice | null;
  readonly device: ConnectedDevice | null;
}

function describeError(error: unknown): string {
  if (error instanceof ConnectionError) return error.detail;
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function freshSteps(): Record<StepId, StepData> {
  const blank = (): StepData => ({ status: "pending", detail: null, progress: null });
  return {
    browser: blank(),
    bundle: blank(),
    select: blank(),
    connect: blank(),
    identify: blank(),
    transfer: blank(),
    run: blank(),
    restart: blank(),
  };
}

export class Installer {
  readonly #deps: InstallerDeps;
  readonly #stateListeners = new Set<(state: InstallerState) => void>();
  readonly #logListeners = new Set<(entry: LogEntry) => void>();
  /** Turns streamed device output into whole log lines. */
  readonly #outputLines = new LineSplitter((line) => this.#log("output", cleanLine(line)));

  #started = false;
  #phase: Phase = "loading";
  #operation: Operation = "install";
  #steps = freshSteps();
  #notice: Notice | null = null;
  #manifest: FirmwareManifest | null = null;
  #payload: PayloadBytes | null = null;
  #payloadWanted = false;
  #payloadLoading = false;
  #session: DeviceSession | null = null;
  /** The open session went away while something else was in flight. */
  #sessionLost = false;
  #device: ConnectedDevice | null = null;
  #busy = false;
  #state: InstallerState;

  constructor(deps: InstallerDeps) {
    this.#deps = deps;
    this.#steps.browser.status = "active";
    this.#state = this.#buildState();
  }

  getState(): InstallerState {
    return this.#state;
  }

  /** Calls `listener` on every state change. Returns a function that stops it. */
  subscribe(listener: (state: InstallerState) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  /** Calls `listener` for every log line. Returns a function that stops it. */
  onLog(listener: (entry: LogEntry) => void): () => void {
    this.#logListeners.add(listener);
    return () => this.#logListeners.delete(listener);
  }

  /** Checks the browser and loads the manifest. Call once. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    const { hasWebUsb, isSecureContext } = this.#deps.environment;
    const usable = hasWebUsb && isSecureContext;
    if (usable) {
      this.#setStep("browser", "done", "WebUSB is available.");
      this.#setStep("bundle", "active");
    } else {
      this.#setStep("browser", "failed", isSecureContext ? "WebUSB is not available." : "This page is not served securely.");
      this.#phase = "unsupported";
      this.#notice = isSecureContext ? messages.unsupportedBrowser() : messages.insecureContext();
      this.#log("error", isSecureContext ? "navigator.usb is missing in this browser." : "Not a secure context.");
    }
    this.#publish();

    await this.#loadManifest(usable);
  }

  /**
   * Allows the payload download to start. The page calls this when the
   * installer scrolls into view, so visitors who never get that far do not
   * download the firmware.
   */
  prepare(): void {
    this.#payloadWanted = true;
    void this.#loadPayload();
  }

  /** Runs the action behind one of the buttons in `state.actions`. */
  async run(action: ActionId): Promise<void> {
    switch (action) {
      case "retry":
        return this.#retryBundle();
      case "connect":
        return this.#connect();
      case "install":
        return this.#install();
      case "uninstall":
        return this.#uninstall();
      case "disconnect":
        return this.#disconnect();
    }
  }

  // --- Firmware bundle -------------------------------------------------------

  async #loadManifest(usable: boolean): Promise<void> {
    let manifest: FirmwareManifest;
    try {
      manifest = await this.#deps.loadManifest();
    } catch (error) {
      if (usable) this.#bundleFailed(error, "manifest-unavailable");
      else this.#logBundleError(error);
      return;
    }

    this.#manifest = manifest;
    this.#log("info", `Manifest: ${manifest.name} ${manifest.version}, released ${manifest.released}.`);
    if (!usable) {
      this.#publish();
      return;
    }

    if (!isPublished(manifest)) {
      this.#phase = "unpublished";
      this.#setStep("bundle", "pending", "Not published yet.");
      this.#notice = messages.notPublished();
      this.#log("info", "The manifest is a placeholder (empty SHA-256): no firmware bundle is published.");
      this.#publish();
      return;
    }

    this.#phase = "preparing";
    this.#setStep("bundle", "active", `${manifest.file} · ${formatBytes(manifest.size)}`);
    this.#publish();
    await this.#loadPayload();
  }

  async #loadPayload(): Promise<void> {
    const manifest = this.#manifest;
    if (!this.#payloadWanted || this.#payloadLoading || this.#phase !== "preparing" || manifest === null) return;
    this.#payloadLoading = true;

    this.#setStep("bundle", "active", `Downloading ${manifest.file}…`, 0);
    this.#publish();

    let payload: PayloadBytes;
    try {
      payload = await this.#deps.loadPayload(manifest, (received, total) => {
        this.#setStep(
          "bundle",
          "active",
          `Downloading ${manifest.file}: ${formatBytes(received)} of ${formatBytes(total)}`,
          total > 0 ? Math.min(1, received / total) : null,
        );
        this.#publish();
      });
    } catch (error) {
      this.#payloadLoading = false;
      this.#bundleFailed(error, "payload-unavailable");
      return;
    }
    this.#payloadLoading = false;
    this.#payload = payload;

    this.#setStep(
      "bundle",
      "done",
      `${manifest.name} ${manifest.version} · ${formatBytes(manifest.size)} · SHA-256 ${shortHash(manifest.sha256)} verified`,
    );
    this.#log("info", `Firmware bundle verified: ${manifest.file}, ${manifest.size} bytes, SHA-256 ${manifest.sha256}.`);
    this.#phase = "ready";
    this.#setStep("select", "active");
    this.#publish();

    // Load the USB code now, so that a click can open the browser's device
    // chooser straight away (the chooser needs a fresh user gesture).
    void this.#deps.getConnector().catch(() => undefined);
  }

  async #retryBundle(): Promise<void> {
    if (this.#busy || this.#phase !== "bundle-error") return;
    this.#phase = "loading";
    this.#notice = null;
    this.#payloadWanted = true;
    this.#setStep("bundle", "active");
    this.#publish();
    await this.#loadManifest(true);
  }

  #logBundleError(error: unknown): void {
    if (error instanceof BundleError) {
      this.#log("error", error.message);
      for (const detail of error.details) this.#log("error", detail);
    } else {
      this.#log("error", describeError(error));
    }
  }

  #bundleFailed(error: unknown, fallback: Exclude<BundleErrorCode, "not-published">): void {
    this.#logBundleError(error);
    const code = error instanceof BundleError ? error.code : fallback;
    if (code === "not-published") {
      this.#phase = "unpublished";
      this.#setStep("bundle", "pending", "Not published yet.");
      this.#notice = messages.notPublished();
    } else {
      this.#phase = "bundle-error";
      this.#setStep("bundle", "failed", error instanceof BundleError ? error.message : "Unexpected error.");
      this.#notice = messages.bundleProblem(code);
    }
    this.#publish();
  }

  // --- Connecting ------------------------------------------------------------

  async #connect(): Promise<void> {
    const manifest = this.#manifest;
    if (this.#busy || manifest === null || this.#payload === null) return;
    if (this.#phase !== "ready" && this.#phase !== "finished") return;

    // "Check installation" starts from the finished screen; if the user
    // closes the chooser, that screen (and its next steps) comes back.
    const finishedScreen = this.#phase === "finished" ? this.#snapshot() : null;

    this.#busy = true;
    try {
      this.#phase = "connecting";
      this.#operation = "install";
      this.#notice = null;
      this.#device = null;
      this.#resetDeviceSteps();
      this.#setStep("select", "active", "Pick the Car Thing in the browser's device list.");
      this.#publish();

      let pending: PendingDevice | null;
      try {
        const connector: DeviceConnector = await this.#deps.getConnector();
        try {
          pending = await connector.request();
        } catch (error) {
          this.#log("error", `The device chooser failed: ${describeError(error)}`);
          this.#connectFailed("select", messages.chooserFailed());
          return;
        }
      } catch (error) {
        this.#log("error", `The USB code could not be loaded: ${describeError(error)}`);
        this.#connectFailed("select", messages.installerCodeFailed());
        return;
      }

      if (pending === null) {
        this.#log("info", "No device was selected.");
        if (finishedScreen !== null) {
          this.#restore(finishedScreen);
        } else {
          this.#phase = "ready";
          this.#setStep("select", "active");
          this.#notice = messages.chooserDismissed(manifest);
        }
        return;
      }

      const name = pending.name.trim();
      const serial = pending.serial.trim();
      // Not every device reports a product name or a serial number.
      const label = `${name === "" ? "USB device" : name}${serial === "" ? "" : ` · serial ${serial}`}`;
      this.#device = { name, serial, identity: null, support: null };
      this.#setStep("select", "done", label);
      this.#setStep("connect", "active");
      this.#log("info", `Selected ${label}.`);
      this.#publish();

      let session: DeviceSession;
      try {
        session = await pending.open();
      } catch (error) {
        this.#log("error", `Opening the device failed: ${describeError(error)}`);
        this.#device = null;
        this.#connectFailed("connect", messages.connectionFailed(error instanceof ConnectionError ? error.code : "failed"));
        return;
      }
      this.#adopt(session);
      this.#setStep("connect", "done", "ADB connection open.");
      this.#setStep("identify", "active");
      this.#log("info", "ADB connection open.");
      this.#publish();

      let identity: DeviceIdentity;
      try {
        identity = await withTimeout(
          identifyDevice(session, manifest, {
            onCommand: (cmd) => this.#log("command", cmd),
            onOutput: (text) => this.#outputLines.push(text),
          }),
          this.#deps.identifyTimeoutMs ?? DEFAULT_IDENTIFY_TIMEOUT_MS,
          () => new IdentifyError("The device did not answer the version checks in time.", true),
        );
      } catch (error) {
        this.#outputLines.flush();
        this.#log("error", `Identifying the device failed: ${describeError(error)}`);
        await this.#release();
        this.#connectFailed(
          "identify",
          messages.identifyFailed(error instanceof IdentifyError ? error.connectionLost : true),
        );
        return;
      }
      this.#outputLines.flush();

      const support = checkSupport(identity, manifest.requires);
      this.#device = { name, serial, identity, support };
      const installed = identity.installedVersion === null ? "not installed" : `installed: ${identity.installedVersion}`;
      const summary = `Kernel ${identity.kernel} · Refrain ${installed}`;
      this.#log(
        "info",
        `Kernel ${identity.kernel}; USB gadget script ${identity.hasGadgetScript ? "present" : "missing"}; Refrain ${installed}.`,
      );

      if (!support.ok) {
        this.#log("info", `Not supported (${support.reason}). Nothing was changed on the device.`);
        this.#setStep("identify", "failed", summary);
        this.#notice = messages.unsupportedDevice(support.reason, identity, manifest);
        if (identity.installedVersion === null) {
          // Nothing can be done with this device, so let go of it.
          await this.#release();
          this.#phase = "ready";
        } else {
          this.#phase = "connected";
        }
        return;
      }

      this.#setStep("identify", "done", summary);
      this.#phase = "connected";
      this.#notice = messages.connected(identity, manifest);
    } finally {
      this.#settle();
    }
  }

  /** Marks the step that went wrong and returns to "ready", where Connect starts over. */
  #connectFailed(step: StepId, notice: Notice): void {
    this.#setStep(step, "failed");
    this.#phase = "ready";
    this.#notice = notice;
  }

  async #disconnect(): Promise<void> {
    if (this.#busy) return;
    if (this.#phase !== "connected" && this.#phase !== "failed") return;

    this.#busy = true;
    try {
      await this.#release();
      this.#log("info", "Disconnected.");
      this.#backToReady(null);
    } finally {
      this.#settle();
    }
  }

  // --- Install and uninstall -------------------------------------------------

  async #install(): Promise<void> {
    const manifest = this.#manifest;
    const payload = this.#payload;
    const session = this.#session;
    if (this.#busy || manifest === null || payload === null || session === null) return;
    if (this.#phase !== "connected" && this.#phase !== "failed") return;
    // The buttons never offer this for an unsupported device; refuse here as well.
    if (this.#device?.support?.ok !== true) return;

    this.#busy = true;
    try {
      this.#operation = "install";
      this.#phase = "working";
      this.#notice = messages.working("install");
      this.#setStep("transfer", "active", null, 0);
      this.#setStep("run", "pending");
      this.#setStep("restart", "pending");
      this.#log("info", `Installing ${manifest.name} ${manifest.version}.`);
      this.#publish();

      const result = await installFirmware(session, manifest, payload, this.#operationHooks(manifest));
      await this.#conclude("install", manifest, result);
    } finally {
      this.#settle();
    }
  }

  async #uninstall(): Promise<void> {
    const manifest = this.#manifest;
    const session = this.#session;
    const installedVersion = this.#device?.identity?.installedVersion ?? null;
    if (this.#busy || manifest === null || session === null || installedVersion === null) return;
    if (this.#phase !== "connected" && this.#phase !== "failed") return;

    this.#busy = true;
    this.#publish();
    try {
      const confirmed = await this.#deps.confirmUninstall(installedVersion).catch(() => false);
      if (!confirmed) return;
      // The device may have been unplugged while the question was on screen.
      if (this.#sessionLost || this.#session !== session) return;

      this.#operation = "uninstall";
      this.#phase = "working";
      this.#notice = messages.working("uninstall");
      this.#setStep("transfer", "pending");
      this.#setStep("run", "active");
      this.#setStep("restart", "pending");
      this.#log("info", `Uninstalling Refrain ${installedVersion}.`);
      this.#publish();

      const result = await uninstallFirmware(session, manifest, this.#operationHooks(manifest));
      await this.#conclude("uninstall", manifest, result);
    } finally {
      this.#settle();
    }
  }

  #operationHooks(manifest: FirmwareManifest): OperationHooks {
    return {
      onStage: (stage) => {
        if (stage === "transfer") {
          this.#log("info", `Copying ${manifest.file} to ${manifest.install.pushTo}.`);
        } else {
          if (this.#operation === "install") {
            this.#setStep("transfer", "done", `${formatBytes(manifest.size)} copied to ${manifest.install.pushTo}`);
          }
          this.#setStep("run", "active");
        }
        this.#publish();
      },
      onCommand: (cmd, index, total) => {
        this.#outputLines.flush();
        this.#log("command", cmd);
        this.#setStep("run", "active", total > 1 ? `Command ${index + 1} of ${total}: ${cmd}` : cmd);
        this.#publish();
      },
      onOutput: (text) => this.#outputLines.push(text),
      onNote: (message) => {
        this.#outputLines.flush();
        this.#log("info", message);
      },
      onProgress: (sent, total) => {
        this.#setStep(
          "transfer",
          "active",
          `${formatBytes(sent)} of ${formatBytes(total)}`,
          total > 0 ? Math.min(1, sent / total) : null,
        );
        this.#publish();
      },
    };
  }

  /** Records the outcome of an install or uninstall, and restarts the device after a success. */
  async #conclude(operation: Operation, manifest: FirmwareManifest, result: OperationResult): Promise<void> {
    this.#outputLines.flush();
    const script = operation === "install" ? "installer" : "uninstaller";

    if (!result.ok) {
      const { failure } = result;
      const inTransfer =
        failure.kind === "transfer-failed" || (failure.kind === "connection-lost" && failure.stage === "transfer");
      const failedStep: StepId = inTransfer ? "transfer" : "run";
      this.#setStep(failedStep, "failed", this.#steps[failedStep].detail);
      this.#notice = messages.operationFailed(operation, failure);
      this.#log("error", `The ${operation} failed (${failure.kind}).`);
      if (failure.kind === "transfer-failed") this.#log("error", failure.detail);

      if (failure.kind === "connection-lost") {
        await this.#release();
        this.#phase = "ready";
      } else {
        this.#phase = "failed";
      }
      return;
    }

    this.#setStep("run", "done", `The ${script} reported success.`);
    this.#log("info", `The ${script} reported success.`);

    // Neither script restarts the device; that is this page's job.
    const session = this.#session;
    this.#setStep("restart", "active", "Sending the restart command…");
    this.#publish();

    let restarted = session !== null;
    if (session !== null) {
      this.#log("command", "reboot");
      try {
        await session.reboot();
      } catch (error) {
        restarted = false;
        this.#log("error", `The device did not accept the restart command: ${describeError(error)}`);
      }
    }
    await this.#release();

    this.#setStep(
      "restart",
      restarted ? "done" : "failed",
      restarted ? "Restart requested. Give the Car Thing about half a minute." : "The Car Thing did not restart.",
    );
    this.#log("info", restarted ? "Restart requested; the connection closes now." : "Connection closed.");
    this.#phase = "finished";
    this.#notice = messages.finished(operation, manifest, restarted);
  }

  // --- Session bookkeeping ---------------------------------------------------

  #adopt(session: DeviceSession): void {
    this.#session = session;
    this.#sessionLost = false;
    void session.disconnected.then(() => {
      if (this.#session !== session) return;
      this.#sessionLost = true;
      // A flow in flight notices the loss itself and reports it with more context.
      if (!this.#busy) this.#handleLostSession();
    });
  }

  /** Closes the session, if any. The device summary goes with it. */
  async #release(): Promise<void> {
    const session = this.#session;
    this.#session = null;
    this.#sessionLost = false;
    this.#device = null;
    if (session !== null) await session.close().catch(() => undefined);
  }

  /** The device went away while it was idle (connected, or sitting on a failure). */
  #handleLostSession(): void {
    const session = this.#session;
    if (session === null) return;
    this.#session = null;
    this.#sessionLost = false;
    void session.close().catch(() => undefined);

    if (this.#phase === "connected" || this.#phase === "failed") {
      this.#log("info", "The device disconnected.");
      this.#backToReady(messages.disconnected());
      this.#publish();
    }
  }

  /** Ends a flow: clears the busy flag, deals with a device that left meanwhile, publishes. */
  #settle(): void {
    this.#busy = false;
    if (this.#sessionLost) this.#handleLostSession();
    this.#publish();
  }

  #backToReady(notice: Notice | null): void {
    this.#phase = "ready";
    this.#operation = "install";
    this.#notice = notice;
    this.#device = null;
    this.#resetDeviceSteps();
    this.#setStep("select", "active");
  }

  // --- State -----------------------------------------------------------------

  #setStep(id: StepId, status: StepStatus, detail: string | null = null, progress: number | null = null): void {
    this.#steps[id] = { status, detail, progress };
  }

  #resetDeviceSteps(): void {
    for (const id of DEVICE_STEPS) this.#setStep(id, "pending");
  }

  #snapshot(): Snapshot {
    return {
      phase: this.#phase,
      operation: this.#operation,
      steps: structuredClone(this.#steps),
      notice: this.#notice,
      device: this.#device,
    };
  }

  #restore(snapshot: Snapshot): void {
    this.#phase = snapshot.phase;
    this.#operation = snapshot.operation;
    this.#steps = structuredClone(snapshot.steps);
    this.#notice = snapshot.notice;
    this.#device = snapshot.device;
  }

  #stepTitle(id: StepId): string {
    switch (id) {
      case "browser":
        return "Check this browser";
      case "bundle":
        return "Download and verify the firmware";
      case "select":
        return "Choose your Car Thing";
      case "connect":
        return "Connect over USB";
      case "identify":
        return "Check the device";
      case "transfer":
        return "Copy the firmware to the Car Thing";
      case "run":
        return this.#operation === "install" ? "Run the installer" : "Run the uninstaller";
      case "restart":
        return "Restart the Car Thing";
    }
  }

  #actions(): Action[] {
    const busy = this.#busy;
    const installed = this.#device?.identity?.installedVersion ?? null;
    const canInstall = this.#device?.support?.ok === true;

    switch (this.#phase) {
      case "loading":
      case "unsupported":
        return [];
      case "unpublished":
      case "preparing":
        return [{ id: "connect", label: "Connect Car Thing", kind: "primary", disabled: true }];
      case "bundle-error":
        return [{ id: "retry", label: "Try again", kind: "primary", disabled: busy }];
      case "ready":
        return [{ id: "connect", label: "Connect Car Thing", kind: "primary", disabled: busy }];
      case "connecting":
        return [{ id: "connect", label: "Connecting…", kind: "primary", disabled: true }];
      case "connected": {
        const actions: Action[] = [];
        if (canInstall) {
          actions.push({
            id: "install",
            label: installed === null ? `Install Refrain ${this.#manifest?.version ?? ""}`.trim() : "Reinstall/Update",
            kind: "primary",
            disabled: busy,
          });
        }
        if (installed !== null) {
          actions.push({ id: "uninstall", label: "Uninstall Refrain", kind: "danger", disabled: busy });
        }
        actions.push({ id: "disconnect", label: "Disconnect", kind: "quiet", disabled: busy });
        return actions;
      }
      case "working":
        return [
          {
            id: this.#operation,
            label: this.#operation === "install" ? "Installing…" : "Uninstalling…",
            kind: "primary",
            disabled: true,
          },
        ];
      case "failed":
        return [
          { id: this.#operation, label: "Try again", kind: "primary", disabled: busy },
          { id: "disconnect", label: "Disconnect", kind: "quiet", disabled: busy },
        ];
      case "finished":
        return [
          {
            id: "connect",
            label: this.#operation === "install" ? "Check installation" : "Connect again",
            kind: "secondary",
            disabled: busy,
          },
        ];
    }
  }

  #buildState(): InstallerState {
    const installed = this.#device?.identity?.installedVersion ?? null;
    const steps: Step[] = STEP_ORDER.filter((id) => !(id === "transfer" && this.#operation === "uninstall")).map(
      (id) => ({ id, title: this.#stepTitle(id), ...this.#steps[id] }),
    );

    return {
      phase: this.#phase,
      operation: this.#operation,
      steps,
      notice: this.#notice,
      actions: this.#actions(),
      manifest: this.#manifest,
      device: this.#device,
      showNextSteps:
        (this.#phase === "finished" && this.#operation === "install") ||
        (this.#phase === "connected" && installed !== null),
      busy: this.#busy,
    };
  }

  #publish(): void {
    this.#state = this.#buildState();
    for (const listener of this.#stateListeners) listener(this.#state);
  }

  #log(kind: LogEntry["kind"], text: string): void {
    const entry: LogEntry = { kind, text };
    for (const listener of this.#logListeners) listener(entry);
  }
}
