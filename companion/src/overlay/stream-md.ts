// Incremental block splitter for streaming Markdown replies in the Glass overlay.
// Keeps finalized top-level blocks (including closed fenced code blocks) separate from the active
// trailing block so 150 ms streaming updates parse only O(1) trailing lines instead of re-parsing
// the whole reply O(N^2) times.

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const BLANK = /^\s*$/;
const INDENTED = /^(?: {2,}|\t)/;
const SETEXT = /^\s{0,3}(?:=+|-+)\s*$/;
const REF_DEF = /^\s{0,3}\[[^\]]+\]:/;

export interface StreamingSplit {
  /** Finalized prefix whose block structure will not change as more tokens arrive. */
  stable: string;
  /** Active trailing block (or open fenced code block) still receiving tokens. */
  tail: string;
}

/** Split a streaming Markdown buffer into a finalized `stable` prefix and an active `tail`.
 * Never splits inside an open fenced code block, before a setext heading underline, before an
 * indented continuation line, or before a link reference definition. */
export function splitStreamingMarkdown(text: string): StreamingSplit {
  if (!text) return { stable: "", tail: "" };
  let fenceChar = "";
  let fenceLen = 0;
  let hasContent = false;
  let candidateEnd = 0;
  let lastSafeEnd = 0;
  let closedFenceCandidate = false;

  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    const rawLine = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (fenceChar) {
      // Closing fence: same fence character, at least as long, only optional trailing whitespace.
      const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
        closedFenceCandidate = true;
      }
      pos = lineEnd;
      continue;
    }

    if (BLANK.test(line)) {
      if (hasContent && candidateEnd === 0) {
        candidateEnd = lineEnd;
      } else if (candidateEnd > 0) {
        candidateEnd = lineEnd;
      }
      // A closed fenced code block followed by a blank line is already structurally complete.
      if (closedFenceCandidate && nl !== -1) {
        lastSafeEnd = lineEnd;
        candidateEnd = 0;
        closedFenceCandidate = false;
      }
      pos = lineEnd;
      continue;
    }

    // Non-blank line outside a fence.
    if (candidateEnd > 0) {
      if (!INDENTED.test(line) && !SETEXT.test(line) && !REF_DEF.test(line)) {
        lastSafeEnd = candidateEnd;
      }
      candidateEnd = 0;
    }
    closedFenceCandidate = false;
    hasContent = true;

    const open = line.match(FENCE_OPEN);
    if (open) {
      const marker = open[1];
      const rest = line.slice(open[0].length);
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] !== "`" || !rest.includes("`")) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      }
    }

    pos = lineEnd;
  }

  return {
    stable: text.slice(0, lastSafeEnd),
    tail: text.slice(lastSafeEnd),
  };
}
