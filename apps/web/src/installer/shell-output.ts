/**
 * Parsing of raw shell output from the device.
 *
 * The Car Thing's adbd predates the "shell v2" protocol, the only ADB
 * protocol that carries a process exit status. So every command is sent as
 * `<cmd>; echo __RC=$?` and the status is read back from the end of the
 * output. The trailer is removed before anyone else sees the output.
 *
 * The old shell service also runs commands on a pseudo terminal, so lines end
 * in `\r\n` and stderr is mixed into stdout. Both are handled here, once.
 */
import type { ShellResult } from "./session.ts";

const EXIT_CODE_PREFIX = "__RC=";
/** Exit statuses are 0-255. */
const MAX_EXIT_CODE_DIGITS = 3;
const TRAILER_AT_END = new RegExp(`${EXIT_CODE_PREFIX}(\\d{1,${MAX_EXIT_CODE_DIGITS}})\\n?$`);
const COMPLETE_TRAILER = new RegExp(`^${EXIT_CODE_PREFIX}\\d{1,${MAX_EXIT_CODE_DIGITS}}\\n?$`);
const MAX_TRAILER_LENGTH = EXIT_CODE_PREFIX.length + MAX_EXIT_CODE_DIGITS + 1;

/** Appends the exit-status echo to a shell command. */
export function withExitCode(cmd: string): string {
  return `${cmd}; echo ${EXIT_CODE_PREFIX}$?`;
}

/** Whether `text` could still grow into (or already is) a complete trailer. */
function couldBeTrailer(text: string): boolean {
  if (text.length <= EXIT_CODE_PREFIX.length) return EXIT_CODE_PREFIX.startsWith(text);
  return COMPLETE_TRAILER.test(text);
}

/**
 * Incremental parser for the raw output of a command sent with
 * {@link withExitCode}.
 *
 * Feed it text as it arrives with `push`, then call `end` once the stream has
 * closed. It normalises `\r\n` to `\n`, forwards output to `onOutput` as soon
 * as that text can no longer be part of the exit-status trailer, and never
 * forwards the trailer itself. Chunk boundaries may fall anywhere, including
 * inside the trailer or between a `\r` and its `\n`.
 */
export class ShellOutputParser {
  readonly #onOutput: ((text: string) => void) | undefined;
  #output = "";
  /** Received but not forwarded yet: a possible trailer, then a possible dangling `\r`. */
  #held = "";

  constructor(onOutput?: (text: string) => void) {
    this.#onOutput = onOutput;
  }

  push(chunk: string): void {
    if (chunk === "") return;
    let text = this.#held + chunk;

    // A trailing "\r" may be the first half of "\r\n"; decide when more arrives.
    let dangling = "";
    if (text.endsWith("\r")) {
      dangling = "\r";
      text = text.slice(0, -1);
    }
    text = text.replaceAll("\r\n", "\n");

    // Hold back the longest tail that could still turn out to be the trailer.
    let cut = text.length;
    for (let start = Math.max(0, text.length - MAX_TRAILER_LENGTH); start < text.length; start++) {
      if (couldBeTrailer(text.slice(start))) {
        cut = start;
        break;
      }
    }

    this.#held = text.slice(cut) + dangling;
    this.#emit(text.slice(0, cut));
  }

  /** Call once, after the last `push`. */
  end(): ShellResult {
    // A "\r" that was never followed by "\n" still ended the line.
    const rest = this.#held.replace(/\r$/, "\n");
    this.#held = "";

    const trailer = TRAILER_AT_END.exec(rest);
    if (trailer === null) {
      this.#emit(rest);
      return { exitCode: null, output: this.#output };
    }
    this.#emit(rest.slice(0, trailer.index));
    return { exitCode: Number(trailer[1]), output: this.#output };
  }

  #emit(text: string): void {
    if (text === "") return;
    this.#output += text;
    this.#onOutput?.(text);
  }
}

/**
 * Splits streamed text into lines. `\n`, `\r\n` and a bare `\r` each end a
 * line, and a line may arrive in any number of pieces.
 */
export class LineSplitter {
  readonly #onLine: (line: string) => void;
  #partial = "";

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  push(text: string): void {
    let buffer = this.#partial + text;

    // Keep a trailing "\r" until it is known whether a "\n" follows it.
    let dangling = "";
    if (buffer.endsWith("\r")) {
      dangling = "\r";
      buffer = buffer.slice(0, -1);
    }

    const pieces = buffer.split(/\r\n|\n|\r/);
    this.#partial = (pieces.pop() ?? "") + dangling;
    for (const line of pieces) this.#onLine(line);
  }

  /** Emits the last line if the text did not end with a line break. */
  flush(): void {
    const line = this.#partial.replace(/\r$/, "");
    this.#partial = "";
    if (line !== "") this.#onLine(line);
  }
}
