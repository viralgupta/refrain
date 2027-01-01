import { describe, expect, it } from "vitest";

import type { ShellResult } from "./session.ts";
import { LineSplitter, ShellOutputParser, withExitCode } from "./shell-output.ts";

/** Feeds `chunks` through a parser and returns the result plus what was streamed. */
function parse(chunks: readonly string[]): { result: ShellResult; streamed: string } {
  let streamed = "";
  const parser = new ShellOutputParser((text) => {
    streamed += text;
  });
  for (const chunk of chunks) parser.push(chunk);
  return { result: parser.end(), streamed };
}

/** Every way of cutting `raw` into two or three chunks. */
function everySplit(raw: string): string[][] {
  const splits: string[][] = [[raw]];
  for (let first = 1; first < raw.length; first++) {
    splits.push([raw.slice(0, first), raw.slice(first)]);
    for (let second = first + 1; second < raw.length; second++) {
      splits.push([raw.slice(0, first), raw.slice(first, second), raw.slice(second)]);
    }
  }
  return splits;
}

describe("withExitCode", () => {
  it("appends an echo of the exit status", () => {
    expect(withExitCode("uname -r")).toBe("uname -r; echo __RC=$?");
  });

  it("leaves the command itself untouched", () => {
    expect(withExitCode("cat /usr/share/refrain/VERSION 2>/dev/null")).toBe(
      "cat /usr/share/refrain/VERSION 2>/dev/null; echo __RC=$?",
    );
  });
});

describe("ShellOutputParser", () => {
  it("separates the output from the exit status", () => {
    expect(parse(["4.9.113\n__RC=0\n"])).toEqual({
      result: { exitCode: 0, output: "4.9.113\n" },
      streamed: "4.9.113\n",
    });
  });

  it("reads a failing status", () => {
    expect(parse(["cat: can't open 'x': No such file or directory\n__RC=1\n"]).result).toEqual({
      exitCode: 1,
      output: "cat: can't open 'x': No such file or directory\n",
    });
  });

  it("reads three-digit statuses", () => {
    expect(parse(["sh: nope: not found\n__RC=127\n"]).result.exitCode).toBe(127);
    expect(parse(["__RC=255\n"]).result).toEqual({ exitCode: 255, output: "" });
  });

  it("handles a command that prints nothing", () => {
    expect(parse(["__RC=1\n"])).toEqual({ result: { exitCode: 1, output: "" }, streamed: "" });
  });

  it("normalises the pseudo terminal's CRLF line endings", () => {
    expect(parse(["one\r\ntwo\r\n__RC=0\r\n"]).result).toEqual({ exitCode: 0, output: "one\ntwo\n" });
  });

  it("finds the status after output that does not end in a newline", () => {
    expect(parse(["8.9.2__RC=0\n"]).result).toEqual({ exitCode: 0, output: "8.9.2" });
  });

  it("accepts a status line without a final newline", () => {
    expect(parse(["done\n__RC=0"]).result).toEqual({ exitCode: 0, output: "done\n" });
  });

  it("reports no status when the stream ends before the trailer", () => {
    expect(parse(["refrain: installing mod"])).toEqual({
      result: { exitCode: null, output: "refrain: installing mod" },
      streamed: "refrain: installing mod",
    });
  });

  it("reports no status when the trailer is cut off, and keeps the fragment as output", () => {
    expect(parse(["copying\n__RC"]).result).toEqual({ exitCode: null, output: "copying\n__RC" });
    expect(parse(["copying\n__RC="]).result).toEqual({ exitCode: null, output: "copying\n__RC=" });
  });

  it("only treats the very end of the output as the status", () => {
    const { result } = parse(["__RC=3\nthe script printed that itself\n__RC=0\n"]);
    expect(result).toEqual({ exitCode: 0, output: "__RC=3\nthe script printed that itself\n" });
  });

  it("does not mistake look-alikes for the status", () => {
    expect(parse(["value __RC=abc\n"]).result).toEqual({ exitCode: null, output: "value __RC=abc\n" });
    expect(parse(["__RC=1234\n"]).result).toEqual({ exitCode: null, output: "__RC=1234\n" });
  });

  it("keeps underscores that merely precede the trailer", () => {
    expect(parse(["name__", "__RC=0\n"]).result).toEqual({ exitCode: 0, output: "name__" });
  });

  it("ignores empty chunks", () => {
    expect(parse(["", "ok\n", "", "__RC=0\n", ""]).result).toEqual({ exitCode: 0, output: "ok\n" });
  });

  it.each([
    ["LF", "4.9.113\n__RC=0\n"],
    ["CRLF", "4.9.113\r\n__RC=0\r\n"],
    ["CRLF, several lines", "a\r\nb__\r\n__RC=42\r\n"],
    ["no output", "__RC=7\r\n"],
  ])("gives the same answer however the stream is cut into chunks (%s)", (_label, raw) => {
    const expected = parse([raw]);
    expect(expected.result.exitCode).not.toBeNull();
    for (const chunks of everySplit(raw)) {
      const actual = parse(chunks);
      expect(actual, `chunks: ${JSON.stringify(chunks)}`).toEqual(expected);
    }
  });

  it("never streams any part of the trailer, wherever the chunks fall", () => {
    for (const chunks of everySplit("ok\r\n__RC=0\r\n")) {
      expect(parse(chunks).streamed, `chunks: ${JSON.stringify(chunks)}`).toBe("ok\n");
    }
  });

  it("streams output as soon as it cannot be the trailer", () => {
    const streamed: string[] = [];
    const parser = new ShellOutputParser((text) => streamed.push(text));
    parser.push("refrain: step 1\n");
    expect(streamed).toEqual(["refrain: step 1\n"]);
    parser.push("refrain: step 2");
    expect(streamed).toEqual(["refrain: step 1\n", "refrain: step 2"]);
    parser.push("\n__RC=0\n");
    expect(streamed.join("")).toBe("refrain: step 1\nrefrain: step 2\n");
    expect(parser.end().exitCode).toBe(0);
  });

  it("works without a listener", () => {
    const parser = new ShellOutputParser();
    parser.push("hello\n__RC=0\n");
    expect(parser.end()).toEqual({ exitCode: 0, output: "hello\n" });
  });
});

describe("LineSplitter", () => {
  function split(chunks: readonly string[]): string[] {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line));
    for (const chunk of chunks) splitter.push(chunk);
    splitter.flush();
    return lines;
  }

  it("splits on LF, CRLF and bare CR", () => {
    expect(split(["one\ntwo\r\nthree\rfour\n"])).toEqual(["one", "two", "three", "four"]);
  });

  it("joins a line that arrives in pieces", () => {
    expect(split(["REFRAIN_INS", "TALL_", "OK 0.1.0\n"])).toEqual(["REFRAIN_INSTALL_OK 0.1.0"]);
  });

  it("does not invent an empty line when CRLF is split across chunks", () => {
    expect(split(["one\r", "\ntwo\r", "\n"])).toEqual(["one", "two"]);
  });

  it("keeps deliberate blank lines", () => {
    expect(split(["one\n\ntwo\n"])).toEqual(["one", "", "two"]);
  });

  it("emits a last line without a line break on flush only", () => {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line));
    splitter.push("partial");
    expect(lines).toEqual([]);
    splitter.flush();
    expect(lines).toEqual(["partial"]);
    splitter.flush();
    expect(lines).toEqual(["partial"]);
  });
});
