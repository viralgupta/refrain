/**
 * Example manifests, shared by the tests and the dev-only demo mode.
 * Nothing in a production build imports this file.
 */
import { parseManifest } from "./manifest.ts";
import type { FirmwareManifest } from "./manifest.ts";

/**
 * A published manifest exactly as the firmware build writes it, as raw JSON.
 * A fresh object on every call, so tests can break it freely.
 */
export function exampleManifestJson(): Record<string, unknown> {
  return {
    name: "Refrain",
    version: "0.1.0",
    released: "2026-12-31",
    file: "refrain-0.1.0.tar.gz",
    size: 3012345,
    sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    requires: { firmware: "Thing Labs 8.9.2", kernel: "4.9.113" },
    install: {
      pushTo: "/tmp/refrain.tar.gz",
      commands: ["rm -rf /tmp/refrain", "tar -xzf /tmp/refrain.tar.gz -C /tmp", "sh /tmp/refrain/install.sh"],
      success: "REFRAIN_INSTALL_OK",
      failure: "REFRAIN_INSTALL_FAILED",
    },
    uninstall: {
      commands: ["sh /usr/share/refrain/uninstall.sh"],
      success: "REFRAIN_UNINSTALL_OK",
      failure: "REFRAIN_UNINSTALL_FAILED",
    },
    installedVersionCommand: "cat /usr/share/refrain/VERSION 2>/dev/null",
  };
}

/**
 * The placeholder: same shape, but `size` 0 and an empty `sha256`. With this
 * in `public/firmware/manifest.json` the page shows "Firmware bundle not
 * published yet" and keeps the installer switched off.
 */
export function placeholderManifestJson(): Record<string, unknown> {
  return { ...exampleManifestJson(), size: 0, sha256: "" };
}

function parsed(json: Record<string, unknown>): FirmwareManifest {
  const result = parseManifest(json);
  if (!result.ok) throw new Error(`Fixture manifest is invalid: ${result.errors.join(" ")}`);
  return result.manifest;
}

/** The example manifest, validated. Pass overrides to describe a specific payload. */
export function exampleManifest(overrides: Partial<Pick<FirmwareManifest, "size" | "sha256" | "file">> = {}): FirmwareManifest {
  return { ...parsed(exampleManifestJson()), ...overrides };
}

export function placeholderManifest(): FirmwareManifest {
  return parsed(placeholderManifestJson());
}
