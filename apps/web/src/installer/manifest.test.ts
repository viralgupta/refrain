import { describe, expect, it } from "vitest";

import { exampleManifestJson, placeholderManifestJson } from "./fixtures.ts";
import { isPublished, parseManifest } from "./manifest.ts";

function errorsOf(input: unknown): readonly string[] {
  const result = parseManifest(input);
  return result.ok ? [] : result.errors;
}

/** The example manifest with one section replaced or extended. */
function withSection(key: string, patch: Record<string, unknown>): Record<string, unknown> {
  const json = exampleManifestJson();
  return { ...json, [key]: { ...(json[key] as Record<string, unknown>), ...patch } };
}

describe("parseManifest", () => {
  it("accepts the manifest the firmware build writes", () => {
    const result = parseManifest(exampleManifestJson());
    expect(result).toEqual({ ok: true, manifest: exampleManifestJson() });
  });

  it("drops fields it does not know", () => {
    const result = parseManifest({ ...exampleManifestJson(), notes: "ignore me" });
    expect(result.ok && "notes" in result.manifest).toBe(false);
  });

  it("normalises the hash to lower case", () => {
    const sha256 = "9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08";
    const result = parseManifest({ ...exampleManifestJson(), sha256 });
    expect(result.ok && result.manifest.sha256).toBe(sha256.toLowerCase());
  });

  it("accepts a placeholder and reports it as not published", () => {
    const result = parseManifest(placeholderManifestJson());
    expect(result.ok).toBe(true);
    expect(result.ok && isPublished(result.manifest)).toBe(false);
  });

  it("reports a published manifest as published", () => {
    const result = parseManifest(exampleManifestJson());
    expect(result.ok && isPublished(result.manifest)).toBe(true);
  });

  it.each([
    { label: "null", input: null },
    { label: "nothing", input: undefined },
    { label: "a string", input: "manifest" },
    { label: "a number", input: 42 },
    { label: "an array", input: [exampleManifestJson()] },
  ])("rejects $label, which is not a JSON object", ({ input }) => {
    const errors = errorsOf(input);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("must be a JSON object");
  });

  it.each(["name", "version", "released", "file", "size", "sha256", "installedVersionCommand"])(
    "names the missing top-level field %s",
    (field) => {
      const json = exampleManifestJson();
      delete json[field];
      const errors = errorsOf(json);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${field}"`);
      expect(errors[0]).toContain("missing");
    },
  );

  it.each(["requires", "install", "uninstall"])("reports a missing %s section once", (section) => {
    const json = exampleManifestJson();
    delete json[section];
    expect(errorsOf(json)).toEqual([`"${section}" must be an object, but it is missing.`]);
  });

  it("names missing nested fields by their path", () => {
    const json = exampleManifestJson();
    json["requires"] = { firmware: "Thing Labs 8.9.2" };
    json["install"] = { pushTo: "/tmp/refrain.tar.gz", commands: ["true"], success: "OK" };
    expect(errorsOf(json)).toEqual([
      `"requires.kernel" must be a string, but it is missing.`,
      `"install.failure" must be a string, but it is missing.`,
    ]);
  });

  it("collects every problem in one pass", () => {
    const errors = errorsOf({ name: "", version: 7, requires: [], install: null });
    expect(errors.length).toBeGreaterThanOrEqual(8);
    expect(errors).toContain(`"name" must not be empty.`);
    expect(errors).toContain(`"version" must be a string, but it is a number.`);
    expect(errors).toContain(`"requires" must be an object, but it is an array.`);
    expect(errors).toContain(`"install" must be an object, but it is null.`);
  });

  it.each([
    ["size", "3012345", `"size" must be a number, but it is a string.`],
    ["size", -1, `"size" must be a whole number of bytes, zero or more, but it is -1.`],
    ["size", 12.5, `"size" must be a whole number of bytes, zero or more, but it is 12.5.`],
    ["sha256", 123, `"sha256" must be a string, but it is a number.`],
    ["sha256", "abc123", `"sha256" must be empty or 64 hexadecimal characters.`],
    ["released", "next tuesday", `"released" must be an ISO 8601 date, but it is "next tuesday".`],
    ["installedVersionCommand", ["cat"], `"installedVersionCommand" must be a string, but it is an array.`],
  ])("rejects %s = %j", (field, value, message) => {
    expect(errorsOf({ ...exampleManifestJson(), [field]: value })).toEqual([message]);
  });

  it("rejects a hash without a size", () => {
    expect(errorsOf({ ...exampleManifestJson(), size: 0 })).toEqual([
      `"size" must be greater than zero when "sha256" is set.`,
    ]);
  });

  it.each(["../secret.tar.gz", "/firmware/x.tar.gz", "https://example.com/x.tar.gz", "a\\b.tar.gz", "x y.tar.gz", "./x"])(
    "rejects the payload path %j, which could leave the manifest's folder",
    (file) => {
      const errors = errorsOf({ ...exampleManifestJson(), file });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"file" must be a path relative to the manifest`);
    },
  );

  it("accepts a payload in a sub-folder next to the manifest", () => {
    expect(errorsOf({ ...exampleManifestJson(), file: "0.1.0/refrain-0.1.0.tar.gz" })).toEqual([]);
  });

  it("requires an absolute file path to push to", () => {
    expect(errorsOf(withSection("install", { pushTo: "tmp/refrain.tar.gz" }))).toEqual([
      `"install.pushTo" must be an absolute file path on the device.`,
    ]);
    expect(errorsOf(withSection("install", { pushTo: "/tmp/" }))).toEqual([
      `"install.pushTo" must be an absolute file path on the device.`,
    ]);
  });

  it.each([
    ["a string", "sh install.sh", `"install.commands" must be an array of commands, but it is a string.`],
    ["empty", [], `"install.commands" must contain at least one command.`],
    ["not all strings", ["true", 5], `"install.commands[1]" must be a string, but it is a number.`],
    ["a blank command", ["true", "  "], `"install.commands[1]" must not be empty.`],
    [
      "a multi-line command",
      ["true\nrm -rf /"],
      `"install.commands[0]" must be a single line without control characters.`,
    ],
  ])("rejects install commands that are %s", (_label, commands, message) => {
    expect(errorsOf(withSection("install", { commands }))).toEqual([message]);
  });

  it("applies the same rules to the uninstall commands", () => {
    expect(errorsOf(withSection("uninstall", { commands: [] }))).toEqual([
      `"uninstall.commands" must contain at least one command.`,
    ]);
  });

  it("rejects markers that are not a single word", () => {
    expect(errorsOf(withSection("install", { success: "ALL DONE" }))).toEqual([
      `"install.success" must be a single word (letters, digits, "_", ".", ":" and "-").`,
    ]);
  });

  it("rejects a failure marker that a success line would also match", () => {
    const message = `"install.failure" must not be equal to, or part of, "install.success".`;
    expect(errorsOf(withSection("install", { success: "REFRAIN_OK", failure: "REFRAIN_OK" }))).toEqual([message]);
    expect(errorsOf(withSection("install", { success: "REFRAIN_INSTALL_OK", failure: "REFRAIN" }))).toEqual([message]);
  });
});
