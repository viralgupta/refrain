/**
 * Page entry point. The page is fully readable without this script; it adds
 * the moving device mock, a few small conveniences and the installer.
 */
import { animateDeviceMock } from "./device-mock.ts";
import { loadManifest, loadPayload } from "./installer/bundle.ts";
import type { FetchLike } from "./installer/bundle.ts";
import { Installer } from "./installer/controller.ts";
import type { InstallerDeps } from "./installer/controller.ts";
import { formatDate } from "./installer/format.ts";
import type { FirmwareManifest } from "./installer/manifest.ts";
import type { DeviceConnector } from "./installer/session.ts";
import { createUninstallConfirmation, mountInstaller } from "./installer/view.ts";
import { SITE_LINKS } from "./site.ts";

/** Draws a hairline under the sticky header once the page has scrolled. */
function watchHeader(): void {
  const header = document.querySelector<HTMLElement>("[data-header]");
  if (header === null) return;
  const update = (): void => {
    header.classList.toggle("is-stuck", window.scrollY > 8);
  };
  window.addEventListener("scroll", update, { passive: true });
  update();
}

/** Switches on the links configured in `site.ts`; the rest stay hidden. */
function applySiteLinks(): void {
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a[data-site-link]")) {
    const key = link.dataset["siteLink"];
    const url = key === "extension" || key === "source" ? SITE_LINKS[key] : null;
    if (url === null || !url.startsWith("https://")) continue;
    link.href = url;
    link.rel = "noopener noreferrer";
    // The `hidden` attribute sits on the link itself, or on the list item around it.
    const holder = link.closest<HTMLElement>("[hidden]");
    if (holder !== null) holder.hidden = false;
  }
}

/** "Copy" buttons next to commands. They only appear where copying works. */
function enableCopyButtons(): void {
  if (!("clipboard" in navigator)) return;
  for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
    const text = button.dataset["copy"] ?? "";
    const label = button.textContent;
    button.hidden = false;
    button.addEventListener("click", () => {
      navigator.clipboard.writeText(text).then(
        () => {
          button.textContent = "Copied";
          setTimeout(() => {
            button.textContent = label;
          }, 1600);
        },
        () => undefined,
      );
    });
  }
}

/** Writes the manifest's version wherever the page mentions it. */
function showVersion(manifest: FirmwareManifest): void {
  for (const element of document.querySelectorAll<HTMLElement>("[data-version]")) {
    element.textContent = ` ${manifest.version}`;
  }
  for (const element of document.querySelectorAll<HTMLElement>("[data-version-sentence]")) {
    element.textContent = ` Version ${manifest.version}, released ${formatDate(manifest.released)}.`;
  }
}

/** The dependencies of the real installer: this site's firmware folder and WebUSB. */
function createDeps(confirmUninstall: InstallerDeps["confirmUninstall"]): InstallerDeps {
  // Resolved against the page, so the site also works from a sub-path.
  const manifestUrl = new URL("firmware/manifest.json", document.baseURI).href;
  const fetchFn: FetchLike = (url, init) => fetch(url, init);

  // The USB code is a separate chunk, fetched when the installer needs it.
  let connector: Promise<DeviceConnector> | null = null;
  const getConnector = (): Promise<DeviceConnector> => {
    if (connector === null) {
      const loading = import("./installer/tango-session.ts").then((module) => module.createWebUsbConnector());
      connector = loading;
      // A failed download is retried on the next click instead of being remembered.
      loading.catch(() => {
        if (connector === loading) connector = null;
      });
    }
    return connector;
  };

  return {
    environment: {
      hasWebUsb: "usb" in navigator && navigator.usb !== undefined,
      isSecureContext: window.isSecureContext,
    },
    loadManifest: () => loadManifest(fetchFn, manifestUrl),
    loadPayload: (manifest, onProgress) => loadPayload(fetchFn, manifestUrl, manifest, onProgress),
    getConnector,
    confirmUninstall,
  };
}

async function startInstaller(): Promise<void> {
  const root = document.querySelector<HTMLElement>("[data-installer]");
  const dialog = document.querySelector<HTMLDialogElement>("[data-uninstall-dialog]");
  if (root === null || dialog === null) return;

  const confirmUninstall = createUninstallConfirmation(dialog);
  let deps = createDeps(confirmUninstall);

  // Development only: `?demo=<scenario>` swaps in a scripted fake device.
  // This whole branch is dropped from production builds.
  if (import.meta.env.DEV) {
    const scenario = new URLSearchParams(window.location.search).get("demo");
    if (scenario !== null) {
      const { createDemoDeps } = await import("./installer/demo.ts");
      deps = createDemoDeps(scenario, confirmUninstall);
    }
  }

  const installer = new Installer(deps);
  let shownVersion: string | null = null;
  installer.subscribe((state) => {
    if (state.manifest !== null && state.manifest.version !== shownVersion) {
      shownVersion = state.manifest.version;
      showVersion(state.manifest);
    }
  });
  mountInstaller(root, installer);
  await installer.start();
}

watchHeader();
applySiteLinks();
enableCopyButtons();

const screen = document.querySelector<HTMLElement>("[data-screen]");
if (screen !== null) animateDeviceMock(screen);

void startInstaller();
