/**
 * Loads the firmware bundle (manifest + payload) from the site itself.
 *
 * `fetch` is passed in so the same code runs against a fake in tests. Every
 * failure becomes a `BundleError` with a code the UI turns into plain words;
 * technical details ride along for the log panel.
 */
import type { FirmwareManifest } from "./manifest.ts";
import { isPublished, parseManifest } from "./manifest.ts";
import type { PayloadBytes } from "./payload.ts";
import { verifyPayload } from "./payload.ts";

export type BundleErrorCode =
  /** Placeholder manifest, or the manifest or payload file is not on the server. */
  | "not-published"
  | "manifest-unavailable"
  | "manifest-invalid"
  | "payload-unavailable"
  | "payload-mismatch";

export class BundleError extends Error {
  override readonly name = "BundleError";
  readonly code: BundleErrorCode;
  /** Technical details for the log panel; never shown as the headline. */
  readonly details: readonly string[];

  constructor(code: BundleErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Always revalidate: a stale manifest could point at a payload that is gone. */
const REQUEST_INIT: RequestInit = { cache: "no-cache" };

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function isMissing(response: Response): boolean {
  return response.status === 404 || response.status === 410;
}

/** Static hosts with a single-page fallback answer unknown paths with the HTML page. */
function isHtml(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html");
}

/** Fetches and validates `manifest.json`. A valid placeholder manifest is returned as-is. */
export async function loadManifest(fetchFn: FetchLike, manifestUrl: string): Promise<FirmwareManifest> {
  let response: Response;
  try {
    response = await fetchFn(manifestUrl, REQUEST_INIT);
  } catch (error) {
    throw new BundleError("manifest-unavailable", "The firmware manifest could not be downloaded.", [
      `GET ${manifestUrl} failed: ${describeError(error)}`,
    ]);
  }

  if (isMissing(response) || (response.ok && isHtml(response))) {
    throw new BundleError("not-published", "No firmware manifest is published on this site.", [
      `GET ${manifestUrl} returned HTTP ${response.status}`,
    ]);
  }
  if (!response.ok) {
    throw new BundleError("manifest-unavailable", "The firmware manifest could not be downloaded.", [
      `GET ${manifestUrl} returned HTTP ${response.status}`,
    ]);
  }

  let json: unknown;
  try {
    json = JSON.parse(await response.text());
  } catch (error) {
    throw new BundleError("manifest-invalid", "The firmware manifest is not valid JSON.", [describeError(error)]);
  }

  const result = parseManifest(json);
  if (!result.ok) {
    throw new BundleError("manifest-invalid", "The firmware manifest is not valid.", result.errors);
  }
  return result.manifest;
}

/**
 * Reads a response body, reporting progress against `expectedSize`.
 *
 * Stops as soon as more than `expectedSize` bytes arrive: that can never
 * verify, so there is no point downloading the rest. The returned array then
 * holds what was received so far (longer than expected).
 */
async function readBody(
  response: Response,
  expectedSize: number,
  onProgress?: (received: number, total: number) => void,
): Promise<PayloadBytes> {
  const body = response.body;
  if (body === null) {
    return new Uint8Array(await response.arrayBuffer());
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (received > expectedSize) {
      await reader.cancel().catch(() => undefined);
      break;
    }
    onProgress?.(received, expectedSize);
  }

  const data = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

/**
 * Downloads the payload named in `manifest` and verifies its size and
 * SHA-256. Resolves only with bytes that match the manifest exactly.
 */
export async function loadPayload(
  fetchFn: FetchLike,
  manifestUrl: string,
  manifest: FirmwareManifest,
  onProgress?: (received: number, total: number) => void,
): Promise<PayloadBytes> {
  if (!isPublished(manifest)) {
    throw new BundleError("not-published", "The firmware manifest is a placeholder without a payload hash.");
  }

  // `file` is validated as a plain relative path, so this stays below the manifest's folder.
  const payloadUrl = new URL(manifest.file, manifestUrl).href;

  let response: Response;
  try {
    response = await fetchFn(payloadUrl, REQUEST_INIT);
  } catch (error) {
    throw new BundleError("payload-unavailable", "The firmware bundle could not be downloaded.", [
      `GET ${payloadUrl} failed: ${describeError(error)}`,
    ]);
  }

  if (isMissing(response) || (response.ok && isHtml(response))) {
    throw new BundleError("not-published", "The firmware bundle named in the manifest is not on this site.", [
      `GET ${payloadUrl} returned HTTP ${response.status}`,
    ]);
  }
  if (!response.ok) {
    throw new BundleError("payload-unavailable", "The firmware bundle could not be downloaded.", [
      `GET ${payloadUrl} returned HTTP ${response.status}`,
    ]);
  }

  // Read before the body: a server that labels the stored ".gz" file as a
  // content encoding makes the browser unpack it, and other bytes arrive.
  const contentEncoding = (response.headers.get("content-encoding") ?? "").trim();

  let data: PayloadBytes;
  try {
    data = await readBody(response, manifest.size, onProgress);
  } catch (error) {
    throw new BundleError("payload-unavailable", "The firmware bundle download was interrupted.", [
      `Reading ${payloadUrl} failed: ${describeError(error)}`,
    ]);
  }

  const check = await verifyPayload(data, manifest);
  if (!check.ok) {
    const detail =
      check.reason === "size"
        ? `Size mismatch: the manifest says ${check.expected} bytes, the server sent ${
            check.actual > check.expected ? "more" : String(check.actual)
          }.`
        : `SHA-256 mismatch: the manifest says ${check.expected}, the download hashes to ${check.actual}.`;
    throw new BundleError("payload-mismatch", "The firmware bundle does not match its manifest.", [
      detail,
      contentEncoding === ""
        ? "The payload must be served byte for byte, exactly as it was published."
        : `The server sent the payload with "Content-Encoding: ${contentEncoding}", so the browser unpacked it in transit and other bytes arrived than were published. The payload must be served byte for byte, without a Content-Encoding.`,
    ]);
  }

  onProgress?.(data.byteLength, manifest.size);
  return data;
}
