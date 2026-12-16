// Separation between structural control-panel `status` snapshots and high-frequency volatile
// capture/link diagnostic counters (`metrics` channel), so 1-4 Hz counter updates never re-serialize
// or re-send 200 KB pending approval payloads over IPC.

export interface VolatileMetrics {
  capture: {
    fps: number;
    frameW: number;
    frameH: number;
    decoded: number;
    crc: number;
    missed: number;
    msgs: number;
    lock: { x: number; y: number; pitch: number } | null;
  };
  lastMsgAgo: number | null;
}

function finiteNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Allowlisted volatile diagnostic metrics only — never copies raw capture IPC objects or
 * structural fields (`error`, `mode`, `linked`, `doctor`, `requests`). */
export function extractVolatileMetrics(src: { capture?: any; lastMsgAgo?: number | null }): VolatileMetrics {
  const c = src.capture && typeof src.capture === "object" ? src.capture : {};
  const lock =
    c.lock &&
    typeof c.lock === "object" &&
    typeof c.lock.x === "number" &&
    typeof c.lock.y === "number" &&
    typeof c.lock.pitch === "number"
      ? { x: c.lock.x, y: c.lock.y, pitch: c.lock.pitch }
      : null;
  return {
    capture: {
      fps: finiteNum(c.fps),
      frameW: finiteNum(c.frameW),
      frameH: finiteNum(c.frameH),
      decoded: finiteNum(c.decoded),
      crc: finiteNum(c.crc),
      missed: finiteNum(c.missed),
      msgs: finiteNum(c.msgs),
      lock,
    },
    lastMsgAgo: typeof src.lastMsgAgo === "number" && Number.isFinite(src.lastMsgAgo) ? src.lastMsgAgo : null,
  };
}

/** Deterministic structural signature of a control-panel status snapshot, stripping ONLY the
 * volatile diagnostic metrics (`lastMsgAgo` and capture frame/counter fields) while keeping
 * `linked`, `capture.error`, `capture.mode`, `doctor`, `work`, `game`, `addon`, `layout`,
 * `overlay`, `backends`, `install`, `providers`, `projects`, `ui`, `quest`, `storage`, `update`,
 * and exact full `requests` (or a precomputed exact digest of `requests`). */
export function structuralStatusSignature(snap: Record<string, any>, requestsDigest?: string): string {
  const { lastMsgAgo: _ago, capture, requests, ...rest } = snap;
  return JSON.stringify({
    ...rest,
    capture: capture
      ? {
          error: typeof capture.error === "string" ? capture.error : "",
          mode: capture.mode,
        }
      : null,
    requests: requestsDigest ?? requests,
  });
}
