import { describe, expect, it } from "vitest";

import { sha256Hex, verifyPayload } from "./payload.ts";

const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

// Published SHA-256 test vectors (FIPS 180-4 examples).
const SHA256_EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("sha256Hex", () => {
  it("matches the standard test vectors", async () => {
    expect(await sha256Hex(encode(""))).toBe(SHA256_EMPTY);
    expect(await sha256Hex(encode("abc"))).toBe(SHA256_ABC);
  });

  it("hashes only the bytes of a view, not the whole underlying buffer", async () => {
    const buffer = encode("xxabcxx");
    expect(await sha256Hex(buffer.subarray(2, 5))).toBe(SHA256_ABC);
  });
});

describe("verifyPayload", () => {
  it("accepts bytes with the declared size and hash", async () => {
    expect(await verifyPayload(encode("abc"), { size: 3, sha256: SHA256_ABC })).toEqual({ ok: true });
  });

  it("accepts an upper-case hash", async () => {
    expect(await verifyPayload(encode("abc"), { size: 3, sha256: SHA256_ABC.toUpperCase() })).toEqual({ ok: true });
  });

  it("rejects a wrong size before looking at the hash", async () => {
    expect(await verifyPayload(encode("abcd"), { size: 3, sha256: SHA256_ABC })).toEqual({
      ok: false,
      reason: "size",
      expected: 3,
      actual: 4,
    });
  });

  it("rejects a truncated download", async () => {
    const check = await verifyPayload(encode("ab"), { size: 3, sha256: SHA256_ABC });
    expect(check).toMatchObject({ ok: false, reason: "size", actual: 2 });
  });

  it("rejects the right size with different content", async () => {
    const check = await verifyPayload(encode("abd"), { size: 3, sha256: SHA256_ABC });
    expect(check).toMatchObject({ ok: false, reason: "sha256", expected: SHA256_ABC });
    expect(check.ok === false && check.reason === "sha256" && check.actual).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never accepts anything against a placeholder's empty hash", async () => {
    expect(await verifyPayload(encode(""), { size: 0, sha256: "" })).toMatchObject({ ok: false, reason: "sha256" });
  });
});
