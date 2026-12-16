// Locates and reads the Runestrip from captured RGBA pixels. Pure (no DOM / Electron) so it can be
// unit-tested against synthetic images rendered by the reference encoder and the Lua addon code.
import { CRC_BYTES, encodeFrameBytes, FINDER_CELLS, Frame, frameCapacity, HEADER_BYTES, parseFrameBytes, symbolsToBytes } from "./codec";

/** Largest strip the addon draws, in cells: the capture reads (and the screen gate guards) this box. */
export const MAX_COLS = 128;
export const MAX_ROWS = 8;
/** Slack around a lock when only the strip's box is read from a frame (image px). */
const LOCK_MARGIN = 6;

export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray; // RGBA, row-major
}

/** An image read from part of a frame: (ox, oy) is its top-left in frame px (0 when omitted). */
export interface View extends Rgba {
  ox?: number;
  oy?: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StripLock {
  x: number; // strip origin (top-left of cell 0) in image px, fractional allowed
  y: number;
  pitch: number; // cell size in px, fractional allowed
  /** Pixels within this distance of a cell's edge are not averaged (default EDGE). */
  edge?: number;
}

/** Cell averaging keeps clear of the edges by EDGE px: I420 video blurs colour over ~2 px there.
 * A clean (pixel-exact, unsubsampled) image is read better over nearly the whole cell, FULL_EDGE;
 * `acquire` tries both and the frame CRC decides. */
const EDGE = 1.25;
const FULL_EDGE = 0.5;

/** Failure reasons: "nofinder" (no finder at the lock), "ramp" (the finder is there but its grey
 * ramp has collapsed or clipped: two steps read the same, so symbols cannot be told apart),
 * "notfound" (a search found no strip), "searching" (between searches), and the frame parser's
 * ("magic", "crc", ...). `levels` carries the measured ramp (per channel) with "ramp". */
export type DecodeResult =
  | { ok: true; frame: Frame; lock: StripLock; corroborating?: StripLock }
  | { ok: false; reason: string; lock?: StripLock; levels?: number[][] };

type Rgb = [number, number, number];

/** Mean colour of a cell: the pixels whose centres lie at least `lock.edge` px inside it, or the
 * centre pixel when the cell is too small for that. Averaging keeps capture noise from flipping
 * the closely spaced low levels. */
function cellInto(img: Rgba, lock: StripLock, col: number, row: number, out: Float32Array | number[], off: number): void {
  const cx = lock.x + (col + 0.5) * lock.pitch;
  const cy = lock.y + (row + 0.5) * lock.pitch;
  const a = lock.pitch / 2 - (lock.edge ?? EDGE);
  const w = img.width, h = img.height, d = img.data;
  if (a >= 0.5) {
    const x0 = Math.max(0, Math.ceil(cx - a - 0.5)), x1 = Math.min(w - 1, Math.floor(cx + a - 0.5));
    const y0 = Math.max(0, Math.ceil(cy - a - 0.5)), y1 = Math.min(h - 1, Math.floor(cy + a - 0.5));
    if (x1 >= x0 && y1 >= y0) {
      let r = 0, g = 0, b = 0;
      for (let y = y0; y <= y1; y++) {
        let o = (y * w + x0) * 4;
        for (let x = x0; x <= x1; x++, o += 4) {
          r += d[o];
          g += d[o + 1];
          b += d[o + 2];
        }
      }
      const n = (x1 - x0 + 1) * (y1 - y0 + 1);
      out[off] = r / n;
      out[off + 1] = g / n;
      out[off + 2] = b / n;
      return;
    }
  }
  const xi = Math.min(w - 1, Math.max(0, Math.floor(cx)));
  const yi = Math.min(h - 1, Math.max(0, Math.floor(cy)));
  const o = (yi * w + xi) * 4;
  out[off] = d[o];
  out[off + 1] = d[o + 1];
  out[off + 2] = d[o + 2];
}

// The finder judges colours against references measured in the finder itself, not fixed
// thresholds: magenta, green, cyan and yellow each light two channels fully and leave the third
// dark, so every channel has a measured "on" and "off" level whatever the client's gain, lift,
// gamma or tint. Cells 0, 1, 6, 7; which channels each lights (R, G, B).
const FINDER_AT = [0, 1, 6, 7];
const LIT = [
  [1, 0, 1],
  [0, 1, 0],
  [0, 1, 1],
  [1, 1, 0],
];
/** Least on-off difference per channel: below it the colours are too faint to be the strip. */
const MIN_SPAN = 60;
/** Each ramp step must rise at least this much on every channel (px value), else "ramp". */
const MIN_STEP = 3;
/** Ramp cells must be grey: their normalized level may differ this much between channels. */
const GREY_TOLERANCE = 0.25;

type FinderCheck = { at: "ok" | "ramp"; levels: number[][] } | { at: "none" };
const NONE_CHECK: FinderCheck = { at: "none" };
const probeF: Rgb[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
const probeBlack: Rgb = [0, 0, 0];
const probeCellsBuf = new Float32Array(24); // 4 finder cells + 4 ramp cells

function pxInto(img: Rgba, x: number, y: number, out: Rgb): void {
  const xi = Math.min(img.width - 1, Math.max(0, Math.floor(x)));
  const yi = Math.min(img.height - 1, Math.max(0, Math.floor(y)));
  const o = (yi * img.width + xi) * 4, d = img.data;
  out[0] = d[o];
  out[1] = d[o + 1];
  out[2] = d[o + 2];
}

/** Is the finder at this lock? "ok": colours and grey ramp verify; "ramp": the finder is there but
 * two ramp steps read the same (clipped or collapsed); "none": not the strip. `levels` are the
 * measured ramp levels per channel (calibration). */
function checkFinder(img: Rgba, lock: StripLock): FinderCheck {
  // Cheap rejects on cell-centre pixels first: the sweep tries thousands of geometries.
  const w = img.width, h = img.height, d = img.data;
  const yi = Math.min(h - 1, Math.max(0, Math.floor(lock.y + 0.5 * lock.pitch)));
  const rowBase = yi * w;
  const x1 = Math.min(w - 1, Math.max(0, Math.floor(lock.x + 1.5 * lock.pitch)));
  const o1 = (rowBase + x1) * 4;
  if (d[o1 + 1] - d[o1] <= 20 || d[o1 + 1] - d[o1 + 2] <= 20) return NONE_CHECK;
  const x6 = Math.min(w - 1, Math.max(0, Math.floor(lock.x + 6.5 * lock.pitch)));
  const o6 = (rowBase + x6) * 4;
  if (d[o6 + 1] - d[o6] <= 20 || d[o6 + 2] - d[o6] <= 20) return NONE_CHECK;
  const x7 = Math.min(w - 1, Math.max(0, Math.floor(lock.x + 7.5 * lock.pitch)));
  const o7 = (rowBase + x7) * 4;
  if (d[o7] - d[o7 + 2] <= 20 || d[o7 + 1] - d[o7 + 2] <= 20) return NONE_CHECK;

  const cy = lock.y + 0.5 * lock.pitch;
  pxInto(img, lock.x + 0.5 * lock.pitch, cy, probeF[0]);
  const o1c = o1;
  probeF[1][0] = d[o1c]; probeF[1][1] = d[o1c + 1]; probeF[1][2] = d[o1c + 2];
  probeF[2][0] = d[o6]; probeF[2][1] = d[o6 + 1]; probeF[2][2] = d[o6 + 2];
  probeF[3][0] = d[o7]; probeF[3][1] = d[o7 + 1]; probeF[3][2] = d[o7 + 2];
  pxInto(img, lock.x + 2.5 * lock.pitch, cy, probeBlack);
  if (!finderColours(probeF, probeBlack)) return NONE_CHECK;

  for (let k = 0; k < 4; k++) cellInto(img, lock, FINDER_AT[k], 0, probeCellsBuf, k * 3);
  for (let k = 0; k < 4; k++) cellInto(img, lock, 2 + k, 0, probeCellsBuf, (4 + k) * 3);
  for (let k = 0; k < 4; k++) {
    probeF[k][0] = probeCellsBuf[k * 3];
    probeF[k][1] = probeCellsBuf[k * 3 + 1];
    probeF[k][2] = probeCellsBuf[k * 3 + 2];
  }
  probeBlack[0] = probeCellsBuf[12];
  probeBlack[1] = probeCellsBuf[13];
  probeBlack[2] = probeCellsBuf[14];
  const ref = finderColours(probeF, probeBlack);
  if (!ref) return NONE_CHECK;
  const levels: number[][] = [
    [probeCellsBuf[12], probeCellsBuf[15], probeCellsBuf[18], probeCellsBuf[21]],
    [probeCellsBuf[13], probeCellsBuf[16], probeCellsBuf[19], probeCellsBuf[22]],
    [probeCellsBuf[14], probeCellsBuf[17], probeCellsBuf[20], probeCellsBuf[23]],
  ];
  // The ramp cells are grey: same normalized level on every channel.
  for (let i = 1; i < 4; i++) {
    const t0 = (levels[0][i] - ref.off[0]) / ref.span[0];
    const t1 = (levels[1][i] - ref.off[1]) / ref.span[1];
    const t2 = (levels[2][i] - ref.off[2]) / ref.span[2];
    if (Math.max(t0, t1, t2) - Math.min(t0, t1, t2) > GREY_TOLERANCE) return NONE_CHECK;
  }
  for (let ch = 0; ch < 3; ch++) {
    const l = levels[ch];
    if (l[1] - l[0] < MIN_STEP || l[2] - l[1] < MIN_STEP || l[3] - l[2] < MIN_STEP) return { at: "ramp", levels };
  }
  return { at: "ok", levels };
}

/** The four finder colours and the black ramp cell against their own per-channel references. */
function finderColours(f: Rgb[], black: Rgb): { off: number[]; span: number[] } | null {
  const off: number[] = [], span: number[] = [];
  for (let ch = 0; ch < 3; ch++) {
    let on = 0, n = 0, lo = 0, m = 0;
    for (let k = 0; k < 4; k++)
      if (LIT[k][ch]) (on += f[k][ch]), n++;
      else (lo += f[k][ch]), m++;
    on /= n;
    lo /= m;
    const s = on - lo;
    if (s < MIN_SPAN) return null;
    for (let k = 0; k < 4; k++) {
      const t = (f[k][ch] - lo) / s;
      if (LIT[k][ch] ? t < 0.7 : t > 0.3) return null;
    }
    if ((black[ch] - lo) / s > 0.3) return null;
    off.push(lo);
    span.push(s);
  }
  return { off, span };
}

/** Candidate pixels: clearly more red and blue than green (magenta at any gain, lift or tint). */
const magentaish = (d: Uint8Array | Uint8ClampedArray, o: number) => d[o] - d[o + 1] > 50 && d[o + 2] - d[o + 1] > 30;
const greenish = (d: Uint8Array | Uint8ClampedArray, o: number) => d[o + 1] - d[o] > 40 && d[o + 1] - d[o + 2] > 30;

// Integer pitches first (the addon renders pixel-perfect cells), then fractional ones.
const PITCHES = (() => {
  const out: number[] = [];
  for (let p = 3; p <= 16; p++) out.push(p);
  for (let p = 2.5; p <= 16; p += 0.125) if (!Number.isInteger(p)) out.push(p);
  return out;
})();
/** A magenta run wider than this cannot be finder cell 0 (largest pitch plus blur). */
const MAX_RUN = 19;

/** Shared state of one search: the time budget and the candidates already tried (image px), so
 * overlapping regions do not repeat them. */
interface Search {
  deadline: number;
  tried: Set<number>;
  /** The budget ran out at this row (image px); -1 while it lasts. */
  stopRow: number;
}

const newSearch = (budgetMs = Infinity): Search => ({ deadline: performance.now() + budgetMs, tried: new Set(), stopRow: -1 });

/**
 * Rough locks of verified finders in `region` (image px), scanning rows from `startRow` (wrapping).
 * Captures arrive as I420 video, so cell edges blur over ~2px (chroma is subsampled 2x2) and pure
 * colour survives only near cell centres. For each magenta candidate (the top-left of a run) we
 * sweep cell pitches near the run's width and sub-pixel origins and check the whole 8-cell finder;
 * `acquire` then confirms with the frame CRC. Stops when the search's time budget is spent.
 */
function* finders(img: Rgba, region: Box | undefined, s: Search, startRow = 0): Generator<StripLock> {
  const x0 = Math.max(0, Math.floor(region?.x ?? 0));
  const y0 = Math.max(0, Math.floor(region?.y ?? 0));
  const x1 = Math.min(img.width, Math.ceil((region?.x ?? 0) + (region?.w ?? img.width)));
  const y1 = Math.min(img.height, Math.ceil((region?.y ?? 0) + (region?.h ?? img.height)));
  const d = img.data;
  const W = img.width;
  const rows = y1 - y0;
  const start = startRow > y0 && startRow < y1 ? startRow - y0 : 0;
  for (let i = 0; i < rows; i++) {
    const y = y0 + ((start + i) % rows);
    // Every scan covers at least a row, so a resumed scan always moves on.
    if (i > 0 && performance.now() > s.deadline) {
      s.stopRow = y;
      return;
    }
    const row = y * W * 4;
    for (let x = x0; x < x1; x++) {
      const o = row + x * 4;
      if (!magentaish(d, o)) continue;
      // Top-left of a magenta block only.
      if (x > 0 && magentaish(d, o - 4)) continue;
      if (y > 0 && magentaish(d, o - W * 4)) continue;
      const key = y * W + x;
      if (s.tried.has(key)) continue;
      s.tried.add(key);
      let run = 1;
      while (run <= MAX_RUN && x + run < W && magentaish(d, o + run * 4)) run++;
      if (run > MAX_RUN) continue;
      // Finder cell 1 (green) follows within a blurred pixel or two.
      let green = false;
      for (let k = run; k < run + 3 && x + k < W && !green; k++) green = greenish(d, o + k * 4);
      if (!green) continue;
      const lock = sweep(img, x, y, run);
      if (lock) yield lock;
      if (performance.now() > s.deadline) {
        s.stopRow = y0 + ((start + i + 1) % rows);
        return;
      }
    }
  }
}

/** First finder in `region` (no time limit), or null. Its grey ramp may still be collapsed:
 * `acquire` tells. */
export function findStrip(img: Rgba, region?: Box): StripLock | null {
  for (const lock of finders(img, region, newSearch())) return lock;
  return null;
}

const SWEEP_DX = [0, 0.5, 1, -0.5, -1, 1.5, 2];
const SWEEP_DY = [0, 1, -1, 2];
const sweepLock: StripLock = { x: 0, y: 0, pitch: 0 };

function sweep(img: Rgba, x: number, y: number, run: number): StripLock | null {
  // Exact conservative bounding-box prefilter for finder cells 6 (cyan) and 7 (yellow): any valid
  // `(pitch, dx, dy)` samples both cell centres on the same clamped row `yi` within `[cyMin..cyMax]`,
  // so if no row in `[cyMin..cyMax]` has both a cyan pixel in `[cx6Min..cx6Max]` and a yellow pixel
  // in `[cx7Min..cx7Max]`, `checkFinder` cannot possibly pass.
  const pMin = Math.max(2.5, run - 1.5);
  const pMax = Math.min(16, run + 2.5);
  const w = img.width, h = img.height, d = img.data;
  const cyMin = Math.max(0, Math.floor(y - 1 + 0.5 * pMin));
  const cyMax = Math.min(h - 1, Math.floor(y + 2 + 0.5 * pMax));
  const cx6Min = Math.max(0, Math.floor(x - 1 + 6.5 * pMin));
  const cx6Max = Math.min(w - 1, Math.floor(x + 2 + 6.5 * pMax));
  const cx7Min = Math.max(0, Math.floor(x - 1 + 7.5 * pMin));
  const cx7Max = Math.min(w - 1, Math.floor(x + 2 + 7.5 * pMax));
  let possible = false;
  for (let cy = cyMin; cy <= cyMax && !possible; cy++) {
    const row = cy * w;
    let hasCyan = false;
    for (let cx = cx6Min, o = (row + cx6Min) * 4; cx <= cx6Max; cx++, o += 4) {
      if (d[o + 1] - d[o] > 20 && d[o + 2] - d[o] > 20) { hasCyan = true; break; }
    }
    if (!hasCyan) continue;
    for (let cx = cx7Min, o = (row + cx7Min) * 4; cx <= cx7Max; cx++, o += 4) {
      if (d[o] - d[o + 2] > 20 && d[o + 1] - d[o + 2] > 20) { possible = true; break; }
    }
  }
  if (!possible) return null;

  // The candidate pixel may be a blended edge, so the true origin lies within ~2px of it, and
  // cell 0 is about as wide as the magenta run (blur shortens or lengthens it by a pixel or two).
  let ramp: StripLock | null = null;
  for (const pitch of PITCHES) {
    if (pitch < pMin || pitch > pMax) continue;
    sweepLock.pitch = pitch;
    for (const dx of SWEEP_DX) {
      sweepLock.x = x + dx;
      for (const dy of SWEEP_DY) {
        sweepLock.y = y + dy;
        const c = checkFinder(img, sweepLock);
        if (c.at === "ok") return { x: sweepLock.x, y: sweepLock.y, pitch };
        if (c.at === "ramp") ramp ??= { x: sweepLock.x, y: sweepLock.y, pitch };
      }
    }
  }
  return ramp;
}

/** Structural validation applied after both initial and refined classifications: rejects
 * mismatched/unsupported dimensions, invalid chunk indices, and heavily nonzero unused padding
 * (both encoders zero-pad unused symbols). */
function validateCandidate(frame: Frame, syms: Uint8Array, readCols: number, readRows: number): string | null {
  if (frame.cols !== readCols || frame.rows !== readRows) return "geom";
  if (frame.cols < 16 || frame.cols > MAX_COLS || frame.rows < 1 || frame.rows > MAX_ROWS) return "dims";
  if (frame.chunkCount < 1 || frame.chunkIdx >= frame.chunkCount) return "chunk";
  const used = Math.ceil(((HEADER_BYTES + frame.payload.length + CRC_BYTES) * 8) / 6);
  const unused = syms.length - used;
  if (unused >= 8) {
    let nonzero = 0;
    for (let i = used; i < syms.length; i++) if (syms[i] !== 0) nonzero++;
    if (nonzero * 2 > unused) return "pad";
  }
  return null;
}

/** Decode one frame at a known lock. Symbols are read against the ramp measured in this frame
 * (finder cells 2..5), so monotonic gain, lift and gamma curves are absorbed. */
function decodeAt(img: Rgba, lock: StripLock): DecodeResult {
  const c = checkFinder(img, lock);
  if (c.at === "none") return { ok: false, reason: "nofinder" };
  if (c.at === "ramp") return { ok: false, reason: "ramp", lock, levels: c.levels };
  const levels = c.levels;
  // Header first: header symbols live in row 0 right after the finder (cols >= 8 + 4 guaranteed by the addon).
  const mid = midpoints(levels);
  const head = symbolsToBytes(classify(readCells(img, lock, 4096, 1, 4), mid), 3); // MAGIC, VERSION, cols
  if (head[0] !== 0x46) return { ok: false, reason: "magic", lock };
  const cols = head[2];
  if (cols < 16 || cols > MAX_COLS) return { ok: false, reason: "cols", lock };
  const head2 = symbolsToBytes(classify(readCells(img, lock, cols, 1, 8), mid), 6);
  const rows = head2[3];
  if (rows < 1 || rows > MAX_ROWS) return { ok: false, reason: "rows", lock };
  // Never treat a strip clipped by a crop boundary as a complete candidate.
  if (lock.x < -2 || lock.y < -2 || lock.x + cols * lock.pitch > img.width + 2 || lock.y + rows * lock.pitch > img.height + 2) {
    return { ok: false, reason: "clipped", lock };
  }
  const cap = frameCapacity(cols, rows);
  if (cap < HEADER_BYTES + CRC_BYTES) return { ok: false, reason: "cap", lock };
  const raw = readCells(img, lock, cols, rows, cols * rows - FINDER_CELLS);
  const syms = classify(raw, mid);
  let parsed = parseFrameBytes(symbolsToBytes(syms, cap));
  let bad = parsed.ok ? validateCandidate(parsed.frame, syms, cols, rows) : parsed.reason;
  // One second reading with thresholds placed from this frame's own cells (never bit flipping:
  // the CRC stays the only judge, and it is asked once more at most).
  if (bad) {
    const refined = classify(raw, refine(raw, syms, levels));
    const parsed2 = parseFrameBytes(symbolsToBytes(refined, cap));
    const bad2 = parsed2.ok ? validateCandidate(parsed2.frame, refined, cols, rows) : parsed2.reason;
    if (!bad2 && parsed2.ok) {
      parsed = parsed2;
      bad = null;
    } else if (parsed2.ok && bad2) {
      bad = bad2;
    }
  }
  if (bad || !parsed.ok) return { ok: false, reason: bad ?? "crc", lock };
  return { ok: true, frame: parsed.frame, lock };
}

/** Mean colours of `count` symbol cells (those after the finder), three values each. */
function readCells(img: Rgba, lock: StripLock, cols: number, rows: number, count: number): Float32Array {
  const out = new Float32Array(count * 3);
  for (let s = 0; s < count; s++) {
    const i = s + FINDER_CELLS;
    const r = Math.floor(i / cols);
    if (r >= rows) break;
    cellInto(img, lock, i % cols, r, out, s * 3);
  }
  return out;
}

/** Per channel, the three values separating adjacent levels: midpoints of the measured ramp. */
const midpoints = (levels: number[][]) => levels.map((l) => [(l[0] + l[1]) / 2, (l[1] + l[2]) / 2, (l[2] + l[3]) / 2]);

function classify(raw: Float32Array, t: number[][]): Uint8Array {
  const out = new Uint8Array(raw.length / 3);
  for (let s = 0; s < out.length; s++) {
    let sym = 0;
    for (let ch = 0; ch < 3; ch++) {
      const v = raw[s * 3 + ch], th = t[ch];
      sym = (sym << 2) | (+(v > th[0]) + +(v > th[1]) + +(v > th[2]));
    }
    out[s] = sym;
  }
  return out;
}

/** Thresholds placed from the cells read as each level: between neighbouring means, nearer the
 * quieter level (weighted by spread), so a noisy level does not cost its neighbour. Levels with
 * too few cells keep the ramp's value. */
function refine(raw: Float32Array, syms: Uint8Array, levels: number[][]): number[][] {
  return [0, 1, 2].map((ch) => {
    const shift = (2 - ch) * 2;
    const sum = [0, 0, 0, 0], sq = [0, 0, 0, 0], n = [0, 0, 0, 0];
    for (let s = 0; s < syms.length; s++) {
      const L = (syms[s] >> shift) & 3, v = raw[s * 3 + ch];
      sum[L] += v;
      sq[L] += v * v;
      n[L]++;
    }
    const m = n.map((k, L) => (k >= 4 ? sum[L] / k : levels[ch][L]));
    const sd = n.map((k, L) => (k >= 4 ? Math.max(0.5, Math.sqrt(Math.max(0, sq[L] / k - m[L] * m[L]))) : 1));
    if (!(m[0] < m[1] && m[1] < m[2] && m[2] < m[3])) return midpoints([levels[ch]])[0];
    return [0, 1, 2].map((L) => (m[L] * sd[L + 1] + m[L + 1] * sd[L]) / (sd[L] + sd[L + 1]));
  });
}

/** Signature of which horizontal pixels each column averages/samples. Two locks with the same
 * signature read identical horizontal columns and cannot independently corroborate each other. */
function horizPattern(width: number, lock: StripLock, cols: number): string {
  const a = lock.pitch / 2 - (lock.edge ?? EDGE);
  let out = "";
  for (let col = 0; col < cols; col++) {
    const cx = lock.x + (col + 0.5) * lock.pitch;
    if (a >= 0.5) {
      const x0 = Math.max(0, Math.ceil(cx - a - 0.5));
      const x1 = Math.min(width - 1, Math.floor(cx + a - 0.5));
      if (x1 >= x0) {
        out += `${x0}-${x1},`;
        continue;
      }
    }
    const xi = Math.min(width - 1, Math.max(0, Math.floor(cx)));
    out += `${xi},`;
  }
  return out;
}

function frameBytesKey(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function lockInsideBox(cand: StripLock, box: Box, cols: number, rows: number): boolean {
  return (
    cand.x >= box.x &&
    cand.y >= box.y &&
    cand.x + cols * cand.pitch <= box.x + box.w &&
    cand.y + rows * cand.pitch <= box.y + box.h
  );
}

const MAX_ACQUIRE_VOTES = 8;
const PROBE_EDGES = [EDGE, FULL_EDGE, 1.0, 0.75, 1.5, 1.75, 0.25];
const PROBE_DP = [0, -0.01, 0.01, -0.02, 0.02, -0.04, 0.04];
const PROBE_DO = [0, -0.25, 0.25, -0.5, 0.5];

/**
 * CRC-guided refinement with bounded multi-pattern consensus. The finder only spans 8 cells, so a
 * ±1px edge error becomes a large pitch error across a 64-cell row, and under noise a wrong pitch
 * can accidentally pass CRC-16. We therefore collect up to MAX_ACQUIRE_VOTES CRC+structurally
 * valid candidates, group them by exact header+payload bytes, count distinct horizontal sampling
 * patterns, probe nearby edges/pitch/origin for singletons, and accept only a unique winner with
 * at least two distinct patterns (returning both corroborating locks).
 */
export function acquire(img: Rgba, rough: StripLock): DecodeResult {
  const pitches: number[] = [];
  const ri = Math.round(rough.pitch);
  if (Math.abs(ri - rough.pitch) < 0.35) pitches.push(ri);
  for (let k = 0; k <= 25; k++) {
    for (const s of k === 0 ? [0] : [-1, 1]) pitches.push(rough.pitch + s * k * 0.02);
  }
  const offs = [0, -0.5, 0.5, -1, 1];
  const rank = (r: DecodeResult) => (r.ok ? 3 : r.reason === "nofinder" ? 0 : r.reason === "ramp" ? 1 : 2);
  let best: DecodeResult = { ok: false, reason: "nofinder" };

  interface Group {
    frame: Frame;
    bytes: Uint8Array;
    patterns: Map<string, StripLock>;
    firstLock: StripLock;
  }
  const groups = new Map<string, Group>();
  let totalVotes = 0;

  const record = (r: DecodeResult): Group | undefined => {
    if (!r.ok) {
      if (rank(r) > rank(best)) best = r;
      return undefined;
    }
    const bytes = encodeFrameBytes(r.frame);
    const key = frameBytesKey(bytes);
    const pat = horizPattern(img.width, r.lock, r.frame.cols);
    let g = groups.get(key);
    if (!g) {
      g = { frame: r.frame, bytes, patterns: new Map(), firstLock: r.lock };
      groups.set(key, g);
    }
    if (!g.patterns.has(pat)) {
      g.patterns.set(pat, r.lock);
      totalVotes++;
    }
    return g;
  };

  outer: for (const p of pitches) {
    for (const dx of offs) {
      for (const dy of offs) {
        for (const edge of [EDGE, FULL_EDGE]) {
          const r = decodeAt(img, { x: rough.x + dx, y: rough.y + dy, pitch: p, edge });
          record(r);
          if (totalVotes >= MAX_ACQUIRE_VOTES) break outer;
          if (!r.ok && r.reason === "nofinder") break;
        }
      }
    }
  }

  // Probe nearby edges, pitch and origin for singleton candidates so a narrow noisy sweet spot
  // still obtains independent horizontal corroboration without introducing misses.
  if (groups.size > 0 && ![...groups.values()].some((g) => g.patterns.size >= 2)) {
    const seeds = [...groups.values()].map((g) => g.firstLock);
    for (const base of seeds) {
      let corroborated = false;
      probeLoop: for (const edge of PROBE_EDGES) {
        for (const dp of PROBE_DP) {
          for (const dx of PROBE_DO) {
            for (const dy of PROBE_DO) {
              const cand: StripLock = { x: base.x + dx, y: base.y + dy, pitch: base.pitch + dp, edge };
              if (cand.pitch < 2.2) continue;
              const r = decodeAt(img, cand);
              const g = record(r);
              if (g && g.patterns.size >= 2) {
                corroborated = true;
                break probeLoop;
              }
              if (totalVotes >= MAX_ACQUIRE_VOTES + 4) break probeLoop;
            }
          }
        }
      }
      if (corroborated && groups.size === 1) break;
    }
  }

  let winner: Group | undefined;
  let winnerCount = 0;
  let tied = false;
  for (const g of groups.values()) {
    const n = g.patterns.size;
    if (n > winnerCount) {
      winner = g;
      winnerCount = n;
      tied = false;
    } else if (n === winnerCount && n > 0) {
      tied = true;
    }
  }
  if (!winner || tied || winnerCount < 2) {
    return best.reason !== "nofinder" ? best : { ok: false, reason: groups.size ? "crc" : "nofinder" };
  }

  const locks = [...winner.patterns.values()];
  // Choose a primary + corroborating lock pair where the corroborating pattern stays inside
  // lockBox(primary) so locked region reads and screen-capture gating cover both patterns.
  let primary = locks[0];
  let corroborating = locks[1];
  let bestDist = Infinity;
  for (let i = 0; i < locks.length; i++) {
    const a = locks[i];
    const box = lockBox(a);
    for (let j = 0; j < locks.length; j++) {
      if (i === j) continue;
      const b = locks[j];
      if (!lockInsideBox(b, box, winner.frame.cols, winner.frame.rows)) continue;
      const dist = Math.abs(a.pitch - b.pitch) * 100 + Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      if (dist < bestDist) {
        bestDist = dist;
        primary = a;
        corroborating = b;
      }
    }
  }
  return { ok: true, frame: winner.frame, lock: primary, corroborating };
}

const intersect = (a: Box, b: Box): Box | null => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
};

/** The box (frame px) to read around a lock: the largest strip the addon draws, plus a margin. */
export function lockBox(lock: StripLock): Box {
  return {
    x: lock.x - LOCK_MARGIN,
    y: lock.y - LOCK_MARGIN,
    w: MAX_COLS * lock.pitch + 2 * LOCK_MARGIN,
    h: MAX_ROWS * lock.pitch + 2 * LOCK_MARGIN,
  };
}

export interface DecoderOptions {
  /** Least time between searches while unlocked (ms). */
  searchEveryMs?: number;
  /** While unlocked, read the whole frame this often; in between only the hint regions. */
  fullEveryMs?: number;
  /** Time one search may spend scanning and checking candidates (ms). */
  budgetMs?: number;
  /** Where the strip usually sits (frame px), searched before anything else: the client corners. */
  hints?: Box[];
  /** Window-capture production profile: always plan corner hints first and let capture.ts fall
   * back to a whole-frame read on the same VideoFrame only if corners miss when full search is due. */
  preferHintsFirst?: boolean;
}

/**
 * Stateful decoder: keeps the lock between frames, re-acquires after CRC failures, searches when
 * lost. Production (capture.ts) asks `plan` which parts of the next frame to read, then hands the
 * views read to `decode`; tests pass a whole image to `decode`. The lock is in frame px.
 */
export class StripDecoder {
  lock: StripLock | null = null;
  hints: Box[];
  stats = { frames: 0, ok: 0, crc: 0, lost: 0, searches: 0 };
  private backupLock: StripLock | null = null;
  private lastFrameBytes: Uint8Array | null = null;
  private lastCols = 0;
  private lastRows = 0;
  private lastSearch = -Infinity;
  private lastFull = -Infinity;
  private lastSearchRan = false;
  private lastSearchDeadline = 0;
  private lastSearchMiss: (DecodeResult & { ok: false }) | null = null;
  private resumeRow = 0;
  private searchEveryMs: number;
  private fullEveryMs: number;
  private budgetMs: number;
  private preferHintsFirst: boolean;

  constructor(opts: DecoderOptions | number = {}) {
    const o = typeof opts === "number" ? { searchEveryMs: opts } : opts;
    this.searchEveryMs = o.searchEveryMs ?? 250;
    this.fullEveryMs = o.fullEveryMs ?? 2000;
    this.budgetMs = o.budgetMs ?? 40;
    this.hints = o.hints ?? [];
    this.preferHintsFirst = !!o.preferHintsFirst;
  }

  private acceptLocked(r: DecodeResult & { ok: true }, ox: number, oy: number): DecodeResult {
    this.stats.ok++;
    this.lock = { ...r.lock, x: r.lock.x + ox, y: r.lock.y + oy };
    if (r.corroborating) this.backupLock = { ...r.corroborating, x: r.corroborating.x + ox, y: r.corroborating.y + oy };
    this.lastFrameBytes = encodeFrameBytes(r.frame);
    this.lastCols = r.frame.cols;
    this.lastRows = r.frame.rows;
    return { ok: true, frame: r.frame, lock: this.lock };
  }

  /** True when preferHintsFirst is enabled and a whole-frame fallback is due on this acquisition. */
  canFallbackFull(now: number): boolean {
    return this.preferHintsFirst && !this.lock && this.lastSearchRan && now - this.lastFull >= this.fullEveryMs;
  }

  /** The boxes (frame px) to read from the next frame: around the lock; while unlocked the hint
   * regions every `searchEveryMs` and the whole frame every `fullEveryMs` (or hints first with
   * same-frame fallback when `preferHintsFirst` is set); none in between. */
  plan(now: number, width: number, height: number): Box[] {
    const frame = { x: 0, y: 0, w: width, h: height };
    if (this.lock) return [intersect(lockBox(this.lock), frame)].filter((b): b is Box => !!b);
    if (now - this.lastSearch < this.searchEveryMs) return [];
    const hints = this.hints.map((h) => intersect(h, frame)).filter((b): b is Box => !!b);
    if (this.preferHintsFirst && hints.length) {
      return hints;
    }
    if (!hints.length || now - this.lastFull >= this.fullEveryMs) {
      this.lastFull = now;
      return [frame];
    }
    return hints;
  }

  decode(views: View | View[], now = Date.now()): DecodeResult {
    const list = Array.isArray(views) ? views : [views];
    this.stats.frames++;
    if (this.lock && list.length) {
      const v = list[0];
      const ox = v.ox ?? 0, oy = v.oy ?? 0;
      const local = { ...this.lock, x: this.lock.x - ox, y: this.lock.y - oy };
      const localBackup = this.backupLock ? { ...this.backupLock, x: this.backupLock.x - ox, y: this.backupLock.y - oy } : null;
      let r = decodeAt(v, local);
      if (r.ok) {
        const bytes = encodeFrameBytes(r.frame);
        const sameAsLast = !!this.lastFrameBytes && bytesEqual(bytes, this.lastFrameBytes);
        const geomChanged = r.frame.cols !== this.lastCols || r.frame.rows !== this.lastRows;
        // Fast-path identical repeated frames with primary lock; verify changed frames or geometry
        // transitions (e.g. idle -> full) against the retained second sampling pattern and reacquire
        // on disagreement or geometry change.
        if (sameAsLast && !geomChanged) {
          this.stats.ok++;
          return { ok: true, frame: r.frame, lock: this.lock };
        }
        let corroborated = false;
        if (!geomChanged && localBackup) {
          const r2 = decodeAt(v, localBackup);
          if (r2.ok && bytesEqual(bytes, encodeFrameBytes(r2.frame))) corroborated = true;
        }
        if (corroborated) {
          return this.acceptLocked(r, ox, oy);
        }
        // Geometry changed (e.g. 32x1 idle -> 64x4 full) or patterns disagreed: reacquire with consensus.
        const re = acquire(v, local);
        if (re.ok) return this.acceptLocked(re, ox, oy);
        r = re;
      }
      // A collapsed ramp keeps the lock (it reads again once HDR or the filter is off).
      if (r.reason === "ramp") return { ...r, lock: this.lock };
      // When the primary misses and the retained second pattern succeeds, reacquire before accepting.
      if (localBackup) {
        const b = decodeAt(v, localBackup);
        if (b.ok) {
          const re = acquire(v, localBackup);
          if (re.ok) return this.acceptLocked(re, ox, oy);
          r = re;
        } else if (b.reason === "ramp") {
          return { ...b, lock: this.lock };
        }
      }
      if (r.reason !== "nofinder") {
        if (r.reason === "crc") this.stats.crc++;
        const re = acquire(v, local);
        if (re.ok) return this.acceptLocked(re, ox, oy);
        if (re.reason === "ramp") return { ...re, lock: this.lock };
        return { ...r, lock: this.lock };
      }
      this.lock = null;
      this.backupLock = null;
      this.lastFrameBytes = null;
      this.lastCols = 0;
      this.lastRows = 0;
      this.stats.lost++;
    }
    if (now - this.lastSearch < this.searchEveryMs) {
      this.lastSearchRan = false;
      return { ok: false, reason: "searching" };
    }
    this.lastSearch = now;
    this.lastSearchRan = true;
    this.stats.searches++;
    const s = newSearch(this.budgetMs);
    this.lastSearchDeadline = s.deadline;
    const res = this.search(list, s);
    this.lastSearchMiss = res.ok ? null : res;
    return res;
  }

  /** Same-frame whole-frame continuation for corner-first acquisition (`preferHintsFirst`).
   * Continues the active acquisition within the same search budget and search count, and updates
   * `lastFull` only when this whole-frame read actually occurs. */
  decodeFullFallback(fullView: View, now = Date.now()): DecodeResult {
    this.lastFull = now;
    this.lastSearchRan = false;
    const s: Search = { deadline: this.lastSearchDeadline || performance.now() + this.budgetMs, tried: new Set(), stopRow: -1 };
    const r = this.search([fullView], s, true);
    if (r.ok) return r;
    if (this.lastSearchMiss?.reason === "ramp" && r.reason !== "ramp") return this.lastSearchMiss;
    return r;
  }

  /** Hint regions first, then each whole view, within one time budget. Only a CRC-verified frame
   * locks: a finder look-alike in the scenery never does. Candidate deduplication is scoped per
   * view so distinct corner crops cannot suppress each other at identical crop-local coordinates. */
  private search(views: View[], s: Search, wholeOnly = false): DecodeResult {
    let miss: DecodeResult & { ok: false } = { ok: false, reason: "notfound" };
    // Rotate both view traversal and hint order across searches so a busy corner cannot starve others.
    const vk = views.length > 1 ? (this.stats.searches - 1) % views.length : 0;
    const orderedViews = vk ? [...views.slice(vk), ...views.slice(0, vk)] : views;
    const k = (this.stats.searches - 1) % Math.max(1, this.hints.length);
    const hints = [...this.hints.slice(k), ...this.hints.slice(0, k)];
    for (const v of orderedViews) {
      // Fresh tried set per view (view-local coordinates); shared across regions inside this view.
      s.tried = new Set();
      const ox = v.ox ?? 0, oy = v.oy ?? 0;
      const whole = { x: ox, y: oy, w: v.width, h: v.height };
      const regions = wholeOnly ? [whole] : hints.map((h) => intersect(h, whole)).filter((b): b is Box => !!b);
      if (!wholeOnly) {
        const covered = regions.some((h) => h.x <= whole.x && h.y <= whole.y && h.x + h.w >= whole.x + whole.w && h.y + h.h >= whole.y + whole.h);
        if (!covered) regions.push(whole);
      }
      for (const g of regions) {
        // A whole-view scan starts where the last one ran out of time, so the budget never
        // leaves the same part of the frame unsearched.
        const own = g === whole;
        for (const rough of finders(v, { x: g.x - ox, y: g.y - oy, w: g.w, h: g.h }, s, own ? this.resumeRow - oy : 0)) {
          const r = acquire(v, rough);
          if (r.ok) {
            if (own) this.resumeRow = 0;
            return this.acceptLocked(r, ox, oy);
          }
          // Report a collapsed ramp over any other miss: it is the one the player can fix.
          if (miss.reason === "notfound" || r.reason === "ramp") miss = { ok: false, reason: r.reason, levels: r.levels };
        }
        if (own) this.resumeRow = s.stopRow >= 0 ? s.stopRow + oy : 0;
        if (s.stopRow >= 0) return miss;
      }
    }
    return miss;
  }
}
