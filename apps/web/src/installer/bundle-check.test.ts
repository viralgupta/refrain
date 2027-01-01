import { describe, expect, it } from "vitest";

import { checkFirmwareDrop } from "./bundle-check.ts";
import type { ReadFirmwareFile } from "./bundle-check.ts";
import { exampleManifestJson, placeholderManifestJson } from "./fixtures.ts";
import { sha256Hex } from "./payload.ts";

const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const PAYLOAD = encode("pretend this is a gzipped tarball");

/** A firmware folder held in memory. */
function folder(files: Record<string, Uint8Array<ArrayBuffer>>): ReadFirmwareFile & { readonly read: string[] } {
  const read: string[] = [];
  const reader: ReadFirmwareFile = (relativePath) => {
    read.push(relativePath);
    return Promise.resolve(files[relativePath] ?? null);
  };
  return Object.assign(reader, { read });
}

async function manifestFor(payload: Uint8Array<ArrayBuffer>, patch: Record<string, unknown> = {}): Promise<Uint8Array<ArrayBuffer>> {
  const json = { ...exampleManifestJson(), size: payload.byteLength, sha256: await sha256Hex(payload), ...patch };
  return encode(JSON.stringify(json));
}

describe("checkFirmwareDrop", () => {
  it("accepts a payload that matches its manifest", async () => {
    const files = folder({ "manifest.json": await manifestFor(PAYLOAD), "refrain-0.1.0.tar.gz": PAYLOAD });

    const check = await checkFirmwareDrop(files);

    expect(check.status).toBe("ok");
    expect(check.status === "ok" && check.summary).toContain("Refrain 0.1.0");
    expect(files.read).toEqual(["manifest.json", "refrain-0.1.0.tar.gz"]);
  });

  it("accepts a manifest saved with a byte order mark, as a browser would", async () => {
    const manifest = await manifestFor(PAYLOAD);
    const withBom = new Uint8Array(manifest.byteLength + 3);
    withBom.set([0xef, 0xbb, 0xbf]);
    withBom.set(manifest, 3);

    const check = await checkFirmwareDrop(folder({ "manifest.json": withBom, "refrain-0.1.0.tar.gz": PAYLOAD }));

    expect(check.status).toBe("ok");
  });

  it("reports an empty folder as nothing published", async () => {
    expect(await checkFirmwareDrop(folder({}))).toEqual({ status: "unpublished", reason: "there is no manifest.json" });
  });

  it("reports a placeholder manifest as nothing published, without looking for a payload", async () => {
    const files = folder({ "manifest.json": encode(JSON.stringify(placeholderManifestJson())) });

    const check = await checkFirmwareDrop(files);

    expect(check.status).toBe("unpublished");
    expect(files.read).toEqual(["manifest.json"]);
  });

  it("reports a missing payload as nothing published", async () => {
    const check = await checkFirmwareDrop(folder({ "manifest.json": await manifestFor(PAYLOAD) }));

    expect(check).toEqual({
      status: "unpublished",
      reason: "manifest.json names refrain-0.1.0.tar.gz, which is not there",
    });
  });

  it("rejects a payload of the wrong size", async () => {
    const files = folder({ "manifest.json": await manifestFor(PAYLOAD), "refrain-0.1.0.tar.gz": encode("shorter") });

    expect(await checkFirmwareDrop(files)).toEqual({
      status: "broken",
      problems: [`refrain-0.1.0.tar.gz is 7 bytes, but manifest.json says ${PAYLOAD.byteLength}.`],
    });
  });

  it("rejects a payload of the right size with different content", async () => {
    const tampered = PAYLOAD.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    const files = folder({ "manifest.json": await manifestFor(PAYLOAD), "refrain-0.1.0.tar.gz": tampered });

    const check = await checkFirmwareDrop(files);

    expect(check.status).toBe("broken");
    expect(check.status === "broken" && check.problems[0]).toContain(`but manifest.json says ${await sha256Hex(PAYLOAD)}.`);
  });

  it("rejects a manifest that is not JSON", async () => {
    const check = await checkFirmwareDrop(folder({ "manifest.json": encode("{ nope") }));

    expect(check.status).toBe("broken");
    expect(check.status === "broken" && check.problems[0]).toContain("manifest.json is not valid JSON");
  });

  it("rejects a manifest of the wrong shape and lists every problem", async () => {
    const manifest = await manifestFor(PAYLOAD, { version: 1, installedVersionCommand: undefined });

    const check = await checkFirmwareDrop(folder({ "manifest.json": manifest, "refrain-0.1.0.tar.gz": PAYLOAD }));

    expect(check).toEqual({
      status: "broken",
      problems: [
        `manifest.json: "version" must be a string, but it is a number.`,
        `manifest.json: "installedVersionCommand" must be a string, but it is missing.`,
      ],
    });
  });

  it("looks for the payload where the manifest says it is", async () => {
    const files = folder({
      "manifest.json": await manifestFor(PAYLOAD, { file: "0.1.0/refrain.tar.gz" }),
      "0.1.0/refrain.tar.gz": PAYLOAD,
    });

    expect((await checkFirmwareDrop(files)).status).toBe("ok");
    expect(files.read).toEqual(["manifest.json", "0.1.0/refrain.tar.gz"]);
  });
});
