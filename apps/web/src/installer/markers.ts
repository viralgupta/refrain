/**
 * The device-side scripts report their result by printing a marker line.
 * This reads those markers out of streamed output.
 *
 *   - success: a line that *starts with* the success marker;
 *   - failure: a line that *contains* the failure marker; whatever follows the
 *     marker on that line is the reason;
 *   - neither: the script did not finish, which is also a failure.
 *
 * A failure marker always wins over a success marker.
 */
import { LineSplitter } from "./shell-output.ts";

export interface MarkerSpec {
  readonly success: string;
  /** Optional: without it, only the absence of the success marker means failure. */
  readonly failure?: string;
}

export type MarkerVerdict =
  | { readonly outcome: "success" }
  | { readonly outcome: "failure"; readonly reason: string | null }
  | { readonly outcome: "missing" };

const MAX_REASON_LENGTH = 300;

/** Removes terminal colour/cursor sequences and other control characters from one line. */
export function cleanLine(line: string): string {
  return line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

export class MarkerScanner {
  readonly #spec: MarkerSpec;
  readonly #lines: LineSplitter;
  #success = false;
  #failure: { reason: string | null } | null = null;

  constructor(spec: MarkerSpec) {
    this.#spec = spec;
    this.#lines = new LineSplitter((line) => this.#inspect(line));
  }

  /** Feed output as it arrives; a marker may be split across calls. */
  push(text: string): void {
    this.#lines.push(text);
  }

  /** Call once the command has finished. */
  finish(): MarkerVerdict {
    this.#lines.flush();
    if (this.#failure !== null) return { outcome: "failure", reason: this.#failure.reason };
    if (this.#success) return { outcome: "success" };
    return { outcome: "missing" };
  }

  #inspect(rawLine: string): void {
    const line = cleanLine(rawLine);
    const { success, failure } = this.#spec;

    if (failure !== undefined && this.#failure === null) {
      const at = line.indexOf(failure);
      if (at !== -1) {
        const reason = line
          .slice(at + failure.length)
          .replace(/^[\s:=-]+/, "")
          .trim()
          .slice(0, MAX_REASON_LENGTH);
        this.#failure = { reason: reason === "" ? null : reason };
        return;
      }
    }

    if (line.startsWith(success)) this.#success = true;
  }
}
