// Incremental block splitter for streaming Markdown replies in the Glass overlay.
// Keeps finalized top-level blocks (including closed fenced code blocks) separate from the active
// trailing block so 150 ms streaming updates parse only O(1) trailing lines instead of re-parsing
// the whole reply O(N^2) times.

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLANK = /^[ \t]*$/;
const INDENTED = /^(?: {2,}|\t)/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const REF_DEF = /^ {0,3}\[[^\]]+\]:/;

export interface OpenFenceInfo {
  /** Byte/code-unit offset in the full reply where the opening fence line starts. */
  start: number;
  /** Offset right after the opening fence line's terminating `\n`. */
  bodyStart: number;
  /** Opening fence character (` or ~). */
  char: string;
  /** Opening fence marker length (>= 3). */
  len: number;
}

export interface StreamingSplit {
  /** Finalized prefix whose block structure will not change as more tokens arrive. */
  stable: string;
  /** Active trailing block (or open fenced code block) still receiving tokens. */
  tail: string;
  /** Present only when `tail` is an unambiguous top-level unindented open fenced code block whose
   * opening line is complete and whose trailing line does not close the fence. */
  openFence?: OpenFenceInfo;
}

interface ScanState {
  fenceChar: string;
  fenceLen: number;
  fenceIndent: number;
  fenceStart: number;
  fenceBodyStart: number;
  hasContent: boolean;
  candidateEnd: number;
  lastSafeEnd: number;
  closedFenceCandidate: boolean;
  hasRefDef: boolean;
}

function emptyState(): ScanState {
  return {
    fenceChar: "",
    fenceLen: 0,
    fenceIndent: 0,
    fenceStart: -1,
    fenceBodyStart: -1,
    hasContent: false,
    candidateEnd: 0,
    lastSafeEnd: 0,
    closedFenceCandidate: false,
    hasRefDef: false,
  };
}

function copyState(s: ScanState): ScanState {
  return { ...s };
}

function stepLine(s: ScanState, line: string, lineStart: number, lineEnd: number, hasNewline: boolean): void {
  if (s.fenceChar) {
    // Closing fence: same fence character, at least as long, only optional trailing whitespace.
    const m = line.match(FENCE_CLOSE);
    if (m && m[1][0] === s.fenceChar && m[1].length >= s.fenceLen) {
      s.fenceChar = "";
      s.fenceLen = 0;
      s.fenceIndent = 0;
      s.fenceStart = -1;
      s.fenceBodyStart = -1;
      s.closedFenceCandidate = true;
    }
    return;
  }

  if (BLANK.test(line)) {
    if (s.hasContent && s.candidateEnd === 0) {
      s.candidateEnd = lineEnd;
    } else if (s.candidateEnd > 0) {
      s.candidateEnd = lineEnd;
    }
    // A closed fenced code block followed by a blank line is already structurally complete
    // unless a reference link definition has forced whole-document parsing.
    if (s.closedFenceCandidate && hasNewline && !s.hasRefDef) {
      s.lastSafeEnd = lineEnd;
      s.candidateEnd = 0;
      s.closedFenceCandidate = false;
    }
    return;
  }

  // Reference link definitions can resolve earlier `[label]` references anywhere in the reply:
  // retract the stable prefix to 0 so the whole reply renders consistently through Marked.
  if (REF_DEF.test(line)) {
    s.hasRefDef = true;
    s.lastSafeEnd = 0;
    s.candidateEnd = 0;
    s.closedFenceCandidate = false;
    s.hasContent = true;
    return;
  }

  // Non-blank line outside a fence.
  if (s.candidateEnd > 0) {
    if (!s.hasRefDef && !INDENTED.test(line) && !SETEXT.test(line)) {
      s.lastSafeEnd = s.candidateEnd;
    }
    s.candidateEnd = 0;
  }
  s.closedFenceCandidate = false;
  s.hasContent = true;

  const open = line.match(FENCE_OPEN);
  if (open) {
    const indent = open[1].length;
    const marker = open[2];
    const rest = line.slice(open[0].length);
    // CommonMark: backtick fence info strings cannot contain backticks.
    if (marker[0] !== "`" || !rest.includes("`")) {
      s.fenceChar = marker[0];
      s.fenceLen = marker.length;
      s.fenceIndent = indent;
      s.fenceStart = lineStart;
      s.fenceBodyStart = hasNewline ? lineEnd : -1;
    }
  }
}

/** Normalize an open fenced code block body identically to Marked: `\r\n`/`\r` → `\n`, and one
 * terminal `\n` stripped unless it ends a blank line (Marked keeps trailing blank lines since 18.2.1). */
export function normalizeOpenFenceBody(raw: string): string {
  const norm = raw.replace(/\r\n?/g, "\n");
  return /[^\n]\n$/.test(norm) ? norm.slice(0, -1) : norm;
}

/** Incremental literal text buffer for an open fenced code block: turns appended raw chunks into
 * exact deltas for `Text.appendData()`, matching Marked's CRLF and trailing-newline rules without
 * touching an HTML sink. */
export class OpenFenceBuffer {
  private rawEnd = 0;
  private trailingNl = false; // a line's own `\n`, held back until something follows it
  private midLine = false; // the text emitted so far ends inside a line
  private pendingCr = false;

  reset(bodyStart: number) {
    this.rawEnd = bodyStart;
    this.trailingNl = false;
    this.midLine = false;
    this.pendingCr = false;
  }

  get processedEnd(): number {
    return this.rawEnd;
  }

  consume(text: string): string {
    if (text.length <= this.rawEnd) return "";
    let chunk = text.slice(this.rawEnd);
    this.rawEnd = text.length;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (chunk[0] === "\n") {
        chunk = chunk.slice(1);
        if (!chunk) return "";
      }
    }
    const nextPendingCr = chunk.endsWith("\r");
    const norm = chunk.replace(/\r\n?/g, "\n");
    let emit = (this.trailingNl ? "\n" : "") + norm;
    const endsLine = emit.length > 1 ? emit[emit.length - 2] !== "\n" : this.midLine;
    this.trailingNl = emit.endsWith("\n") && endsLine;
    if (this.trailingNl) emit = emit.slice(0, -1);
    if (emit) this.midLine = !emit.endsWith("\n");
    this.pendingCr = nextPendingCr;
    return emit;
  }
}

/** Stateful incremental splitter: commits parser state only across complete (`\n`-terminated)
 * lines so 150 ms streaming updates resume from the last committed newline instead of rescanning
 * the full reply from offset 0, while safely resetting on any non-append mutation. */
export class StreamingMarkdownSplitter {
  private state: ScanState = emptyState();
  private committedPos = 0;
  private prevText = "";
  private lastSplit: StreamingSplit = { stable: "", tail: "" };

  reset() {
    this.state = emptyState();
    this.committedPos = 0;
    this.prevText = "";
    this.lastSplit = { stable: "", tail: "" };
  }

  update(text: string): StreamingSplit {
    if (!text) {
      this.reset();
      return this.lastSplit;
    }
    if (text === this.prevText) return this.lastSplit;

    // Verify that all previously committed bytes are unchanged before resuming from committedPos.
    if (this.committedPos > 0) {
      const sameCommitted =
        text.length >= this.committedPos &&
        (text.startsWith(this.prevText) ||
          text.slice(0, this.committedPos) === this.prevText.slice(0, this.committedPos));
      if (!sameCommitted) this.reset();
    }

    let pos = this.committedPos;
    while (pos < text.length) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) break;
      const lineEnd = nl + 1;
      const rawLine = text.slice(pos, nl);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      stepLine(this.state, line, pos, lineEnd, true);
      pos = lineEnd;
    }
    this.committedPos = pos;

    // Evaluate any unfinished trailing line on a temporary copy so partial CRLF, partial closing
    // fences, or partial setext/ref-def lines are always re-checked cleanly when more bytes arrive.
    let eff = this.state;
    if (pos < text.length) {
      eff = copyState(this.state);
      const rawLine = text.slice(pos);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      stepLine(eff, line, pos, text.length, false);
    }

    const safeEnd = eff.hasRefDef ? 0 : eff.lastSafeEnd;
    const openFence: OpenFenceInfo | undefined =
      !eff.hasRefDef &&
      eff.fenceChar !== "" &&
      eff.fenceIndent === 0 &&
      eff.fenceBodyStart >= 0 &&
      eff.fenceStart === safeEnd
        ? {
            start: eff.fenceStart,
            bodyStart: eff.fenceBodyStart,
            char: eff.fenceChar,
            len: eff.fenceLen,
          }
        : undefined;

    this.prevText = text;
    this.lastSplit = openFence
      ? { stable: text.slice(0, safeEnd), tail: text.slice(safeEnd), openFence }
      : { stable: text.slice(0, safeEnd), tail: text.slice(safeEnd) };
    return this.lastSplit;
  }
}

/** Split a streaming Markdown buffer into a finalized `stable` prefix and an active `tail`.
 * Never splits inside an open fenced code block, before a setext heading underline, before an
 * indented continuation line, or when a link reference definition is present. */
export function splitStreamingMarkdown(text: string): StreamingSplit {
  return new StreamingMarkdownSplitter().update(text);
}
