import { describe, expect, it } from "vitest";
import { Marked } from "marked";
import { ByteLruCache } from "../src/overlay/md-cache";
import {
  normalizeOpenFenceBody,
  OpenFenceBuffer,
  splitStreamingMarkdown,
  StreamingMarkdownSplitter,
} from "../src/overlay/stream-md";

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
    expect(splitStreamingMarkdown(openTicks)).toMatchObject({
      stable: "Intro\n\n",
      tail: "```ts\nconst a = 1;\n\nconst b = 2;",
      openFence: { start: 7, bodyStart: 13, char: "`", len: 3 },
    });

    const openTildes = "Intro\n\n~~~\nline 1\n\nline 2";
    expect(splitStreamingMarkdown(openTildes)).toMatchObject({
      stable: "Intro\n\n",
      tail: "~~~\nline 1\n\nline 2",
      openFence: { start: 7, bodyStart: 11, char: "~", len: 3 },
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

  it("retracts stable cleanly when a late reference link definition arrives after finalized paragraphs (F2)", () => {
    const splitter = new StreamingMarkdownSplitter();
    const before = "See [foo] for details.\n\nSecond paragraph.\n\nThird paragraph";
    const s1 = splitter.update(before);
    expect(s1.stable).toBe("See [foo] for details.\n\nSecond paragraph.\n\n");
    expect(s1.tail).toBe("Third paragraph");

    // Late reference definition arrives: stable MUST retract to "" so the entire reply renders cleanly
    // through Marked without duplicating paragraphs or leaving [foo] unresolved.
    const after = before + "\n\n[foo]: https://example.com\n";
    const s2 = splitter.update(after);
    expect(s2.stable).toBe("");
    expect(s2.tail).toBe(after);
    expect(s2.openFence).toBeUndefined();

    // A `[foo]: ...` line inside a fenced code block is literal code and must NOT trigger retraction.
    const codeRef = "Intro\n\n```md\n[foo]: https://example.com\n```\n\nNext paragraph";
    const s3 = splitStreamingMarkdown(codeRef);
    expect(s3.stable).toBe("Intro\n\n```md\n[foo]: https://example.com\n```\n\n");
    expect(s3.tail).toBe("Next paragraph");
  });

  it("incremental splitter matches stateless split across every single-character boundary including CRLF, setext, partial closing fences, and corrections (F2)", () => {
    const samples = [
      "Para 1\r\n\r\n```ts\r\nconst x = 1;\r\n``\r\n```notclose\r\n```\r\n\r\nPara 2\r\n---\r\n\r\n~~~sh\necho hi\n~~\n~~~",
      "First\n\nSecond\n\n[ref]: https://example.com\n\nThird",
      "Intro\n\n```html\n<img src=x onerror=alert(1)>\n```\n\nDone",
      "  ```ts\n  indented()\n",
    ];
    for (const doc of samples) {
      const inc = new StreamingMarkdownSplitter();
      for (let i = 0; i <= doc.length; i++) {
        const prefix = doc.slice(0, i);
        expect(inc.update(prefix), `i=${i} in ${JSON.stringify(doc.slice(0, 20))}`).toEqual(splitStreamingMarkdown(prefix));
      }
      // Equal-length mutation and shortening reset state accurately.
      const edited = doc.replace(/Para|First|Intro/g, "XXXX");
      expect(inc.update(edited)).toEqual(splitStreamingMarkdown(edited));
      const shortened = doc.slice(0, Math.floor(doc.length / 2));
      expect(inc.update(shortened)).toEqual(splitStreamingMarkdown(shortened));
    }
    // Indented opening fence does not activate literal fast-path (CommonMark strips leading spaces).
    expect(splitStreamingMarkdown("  ```ts\n  indented()\n").openFence).toBeUndefined();
  });

  it("OpenFenceBuffer matches Marked code text identically across every 1-char split (CRLF, bare CR, trailing newlines, partial closers, hostile HTML) (F2)", () => {
    const marked = new Marked({ gfm: true, breaks: true });
    const markedCodeText = (src: string): string => {
      let captured = "";
      marked.use({
        renderer: {
          code({ text }) {
            captured = text;
            return "";
          },
        },
      });
      marked.parse(src, { async: false });
      return captured;
    };

    const cases = [
      "```ts\nconst a = 1;\n\nconst b = 2;\n",
      "```ts\r\nline1\r\nline2\r\n\r\n",
      "```ts\n\r\n\r\rx\r\n",
      "```html\n<div class=\"btn ok\" data-act=\"approve\"><b>spoof</b></div>\n``\n```notclose\n",
      "~~~~py\ndef f():\n    return '~~~'\n~~~\n",
    ];

    for (const src of cases) {
      const splitter = new StreamingMarkdownSplitter();
      const buf = new OpenFenceBuffer();
      let activeBodyStart = -1;
      let literal = "";
      for (let i = 1; i <= src.length; i++) {
        const prefix = src.slice(0, i);
        const split = splitter.update(prefix);
        if (split.openFence) {
          if (activeBodyStart !== split.openFence.bodyStart) {
            activeBodyStart = split.openFence.bodyStart;
            buf.reset(activeBodyStart);
            literal = "";
          }
          literal += buf.consume(prefix);
          expect(literal, `openFence i=${i} of ${JSON.stringify(src.slice(0, 16))}`).toBe(markedCodeText(split.tail));
          expect(normalizeOpenFenceBody(prefix.slice(activeBodyStart))).toBe(literal);
        } else {
          activeBodyStart = -1;
          literal = "";
        }
      }
    }

    // Partial closing fence (` `` ` -> ```` ``` ```` -> ```` ```x ````) drops out of openFence on exact closer and re-enters on invalidation.
    const splitter = new StreamingMarkdownSplitter();
    const sPartial = splitter.update("```js\na\n``");
    expect(sPartial.openFence).toBeDefined();
    expect(normalizeOpenFenceBody("```js\na\n``".slice(sPartial.openFence!.bodyStart))).toBe("a\n``");
    const sClosed = splitter.update("```js\na\n```");
    expect(sClosed.openFence).toBeUndefined();
    const sReopened = splitter.update("```js\na\n```x");
    expect(sReopened.openFence).toBeDefined();
    expect(normalizeOpenFenceBody("```js\na\n```x".slice(sReopened.openFence!.bodyStart))).toBe("a\n```x");
  });

  it("a reply streamed in chunks of any size paints what one full render paints: fences, nested fences, lists, tables", () => {
    // The Glass's own code renderer shape: the block's text exactly as Marked read it.
    const codeHtml = (text: string) => `<pre class="code"><code>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code></pre>`;
    const marked = new Marked({ gfm: true, breaks: true, renderer: { code: ({ text }) => codeHtml(text) } });
    const html = (src: string) => marked.parse(src, { async: false });
    const replies = {
      "open fence ending in blank lines": "Intro\n\n```\nconst a = 1;\n\n\n",
      "open fence ending in one newline": "```\na\n\nb\n",
      "open fence mid-line": "```\na\n\nb",
      "open fence of blank lines only": "```\n\n\n",
      "closed fence with a blank last line": "Intro\n\n```\na < b\n\n```\n\nDone",
      "open tilde fence, CRLF": "~~~\r\none\r\n\r\ntwo\r\n\r\n",
      "fence inside a longer fence": "Intro\n\n````\n```ts\nconst a = 1;\n\n```\n\n````\n\nDone",
      "open longer fence holding a closed one": "````\n```ts\nconst a = 1;\n```\n\n",
      "tilde fence holding backticks": "~~~\n```\na\n\n~~~\n\nDone",
      "nested lists": "Steps:\n\n- one\n  - two\n    1. three\n- [x] four\n\nDone",
      "fence inside a list item": "1. Run\n\n   ```sh\n   npm test\n\n   ```\n2. Read\n\nDone",
      "open fence inside a list item": "- Run\n\n  ```sh\n  npm test\n\n",
      "table": "Intro\n\n| a | b |\n| --- | :-: |\n| 1 | `x` |\n| 2 | **y** |\n\nDone",
      "table then an open fence": "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\nx\n\n",
    };
    for (const [name, reply] of Object.entries(replies)) {
      for (let size = 1; size <= reply.length; size++) {
        // The steps overlay.ts takes: finalized blocks are appended once, an open fence grows literally, the rest is re-rendered.
        const splitter = new StreamingMarkdownSplitter();
        let stable = "", stableHtml = "", painted = "";
        let fence: { bodyStart: number; buf: OpenFenceBuffer; text: string } | undefined;
        for (let end = Math.min(size, reply.length); ; end = Math.min(end + size, reply.length)) {
          const text = reply.slice(0, end);
          const split = splitter.update(text);
          expect(split.stable.startsWith(stable)).toBe(true);
          if (split.stable.length > stable.length) {
            stableHtml += html(split.stable.slice(stable.length));
            stable = split.stable;
            fence = undefined;
          }
          if (split.openFence) {
            if (fence?.bodyStart !== split.openFence.bodyStart) {
              fence = { bodyStart: split.openFence.bodyStart, buf: new OpenFenceBuffer(), text: "" };
              fence.buf.reset(fence.bodyStart);
            }
            fence.text += fence.buf.consume(text);
            painted = stableHtml + codeHtml(fence.text);
          } else {
            fence = undefined;
            painted = stableHtml + html(split.tail);
          }
          if (end === reply.length) break;
        }
        expect(painted, `${name}, chunks of ${size}`).toBe(html(reply));
      }
    }
  });
});

describe("ByteLruCache", () => {
  it("enforces entry count, byte budget, item limit, and LRU recency order", () => {
    const cache = new ByteLruCache(20, 3, 15);
    cache.set("k1", "aaaa"); // 6 bytes
    cache.set("k2", "bbbb"); // 12 bytes
    expect(cache.get("k1")).toBe("aaaa"); // k2 is now LRU
    cache.set("k3", "cccc"); // 18 bytes, 3 entries
    expect(cache.size).toBe(3);
    expect(cache.totalBytes).toBe(18);
    // Adding k4 (6 bytes -> 24 > 20) evicts k2 first
    cache.set("k4", "dddd");
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k1")).toBe("aaaa");
    expect(cache.get("k3")).toBe("cccc");
    expect(cache.get("k4")).toBe("dddd");
    // Oversized item is skipped without clearing existing entries
    cache.set("big", "x".repeat(20));
    expect(cache.get("big")).toBeUndefined();
    expect(cache.get("k4")).toBe("dddd");
  });
});
