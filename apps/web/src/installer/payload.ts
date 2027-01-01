/**
 * Integrity checks for the firmware payload.
 *
 * The payload is verified in the browser, against the size and SHA-256 in the
 * manifest, before anything is sent to a device.
 */

/** Payload bytes backed by a plain `ArrayBuffer`, as Web Crypto requires. */
export type PayloadBytes = Uint8Array<ArrayBuffer>;

export type PayloadCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "size"; readonly expected: number; readonly actual: number }
  | { readonly ok: false; readonly reason: "sha256"; readonly expected: string; readonly actual: string };

/** Lower-case hex SHA-256 of `data`, computed with Web Crypto. */
export async function sha256Hex(data: PayloadBytes): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Checks `data` against the size and SHA-256 a manifest declares.
 *
 * Size is compared first: it is free, and a wrong size usually means the
 * server answered with something other than the payload.
 */
export async function verifyPayload(
  data: PayloadBytes,
  expected: { readonly size: number; readonly sha256: string },
): Promise<PayloadCheck> {
  if (data.byteLength !== expected.size) {
    return { ok: false, reason: "size", expected: expected.size, actual: data.byteLength };
  }
  const expectedHash = expected.sha256.toLowerCase();
  const actualHash = await sha256Hex(data);
  if (actualHash !== expectedHash) {
    return { ok: false, reason: "sha256", expected: expectedHash, actual: actualHash };
  }
  return { ok: true };
}
