/**
 * Renders the installer's state into the widget in `index.html`.
 *
 * The controller decides everything; this file only draws it. Updates are
 * applied in place (no re-creation of unchanged nodes), so focus, hover and
 * running animations survive progress updates.
 */
import type { Action, ActionId, Installer, InstallerState, LogEntry, Step, StepId } from "./controller.ts";
import { formatBytes, formatDate } from "./format.ts";
import { isPublished } from "./manifest.ts";
import type { Notice } from "./messages.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_DONE = "M3.5 8.4l3 3 6-6.6";
const ICON_FAILED = "M4.5 4.5l7 7M11.5 4.5l-7 7";

const STATUS_TEXT: Record<Step["status"], string> = {
  pending: "not started",
  active: "in progress",
  done: "done",
  failed: "failed",
};

/** Keeps the log panel from growing without bound on a very chatty device. */
const MAX_LOG_LINES = 1500;

function query<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (element === null) throw new Error(`Installer markup is missing ${selector}`);
  return element;
}

function icon(path: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(SVG_NS, "path");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
}

/**
 * Appends `text` to `parent`, turning `code` and [label](https://...) into
 * elements. Everything else stays text, so device output can never inject markup.
 */
function appendRichText(parent: Element, text: string): void {
  const inline = /`([^`]+)`|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(inline)) {
    if (match.index > last) parent.append(text.slice(last, match.index));
    const [whole, code, label, href] = match;
    if (code !== undefined) {
      const element = document.createElement("code");
      element.textContent = code;
      parent.append(element);
    } else if (label !== undefined && href !== undefined) {
      const element = document.createElement("a");
      element.href = href;
      element.rel = "noopener noreferrer";
      element.textContent = label;
      parent.append(element);
    }
    last = match.index + whole.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

interface StepElements {
  readonly item: HTMLLIElement;
  readonly marker: HTMLSpanElement;
  readonly title: HTMLSpanElement;
  readonly status: HTMLSpanElement;
  readonly detail: HTMLSpanElement;
  progress: HTMLProgressElement | null;
  /** What the marker currently shows, to avoid redrawing it. */
  markerKey: string;
}

function createStep(): StepElements {
  const item = document.createElement("li");
  item.className = "flow__step";

  const marker = document.createElement("span");
  marker.className = "flow__marker";
  marker.setAttribute("aria-hidden", "true");

  const body = document.createElement("div");
  const heading = document.createElement("span");
  heading.className = "flow__title";
  const title = document.createElement("span");
  const status = document.createElement("span");
  status.className = "visually-hidden";
  heading.append(title, status);

  const detail = document.createElement("span");
  detail.className = "flow__detail";
  detail.hidden = true;

  body.append(heading, detail);
  item.append(marker, body);
  return { item, marker, title, status, detail, progress: null, markerKey: "" };
}

/** Asks for confirmation in the page's own dialog, or the browser's if `<dialog>` is unavailable. */
export function createUninstallConfirmation(dialog: HTMLDialogElement): () => Promise<boolean> {
  const cancelButton = query<HTMLButtonElement>(dialog, "[data-dialog-cancel]");
  const confirmButton = query<HTMLButtonElement>(dialog, "[data-dialog-confirm]");

  /** Answers the question that is on screen, if there is one. */
  let answer: ((confirmed: boolean) => void) | null = null;
  const settle = (confirmed: boolean): void => {
    const resolve = answer;
    answer = null;
    if (dialog.open) dialog.close();
    resolve?.(confirmed);
  };

  // Every way out answers directly. Nothing waits for the dialog's `close`
  // event alone: browsers deliver it with the next frame, and a tab that is
  // not being painted would leave the installer waiting for it.
  confirmButton.addEventListener("click", () => settle(true));
  cancelButton.addEventListener("click", () => settle(false));
  // Escape.
  dialog.addEventListener("cancel", () => settle(false));
  // A click on the backdrop arrives at the dialog element, outside its box.
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const insideBox =
      event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!insideBox) settle(false);
  });
  // Closed some other way: that is a "no". (A late `close` event from an
  // earlier question must not answer the one that is open now.)
  dialog.addEventListener("close", () => {
    if (!dialog.open) settle(false);
  });

  return () => {
    if (typeof dialog.showModal !== "function") {
      return Promise.resolve(window.confirm("Uninstall Refrain from this Car Thing? The device restarts afterwards."));
    }
    settle(false);
    return new Promise<boolean>((resolve) => {
      answer = resolve;
      dialog.showModal();
      cancelButton.focus();
    });
  };
}

/** Connects an `Installer` to the widget markup under `root`. */
export function mountInstaller(root: HTMLElement, installer: Installer): void {
  const bundleLine = query<HTMLElement>(root, "[data-bundle]");
  const stepList = query<HTMLOListElement>(root, "[data-steps]");
  const deviceFacts = query<HTMLElement>(root, "[data-device]");
  const deviceName = query<HTMLElement>(root, "[data-device-name]");
  const deviceKernel = query<HTMLElement>(root, "[data-device-kernel]");
  const deviceRefrain = query<HTMLElement>(root, "[data-device-refrain]");
  const noticeRegion = query<HTMLElement>(root, "[data-notice]");
  const actionBar = query<HTMLElement>(root, "[data-actions]");
  const nextSteps = query<HTMLElement>(root, "[data-next]");
  const logPanel = query<HTMLDetailsElement>(root, "[data-log]");
  const logScroll = query<HTMLElement>(root, "[data-log-scroll]");
  const logOutput = query<HTMLElement>(root, "[data-log-output]");
  const logCount = query<HTMLElement>(root, "[data-log-count]");
  const logCopy = query<HTMLButtonElement>(root, "[data-log-copy]");

  // --- Steps ---------------------------------------------------------------

  const stepElements = new Map<StepId, StepElements>();
  let stepOrder = "";

  const renderSteps = (steps: readonly Step[]): void => {
    const order = steps.map((step) => step.id).join(",");
    if (order !== stepOrder) {
      stepOrder = order;
      stepList.replaceChildren(
        ...steps.map((step) => {
          let elements = stepElements.get(step.id);
          if (elements === undefined) {
            elements = createStep();
            stepElements.set(step.id, elements);
          }
          return elements.item;
        }),
      );
    }

    steps.forEach((step, index) => {
      const elements = stepElements.get(step.id);
      if (elements === undefined) return;

      elements.item.dataset["status"] = step.status;
      if (step.status === "active") elements.item.setAttribute("aria-current", "step");
      else elements.item.removeAttribute("aria-current");

      const markerKey = step.status === "done" || step.status === "failed" ? step.status : String(index + 1);
      if (markerKey !== elements.markerKey) {
        elements.markerKey = markerKey;
        if (step.status === "done") elements.marker.replaceChildren(icon(ICON_DONE));
        else if (step.status === "failed") elements.marker.replaceChildren(icon(ICON_FAILED));
        else elements.marker.replaceChildren(String(index + 1));
      }

      if (elements.title.textContent !== step.title) elements.title.textContent = step.title;
      const statusText = ` (${STATUS_TEXT[step.status]})`;
      if (elements.status.textContent !== statusText) elements.status.textContent = statusText;

      const detail = step.detail ?? "";
      if (elements.detail.textContent !== detail) elements.detail.textContent = detail;
      elements.detail.hidden = detail === "";

      if (step.progress === null) {
        elements.progress?.remove();
        elements.progress = null;
      } else {
        if (elements.progress === null) {
          const progress = document.createElement("progress");
          progress.className = "flow__progress";
          progress.max = 1;
          progress.setAttribute("aria-label", step.title);
          elements.detail.after(progress);
          elements.progress = progress;
        }
        elements.progress.value = step.progress;
      }
    });
  };

  // --- Notice --------------------------------------------------------------

  let shownNotice: Notice | null = null;

  const renderNotice = (notice: Notice | null, openLogOnError: boolean): void => {
    if (notice === shownNotice) return;
    shownNotice = notice;
    if (notice === null) {
      noticeRegion.replaceChildren();
      return;
    }

    const box = document.createElement("div");
    box.className = "notice";
    box.dataset["tone"] = notice.tone;

    const title = document.createElement("p");
    title.className = "notice__title";
    title.textContent = notice.title;
    box.append(title);

    for (const paragraph of notice.body) {
      const element = document.createElement("p");
      element.className = "notice__body";
      appendRichText(element, paragraph);
      box.append(element);
    }

    if (notice.steps.length > 0) {
      const list = document.createElement("ol");
      list.className = "notice__steps";
      for (const step of notice.steps) {
        const element = document.createElement("li");
        appendRichText(element, step);
        list.append(element);
      }
      box.append(list);
    }

    noticeRegion.replaceChildren(box);
    // The details an error points to live in the log; have it open already.
    if (notice.tone === "error" && openLogOnError) logPanel.open = true;
  };

  // --- Actions -------------------------------------------------------------

  let actionsKey = "";

  const renderActions = (actions: readonly Action[]): void => {
    const key = actions.map((action) => `${action.id}|${action.label}|${action.kind}|${action.disabled}`).join(";");
    if (key === actionsKey) return;
    actionsKey = key;

    const focused = document.activeElement;
    const hadFocus = focused instanceof HTMLElement && actionBar.contains(focused);
    const focusedId = hadFocus ? focused.dataset["action"] : undefined;

    const buttons = actions.map((action) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `button button--${action.kind}`;
      button.dataset["action"] = action.id;
      button.textContent = action.label;
      // `aria-disabled` rather than `disabled`: the button keeps keyboard
      // focus while the thing it started is running.
      if (action.disabled) button.setAttribute("aria-disabled", "true");
      return button;
    });
    actionBar.replaceChildren(...buttons);

    if (hadFocus) {
      const sameAction = buttons.find((button) => button.dataset["action"] === focusedId);
      const firstEnabled = buttons.find((button) => button.getAttribute("aria-disabled") !== "true");
      (sameAction ?? firstEnabled ?? buttons[0] ?? noticeRegion).focus();
    }
  };

  actionBar.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
    if (button === null || button.getAttribute("aria-disabled") === "true") return;
    void installer.run(button.dataset["action"] as ActionId);
  });

  // --- Log -----------------------------------------------------------------

  const logLines: string[] = [];
  let logStarted = false;

  const appendLog = (entry: LogEntry): void => {
    const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
    const text = `${time}  ${entry.kind === "command" ? "$ " : ""}${entry.text}`;

    const pinned = logScroll.scrollHeight - logScroll.scrollTop - logScroll.clientHeight < 24;
    if (!logStarted) {
      logStarted = true;
      logOutput.replaceChildren();
    }

    const line = document.createElement("span");
    line.className = "log__line";
    line.dataset["kind"] = entry.kind;
    line.textContent = `${text}\n`;
    logOutput.append(line);
    logLines.push(text);

    if (logLines.length > MAX_LOG_LINES) {
      logLines.shift();
      logOutput.firstElementChild?.remove();
    }
    logCount.textContent = `${logLines.length} ${logLines.length === 1 ? "line" : "lines"}`;
    if (pinned) logScroll.scrollTop = logScroll.scrollHeight;
  };

  logCopy.addEventListener("click", () => {
    const restore = (): void => {
      logCopy.textContent = "Copy log";
    };
    navigator.clipboard.writeText(logLines.join("\n")).then(
      () => {
        logCopy.textContent = "Copied";
        setTimeout(restore, 1600);
      },
      () => {
        logCopy.textContent = "Couldn't copy";
        setTimeout(restore, 1600);
      },
    );
  });

  // --- Everything else -----------------------------------------------------

  const warnBeforeLeaving = (event: BeforeUnloadEvent): void => {
    event.preventDefault();
  };
  let guardingUnload = false;

  const render = (state: InstallerState): void => {
    root.dataset["phase"] = state.phase;
    root.toggleAttribute("data-busy", state.busy);

    const { manifest, device } = state;
    if (manifest !== null) {
      bundleLine.textContent = isPublished(manifest)
        ? `${manifest.name} ${manifest.version} · ${formatBytes(manifest.size)} · released ${formatDate(manifest.released)}`
        : `${manifest.name} ${manifest.version} · not published yet`;
    } else if (state.phase === "loading") {
      bundleLine.textContent = "Loading firmware information…";
    } else {
      // Still on its way for a browser that cannot use the installer; otherwise it failed to load.
      bundleLine.textContent = state.phase === "unsupported" ? "" : "No firmware information";
    }

    renderSteps(state.steps);

    const identity = device?.identity ?? null;
    deviceFacts.hidden = device === null || identity === null;
    if (device !== null && identity !== null) {
      const name = device.name === "" ? "USB device" : device.name;
      deviceName.textContent = device.serial === "" ? name : `${name} · ${device.serial}`;
      deviceKernel.textContent = identity.kernel;
      deviceRefrain.textContent =
        identity.installedVersion === null ? "not installed" : `installed: ${identity.installedVersion}`;
    }

    // An unsupported browser is fully explained by its notice; the log adds nothing.
    renderNotice(state.notice, state.phase !== "unsupported");
    renderActions(state.actions);
    nextSteps.hidden = !state.showNextSteps;

    // Closing the tab in the middle of an install would cut it off.
    const shouldGuard = state.phase === "working";
    if (shouldGuard !== guardingUnload) {
      guardingUnload = shouldGuard;
      if (shouldGuard) window.addEventListener("beforeunload", warnBeforeLeaving);
      else window.removeEventListener("beforeunload", warnBeforeLeaving);
    }
  };

  installer.onLog(appendLog);
  installer.subscribe(render);
  render(installer.getState());

  // The firmware is downloaded only when the visitor is about to need it: when
  // the installer comes near the viewport, or as soon as they reach for it.
  let observer: IntersectionObserver | null = null;
  const wanted = (): void => {
    observer?.disconnect();
    observer = null;
    root.removeEventListener("pointerenter", wanted);
    root.removeEventListener("focusin", wanted);
    document.removeEventListener("click", wantedByLink);
    installer.prepare();
  };
  // A click on a link to the section the installer sits in ("Install" in the header, for one).
  const sectionId = root.closest("section[id]")?.id ?? "";
  const wantedByLink = (event: MouseEvent): void => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (sectionId !== "" && link?.getAttribute("href") === `#${sectionId}`) wanted();
  };

  root.addEventListener("pointerenter", wanted);
  root.addEventListener("focusin", wanted);
  document.addEventListener("click", wantedByLink);
  if ("IntersectionObserver" in window) {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) wanted();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(root);
  } else {
    wanted();
  }
}
