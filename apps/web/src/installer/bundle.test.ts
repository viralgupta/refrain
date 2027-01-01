import { describe, expect, it } from "vitest";

import { BundleError, loadManifest, loadPayload } from "./bundle.ts";
import type { BundleErrorCode, FetchLike } from "./bundle.ts";
import { exampleManifest, exampleManifestJson, placeholderManifest, placeholderManifestJson } from "./fixtures.ts";
import { sha256Hex } from "./payload.ts";

const MANIFEST_URL = "https://refrain.test/firmware/manifest.json";
const PAYLOAD_URL = "https://refrain.test/firmware/refrain-0.1.0.tar.gz";

/** A `fetch` that serves fixed responses by URL and remembers what was asked for. */
function fakeFetch(routes: Record<string, () => Response>): FetchLike & { readonly requested: string[] } {
  const requested: string[] = [];
  const fetchFn: FetchLike = (url) => {
    requested.push(url);
    const route = routes[url];
    return Promise.resolve(route === undefined ? new Response("not found", { status: 404 }) : route());
  };
  return Object.assign(fetchFn, { requested });
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

/** The single-page fallback some static hosts answer unknown paths with. */
function htmlFallback(): Response {
  return new Response("<!doctype html><title>Refrain</title>", { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function codeOf(promise: Promise<unknown>): Promise<BundleErrorCode | "resolved"> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    if (error instanceof BundleError) return error.code;
    throw error;
  }
}

/** Splits bytes into a stream of small chunks, like a network would. */
function chunked(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

describe("loadManifest", () => {
  it("returns the validated manifest", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: () => json(exampleManifestJson()) });
    await expect(loadManifest(fetchFn, MANIFEST_URL)).resolves.toEqual(exampleManifest());
  });

  it("returns a placeholder manifest as it is", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: () => json(placeholderManifestJson()) });
    await expect(loadManifest(fetchFn, MANIFEST_URL)).resolves.toEqual(placeholderManifest());
  });

  it("treats a missing manifest as nothing published", async () => {
    expect(await codeOf(loadManifest(fakeFetch({}), MANIFEST_URL))).toBe("not-published");
  });

  it("treats the host's HTML fallback page as nothing published", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: htmlFallback });
    expect(await codeOf(loadManifest(fetchFn, MANIFEST_URL))).toBe("not-published");
  });

  it("reports a server error as unavailable", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: () => new Response("oops", { status: 503 }) });
    expect(await codeOf(loadManifest(fetchFn, MANIFEST_URL))).toBe("manifest-unavailable");
  });

  it("reports a network failure as unavailable, with the cause in the details", async () => {
    const offline: FetchLike = () => Promise.reject(new TypeError("Failed to fetch"));
    const error = await loadManifest(offline, MANIFEST_URL).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BundleError);
    expect((error as BundleError).code).toBe("manifest-unavailable");
    expect((error as BundleError).details.join(" ")).toContain("Failed to fetch");
  });

  it("rejects text that is not JSON", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: () => new Response("{ not json", { headers: { "content-type": "application/json" } }) });
    expect(await codeOf(loadManifest(fetchFn, MANIFEST_URL))).toBe("manifest-invalid");
  });

  it("rejects JSON of the wrong shape and lists what is wrong", async () => {
    const fetchFn = fakeFetch({ [MANIFEST_URL]: () => json({ ...exampleManifestJson(), size: "big" }) });
    const error = await loadManifest(fetchFn, MANIFEST_URL).catch((caught: unknown) => caught);
    expect((error as BundleError).code).toBe("manifest-invalid");
    expect((error as BundleError).details).toEqual([`"size" must be a number, but it is a string.`]);
  });
});

describe("loadPayload", () => {
  const bytes = new TextEncoder().encode("refrain firmware payload ".repeat(400));

  async function published() {
    return exampleManifest({ size: bytes.byteLength, sha256: await sha256Hex(bytes) });
  }

  it("downloads the file next to the manifest and returns verified bytes", async () => {
    const manifest = await published();
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response(chunked(bytes, 1024)) });
    const progress: number[] = [];

    const data = await loadPayload(fetchFn, MANIFEST_URL, manifest, (received) => progress.push(received));

    expect(fetchFn.requested).toEqual([PAYLOAD_URL]);
    expect(data).toEqual(bytes);
    expect(progress.length).toBeGreaterThan(2);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(bytes.byteLength);
  });

  it("does not ask the server for anything when the manifest is a placeholder", async () => {
    const fetchFn = fakeFetch({});
    expect(await codeOf(loadPayload(fetchFn, MANIFEST_URL, placeholderManifest()))).toBe("not-published");
    expect(fetchFn.requested).toEqual([]);
  });

  it("treats a missing payload as nothing published", async () => {
    expect(await codeOf(loadPayload(fakeFetch({}), MANIFEST_URL, await published()))).toBe("not-published");
  });

  it("treats the host's HTML fallback page as nothing published", async () => {
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: htmlFallback });
    expect(await codeOf(loadPayload(fetchFn, MANIFEST_URL, await published()))).toBe("not-published");
  });

  it("reports a server error as unavailable", async () => {
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response("oops", { status: 500 }) });
    expect(await codeOf(loadPayload(fetchFn, MANIFEST_URL, await published()))).toBe("payload-unavailable");
  });

  it("rejects a truncated download", async () => {
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response(chunked(bytes.slice(0, 5000), 1024)) });
    const error = await loadPayload(fetchFn, MANIFEST_URL, await published()).catch((caught: unknown) => caught);
    expect((error as BundleError).code).toBe("payload-mismatch");
    expect((error as BundleError).details[0]).toContain("the server sent 5000");
  });

  it("stops reading as soon as more bytes than declared arrive", async () => {
    const manifest = exampleManifest({ size: 2000, sha256: await sha256Hex(bytes) });
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response(endless) });

    const error = await loadPayload(fetchFn, MANIFEST_URL, manifest).catch((caught: unknown) => caught);

    expect((error as BundleError).code).toBe("payload-mismatch");
    expect((error as BundleError).details[0]).toContain("the server sent more");
    expect(pulls).toBeLessThan(10);
  });

  it("rejects the right size with the wrong content", async () => {
    const tampered = bytes.slice();
    tampered[100] = (tampered[100] ?? 0) ^ 0xff;
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response(tampered) });
    const error = await loadPayload(fetchFn, MANIFEST_URL, await published()).catch((caught: unknown) => caught);
    expect((error as BundleError).code).toBe("payload-mismatch");
    expect((error as BundleError).details[0]).toContain("SHA-256 mismatch");
  });

  it("says so when the server's Content-Encoding made the browser unpack the payload", async () => {
    // What a browser hands over when a server labels the stored .tar.gz as "gzip": the unpacked tar.
    const unpacked = new Uint8Array(bytes.byteLength * 3);
    const fetchFn = fakeFetch({
      [PAYLOAD_URL]: () => new Response(unpacked, { headers: { "content-encoding": "gzip" } }),
    });

    const error = await loadPayload(fetchFn, MANIFEST_URL, await published()).catch((caught: unknown) => caught);

    expect((error as BundleError).code).toBe("payload-mismatch");
    expect((error as BundleError).details[1]).toContain('"Content-Encoding: gzip"');
  });

  it("accepts a payload a server compressed in transit, as long as the published bytes arrive", async () => {
    // Transparent compression by a CDN: the header is there, the bytes are the published ones.
    const fetchFn = fakeFetch({ [PAYLOAD_URL]: () => new Response(bytes, { headers: { "content-encoding": "br" } }) });
    await expect(loadPayload(fetchFn, MANIFEST_URL, await published())).resolves.toEqual(bytes);
  });

  it("resolves a payload path in a sub-folder against the manifest's URL", async () => {
    const manifest = { ...(await published()), file: "0.1.0/refrain.tar.gz" };
    const fetchFn = fakeFetch({ "https://refrain.test/firmware/0.1.0/refrain.tar.gz": () => new Response(bytes) });
    await expect(loadPayload(fetchFn, MANIFEST_URL, manifest)).resolves.toEqual(bytes);
  });
});
