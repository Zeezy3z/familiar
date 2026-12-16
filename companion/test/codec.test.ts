import { describe, expect, it } from "vitest";
import {
  chunkMessage,
  crc16,
  encodeFrameBytes,
  encodeFrameCells,
  finderRgb,
  FLAG_IDLE,
  FLAG_REPEAT,
  Frame,
  LEVELS,
  payloadCapacity,
  Reassembler,
  symbolToRgb,
} from "../src/link/codec";
import { acquire, findStrip, lockBox, Rgba, StripDecoder, View } from "../src/link/decoder";
import { clientCorners } from "../src/main/geometry";
import { LuaVM } from "./lua";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Render a cell grid into an RGBA image, optionally with fractional pitch, gamma and blur.
 * `levels` draws the grey ramp and the symbols at other channel levels (an older palette, say). */
function render(
  cells: ArrayLike<number>,
  cols: number,
  rows: number,
  opts: { w?: number; h?: number; x?: number; y?: number; pitch?: number; gamma?: number; noise?: number; rand?: () => number; bg?: number; levels?: readonly number[] } = {},
): Rgba {
  const w = opts.w ?? 400,
    h = opts.h ?? 80;
  const pitch = opts.pitch ?? 4;
  const ox = opts.x ?? 0,
    oy = opts.y ?? 0;
  const bg0 = opts.bg ?? 30;
  const bg1 = bg0 + 10;
  const bg2 = bg0 + 5;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = bg0;
    data[i + 1] = bg1;
    data[i + 2] = bg2;
    data[i + 3] = 255;
  }
  const g = opts.gamma ?? 1;
  const noise = opts.noise ?? 0;
  const rand = opts.rand ?? Math.random;
  const L = opts.levels;
  const cellR = new Uint8Array(cols * rows);
  const cellG = new Uint8Array(cols * rows);
  const cellB = new Uint8Array(cols * rows);
  for (let ci = 0; ci < cols * rows; ci++) {
    const v = cells[ci];
    if (v < 0) {
      if (L && v <= -3 && v >= -6) {
        const lv = L[-v - 3];
        cellR[ci] = lv;
        cellG[ci] = lv;
        cellB[ci] = lv;
      } else {
        const rgb = finderRgb(-v - 1);
        cellR[ci] = rgb[0];
        cellG[ci] = rgb[1];
        cellB[ci] = rgb[2];
      }
    } else {
      const rgb = symbolToRgb(v);
      if (L) {
        cellR[ci] = L[LEVELS.indexOf(rgb[0] as 0)];
        cellG[ci] = L[LEVELS.indexOf(rgb[1] as 0)];
        cellB[ci] = L[LEVELS.indexOf(rgb[2] as 0)];
      } else {
        cellR[ci] = rgb[0];
        cellG[ci] = rgb[1];
        cellB[ci] = rgb[2];
      }
    }
  }
  const S = 3;
  const invS = 1 / S;
  const invSPitch = invS / pitch;
  const pyMin = Math.max(0, Math.floor(oy) - 1);
  const pyMax = Math.min(h - 1, Math.ceil(oy + rows * pitch) + 1);
  const pxMin = Math.max(0, Math.floor(ox) - 1);
  const pxMax = Math.min(w - 1, Math.ceil(ox + cols * pitch) + 1);
  const tone = (v: number) => Math.round(255 * Math.pow(v / 255, g));
  for (let py = pyMin; py <= pyMax; py++) {
    const fy0 = (py + 0.5 * invS - oy) / pitch;
    const fy1 = fy0 + invSPitch;
    const fy2 = fy1 + invSPitch;
    const iy0 = fy0 >= 0 && fy0 < rows ? Math.floor(fy0) * cols : -1;
    const iy1 = fy1 >= 0 && fy1 < rows ? Math.floor(fy1) * cols : -1;
    const iy2 = fy2 >= 0 && fy2 < rows ? Math.floor(fy2) * cols : -1;
    if (iy0 < 0 && iy1 < 0 && iy2 < 0) continue;
    for (let pxx = pxMin; pxx <= pxMax; pxx++) {
      // Area-sample the pixel against the cell grid (simulates non-integer UI scale blending).
      const fx0 = (pxx + 0.5 * invS - ox) / pitch;
      const fx1 = fx0 + invSPitch;
      const fx2 = fx1 + invSPitch;
      const ix0 = fx0 >= 0 && fx0 < cols ? Math.floor(fx0) : -1;
      const ix1 = fx1 >= 0 && fx1 < cols ? Math.floor(fx1) : -1;
      const ix2 = fx2 >= 0 && fx2 < cols ? Math.floor(fx2) : -1;
      let a0 = 0, a1 = 0, a2 = 0, cover = 0;
      if (iy0 >= 0) {
        if (ix0 >= 0) { const ci = iy0 + ix0; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix1 >= 0) { const ci = iy0 + ix1; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix2 >= 0) { const ci = iy0 + ix2; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
      }
      if (iy1 >= 0) {
        if (ix0 >= 0) { const ci = iy1 + ix0; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix1 >= 0) { const ci = iy1 + ix1; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix2 >= 0) { const ci = iy1 + ix2; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
      }
      if (iy2 >= 0) {
        if (ix0 >= 0) { const ci = iy2 + ix0; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix1 >= 0) { const ci = iy2 + ix1; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
        if (ix2 >= 0) { const ci = iy2 + ix2; a0 += cellR[ci]; a1 += cellG[ci]; a2 += cellB[ci]; cover++; }
      }
      if (!cover) continue;
      const o = (py * w + pxx) * 4;
      const bgWeight = 9 - cover;
      data[o] = Math.max(0, Math.min(255, tone((a0 + bg0 * bgWeight) / 9) + (noise ? (rand() - 0.5) * 2 * noise : 0)));
      data[o + 1] = Math.max(0, Math.min(255, tone((a1 + bg1 * bgWeight) / 9) + (noise ? (rand() - 0.5) * 2 * noise : 0)));
      data[o + 2] = Math.max(0, Math.min(255, tone((a2 + bg2 * bgWeight) / 9) + (noise ? (rand() - 0.5) * 2 * noise : 0)));
    }
  }
  return { width: w, height: h, data };
}

/** Simulate Chromium's ARGB->I420 (BT.601 limited, 2x2 chroma) round trip. */
function i420(img: Rgba): Rgba {
  const { width: w, height: h, data } = img;
  const Y = new Float32Array(w * h), U = new Float32Array(w * h), V = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    Y[i] = 16 + 0.257 * r + 0.504 * g + 0.098 * b;
    U[i] = 128 - 0.148 * r - 0.291 * g + 0.439 * b;
    V[i] = 128 + 0.439 * r - 0.368 * g - 0.071 * b;
  }
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const by = y & ~1;
    const by1 = Math.min(h - 1, by + 1);
    const row0 = by * w, row1 = by1 * w, yOff = y * w;
    for (let x = 0; x < w; x++) {
      const bx = x & ~1;
      const bx1 = Math.min(w - 1, bx + 1);
      const j00 = row0 + bx, j10 = row0 + bx1, j01 = row1 + bx, j11 = row1 + bx1;
      const u = U[j00] / 4 + U[j10] / 4 + U[j01] / 4 + U[j11] / 4;
      const v = V[j00] / 4 + V[j10] / 4 + V[j01] / 4 + V[j11] / 4;
      const yy = Math.round(Y[yOff + x]), uu = Math.round(u), vv = Math.round(v);
      const c = yy - 16, dd = uu - 128, e = vv - 128;
      const o = (yOff + x) * 4;
      out[o] = 1.164 * c + 1.596 * e;
      out[o + 1] = 1.164 * c - 0.392 * dd - 0.813 * e;
      out[o + 2] = 1.164 * c + 2.017 * dd;
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

const frame = (payload: string, extra: Partial<Frame> = {}): Frame => ({
  cols: 64,
  rows: 4,
  seq: 1234,
  flags: 0,
  msgId: 4321,
  chunkIdx: 0,
  chunkCount: 1,
  payload: enc.encode(payload),
  ...extra,
});

describe("codec", () => {
  it("crc16 matches CCITT-FALSE check value", () => {
    expect(crc16(enc.encode("123456789"))).toBe(0x29b1);
  });

  it("decodes a clean render", () => {
    const f = frame('{"t":"prompt","text":"hello familiar"}');
    const img = render(encodeFrameCells(f), 64, 4);
    const lock = findStrip(img)!;
    expect(lock).toBeTruthy();
    const r = acquire(img, lock);
    expect(r.ok).toBe(true);
    if (r.ok) expect(dec.decode(r.frame.payload)).toBe('{"t":"prompt","text":"hello familiar"}');
  });

  it("survives fractional pitch, offset, gamma and noise (deterministic full header+payload parity)", () => {
    const text = "x".repeat(payloadCapacity(64, 4));
    const f = frame(text);
    const want = encodeFrameBytes(f);
    const cells = encodeFrameCells(f);
    const geoms = [
      [3.6, 1.0, 17.3, 5.5],
      [4.4, 0.7, 2.2, 0.0],
      [5.0, 1.6, 100, 30],
      [3.2, 1.25, 0.5, 0.5],
    ];
    // Deterministic seeds including historical CRC-collision counterexamples 7, 164, 170, 1557.
    for (const seed of [1, 7, 42, 164, 170, 1557]) {
      const rand = rng(seed);
      for (const [pitch, gamma, x, y] of geoms) {
        const img = render(cells, 64, 4, { pitch, gamma, x, y, noise: 6, rand, w: 420 });
        const dec2 = new StripDecoder(0);
        const r = dec2.decode(img);
        expect(r.ok, `seed=${seed} pitch=${pitch} gamma=${gamma} reason=${!r.ok && r.reason}`).toBe(true);
        if (r.ok) expect(encodeFrameBytes(r.frame), `seed=${seed} pitch=${pitch}`).toEqual(want);
      }
    }
  });

  it("survives I420 chroma subsampling (live capture path) at odd and fractional offsets", () => {
    const text = "y".repeat(payloadCapacity(64, 4));
    const f = frame(text);
    const want = encodeFrameBytes(f);
    for (const [x, y, pitch] of [
      [1, 38, 4],
      [0.6, 37, 3.99],
      [3, 5, 4],
      [2.5, 11.5, 5],
    ]) {
      const img = i420(render(encodeFrameCells(f), 64, 4, { pitch, x, y, w: 420, h: 80 }));
      const r = new StripDecoder(0).decode(img);
      expect(r.ok, `x=${x} y=${y} pitch=${pitch} ${!r.ok && r.reason}`).toBe(true);
      if (r.ok) expect(encodeFrameBytes(r.frame)).toEqual(want);
    }
  });

  it("decodes under gamma, noise and I420 (deterministic full byte parity)", () => {
    const text = "z".repeat(payloadCapacity(64, 4));
    const f = frame(text);
    const want = encodeFrameBytes(f);
    const rand = rng(99);
    for (const [gamma, x, y] of [
      [1.0, 1, 38],
      [1.25, 0, 0],
      [0.8, 3, 7],
    ]) {
      const img = i420(render(encodeFrameCells(f), 64, 4, { pitch: 4, gamma, x, y, noise: 2, rand, w: 420, h: 80 }));
      const r = new StripDecoder(0).decode(img);
      expect(r.ok, `gamma=${gamma} ${!r.ok && r.reason}`).toBe(true);
      if (r.ok) expect(encodeFrameBytes(r.frame)).toEqual(want);
    }
  });

  it("retains corroborating lock across idle->full (seed 4689) and drifted full->full (seed 8697) transitions", () => {
    const cap = payloadCapacity(64, 4);
    const full = frame("x".repeat(cap), { seq: 1234, msgId: 4321 });
    const fullBytes = encodeFrameBytes(full);
    const idle = frame("", { cols: 32, rows: 1, seq: 100, flags: FLAG_IDLE, msgId: 0, chunkIdx: 0, chunkCount: 1 });
    const idleBytes = encodeFrameBytes(idle);

    // Idle (32x1) -> full (64x4) with seed 4689 fractional noise
    {
      const rand = rng(4689);
      const d = new StripDecoder(0);
      const r1 = d.decode(render(encodeFrameCells(idle), 32, 1, { pitch: 4.4, gamma: 0.7, x: 2.2, y: 0.0, noise: 6, rand, w: 420 }), 0);
      expect(r1.ok).toBe(true);
      if (r1.ok) expect(encodeFrameBytes(r1.frame)).toEqual(idleBytes);
      const r2 = d.decode(render(encodeFrameCells(full), 64, 4, { pitch: 4.4, gamma: 0.7, x: 2.2, y: 0.0, noise: 6, rand, w: 420 }), 100);
      expect(r2.ok, !r2.ok ? r2.reason : "").toBe(true);
      if (r2.ok) expect(encodeFrameBytes(r2.frame)).toEqual(fullBytes);
    }

    // Full -> drifted full with seed 8697 fractional noise
    {
      const rand = rng(8697);
      const prev = frame("a".repeat(cap), { seq: 1233, msgId: 4320 });
      const d = new StripDecoder(0);
      const r1 = d.decode(render(encodeFrameCells(prev), 64, 4, { pitch: 4.35, gamma: 0.7, x: 2.0, y: 0.0, noise: 6, rand, w: 420 }), 0);
      expect(r1.ok).toBe(true);
      const r2 = d.decode(render(encodeFrameCells(full), 64, 4, { pitch: 4.4, gamma: 0.7, x: 2.2, y: 0.0, noise: 6, rand, w: 420 }), 100);
      expect(r2.ok, !r2.ok ? r2.reason : "").toBe(true);
      if (r2.ok) expect(encodeFrameBytes(r2.frame)).toEqual(fullBytes);
    }
  });

  it("accepts genuine short/partial/empty/idle/repeat frames and isolated padding noise, while rejecting invalid padding and chunk metadata", () => {
    const cases: Frame[] = [
      frame("a".repeat(86), { seq: 1 }),
      frame("partial final chunk", { seq: 2, chunkIdx: 2, chunkCount: 3 }),
      frame("", { seq: 3 }),
      frame("", { cols: 32, rows: 1, seq: 4, flags: FLAG_IDLE, msgId: 0 }),
      frame("repeat payload", { seq: 5, flags: FLAG_REPEAT }),
    ];
    for (const f of cases) {
      const img = render(encodeFrameCells(f), f.cols, f.rows, { pitch: 4, x: 2, y: 2, w: 420, h: 40 });
      const r = new StripDecoder(0).decode(img);
      expect(r.ok, `seq=${f.seq} ${!r.ok ? r.reason : ""}`).toBe(true);
      if (r.ok) expect(encodeFrameBytes(r.frame)).toEqual(encodeFrameBytes(f));
    }

    // Genuine 86-byte frame with isolated noise in unused padding (<50% nonzero) still decodes.
    const short86 = frame("q".repeat(86), { seq: 10 });
    const cellsNoisyPad = encodeFrameCells(short86);
    for (let i = 200; i < 215; i++) cellsNoisyPad[i] = 17; // 15 of ~113 unused cells nonzero
    const rPadOk = new StripDecoder(0).decode(render(cellsNoisyPad, 64, 4, { pitch: 4, x: 2, y: 2, w: 420, h: 40 }));
    expect(rPadOk.ok).toBe(true);
    if (rPadOk.ok) expect(encodeFrameBytes(rPadOk.frame)).toEqual(encodeFrameBytes(short86));

    // Heavily nonzero unused padding (>50% nonzero with >=8 unused symbols) is rejected.
    const cellsBadPad = encodeFrameCells(short86);
    for (let i = 150; i < cellsBadPad.length; i++) cellsBadPad[i] = 42;
    const rPadBad = new StripDecoder(0).decode(render(cellsBadPad, 64, 4, { pitch: 4, x: 2, y: 2, w: 420, h: 40 }));
    expect(rPadBad.ok).toBe(false);

    // Malformed chunk metadata rejected by both decoder and Reassembler.push().
    for (const badMeta of [{ chunkCount: 0, chunkIdx: 0 }, { chunkCount: 2, chunkIdx: 2 }, { chunkCount: 1, chunkIdx: 5 }]) {
      const badF = frame("bad chunk", badMeta);
      const rBad = new StripDecoder(0).decode(render(encodeFrameCells(badF), 64, 4, { pitch: 4, x: 2, y: 2, w: 420, h: 40 }));
      expect(rBad.ok).toBe(false);
    }
    const got: string[] = [];
    const ra = new Reassembler((_, p) => got.push(dec.decode(p)));
    ra.push(frame("zero count", { chunkCount: 0, chunkIdx: 0 }));
    ra.push(frame("oob idx", { chunkCount: 2, chunkIdx: 2 }));
    ra.push(frame("neg idx", { chunkCount: 2, chunkIdx: -1 }));
    expect(got).toEqual([]);
  });

  it("reassembles chunked messages and drops repeats", () => {
    const got: string[] = [];
    const ra = new Reassembler((_, p) => got.push(dec.decode(p)));
    const msg = "The quick brown fox ".repeat(40);
    const chunks = chunkMessage(enc.encode(msg), 7, 64, 4);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) ra.push({ ...c, seq: 0, flags: 0 });
    for (const c of chunks) ra.push({ ...c, seq: 0, flags: FLAG_REPEAT });
    expect(got).toEqual([msg]);
    // same msgId, different content (msgId reuse after /reload) still delivers
    for (const c of chunkMessage(enc.encode("different"), 7, 64, 4)) ra.push({ ...c, seq: 0, flags: 0 });
    expect(got).toEqual([msg, "different"]);
  });
});

/** Deterministic pseudo-random numbers in [0, 1). */
const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const clamp255 = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
/** Apply a colour transform to every pixel (what the client, the driver or HDR does to the strip). */
function tone(img: Rgba, f: (r: number, g: number, b: number) => number[]): Rgba {
  const d = new Uint8ClampedArray(img.data.length);
  for (let i = 0; i < d.length; i += 4) {
    const [r, g, b] = f(img.data[i], img.data[i + 1], img.data[i + 2]);
    d[i] = clamp255(r);
    d[i + 1] = clamp255(g);
    d[i + 2] = clamp255(b);
    d[i + 3] = 255;
  }
  return { width: img.width, height: img.height, data: d };
}
const each = (f: (v: number) => number) => (r: number, g: number, b: number) => [f(r), f(g), f(b)];
const steps = (a: number, b: number, s: number) => Array.from({ length: Math.round((b - a) / s) + 1 }, (_, i) => Math.round((a + i * s) * 1000) / 1000);
/** A full frame whose bytes put every level on every channel. */
const varied = (() => {
  const p = new Uint8Array(payloadCapacity(64, 4));
  for (let i = 0; i < p.length; i++) p[i] = (i * 37 + 11) & 255;
  return encodeFrameCells({ cols: 64, rows: 4, seq: 7, flags: 0, msgId: 9, chunkIdx: 0, chunkCount: 1, payload: p });
})();
/** Paste `src` into `dst` at (x, y). */
function paste(dst: Rgba, src: Rgba, x: number, y: number) {
  for (let r = 0; r < src.height; r++) dst.data.set(src.data.subarray(r * src.width * 4, (r + 1) * src.width * 4), ((y + r) * dst.width + x) * 4);
}
/** Cut a view (frame px offset kept) out of a frame, as the capture page reads one. */
function cut(img: Rgba, b: { x: number; y: number; w: number; h: number }): View {
  const x = Math.max(0, Math.floor(b.x)), y = Math.max(0, Math.floor(b.y));
  const w = Math.min(img.width, Math.ceil(b.x + b.w)) - x, h = Math.min(img.height, Math.ceil(b.y + b.h)) - y;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let r = 0; r < h; r++) data.set(img.data.subarray(((y + r) * img.width + x) * 4, ((y + r) * img.width + x + w) * 4), r * w * 4);
  return { width: w, height: h, data, ox: x, oy: y };
}
/** A game-like frame: muted noisy scenery. */
function scenery(w: number, h: number, seed = 1): Rgba {
  let s = seed;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = 70 + (s / 4294967296) * 60;
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i + 1] = 55 + (s / 4294967296) * 50;
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i + 2] = 40 + (s / 4294967296) * 40;
    data[i + 3] = 255;
  }
  return { width: w, height: h, data };
}

// The passing envelope of the shipped levels (0/28/56/84) through a live-like path: the client or
// HDR bends the colours, then the capture's I420 conversion. Pinned so a regression shows; widen
// the pins when the decoder improves. Outside the envelope a clipped or crushed ramp must say
// "ramp" (Link Doctor: HDR or a colour filter), never just "not found".
describe("decoder envelope", () => {
  const base = render(varied, 64, 4, { pitch: 4, x: 3, y: 5, w: 420, h: 80 });
  const read = (img: Rgba) => {
    const r = new StripDecoder(0).decode(i420(img));
    return r.ok ? "ok" : r.reason;
  };
  const reads: [string, number[], (v: number) => (r: number, g: number, b: number) => number[]][] = [
    ["gain, clipping at 255", steps(0.3, 4.5, 0.1), (v) => each((x) => x * v)],
    ["lift", steps(0, 150, 10), (v) => each((x) => x + v)],
    ["washed out (HDR to SDR)", steps(0, 150, 10), (v) => each((x) => v + x * (1 - v / 255))],
    ["gamma", steps(0.3, 2, 0.1), (v) => each((x) => 255 * Math.pow(x / 255, v))],
    ["dimming", steps(0.25, 1, 0.05), (v) => each((x) => x * v)],
    ["night light (blue and some green cut)", steps(0.25, 1, 0.05), (v) => (r, g, b) => [r, g * (0.5 + v / 2), b * v]],
    ["contrast", steps(0.4, 1.2, 0.1), (v) => each((x) => 128 + (x - 128) * v)],
  ];
  for (const [name, values, f] of reads)
    it(`reads under ${name} from ${values[0]} to ${values[values.length - 1]}`, () => {
      for (const v of values) expect(read(tone(base, f(v))), `${name} ${v}`).toBe("ok");
    });

  it("says ramp when the grey steps clip or crush together", () => {
    for (const [name, f] of [
      ["gain 6", each((x) => x * 6)],
      ["gain 10", each((x) => x * 10)],
      ["gamma 2.4", each((x) => 255 * Math.pow(x / 255, 2.4))],
      ["contrast 1.6", each((x) => 128 + (x - 128) * 1.6)],
    ] as const)
      expect(read(tone(base, f)), name).toBe("ramp");
  });

  it("the owner's client: the old full-range ramp clips, the shipped levels read", () => {
    // This client drew 0/85/170/255 as 0/157/255/255.
    const brighter = each((x) => x * 1.85);
    const vivid = render(varied, 64, 4, { pitch: 4, x: 3, y: 5, w: 420, h: 80, levels: [0, 85, 170, 255] });
    const r = new StripDecoder(0).decode(i420(tone(vivid, brighter)));
    expect(r.ok ? "ok" : r.reason).toBe("ramp");
    if (!r.ok) expect(r.levels!.map((l) => l[3] - l[2]).every((d) => d < 3)).toBe(true);
    expect(read(tone(base, brighter))).toBe("ok");
  });
});

describe("decoder search", () => {
  it("never locks on scenery, colour bars or finder look-alikes", () => {
    const W = 320, H = 180;
    const fill = (f: (x: number, y: number) => number[]): Rgba => {
      const data = new Uint8ClampedArray(W * H * 4);
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const [r, g, b] = f(x, y);
          data.set([r, g, b, 255], (y * W + x) * 4);
        }
      return { width: W, height: H, data };
    };
    const rand = rng(7);
    const M = [255, 0, 255], G = [0, 255, 0], C = [0, 255, 255], Y = [255, 255, 0], K = [0, 0, 0];
    const palette = [M, G, C, Y, K, [28, 28, 28], [56, 56, 56], [84, 84, 84]];
    const cells = Array.from({ length: (W / 4) * (H / 4) }, () => palette[Math.floor(rand() * palette.length)]);
    const hue = (x: number) => {
      const h = (x / W) * 6, k = (n: number) => 255 * Math.max(0, Math.min(1, Math.abs(((h + n) % 6) - 3) - 1));
      return [k(0), k(4), k(2)];
    };
    const images: [string, Rgba][] = [
      ["random noise", fill(() => [rand() * 256, rand() * 256, rand() * 256])],
      ["game-like scenery", scenery(W, H)],
      ["hue sweep", fill((x, y) => hue(x).map((c) => c * (1 - y / H)))],
      ["colour bars", fill((x) => [[255, 255, 255], Y, C, G, M, [255, 0, 0], [0, 0, 255], K][Math.floor(x / 40)])],
      ["magenta and green checkerboard", fill((x, y) => ((x >> 2) + (y >> 2)) % 2 ? M : G)],
      ["random cells of the strip's own colours", fill((x, y) => cells[(y >> 2) * (W / 4) + (x >> 2)])],
      ["finder colours with a coloured ramp", fill((x, y) => (y >> 2) % 3 ? [40, 40, 40] : [M, G, [255, 0, 0], [0, 0, 255], [255, 128, 0], [128, 0, 255], C, Y][(x >> 2) % 8])],
    ];
    for (const [name, img] of images) {
      const d = new StripDecoder(0);
      for (const view of [img, i420(img)]) {
        const r = d.decode(view);
        expect(r.ok, name).toBe(false);
        expect(d.lock, name).toBeNull();
      }
      // Cells of the strip's own colours can line up as a finder (at some pitch); only the CRC
      // then keeps them from locking. Everything else is rejected before that.
      if (!name.startsWith("random cells")) expect(findStrip(img), name).toBeNull();
    }
    // A real finder over cells that are not a frame: seen, never locked.
    const fake = render(Int16Array.from({ length: 256 }, (_, i) => (i < 8 ? -1 - i : Math.floor(rand() * 64))), 64, 4, { pitch: 4, x: 3, y: 5, w: 420, h: 80 });
    const d = new StripDecoder(0);
    expect(findStrip(fake)).not.toBeNull();
    expect(d.decode(fake).ok).toBe(false);
    expect(d.lock).toBeNull();
  });

  it("a locked strip whose ramp collapses keeps its lock and says ramp, then reads again", () => {
    const base = render(varied, 64, 4, { pitch: 4, x: 3, y: 5, w: 420, h: 80 });
    const d = new StripDecoder(0);
    expect(d.decode(base, 0).ok).toBe(true);
    const r = d.decode(tone(base, each((x) => x * 10)), 100);
    expect(r.ok ? "ok" : r.reason).toBe("ramp");
    expect(d.lock).not.toBeNull();
    expect(d.decode(base, 200).ok).toBe(true);
  });

  it("finds a bottom-left strip in the owner's maximized 150% window through the corner regions", () => {
    // 5120x2088 frame (extended frame bounds), client 5120x2054 at 0,34; strip anchored BOTTOMLEFT.
    const frame = { width: 5120, height: 2088 }, client = { x: 0, y: 34, width: 5120, height: 2054 };
    const img = scenery(frame.width, frame.height, 3);
    paste(img, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), 0, client.y + client.height - 16);
    // Stray pink in the scenery above it, some of it followed by green: the old 400-candidate cap gave up.
    const rand = rng(11);
    for (let k = 0; k < 3000; k++) {
      const x = Math.floor(rand() * 5000), y = 40 + Math.floor(rand() * 1800);
      for (let dy = 0; dy < 4; dy++)
        for (let dx = 0; dx < 8; dx++) img.data.set(dx < 4 ? [235, 40, 225] : k % 2 ? [20, 230, 30] : [90, 80, 70], ((y + dy) * frame.width + x + dx) * 4);
    }
    const hints = clientCorners(frame, client);
    // Between whole-frame searches only the four corners are read, and they are enough.
    const quick = new StripDecoder({ hints, budgetMs: 1000 });
    quick.plan(0, frame.width, frame.height); // (the whole-frame turn, not taken here)
    const corners = quick.plan(300, frame.width, frame.height);
    expect(corners).toEqual(hints);
    expect(quick.decode(corners.map((b) => cut(img, b)), 300).ok).toBe(true);
    // The first search reads the whole frame but tries the corners first.
    const d = new StripDecoder({ hints, budgetMs: 1000 });
    const boxes = d.plan(0, frame.width, frame.height);
    expect(boxes).toEqual([{ x: 0, y: 0, w: frame.width, h: frame.height }]);
    const r = d.decode(boxes.map((b) => cut(img, b)), 0);
    expect(r.ok, !r.ok ? r.reason : "").toBe(true);
    expect(d.lock!.x).toBeCloseTo(0, 0);
    expect(d.lock!.y).toBeCloseTo(client.y + client.height - 16, 0);
    // Locked: only the strip's box is read from the next frame, and it decodes from that box alone.
    const [box] = d.plan(100, frame.width, frame.height);
    const want = lockBox(d.lock!); // clipped to the frame
    expect(box).toEqual({ x: Math.max(0, want.x), y: want.y, w: want.w + Math.min(0, want.x), h: frame.height - want.y });
    expect(d.decode([cut(img, box)], 100).ok).toBe(true);
  });

  it("plans corner searches often and whole-frame searches now and then", () => {
    const frame = { width: 1920, height: 1080 };
    const d = new StripDecoder({ hints: clientCorners(frame, { x: 0, y: 0, ...frame }) });
    const empty = scenery(frame.width, frame.height);
    const whole = [{ x: 0, y: 0, w: frame.width, h: frame.height }];
    const step = (now: number) => {
      const boxes = d.plan(now, frame.width, frame.height);
      if (boxes.length) expect(d.decode(boxes.map((b) => cut(empty, b)), now).ok).toBe(false);
      return boxes;
    };
    expect(step(0)).toEqual(whole);
    expect(step(100)).toEqual([]);
    expect(step(300)).toHaveLength(4);
    expect(step(400)).toEqual([]);
    expect(step(600)).toHaveLength(4);
    expect(step(2100)).toEqual(whole);
  });

  it("a search out of time resumes where it stopped, so the whole frame is covered", () => {
    // No corner hints and a frame full of finder-like candidates: each search gets 2 ms.
    const W = 1600, H = 1200;
    const img = scenery(W, H, 5);
    for (let y = 0; y < H - 40; y += 6)
      for (let x = 0; x < W - 8; x += 10)
        for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 8; dx++) img.data.set(dx < 4 ? [235, 40, 225] : [20, 230, 30], ((y + dy) * W + x + dx) * 4);
    paste(img, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), 700, H - 20);
    const d = new StripDecoder({ searchEveryMs: 0, budgetMs: 2 });
    let searches = 0;
    while (!d.decode(img, searches).ok && searches < 2000) searches++;
    expect(searches).toBeGreaterThan(0); // one search could not cover it...
    expect(searches).toBeLessThan(2000); // ...but the searches together did
    expect(d.lock!.y).toBeCloseTo(H - 20, 0);
  });

  it("keeps its lock in frame coordinates across views cut at different offsets", () => {
    const img = scenery(1400, 700, 9);
    paste(img, render(varied, 64, 4, { pitch: 5, w: 320, h: 20 }), 1003, 505);
    const d = new StripDecoder(0);
    expect(d.decode([cut(img, { x: 900, y: 400, w: 500, h: 300 })]).ok).toBe(true);
    expect(d.lock).toMatchObject({ x: 1003, y: 505, pitch: 5 });
    expect(d.decode([cut(img, d.plan(0, img.width, img.height)[0])]).ok).toBe(true);
    expect(d.lock).toMatchObject({ x: 1003, y: 505, pitch: 5 });
  });
});

describe("lua parity", () => {
  const vm = new LuaVM();
  vm.loadAddon("Json.lua", "Link.lua");

  it("lua crc16 matches", () => {
    const out = vm.run(`
      local s = "123456789"; local b = {}
      for i = 1, #s do b[i] = s:byte(i) end
      return tostring(NS.Link.crc16(b, #b))`);
    expect(Number(out)).toBe(0x29b1);
  });

  it("lua frame cells equal TS frame cells", () => {
    const payload = 'héllo "familiar" \n' + "z".repeat(90);
    const luaCells = vm
      .run(`return table.concat(NS.Link.encodeFrame(64, 4, 1234, 0, 4321, 0, 1, ${luaStr(payload)}), ",")`)
      .split(",")
      .map(Number);
    const tsCells = Array.from(encodeFrameCells(frame(payload)));
    expect(luaCells).toEqual(tsCells);
  });

  it("lua scheduler output decodes end-to-end", () => {
    const got: string[] = [];
    const ra = new Reassembler((_, p) => got.push(dec.decode(p)));
    const msg = JSON.stringify({ t: "prompt", text: "Refactor the ingest loop ".repeat(20) });
    vm.run(`NS.Link.Enqueue(${luaStr(msg)}, { reliable = true })`);
    const decoder = new StripDecoder(0);
    for (let t = 0; t < 80; t++) {
      const out = vm.run(`
        local cells, cols, rows = NS.Link.Step(${(t * 0.02 + 10).toFixed(2)})
        if not cells then return "" end
        return cols .. ";" .. rows .. ";" .. table.concat(cells, ",")`);
      if (!out) continue;
      const [cols, rows, list] = out.split(";");
      const img = render(list.split(",").map(Number), Number(cols), Number(rows), { pitch: 4, w: 300, h: 24 });
      const r = decoder.decode(img);
      if (r.ok) ra.push(r.frame);
    }
    expect(got).toEqual([msg]);
  });

  it("lua levels and finder cells match TS", () => {
    const out = vm.run(`local r,g,b = NS.Link.symbolColor(0x39) local F = math.floor local t = { F(r*255+0.5), F(g*255+0.5), F(b*255+0.5) } for i = 1, 8 do local fr, fg, fb = NS.Link.FinderColor(i) t[#t+1] = F(fr*255+0.5) t[#t+1] = F(fg*255+0.5) t[#t+1] = F(fb*255+0.5) end return table.concat(t, ",")`);
    const n = out.split(",").map(Number);
    expect(n.slice(0, 3)).toEqual(symbolToRgb(0x39));
    for (let i = 0; i < 8; i++) expect(n.slice(3 + i * 3, 6 + i * 3), `finder ${i}`).toEqual([...finderRgb(i)]);
  });

  it("lua json encodes like JSON.stringify for simple tables", () => {
    const out = vm.run(`return NS.Json.encode({ t = "new", agent = "codex", n = 3, f = 0.25, ok = true, list = {1, 2, "a"}, s = "q\\"\\n\\t" })`);
    expect(JSON.parse(out)).toEqual({ t: "new", agent: "codex", n: 3, f: 0.25, ok: true, list: [1, 2, "a"], s: 'q"\n\t' });
  });
});

function luaStr(s: string): string {
  // Lua long-bracket string that is safe for any content without ]==]
  const bytes = Buffer.from(s, "utf8");
  return '"' + Array.from(bytes, (b) => "\\" + b.toString().padStart(3, "0")).join("") + '"';
}

describe("decoder sweep prefilter invariants", () => {
  it("decodes strips embedded in dense magenta/green clutter at fractional pitches and tight boundary offsets", () => {
    const w = 960, h = 400;
    const bg = scenery(w, h, 42);
    for (let y = 10; y < 350; y += 20) {
      for (let x = 20; x < 900; x += 60) {
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const om = ((y + dy) * w + x + dx) * 4;
            bg.data[om] = 240; bg.data[om + 1] = 0; bg.data[om + 2] = 240;
            const og = ((y + dy) * w + x + 4 + dx) * 4;
            bg.data[og] = 0; bg.data[og + 1] = 240; bg.data[og + 2] = 0;
          }
        }
      }
    }
    const text = "prefilter boundary parity check";
    for (const [pitch, ox, oy, sub] of [[3.25, 100.75, 180.25, false], [3.99, 210.6, 220.4, true], [4.125, 310.2, 260.8, true], [5.5, 420.9, 310.9, true]] as const) {
      const copy: Rgba = { width: w, height: h, data: new Uint8ClampedArray(bg.data) };
      const raw = render(encodeFrameCells(frame(text)), 64, 4, { pitch, x: 2 + (ox % 1), y: 2 + (oy % 1), w: 400, h: 40 });
      const strip = sub ? i420(raw) : raw;
      paste(copy, strip, Math.floor(ox), Math.floor(oy));
      const d = new StripDecoder({ searchEveryMs: 0, budgetMs: 500 });
      const res = d.decode(copy);
      expect(res.ok, `pitch=${pitch} reason=${!res.ok && res.reason}`).toBe(true);
      if (res.ok) expect(dec.decode(res.frame.payload)).toBe(text);
    }
  });

  it("does not collide crop-local candidate coordinates across distinct corner views (F4)", () => {
    // 5120x2088 frame, client 5120x2054 at 0,34; 4 equal-sized corner crops.
    const frameBox = { width: 5120, height: 2088 };
    const client = { x: 0, y: 34, width: 5120, height: 2054 };
    const hints = clientCorners(frameBox, client);
    const img = scenery(frameBox.width, frameBox.height, 13);
    // Real strip in bottom-left corner crop at crop-local (x=0, y=cropH - 16).
    const bl = hints[2];
    const stripLocalX = 0;
    const stripLocalY = bl.h - 16;
    paste(img, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), bl.x + stripLocalX, bl.y + stripLocalY);
    // Stray magenta pixel in top-left corner crop at the EXACT SAME crop-local (x, y).
    const tl = hints[0];
    const o = ((tl.y + stripLocalY) * frameBox.width + (tl.x + stripLocalX)) * 4;
    img.data[o] = 255;
    img.data[o + 1] = 0;
    img.data[o + 2] = 255;

    const d = new StripDecoder({ hints, preferHintsFirst: true, budgetMs: 1000 });
    const planned = d.plan(0, frameBox.width, frameBox.height);
    expect(planned).toEqual(hints);
    const r = d.decode(planned.map((b) => cut(img, b)), 0);
    expect(r.ok, !r.ok ? r.reason : "").toBe(true);
    expect(d.lock!.x).toBeCloseTo(bl.x + stripLocalX, 0);
    expect(d.lock!.y).toBeCloseTo(bl.y + stripLocalY, 0);
  });

  it("plans corner-first in production mode, updates lastFull only on actual full fallback, and recovers non-corner strips on the same frame (F4)", () => {
    const frameBox = { width: 1920, height: 1080 };
    const hints = clientCorners(frameBox, { x: 0, y: 0, ...frameBox });
    const whole = { x: 0, y: 0, w: frameBox.width, h: frameBox.height };
    const empty = scenery(frameBox.width, frameBox.height, 21);

    const d = new StripDecoder({ hints, preferHintsFirst: true, budgetMs: 500 });
    // First search plans corners (never whole frame up front).
    const b0 = d.plan(0, frameBox.width, frameBox.height);
    expect(b0).toEqual(hints);
    expect(d.decode(b0.map((b) => cut(empty, b)), 0).ok).toBe(false);
    expect(d.canFallbackFull(0)).toBe(true);
    expect(d.stats.searches).toBe(1);
    // Run same-frame full fallback on empty image -> updates lastFull to 0 without incrementing searches.
    expect(d.decodeFullFallback(cut(empty, whole), 0).ok).toBe(false);
    expect(d.canFallbackFull(0)).toBe(false);
    expect(d.stats.searches).toBe(1);
    // Next corner search at 300ms: full fallback NOT due yet (< 2000ms).
    const b1 = d.plan(300, frameBox.width, frameBox.height);
    expect(b1).toEqual(hints);
    expect(d.decode(b1.map((b) => cut(empty, b)), 300).ok).toBe(false);
    expect(d.canFallbackFull(300)).toBe(false);
    // At 2100ms, place strip in the middle of the frame (outside all 4 corners).
    const mid = scenery(frameBox.width, frameBox.height, 22);
    paste(mid, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), 800, 500);
    const b2 = d.plan(2100, frameBox.width, frameBox.height);
    expect(b2).toEqual(hints);
    expect(d.decode(b2.map((b) => cut(mid, b)), 2100).ok).toBe(false);
    expect(d.canFallbackFull(2100)).toBe(true);
    const r = d.decodeFullFallback(cut(mid, whole), 2100);
    expect(r.ok, !r.ok ? r.reason : "").toBe(true);
    expect(d.lock!.x).toBeCloseTo(800, 0);
    expect(d.lock!.y).toBeCloseTo(500, 0);
    expect(d.stats.searches).toBe(3);

    // If a corner search succeeds before any full fallback, lastFull stays -Infinity so a later miss
    // after lock loss is immediately eligible for full fallback.
    const inCorner = scenery(frameBox.width, frameBox.height, 23);
    paste(inCorner, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), 4, 4);
    const d2 = new StripDecoder({ hints, preferHintsFirst: true, budgetMs: 500 });
    expect(d2.decode(d2.plan(0, frameBox.width, frameBox.height).map((b) => cut(inCorner, b)), 0).ok).toBe(true);
    // Lose lock on empty frame at 100ms, then search at 400ms -> full fallback must be due immediately.
    expect(d2.decode([cut(empty, d2.plan(100, frameBox.width, frameBox.height)[0])], 100).ok).toBe(false);
    expect(d2.lock).toBeNull();
    const bLoss = d2.plan(400, frameBox.width, frameBox.height);
    expect(bLoss).toEqual(hints);
    expect(d2.decode(bLoss.map((b) => cut(empty, b)), 400).ok).toBe(false);
    expect(d2.canFallbackFull(400)).toBe(true);
  });

  it("rejects clipped strips straddling a corner crop boundary and recovers them via full fallback (F4)", () => {
    const frameBox = { width: 1920, height: 1080 };
    const hints = clientCorners(frameBox, { x: 0, y: 0, ...frameBox });
    const whole = { x: 0, y: 0, w: frameBox.width, h: frameBox.height };
    const img = scenery(frameBox.width, frameBox.height, 31);
    // Place finder inside top-left corner crop (width ~732) near right edge so body is clipped by crop.
    const tl = hints[0];
    const clippedX = tl.w - 80; // finder fits inside tl, but 64*4=256px strip extends well past tl.w
    paste(img, render(varied, 64, 4, { pitch: 4, w: 256, h: 16 }), clippedX, 10);

    const d = new StripDecoder({ hints, preferHintsFirst: true, budgetMs: 500 });
    const corners = d.plan(0, frameBox.width, frameBox.height);
    const rCorner = d.decode(corners.map((b) => cut(img, b)), 0);
    expect(rCorner.ok).toBe(false);
    expect(d.lock).toBeNull();
    expect(d.canFallbackFull(0)).toBe(true);
    const rFull = d.decodeFullFallback(cut(img, whole), 0);
    expect(rFull.ok, !rFull.ok ? rFull.reason : "").toBe(true);
    expect(d.lock!.x).toBeCloseTo(clippedX, 0);
    expect(d.lock!.y).toBeCloseTo(10, 0);
  });
});
