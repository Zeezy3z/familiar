import { describe, expect, it } from "vitest";
import { splitStreamingMarkdown } from "../src/overlay/stream-md";

describe("splitStreamingMarkdown", () => {
  it("keeps a single unfinished paragraph in tail until a following block starts", () => {
    expect(splitStreamingMarkdown("Hello world")).toEqual({ stable: "", tail: "Hello world" });
    expect(splitStreamingMarkdown("Hello world\n\n")).toEqual({ stable: "", tail: "Hello world\n\n" });
    expect(splitStreamingMarkdown("Hello world\n\nSecond paragraph")).toEqual({
      stable: "Hello world\n\n",
      tail: "Second paragraph",
    });
  });

  it("never splits inside an open fenced code block (backticks or tildes)", () => {
    const openTicks = "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;";
    expect(splitStreamingMarkdown(openTicks)).toEqual({
      stable: "Intro\n\n",
      tail: "```ts\nconst a = 1;\n\nconst b = 2;",
    });

    const openTildes = "Intro\n\n~~~\nline 1\n\nline 2";
    expect(splitStreamingMarkdown(openTildes)).toEqual({
      stable: "Intro\n\n",
      tail: "~~~\nline 1\n\nline 2",
    });
  });

  it("promotes a closed fenced code block to stable as soon as a blank line follows it", () => {
    const closed = "Intro\n\n```ts\nconst a = 1;\n```\n\n";
    expect(splitStreamingMarkdown(closed)).toEqual({
      stable: closed,
      tail: "",
    });

    const followed = closed + "Next paragraph";
    expect(splitStreamingMarkdown(followed)).toEqual({
      stable: closed,
      tail: "Next paragraph",
    });
  });

  it("does not split before indented continuations, setext underlines, or reference link definitions", () => {
    expect(splitStreamingMarkdown("- item 1\n\n  continuation")).toEqual({
      stable: "",
      tail: "- item 1\n\n  continuation",
    });
    expect(splitStreamingMarkdown("Heading\n\n---")).toEqual({
      stable: "",
      tail: "Heading\n\n---",
    });
    expect(splitStreamingMarkdown("See [ref]\n\n[ref]: https://example.com")).toEqual({
      stable: "",
      tail: "See [ref]\n\n[ref]: https://example.com",
    });
  });

  it("grows stable monotonically across streaming deltas without ever shrinking", () => {
    const full = [
      "First paragraph explaining the fix.",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "",
      "Second paragraph after the code block.",
      "",
      "Third paragraph still typing",
    ].join("\n");

    let prevStable = "";
    for (let i = 1; i <= full.length; i += 7) {
      const slice = full.slice(0, i);
      const { stable, tail } = splitStreamingMarkdown(slice);
      expect(stable + tail).toBe(slice);
      expect(stable.startsWith(prevStable)).toBe(true);
      prevStable = stable;
    }
    const end = splitStreamingMarkdown(full);
    expect(end.stable).toContain("export function add");
    expect(end.stable).toContain("Second paragraph");
    expect(end.tail).toBe("Third paragraph still typing");
  });
});
