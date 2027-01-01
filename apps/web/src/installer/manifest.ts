/**
 * The firmware manifest published at `firmware/manifest.json`, next to the
 * payload it describes.
 *
 * Its shape is a contract shared with the firmware build (which writes it)
 * and with the scripts on the device (which print the markers named in it).
 * Nothing here talks to the network or to a device: this module only turns
 * untrusted JSON into a value the rest of the installer can rely on.
 */

/** A list of shell commands whose last one reports its result with a marker line. */
export interface ScriptSpec {
  /** Run in order. Each command must succeed before the next one runs. */
  readonly commands: readonly string[];
  /** The last command prints a line *starting with* this when it succeeded. */
  readonly success: string;
  /** A line *containing* this reports a failure; the rest of that line is the reason. */
  readonly failure: string;
}

export interface FirmwareManifest {
  readonly name: string;
  readonly version: string;
  /** Release date in ISO 8601 form, for example `2026-12-31`. */
  readonly released: string;
  /** Path of the payload, relative to the manifest's own URL. */
  readonly file: string;
  /** Payload size in bytes. Zero in a placeholder manifest. */
  readonly size: number;
  /** Lower-case hex SHA-256 of the payload. Empty in a placeholder manifest. */
  readonly sha256: string;
  readonly requires: {
    /** Human-readable name of the firmware Refrain installs on top of. */
    readonly firmware: string;
    /** `uname -r` on the device must print exactly this. */
    readonly kernel: string;
  };
  readonly install: ScriptSpec & {
    /** Absolute path on the device the payload is written to. */
    readonly pushTo: string;
  };
  readonly uninstall: ScriptSpec;
  /** Prints the installed Refrain version, or nothing when Refrain is not installed. */
  readonly installedVersionCommand: string;
}

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: FirmwareManifest }
  | { readonly ok: false; readonly errors: readonly string[] };

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
/**
 * A relative path made of plain segments: no leading slash, no `..`, no
 * scheme, no backslash, nothing that needs URL-encoding. Whatever it names is
 * therefore always below the folder the manifest was served from.
 */
const RELATIVE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const MARKER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const MAX_TEXT_LENGTH = 200;
/** A command travels in one ADB packet, and old daemons cap those at 4096 bytes. */
const MAX_COMMAND_LENGTH = 1024;
const MAX_COMMANDS = 32;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Validates a parsed `manifest.json`.
 *
 * Every problem is collected, so a broken manifest is reported in one pass.
 * Unknown extra fields are ignored; the result contains only known fields.
 */
export function parseManifest(input: unknown): ManifestParseResult {
  if (!isObject(input)) {
    return { ok: false, errors: [`The manifest must be a JSON object, but it is ${describe(input)}.`] };
  }

  const errors: string[] = [];

  /** A required nested object. `null` (reported once) when it is absent. */
  const section = (key: string): JsonObject | null => {
    const value = input[key];
    if (isObject(value)) return value;
    errors.push(`"${key}" must be an object, but it is ${describe(value)}.`);
    return null;
  };

  /** Checks one single-line string. Returns it, or "" after reporting what is wrong. */
  const checkText = (value: unknown, path: string, maxLength: number): string => {
    if (typeof value !== "string") {
      errors.push(`"${path}" must be a string, but it is ${describe(value)}.`);
      return "";
    }
    if (value.trim() === "") {
      errors.push(`"${path}" must not be empty.`);
      return "";
    }
    if (CONTROL_CHARACTER.test(value)) {
      errors.push(`"${path}" must be a single line without control characters.`);
      return "";
    }
    if (value.length > maxLength) {
      errors.push(`"${path}" must be at most ${maxLength} characters long.`);
      return "";
    }
    return value;
  };

  /** A required string field of `parent`; skipped quietly when the parent itself is missing. */
  const text = (parent: JsonObject | null, key: string, path: string, maxLength = MAX_TEXT_LENGTH): string =>
    parent === null ? "" : checkText(parent[key], path, maxLength);

  const marker = (parent: JsonObject | null, key: string, path: string): string => {
    const value = text(parent, key, path);
    if (value !== "" && !MARKER_PATTERN.test(value)) {
      errors.push(`"${path}" must be a single word (letters, digits, "_", ".", ":" and "-").`);
      return "";
    }
    return value;
  };

  const script = (parent: JsonObject | null, path: string): ScriptSpec => {
    const commands: string[] = [];
    if (parent !== null) {
      const raw = parent["commands"];
      if (!Array.isArray(raw)) {
        errors.push(`"${path}.commands" must be an array of commands, but it is ${describe(raw)}.`);
      } else if (raw.length === 0) {
        errors.push(`"${path}.commands" must contain at least one command.`);
      } else if (raw.length > MAX_COMMANDS) {
        errors.push(`"${path}.commands" must contain at most ${MAX_COMMANDS} commands.`);
      } else {
        raw.forEach((command: unknown, index) => {
          commands.push(checkText(command, `${path}.commands[${index}]`, MAX_COMMAND_LENGTH));
        });
      }
    }

    const success = marker(parent, "success", `${path}.success`);
    const failure = marker(parent, "failure", `${path}.failure`);
    // A success line must never read as a failure, or the two could not be told apart.
    if (success !== "" && failure !== "" && success.includes(failure)) {
      errors.push(`"${path}.failure" must not be equal to, or part of, "${path}.success".`);
    }
    return { commands, success, failure };
  };

  const name = text(input, "name", "name");
  const version = text(input, "version", "version");
  const released = text(input, "released", "released");
  if (released !== "" && Number.isNaN(Date.parse(released))) {
    errors.push(`"released" must be an ISO 8601 date, but it is "${released}".`);
  }

  const file = text(input, "file", "file");
  if (file !== "" && !RELATIVE_FILE_PATTERN.test(file)) {
    errors.push(
      `"file" must be a path relative to the manifest, made of letters, digits, ".", "_", "-" and "/", ` +
        `but it is "${file}".`,
    );
  }

  let size: number | null = null;
  const rawSize = input["size"];
  if (typeof rawSize !== "number") {
    errors.push(`"size" must be a number, but it is ${describe(rawSize)}.`);
  } else if (!Number.isSafeInteger(rawSize) || rawSize < 0) {
    errors.push(`"size" must be a whole number of bytes, zero or more, but it is ${String(rawSize)}.`);
  } else {
    size = rawSize;
  }

  let sha256 = "";
  const rawSha256 = input["sha256"];
  if (typeof rawSha256 !== "string") {
    errors.push(`"sha256" must be a string, but it is ${describe(rawSha256)}.`);
  } else if (rawSha256 !== "" && !SHA256_PATTERN.test(rawSha256)) {
    errors.push(`"sha256" must be empty or 64 hexadecimal characters.`);
  } else {
    sha256 = rawSha256.toLowerCase();
  }
  if (sha256 !== "" && size === 0) {
    errors.push(`"size" must be greater than zero when "sha256" is set.`);
  }

  const requires = section("requires");
  const firmware = text(requires, "firmware", "requires.firmware");
  const kernel = text(requires, "kernel", "requires.kernel");

  const install = section("install");
  const pushTo = text(install, "pushTo", "install.pushTo");
  if (pushTo !== "" && (!pushTo.startsWith("/") || pushTo.endsWith("/"))) {
    errors.push(`"install.pushTo" must be an absolute file path on the device.`);
  }
  const installScript = script(install, "install");

  const uninstallScript = script(section("uninstall"), "uninstall");

  const installedVersionCommand = text(
    input,
    "installedVersionCommand",
    "installedVersionCommand",
    MAX_COMMAND_LENGTH,
  );

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    manifest: {
      name,
      version,
      released,
      file,
      size: size ?? 0,
      sha256,
      requires: { firmware, kernel },
      install: { pushTo, ...installScript },
      uninstall: uninstallScript,
      installedVersionCommand,
    },
  };
}

/**
 * A manifest with an empty hash is a placeholder: the site is live but no
 * firmware bundle has been published yet.
 */
export function isPublished(manifest: FirmwareManifest): boolean {
  return manifest.sha256 !== "";
}
