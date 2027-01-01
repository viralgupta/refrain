/**
 * Checks a firmware drop (`manifest.json` plus the payload it names) the same
 * way the installer will check it in a visitor's browser.
 *
 * `vite.config.ts` runs this against `public/firmware/` so that a build with
 * a payload that does not match its manifest fails on the spot, instead of
 * shipping an installer that refuses the download for every visitor. It reads
 * files through a callback, so it has no dependency on Node and is unit-tested
 * in memory. The site itself never imports it.
 */
import { isPublished, parseManifest } from "./manifest.ts";
import type { PayloadBytes } from "./payload.ts";
import { verifyPayload } from "./payload.ts";

/** Reads a file by its path relative to the firmware folder. `null` when it does not exist. */
export type ReadFirmwareFile = (relativePath: string) => Promise<PayloadBytes | null>;

export type BundleCheck =
  /** Manifest and payload agree: the installer will accept this bundle. */
  | { readonly status: "ok"; readonly summary: string }
  /** Nothing usable is published. The page says so and keeps the installer switched off. */
  | { readonly status: "unpublished"; readonly reason: string }
  /** The drop contradicts itself. The installer would show an error to every visitor. */
  | { readonly status: "broken"; readonly problems: readonly string[] };

export const MANIFEST_FILE = "manifest.json";

export async function checkFirmwareDrop(read: ReadFirmwareFile): Promise<BundleCheck> {
  const manifestBytes = await read(MANIFEST_FILE);
  if (manifestBytes === null) {
    return { status: "unpublished", reason: `there is no ${MANIFEST_FILE}` };
  }

  let json: unknown;
  try {
    // Decoded the way a browser decodes a fetched file: a byte order mark is dropped.
    json = JSON.parse(new TextDecoder("utf-8").decode(manifestBytes));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "broken", problems: [`${MANIFEST_FILE} is not valid JSON: ${detail}`] };
  }

  const parsed = parseManifest(json);
  if (!parsed.ok) {
    return { status: "broken", problems: parsed.errors.map((problem) => `${MANIFEST_FILE}: ${problem}`) };
  }
  const { manifest } = parsed;

  if (!isPublished(manifest)) {
    return { status: "unpublished", reason: `${MANIFEST_FILE} is a placeholder (its "sha256" is empty)` };
  }

  const payload = await read(manifest.file);
  if (payload === null) {
    return { status: "unpublished", reason: `${MANIFEST_FILE} names ${manifest.file}, which is not there` };
  }

  const verdict = await verifyPayload(payload, manifest);
  if (!verdict.ok) {
    return {
      status: "broken",
      problems: [
        verdict.reason === "size"
          ? `${manifest.file} is ${verdict.actual} bytes, but ${MANIFEST_FILE} says ${verdict.expected}.`
          : `${manifest.file} has SHA-256 ${verdict.actual}, but ${MANIFEST_FILE} says ${verdict.expected}.`,
      ],
    };
  }

  return {
    status: "ok",
    summary: `${manifest.name} ${manifest.version} (${manifest.file}, ${manifest.size} bytes, SHA-256 matches)`,
  };
}
