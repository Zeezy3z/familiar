// Glass: the transparent, click-through overlay that paints live content inside the addon's
// touch surfaces. Input arrives from the addon as region-relative clicks and wheel ticks, and is
// hit-tested here against what we drew.
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked } from "marked";
import type { DetailModel, EntryView, RenderModel, Row, TrackerLine } from "../hub/viewmodel";
import { threadState } from "./thread-state";
import { approvalPreview } from "./approval-preview";
import { ByteLruCache } from "./md-cache";
import { OpenFenceBuffer, StreamingMarkdownSplitter, type StreamingSplit } from "./stream-md";
import type { GlassBridge } from "../main/preload-overlay";
import { CUES, type Cue, DEFAULT_CUE_VOLUME, playCue } from "../shared/cues";
import { INCOMPLETE_REQUEST, REPLY_READY, needYou, repliesReady } from "../shared/words";
import { alwaysLabel } from "../control/journey"; // one "Always" wording, the control panel's
const bridge = window.familiar as GlassBridge;

type Rect = [number, number, number, number];
interface Layout {
  scr: [number, number];
  px: number;
  fpx?: number;
  panel: boolean;
  focus?: boolean;
  drag: boolean;
  combat: boolean;
  ui?: boolean;
  win?: Rect;
  list?: Rect;
  rowH?: number;
  detail?: Rect;
  status?: Rect;
  keys?: Record<string, Rect>;
  tracker?: Rect;
  mini?: Rect; // the familiar's minimap button (round 6; absent from an older addon, or while the button is hidden)
  occ?: Rect[];
  op?: number; // window background opacity, percent (absent: 100)
}

const marked = new Marked({ gfm: true, breaks: true });
let highlightCode = true; // md() turns it off for an active streaming tail; finalized blocks highlight once
const codeHighlightCache = new ByteLruCache(512_000, 256, 64_000);
const mdHtmlCache = new ByteLruCache(2_000_000, 256, 200_000);
// Agent output may contain raw HTML: a class survives only where the renderer itself puts one (the
// code renderer below: "code" on <pre>, then highlight.js's "hljs…" spans), so a reply can't borrow
// Glass classes (positioned panes, glows, buttons) to spoof UI.
DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
  if (data.attrName !== "class") return;
  const ok = /^(?:hljs[\w-]*\s*)+$/.test(data.attrValue) || (node.nodeName === "PRE" && data.attrValue === "code");
  if (!ok) data.keepAttr = false;
});
marked.use({
  renderer: {
    // A task list item's mark as text: the sanitiser allows no <input> (md()).
    checkbox({ checked }) {
      return checked ? "☑ " : "☐ ";
    },
    code({ text, lang }) {
      const l = (lang ?? "").split(/\s/)[0];
      let html: string;
      try {
        // Highlight only closed/finalized blocks and completed replies; active streaming tails stay plain
        // so 150 ms deltas never re-run hljs / highlightAuto on incomplete fences.
        if (!highlightCode) {
          html = esc(text);
        } else {
          const cacheKey = `${l}\0${text}`;
          const cached = codeHighlightCache.get(cacheKey);
          if (cached !== undefined) {
            html = cached;
          } else {
            html = l && hljs.getLanguage(l)
              ? hljs.highlight(text, { language: l }).value
              : hljs.highlightAuto(text).value;
            codeHighlightCache.set(cacheKey, html);
          }
        }
      } catch {
        html = esc(text);
      }
      return `<pre class="code"><code class="hljs">${html}</code></pre>`;
    },
  },
});

const $ = (id: string) => document.getElementById(id)!;
const els = {
  list: $("list"),
  listScroll: $("list-scroll"),
  rows: $("rows"),
  listTitle: $("list-title"),
  detail: $("detail"),
  attention: $("attention"),
  focusReview: $("focus-review"),
  detailScroll: $("detail-scroll"),
  content: $("content"),
  status: $("status"),
  tracker: $("tracker"),
  lines: $("lines"),
  toasts: $("toasts"),
  glowStop: $("glow-stop"),
  miniBadge: $("mini-badge"),
  target: $("target"),
  latest: $("latest"),
  foot: $("foot"),
  pinned: $("pinned"),
};

let layout: Layout | null = null;
let model: RenderModel | null = null;
let visible = false;
let devInput = false; // dev/test harness only: hit-test even while the Glass is hidden
// How a request is approved in game (main's "approve" message): the Approve key, and the card's
// Approve button only when click approval is switched on in the control panel.
let approve = { byClick: false, key: "" };
let k = 1; // CSS px per physical px
let follow = true;
let notesOpen = false; // the waiting banner is one line until the player opens it
let notesPage = 0;
let detailsOpen = false;
let focusReviewOpen = false;
let pendingJump: { thread: string; entry: string } | undefined;
// Reading places live only in this Glass instance. They never change conversation data.
interface ReadingPlace { top: number; follow: boolean; anchor?: string; identity?: string; offset?: number }
const readingPlaces = new Map<string, ReadingPlace>();
let restorePlace: ReadingPlace | undefined;

function currentReadingPlace(): ReadingPlace {
  const top = els.detailScroll.scrollTop;
  const viewTop = top + (els.content.querySelector<HTMLElement>(".qhead")?.offsetHeight ?? 0);
  let anchor: string | undefined;
  let anchorTop = Infinity;
  if (!follow && orderedEntries.length) {
    // orderedEntries is kept in DOM order inside els.content (excluding #pinned), so
    // offsetTop + offsetHeight is monotonically non-decreasing; binary-search for the first
    // entry extending past viewTop.
    let lo = 0;
    let hi = orderedEntries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const el = orderedEntries[mid].el;
      if (el.offsetTop + el.offsetHeight > viewTop) hi = mid;
      else lo = mid + 1;
    }
    if (lo < orderedEntries.length) {
      const hit = orderedEntries[lo];
      if (hit.el.parentElement === els.content) {
        anchor = hit.el.dataset.id;
        anchorTop = hit.el.offsetTop;
      }
    }
  }
  // Anchor relative to the readable area beneath the sticky header. Loading/error controls can
  // change that header's height without moving the message out from under the reader.
  return { top, follow, anchor, identity: anchor ? entryCache.get(anchor)?.identity : undefined, offset: anchor ? anchorTop - viewTop : undefined };
}

function rememberReadingPlace() {
  if (!lastDetailKey.startsWith("thread:") || !els.detailScroll.clientHeight || restorePlace) return;
  readingPlaces.delete(lastDetailKey);
  readingPlaces.set(lastDetailKey, currentReadingPlace());
  if (readingPlaces.size > 100) readingPlaces.delete(readingPlaces.keys().next().value!);
}

// The footer row under the transcript: "Messages go to" (only when it says something the quest header
// does not) and the docked Latest chip. The row is there only while one of them is.
function showFoot(target: boolean | undefined, latest: boolean | undefined) {
  if (target !== undefined) els.target.style.display = target ? "" : "none";
  if (latest !== undefined) els.latest.style.display = latest ? "" : "none";
  els.foot.style.display = els.target.style.display === "none" && els.latest.style.display === "none" ? "none" : "";
}
const atBottom = (s: HTMLElement) => s.scrollTop + s.clientHeight >= s.scrollHeight - 8;

function syncDetailScroll() {
  const scroll = els.detailScroll;
  if (!scroll.clientHeight) return; // Restore after the pane is laid out or shown again.
  if (model?.detail.kind === "thread" && model.detail.loading && !model.detail.entries.length) {
    showFoot(undefined, false);
    return; // Keep a restored place pending until the history actually arrives.
  }
  if (follow) scroll.scrollTop = scroll.scrollHeight;
  else if (restorePlace) {
    let anchor = restorePlace.anchor ? entryCache.get(restorePlace.anchor)?.el : undefined;
    if (lastDetailKey.startsWith("thread:ext:") && restorePlace.identity) {
      // Desktop history IDs describe slice positions, so prepending can reuse them for a
      // different message. Match unique content instead; ambiguous repeats use pixel fallback.
      const matches = [...entryCache.values()].filter(e => e.identity === restorePlace!.identity && e.el.parentElement === els.content);
      anchor = matches.length === 1 ? matches[0].el : undefined;
    }
    const headerHeight = els.content.querySelector<HTMLElement>(".qhead")?.offsetHeight ?? 0;
    scroll.scrollTop = anchor ? anchor.offsetTop - headerHeight - (restorePlace.offset ?? 0) : restorePlace.top;
  }
  restorePlace = undefined;
  showFoot(undefined, model?.detail.kind === "thread" && !atBottom(scroll));
  // The footer row may have just come or gone and resized the transcript: settle once more.
  if (follow) scroll.scrollTop = scroll.scrollHeight;
}

// ---- geometry -----------------------------------------------------------------------------------
// Where each element was last laid out (left/top/width/height). A layout that only moves an
// element (a drag) slides it with a GPU transform instead of re-laying it out, so the transcript
// isn't re-flowed on every mouse move.
const laidOut = new Map<HTMLElement, { r: Rect; k: number }>();

function place(el: HTMLElement, r?: Rect, show = true) {
  if (!r || !show) {
    el.style.display = "none";
    laidOut.delete(el);
    return;
  }
  el.style.display = "";
  const at = laidOut.get(el);
  if (at && at.k === k && at.r[2] === r[2] && at.r[3] === r[3]) {
    const dx = (r[0] - at.r[0]) * k,
      dy = (r[1] - at.r[1]) * k;
    el.style.transform = dx || dy ? `translate3d(${dx}px, ${dy}px, 0)` : "";
    return;
  }
  el.style.transform = "";
  el.style.left = `${r[0] * k}px`;
  el.style.top = `${r[1] * k}px`;
  el.style.width = `${r[2] * k}px`;
  el.style.height = `${r[3] * k}px`;
  laidOut.set(el, { r: [...r], k });
}

// CSS variables only when they change (setting one restyles the whole page).
const cssVars = new Map<string, string>();
function setVar(name: string, value: string) {
  if (cssVars.get(name) === value) return;
  cssVars.set(name, value);
  document.documentElement.style.setProperty(name, value);
}

// `pad`: how far the element's own paint reaches outside its rect (the minimap badge's mark does).
function clipFor(el: HTMLElement, r?: Rect, pad = 0) {
  if (!r || !layout?.occ?.length) {
    el.style.clipPath = "";
    return;
  }
  const w = r[2] * k,
    h = r[3] * k;
  let d = `M${-pad} ${-pad}H${w + pad}V${h + pad}H${-pad}Z`;
  for (const o of layout.occ) {
    const x = (o[0] - r[0]) * k,
      y = (o[1] - r[1]) * k,
      ow = o[2] * k,
      oh = o[3] * k;
    if (x > w || y > h || x + ow < 0 || y + oh < 0) continue;
    d += `M${x} ${y}h${ow}v${oh}h${-ow}Z`;
  }
  el.style.clipPath = `path(evenodd, "${d}")`;
}

// A drag only moves things. While the shape (scale, sizes, what's shown) is unchanged, slide the
// panes with transforms and skip the rest (catch-up re-render, clip paths, toast placement and the
// scroll sync, which forces a synchronous layout); the full pass runs once things settle.
let lastShape = "";
let settleTimer: ReturnType<typeof setTimeout> | undefined;
function layoutShape(): string {
  if (!layout) return "";
  const size = (r?: Rect) => (r ? `${r[2]}x${r[3]}` : "-");
  return [window.innerWidth / layout.scr[0], layout.panel, layout.drag, layout.ui, layout.focus, layout.rowH, layout.fpx, layout.px, layout.op,
    size(layout.list), size(layout.detail), size(layout.status), size(layout.tracker), size(layout.mini), size(layout.keys?.stop),
    JSON.stringify(layout.occ ?? []), model?.fontScale, model?.raidWarnings, model?.tracker.length, !!model?.keys.stop].join("|");
}

function applyLayout(moveOnly = false) {
  if (!layout) return;
  const shape = layoutShape();
  els.detail.classList.toggle("focused", !!layout.focus);
  if (moveOnly && shape === lastShape && laidOut.size) {
    const panelOn = layout.panel && !layout.drag && layout.ui !== false;
    place(els.list, layout.list, panelOn);
    place(els.detail, layout.detail, panelOn);
    place(els.status, layout.status, panelOn);
    place(els.tracker, layout.tracker, !layout.drag && layout.ui !== false && !!model?.tracker.length);
    place(els.glowStop, layout.keys?.stop, panelOn && !!model?.keys.stop);
    placeMiniBadge(false); // a move only: the clip path waits for the settled pass, like the panes'
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { settleTimer = undefined; lastShape = ""; applyLayout(); }, 120);
    schedulePainted();
    return;
  }
  lastShape = shape;
  k = window.innerWidth / layout.scr[0];
  // Layout is kept even while hidden so hit-testing of incoming clicks still works.
  const panelOn = layout.panel && !layout.drag && layout.ui !== false;
  // The welcome portrait steps aside when the pane is under 200 CSS px tall (overlay.css, body.short-detail).
  document.body.classList.toggle("short-detail", !!layout.detail && layout.detail[3] * k < 200);
  const rowH = (layout.rowH ?? 16) * k;
  const fpx = (layout.fpx ?? layout.px) * k;
  const fs = model?.fontScale ?? 1;
  setVar("--row-h", `${rowH}px`);
  setVar("--row-font", `${rowH * 0.72}px`);
  setVar("--body-font", `${Math.max(11, fpx * 12.5 * fs)}px`);
  setVar("--small-font", `${Math.max(10, fpx * 10.5 * fs)}px`);
  // The addon fades its own backgrounds by the same amount (Options -> AddOns -> Familiar).
  setVar("--bg", `rgba(9, 8, 11, ${Math.max(0, Math.min(100, layout.op ?? 100)) / 100})`);
  place(els.list, layout.list, panelOn);
  place(els.detail, layout.detail, panelOn);
  renderAttention();
  renderFocusReview();
  place(els.status, layout.status, panelOn);
  place(els.tracker, layout.tracker, !layout.drag && layout.ui !== false && !!model?.tracker.length);
  clipFor(els.list, layout.list);
  clipFor(els.detail, layout.detail);
  clipFor(els.tracker, layout.tracker);
  place(els.glowStop, layout.keys?.stop, panelOn && !!model?.keys.stop);
  placeMiniBadge();
  // Toasts: centred near the top of the game, like raid warnings; or (raid warnings off) a strip that
  // takes a row at the top of the detail pane (its first child), so it never paints over the quest
  // header; the transcript moves down while it shows. Only while the Familiar window is open.
  const raid = model?.raidWarnings !== false;
  const d = layout.detail;
  els.toasts.classList.toggle("inwin", !raid);
  const home = raid ? document.body : els.detail;
  if (els.toasts.parentElement !== home) {
    if (raid) document.body.appendChild(els.toasts);
    else els.detail.prepend(els.toasts);
  }
  els.toasts.style.display = layout.ui !== false && (raid || (panelOn && !!d)) ? "" : "none";
  if (layout.drag) els.toasts.style.opacity = "0.4";
  else els.toasts.style.opacity = "1";
  fitWelcome();
  syncPinned();
  syncDetailScroll();
  schedulePainted();
}

// ---- what the Glass painted that grants something ------------------------------------------------
// Main approves nothing from the game unless the button for exactly that action is in this report,
// at an unchanged place for long enough (main/physical.ts ApprovalGate). Contract: `painted` carries
// a list of { act, rect, card, sig }: `act` is the button's own action, `rect` the button and `card`
// its card as [x, y, w, h] fractions of this window, `sig` a hash of the card's text. Only buttons
// that are wholly inside the transcript's visible area (the scrolling transcript, or the request pinned
// under it) and are the topmost thing painted there. With click approval off a card has no Approve
// button: its "Press <key> to approve" line stands in (data-grant, which no click can trigger), so the
// Approve key still has a painted card to act on. A reply's Copy is reported the same way, after the
// cards (main keeps the first 16), as { type: "copyReply", thread, label: <entry id> }, so a click on
// it ({ type: "copyReply", thread, entry }) can be proved like any other.
const GRANTS = new Set(["decide", "answer", "adoptConfirm", "adoptNew", "adoptRetry", "heldRetry", "heldCopy"]);
const PAINTED = ".card.pending .btns [data-act], .card.pending .btns [data-grant], .reply-tools [data-act]";
const cardHashCache = new WeakMap<HTMLElement, string>();
function cardTextHash(card: HTMLElement): string {
  const cached = cardHashCache.get(card);
  if (cached !== undefined) return cached;
  // The card's own text: a refusal line is not part of it, so writing one never restarts the wait
  // (the pinned card's line sits outside its box, overlay.css, so nothing moves either).
  let h = 5381;
  const refused = card.querySelector(".card-refused");
  const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  for (let n = texts.nextNode(); n; n = texts.nextNode()) {
    if (refused?.contains(n)) continue;
    for (const ch of n.nodeValue ?? "") h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  }
  const sig = h.toString(36);
  cardHashCache.set(card, sig);
  return sig;
}
let paintedSent = "[]";
let paintedTimer: ReturnType<typeof setTimeout> | undefined;
function schedulePainted() {
  paintedTimer ??= setTimeout(() => {
    paintedTimer = undefined;
    const list = visible ? paintedButtons() : [];
    const sig = JSON.stringify(list);
    if (sig === paintedSent) return;
    paintedSent = sig;
    bridge.painted(list);
  }, 0);
}
function isTopmostFivePoint(el: HTMLElement, b: DOMRect): boolean {
  if (!b.width || !b.height) return false;
  return [[0.5, 0.5], [0.1, 0.2], [0.9, 0.2], [0.1, 0.8], [0.9, 0.8]].every(([fx, fy]) =>
    el.contains(document.elementFromPoint(b.left + b.width * fx, b.top + b.height * fy)),
  );
}
function paintedButtons() {
  const buttons = els.detail.querySelectorAll<HTMLElement>(PAINTED);
  if (!buttons.length) return [];
  const W = window.innerWidth, H = window.innerHeight;
  const frac = (b: DOMRect): Rect => [b.left / W, b.top / H, b.width / W, b.height / H];
  const areaRects = new Map<HTMLElement, DOMRect>();
  const out: { act: { type: string }; rect: Rect; card: Rect; sig: string; keyOnly?: boolean }[] = [];
  for (const el of buttons) {
    const keyOnly = !el.dataset.act && !!el.dataset.grant;
    const act = JSON.parse(el.dataset.grant ?? el.dataset.act!);
    if (!(GRANTS.has(act.type) || act.type === "copyReply") || act.decision === "deny") continue;
    const card = el.closest<HTMLElement>(".card, .entry")!;
    const area = el.closest<HTMLElement>("#pinned, #detail-scroll");
    if (!area || area.style.display === "none") continue;
    let view = areaRects.get(area);
    if (!view) {
      view = area.getBoundingClientRect();
      areaRects.set(area, view);
    }
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || b.left < view.left || b.right > view.right || b.top < view.top || b.bottom > view.bottom) continue;
    if (!isTopmostFivePoint(el, b)) continue;
    // The card as far as it shows: a long reply (or card) runs past the pane, and past the window.
    const c = card.getBoundingClientRect();
    const seen = new DOMRect(Math.max(c.left, view.left), Math.max(c.top, view.top), 0, 0);
    seen.width = Math.min(c.right, view.right) - seen.x;
    seen.height = Math.min(c.bottom, view.bottom) - seen.y;
    // Main keys a proof on type + quest + request + decision or label: a Copy names its reply as the label.
    const reported = act.type === "copyReply" ? { type: act.type, thread: act.thread, label: act.entry } : act;
    out.push({ act: reported, rect: frac(b), card: frac(seen), sig: cardTextHash(card), ...(keyOnly ? { keyOnly: true } : {}) });
  }
  return out.sort((a, b) => Number(a.act.type === "copyReply") - Number(b.act.type === "copyReply"));
}
// Event- and observer-driven painted tracking (replaces unconditional 250 ms polling): catches
// layout resizes, DOM mutations, scrolling, and late font loads immediately with zero idle CPU.
if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => {
    syncPinned();
    schedulePainted();
  });
  for (const target of [els.detail, els.detailScroll, els.pinned, els.content]) ro.observe(target);
}
if (typeof MutationObserver !== "undefined") {
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      const node = r.target instanceof HTMLElement ? r.target : r.target.parentElement;
      if (!node || node.closest(".card-refused")) continue;
      const card = node.closest<HTMLElement>(".card, .entry");
      if (card) cardHashCache.delete(card);
    }
    schedulePainted();
  });
  mo.observe(els.detail, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "data-act", "data-grant"] });
}
els.detail.addEventListener("scroll", schedulePainted, true);
document.fonts?.ready.then(() => schedulePainted());

// The familiar calls from the minimap (round 6 §2.2): a quest giver's mark at the top-right of the
// addon's minimap button, painted from the rect the addon reports (layout.mini; no rect, no badge).
// "!" while a request waits for you, "?" while a reply waits, nothing otherwise. A picture only: no hit
// rect, no text but the glyph (so Hide names and Stream-safe need no care). It is shown with the window
// closed too (the button is always there), and hidden while the window is dragged or the UI is hidden.
const MINI_REACH = 0.12; // the mark sticks out of the button's rect by this fraction (overlay.css)
let miniGlyph = "";
function placeMiniBadge(clip = true) {
  const items = model?.attention ?? [];
  const glyph = items.some((i) => i.pending) ? "!" : items.length ? "?" : "";
  const el = els.miniBadge;
  const rect = layout?.mini;
  place(el, rect, !!glyph && !!layout && layout.ui !== false && !layout.drag);
  el.dataset.glyph = glyph;
  if (rect) {
    el.style.setProperty("--mini", `${rect[3] * k}px`);
    if (clip) clipFor(el, rect, Math.ceil(Math.max(rect[2], rect[3]) * k * MINI_REACH) + 8);
  }
  // A new mark arrives the way a toast does, once: the class is dropped when the animation ends (or
  // never starts: reduced motion), so hiding and showing the same mark again is quiet.
  if (glyph !== miniGlyph) {
    miniGlyph = glyph;
    el.classList.remove("pop");
    if (glyph) {
      void el.offsetWidth;
      el.classList.add("pop");
    }
  }
}
els.miniBadge.addEventListener("animationend", () => els.miniBadge.classList.remove("pop"));

// ---- rendering ----------------------------------------------------------------------------------
// Provider glyphs/labels come with every model (built-ins first so the very first paint works).
let PROVIDERS: Record<string, { label: string; glyph: string }> = { claude: { label: "Claude", glyph: "✦" }, codex: { label: "Codex", glyph: "◈" } };
const AGENT_ICON = new Proxy({} as Record<string, string>, { get: (_t, id: string) => PROVIDERS[id]?.glyph ?? "◇" });
const agentLabel = (id: string) => PROVIDERS[id]?.label ?? id;
const STATE_GLYPH: Record<string, string> = { ok: "✓ ", warn: "! ", error: "✗ ", working: "◌ " };
const STATUS_ICON: Record<string, string> = { running: "◌", approval: "!", error: "✗", idle: "", new: "…" };

function attr(o: unknown) {
  return esc(JSON.stringify(o));
}

// What a pane last got, compared before writing: reading innerHTML back serialises the DOM, and its
// spelling of escapes differs from ours, so that comparison rewrote the pane on every push.
const lastHtml = new WeakMap<HTMLElement, string>();
function setHtml(el: HTMLElement, html: string) {
  if (lastHtml.get(el) === html) return false;
  lastHtml.set(el, html);
  el.innerHTML = html;
  return true;
}

function renderRows(rows: Row[], title: string) {
  els.listTitle.textContent = title;
  // A status mark (on a zone: its most urgent quest's) and the "?" of an unread reply, never position.
  const mark = (r: Row) => (r.status && STATUS_ICON[r.status] ? `<span class="st">${STATUS_ICON[r.status]}</span>` : "");
  const html = rows
    .map((r) => {
      const cls = ["row", r.kind, r.selected ? "sel" : "", r.unread ? "unread" : "", r.status ? `st-${r.status}` : "", r.agent ? `ag-${r.agent}` : ""].join(" ");
      const act = r.act ? ` data-act="${attr(r.act)}"` : "";
      const act2 = r.act2 ? ` data-act2="${attr(r.act2)}"` : "";
      let inner = "";
      if (r.kind === "zone") inner = `<span class="tw">${r.collapsed ? "▸" : "▾"}</span><span class="t">${esc(r.text)}</span>${mark(r)}<span class="s">${r.count ?? ""}</span>`;
      else if (r.kind === "agent") inner = `<span class="ag">${AGENT_ICON[r.agent ?? ""]}</span><span class="t">${esc(r.text)}</span>`;
      else if (r.kind === "thread" || r.kind === "ext")
        inner = `<span class="ag">${AGENT_ICON[r.agent ?? "claude"]}</span><span class="t">${esc(r.text)}</span>${mark(r)}${r.sub ? `<span class="s">${esc(r.sub)}</span>` : ""}`;
      else if (r.kind === "project") inner = `<span class="t">${esc(r.text)}</span>${r.sub ? `<span class="s">${esc(r.sub)}</span>` : ""}`;
      else inner = `<span class="t">${esc(r.text)}</span>`;
      return `<div class="${cls}"${act}${act2}>${inner}</div>`;
    })
    .join("");
  setHtml(els.rows, html);
}

interface OpenFenceDom {
  bodyStart: number;
  buf: OpenFenceBuffer;
  codeText: Text;
}
interface StreamDomState {
  prefixLen: number;
  stableEl: HTMLElement;
  tailEl: HTMLElement;
  splitter: StreamingMarkdownSplitter;
  fence?: OpenFenceDom;
}
interface CachedEntry {
  sig: string;
  identity: string;
  text?: string;
  output?: string;
  el: HTMLElement;
  stream?: StreamDomState;
}
const entryCache = new Map<string, CachedEntry>();
let orderedEntries: CachedEntry[] = [];
let lastDetailKey = "";

/** Render the active streaming tail: unambiguous top-level open code fences stream literally into
 * a persistent `<pre class="code"><code class="hljs">` Text node (never touching an HTML sink and
 * never using the fence info string in HTML/attributes), while everything else goes through `md()`. */
function renderStreamingTail(stream: StreamDomState, text: string, split: StreamingSplit, appended: boolean) {
  if (split.openFence) {
    if (appended && stream.fence && stream.fence.bodyStart === split.openFence.bodyStart && text.length >= stream.fence.buf.processedEnd) {
      const delta = stream.fence.buf.consume(text);
      if (delta) stream.fence.codeText.appendData(delta);
      return;
    }
    const pre = document.createElement("pre");
    pre.className = "code";
    const code = document.createElement("code");
    code.className = "hljs";
    const buf = new OpenFenceBuffer();
    buf.reset(split.openFence.bodyStart);
    const codeText = document.createTextNode(buf.consume(text));
    code.appendChild(codeText);
    pre.appendChild(code);
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.textContent = "▍";
    stream.tailEl.replaceChildren(pre, caret);
    stream.fence = { bodyStart: split.openFence.bodyStart, buf, codeText };
    return;
  }
  stream.fence = undefined;
  stream.tailEl.innerHTML = `${md(split.tail, true)}<span class="caret">▍</span>`;
}

function entrySig(e: EntryView, d: ThreadDetail, isPinned: boolean, blur: boolean): string {
  const card = e.kind === "approval"
    ? `${d.agent}\0${d.project}\0${d.cwd}\0${approve.byClick ? 1 : 0}\0${approve.key}\0${isPinned ? 1 : 0}\0${e.approval ?? ""}\0${e.requestId ?? ""}\0${e.cut ? 1 : 0}\0${e.incomplete ? 1 : 0}\0${e.canAlways ? 1 : 0}\0${e.refused ?? ""}\0${e.options?.join("\x1f") ?? ""}`
    : "";
  const b = (e.kind === "user" || e.kind === "assistant" || e.kind === "reasoning") && blur ? "1" : "0";
  const ext = e.kind === "assistant" && d.external ? "1" : "0";
  return `${e.id}\0${e.kind}\0${e.title ?? ""}\0${e.name ?? ""}\0${e.status ?? ""}\0${e.streaming ? 1 : 0}\0${e.expanded ? 1 : 0}\0${e.level ?? ""}\0${b}\0${ext}\0${card}`;
}

function renderDetail(d: DetailModel) {
  const storage = model?.storage ? `<div class="notice ${model.storage.level === "error" ? "error" : ""}" role="status">${esc(model.storage.text)}</div>` : "";
  const storageSummary = model?.storage ? `<div class="notice storage-summary ${model.storage.level === "error" ? "error" : ""}" role="status">${model.storage.level === "error" ? "Saving needs attention" : "Recovery notice"}</div>` : "";
  const key = d.kind === "thread" ? `thread:${d.id}` : d.kind;
  if (key !== lastDetailKey) {
    rememberReadingPlace();
    els.content.innerHTML = "";
    lastHtml.delete(els.content);
    pin(undefined);
    entryCache.clear();
    orderedEntries = [];
    lastDetailKey = key;
    detailsOpen = false;
    focusReviewOpen = false;
    const place = readingPlaces.get(key);
    // Task choices and model lists start at the top; only transcripts follow new replies.
    follow = place?.follow ?? (d.kind === "thread");
    restorePlace = place ?? { top: 0, follow };
  }
  if (d.kind !== "thread") {
    setHtml(
      els.content,
      storage +
        (layout?.focus
          ? `<div class="notice">Use Full view below to choose or start a conversation. Your unfinished reply stays in the composer.</div>`
          : staticDetail(d)),
    );
    return;
  }
  // Header + objectives are cheap; entries are keyed and only re-rendered when they change.
  let head = els.content.querySelector<HTMLElement>(".qhead");
  if (!head) {
    head = document.createElement("div");
    head.className = "qhead";
    els.content.appendChild(head);
  }
  const state = threadState(d);
  const routine = state.label === REPLY_READY || state.label === "Ready for your message";
  const focused = !!layout?.focus;
  const selectedPending = model?.attention?.find(item => item.thread === d.id && item.pending);
  const detailControl = `<span class="btn qdetails-toggle" aria-expanded="${detailsOpen}" data-act="${attr({ type: "local", what: "details" })}">Details${focused ? "" : ` ${detailsOpen ? "▴" : "▾"}`}</span>`;
  const handoff = d.handOff ? `<span class="btn" aria-label="Continue in ${esc(d.handOff.app)} app" title="Continue in ${esc(d.handOff.app)} app" data-act="${attr({ type: "openInApp" })}">${focused ? "Continue" : `Continue in ${esc(d.handOff.app)} app`}</span>` : "";
  const focusHeader = `<div class="qfocus-line"><div class="qfocus-title"><span class="ag ag-${d.agent}">${AGENT_ICON[d.agent]} ${esc(agentLabel(d.agent))}</span><span class="qfocus-name">${esc(d.title)}</span></div><div class="qfocus-actions">${handoff}${detailControl}</div></div>`;
  const focusState = routine ? "" : `<div class="qstate ${state.level}"><b>${state.label}</b><span>${state.hint}</span>
    ${!d.external && (d.status === "running" || d.status === "approval") ? `<span class="btn" data-act="${attr({ type: "stop", thread: d.id })}">Stop</span>` : ""}
    ${selectedPending ? `<span class="btn" data-act="${attr({ type: "local", what: "openUpdate", thread: d.id, entry: selectedPending.entry })}">Review request</span>` : ""}</div>`;
  const hot = /^(Accept edits|Auto)/.test(d.mode);
  // Round 7 §2.3: the mode and the state are two chips; the state's glyph is part of its text, so it is
  // never colour alone. The helper sentence is the card's and the composer's job, not the header's.
  const fullHeader = `
    <div class="qtitle"><span class="ag ag-${d.agent}">${AGENT_ICON[d.agent]} ${agentLabel(d.agent)}</span> ${esc(d.title)}</div>
    <div class="qbar">
      <span class="chip qmode${hot ? " hot" : ""}">${esc(d.mode)}</span>
      ${d.handOff ? `<div class="qapp">${handoff}</div>` : ""}
      ${routine ? "" : `<span class="chip qstate ${state.level}">${STATE_GLYPH[state.level] ?? ""}${state.label}</span>`}
      ${detailControl}
    </div>`;
  const contextHtml = `${focused && detailsOpen ? `<div class="qmeta"><b>${esc(d.title)}</b>${d.handOff ? `<br>Continue opens this conversation in ${esc(d.handOff.app)} app.` : ""}</div>` : ""}
    ${detailsOpen ? `<div class="qmeta">${esc(d.project)} · ${esc(d.mode)}${focused && d.cwd ? ` · ${esc(d.cwd)}` : ""}${d.model ? ` · ${esc(d.model)}` : ""}${d.usage ? ` · ${esc(d.usage)}` : ""}</div>` : ""}
    ${d.todos.length && (!focused || detailsOpen) ? `<div class="objectives"><div class="obj-h">Objectives${d.todoNote ? ` <span class="s">— ${esc(d.todoNote)}</span>` : ""}</div>${d.todos.map((t) => `<div class="obj ${t.status}">${t.status === "completed" ? "✓" : t.status === "in_progress" ? "▸" : "•"} ${esc(t.text)}</div>`).join("")}</div>` : ""}`;
  const headHtml = `${storageSummary}${focused ? focusHeader + focusState : fullHeader}
    ${model?.storage ? "" : contextHtml}
    ${d.loading ? `<div class="notice" role="status">${d.entries.length ? "Loading earlier messages…" : "Loading history…"}</div>` : ""}
    ${d.historyError ? `<div class="history-error"><div class="notice error" role="status">${esc(d.historyError)}</div><span class="btn" data-act="${attr({ type: "retryHistory", id: d.id })}">Retry</span></div>` : ""}
    ${d.historyEmpty ? `<div class="notice">No saved messages in this conversation.</div>` : ""}
    ${d.more && !d.loading && !d.historyError ? `<div class="more" data-act="${attr({ type: "more", id: d.id })}">&#9650; Load earlier messages</div>` : ""}`;
  if (head.dataset.sig !== headHtml) {
    head.innerHTML = headHtml;
    head.dataset.sig = headHtml;
  }
  const seen = new Set<string>();
  let prev: HTMLElement = head;
  // Exceptional guidance and expanded context must remain scrollable, rather than growing the
  // sticky header until the narrow/large-text response and controls become unreachable.
  let storageDetail = els.content.querySelector<HTMLElement>(".storage-detail");
  const storageHtml = model?.storage ? (detailsOpen ? storage.replace(' role="status"', "") : "") + contextHtml : "";
  if (storageHtml.trim()) {
    if (!storageDetail) { storageDetail = document.createElement("div"); storageDetail.className = "storage-detail"; }
    if (storageDetail.dataset.sig !== storageHtml) { storageDetail.innerHTML = storageHtml; storageDetail.dataset.sig = storageHtml; }
    if (head.nextSibling !== storageDetail) head.after(storageDetail);
    prev = storageDetail;
  } else storageDetail?.remove();
  // The request the Approve key acts on (the hub's: the quest's first pending one) is pinned under the
  // transcript while it waits, so it cannot scroll away unnoticed; any later one waits in the transcript.
  const pinId = d.external ? undefined : d.entries.find((e) => e.kind === "approval" && e.approval === "pending")?.id;
  let pinned: HTMLElement | undefined;
  const blur = blurOn();
  orderedEntries = [];
  for (const e of d.entries) {
    seen.add(e.id);
    // Slice IDs can be reused for different desktop messages, including equal-length text.
    const { text, output } = e;
    const isPinned = e.id === pinId;
    // What else shapes an entry's HTML: cards show the agent, zone and folder (Hide names blanks
    // them) and how to approve; replies and your messages carry Stream-safe's reveal. Nothing else
    // does, so a change to those leaves every other entry as it is.
    const sig = entrySig(e, d, isPinned, blur);
    let c = entryCache.get(e.id);
    if (!c) {
      const el = document.createElement("div");
      el.dataset.id = e.id;
      c = { sig: "", identity: "", el };
      entryCache.set(e.id, c);
    }
    if (c.sig !== sig || c.text !== text || c.output !== output) {
      c.identity = `${e.kind}\0${e.name ?? ""}\0${text}`;
      const streamable = (e.kind === "assistant" || e.kind === "reasoning") && !!e.streaming;
      if (streamable) {
        const splitter = c.stream?.splitter ?? new StreamingMarkdownSplitter();
        const split = splitter.update(text);
        const prevText = c.text ?? "";
        // Reuse the incremental stream DOM only when sig matches, the finalized prefix did NOT
        // retract (e.g. from a late reference link definition), and bytes before prefixLen are unchanged.
        const canReuse =
          !!c.stream &&
          c.sig === sig &&
          split.stable.length >= c.stream.prefixLen &&
          text.length >= c.stream.prefixLen &&
          (c.stream.prefixLen === 0 || text.startsWith(prevText.slice(0, c.stream.prefixLen)));
        if (canReuse && c.stream) {
          const appended = text.length >= prevText.length && text.startsWith(prevText);
          if (split.stable.length > c.stream.prefixLen) {
            c.stream.stableEl.insertAdjacentHTML("beforeend", md(split.stable.slice(c.stream.prefixLen), false));
            c.stream.prefixLen = split.stable.length;
            c.stream.fence = undefined;
          }
          renderStreamingTail(c.stream, text, split, appended);
        } else {
          c.el.className = `entry ${e.kind} streaming${e.level ? " " + e.level : ""}`;
          const revealAct = blur ? ` data-act="${REVEAL}"` : "";
          c.el.innerHTML = `<div class="body md"${revealAct}><div class="md-stable"></div><div class="md-tail"></div></div>`;
          const stableEl = c.el.querySelector<HTMLElement>(".md-stable")!;
          const tailEl = c.el.querySelector<HTMLElement>(".md-tail")!;
          if (split.stable) stableEl.innerHTML = md(split.stable, false);
          c.stream = { prefixLen: split.stable.length, stableEl, tailEl, splitter };
          renderStreamingTail(c.stream, text, split, false);
        }
        cardHashCache.delete(c.el);
        c.sig = sig;
      } else {
        c.stream = undefined;
        c.el.className = `entry ${e.kind}${e.streaming ? " streaming" : ""}${e.level ? " " + e.level : ""}`;
        c.el.innerHTML = entryHtml(e, d, isPinned);
        cardHashCache.delete(c.el);
        c.sig = sig;
      }
    }
    c.el.classList.toggle("revealed", revealed.has(e.id));
    // Retain this push's strings without allocating escaped copies on every update.
    c.text = text;
    c.output = output;
    if (e.id === pinId) {
      pinned = c.el;
      continue;
    }
    orderedEntries.push(c);
    if (prev.nextSibling !== c.el) prev.after(c.el);
    prev = c.el;
  }
  pin(pinned);
  for (const [id, c] of entryCache) {
    if (!seen.has(id)) {
      c.el.remove();
      entryCache.delete(id);
    }
  }
  // A message card's grant names this conversation and the hash of the text it shows: a proof for it
  // covers exactly that text (hub textCardAct).
  const about = (type: string, hash: string) => ({ type, thread: d.id, hash });
  // Confirmation before continuing a desktop-app conversation (always last).
  let conf = els.content.querySelector<HTMLElement>(".confirm");
  if (d.confirm) {
    if (!conf) {
      conf = document.createElement("div");
      conf.className = "card pending confirm";
    }
    const app = agentLabel(d.agent);
    const why = d.confirm.retry
      ? `It's open in the ${esc(app)} app or a terminal right now, which owns writing to it. Quit it there (${esc(app)} app: tray → Quit) and press Retry to continue this same conversation, or continue as a copy (fork), which that app won't show.`
      : d.confirm.fork
        ? "It's open in another app right now, so Familiar continues a copy (fork); that app won't show the replies. Close it there first to keep one conversation."
        : "Familiar continues this same conversation; you'll see these turns there the next time you open it.";
    const confHtml = `<div class="card-h">Continue this desktop conversation?</div>
      <div class="card-b">${esc(d.project)} - ${esc(d.title)}<br><i>${why} You're only asked once per conversation.</i></div>
      <pre class="card-b">${esc(d.confirm.text)}</pre>
      <div class="btns">${d.confirm.retry ? `<span class="btn ok" data-act="${attr(about("adoptRetry", d.confirm.hash))}">Retry</span>` : ""}<span class="btn${d.confirm.retry ? "" : " ok"}" data-act="${attr(about("adoptConfirm", d.confirm.hash))}">${d.confirm.fork ? "Continue as a copy" : "Continue here"}</span><span class="btn" data-act="${attr(about("adoptNew", d.confirm.hash))}">New quest in ${esc(d.project)}</span><span class="btn no" data-act="${attr({ type: "adoptCancel" })}">Cancel</span></div>`;
    if (setHtml(conf, confHtml)) cardHashCache.delete(conf);
    if (prev.nextSibling !== conf) prev.after(conf);
    prev = conf;
    follow = true;
  } else if (conf) {
    lastHtml.delete(conf);
    cardHashCache.delete(conf);
    conf.remove();
  }
  // A message held back because the agent's own app has this quest's conversation open (always last).
  let held = els.content.querySelector<HTMLElement>(".held");
  if (d.held) {
    if (!held) {
      held = document.createElement("div");
      held.className = "card pending held";
    }
    const app = agentLabel(d.agent);
    const heldHtml = `<div class="card-h">Open in the ${esc(app)} app</div>
      <div class="card-b"><i>This conversation is open in the ${esc(app)} app or a terminal, which owns writing to it. Quit it there (${esc(app)} app: tray → Quit) and press Retry to send this to the same conversation, or continue as a copy (fork), which that app won't show.</i></div>
      <pre class="card-b">${esc(d.held.text)}</pre>
      <div class="btns"><span class="btn ok" data-act="${attr(about("heldRetry", d.held.hash))}">Retry</span><span class="btn" data-act="${attr(about("heldCopy", d.held.hash))}">Continue as a copy</span><span class="btn no" data-act="${attr({ type: "heldCancel" })}">Cancel</span></div>`;
    if (setHtml(held, heldHtml)) cardHashCache.delete(held);
    if (prev.nextSibling !== held) prev.after(held);
    prev = held;
    follow = true;
  } else if (held) {
    lastHtml.delete(held);
    cardHashCache.delete(held);
    held.remove();
  }
}

// Stream-safe: replies are blurred on the Glass; a click reveals one for a few seconds. Local
// only (no hub action): it grants nothing. Approval cards are never blurred.
const blurOn = () => !!(model as { blur?: boolean } | null)?.blur;
const REVEAL = attr({ type: "local", what: "reveal" });
const REVEAL_MS = 8000;
const revealed = new Map<string, ReturnType<typeof setTimeout>>();
function reveal(id: string) {
  clearTimeout(revealed.get(id));
  revealed.set(id, setTimeout(() => {
    revealed.delete(id);
    entryCache.get(id)?.el.classList.remove("revealed");
  }, REVEAL_MS));
  entryCache.get(id)?.el.classList.add("revealed");
}

type ThreadDetail = Extract<DetailModel, { kind: "thread" }>;
function entryHtml(e: EntryView, d: ThreadDetail, pinned: boolean): string {
  const revealAct = blurOn() ? ` data-act="${REVEAL}"` : "";
  switch (e.kind) {
    case "user":
      return `<div class="who">You</div><div class="body"${revealAct}>${esc(e.text).replace(/\n/g, "<br>")}</div>`;
    case "assistant":
    case "reasoning": {
      // A finished reply of your own quest can be copied to the Windows clipboard (main does it and
      // says so). Not on desktop threads: their entry ids are slice positions that history can move.
      const copy = e.kind === "assistant" && !e.streaming && !d.external && e.text.trim()
        ? `<div class="reply-tools"><span class="btn copy-reply" data-act="${attr({ type: "copyReply", thread: d.id, entry: e.id })}">Copy</span></div>` : "";
      return `<div class="body md"${revealAct}>${md(e.text, !!e.streaming)}${e.streaming ? '<span class="caret">▍</span>' : ""}</div>${copy}`;
    }
    case "tool": {
      const icon = e.status === "running" ? "◌" : e.status === "error" ? "✗" : "✓";
      return `<div class="tool-line" data-act="${attr({ type: "tool", id: e.id })}"><span class="ti ${e.status}">${e.status === "unknown" ? "?" : icon}</span> <b>${esc(e.name ?? "tool")}</b> <span class="tsum">${esc(e.text)}</span>${e.status === "unknown" ? '<span class="outcome-unknown">Outcome unknown — check the folder before resending</span>' : ""}</div>${e.expanded && e.output ? `<div class="tout-veil"><pre class="tout">${diffHtml(e.output)}</pre></div>` : ""}`;
    }
    case "approval":
      return approvalCard(e, d, pinned);
    case "notice":
      return `<div class="notice">${esc(e.text)}</div>`;
  }
}

// An approval card says where (the zone), what (the agent's title and request) and what approving does,
// with Deny always beside it. Only the pinned card, the one the Approve key acts on, offers a way to
// approve, and only once its whole request has been in view. "Always" is given only in the control panel.
function approvalCard(e: EntryView, d: ThreadDetail, pinned: boolean): string {
  const pending = e.approval === "pending";
  const preview = approvalPreview(e.text, e.expanded, pending);
  const agent = agentLabel(d.agent);
  const decide = (decision: string) => ({ type: "decide", thread: d.id, requestId: e.requestId, decision });
  const deny = `<span class="btn no" data-act="${attr(decide("deny"))}">Deny</span>`;
  let ask = "";
  if (pending) {
    // How this card is approved: the Approve key (its "Press <key>" line is what the key acts on), or a
    // click when click approval is on. A cut request is approved only on the PC, where it is shown whole.
    const grant = e.incomplete ? "" : e.cut ? `<span class="approve-pc">Approve on your PC</span>`
      : !pinned ? `<span class="approve-pc">Decide the request below first</span>`
      : e.options?.length ? e.options.map((o) => `<span class="btn grant" data-act="${attr({ type: "answer", thread: d.id, requestId: e.requestId, label: o })}">${esc(o)}</span>`).join("")
      : approve.byClick ? `<span class="btn ok grant" data-act="${attr(decide("allow"))}">Approve</span>`
      : approve.key ? `<span class="approve-pc grant" data-grant="${attr(decide("allow"))}">Press ${esc(approve.key)} to approve</span>`
      : `<span class="approve-pc">Approve it in Requests waiting in Familiar on your PC</span>`;
    const tail = pinned && !e.cut ? `<span class="approve-pc tail-hint">▼ Read to the end to approve</span>` : "";
    ask = `<div class="btns">${grant}${tail}${deny}</div>`;
  }
  const where = [d.project, d.cwd && pathTail(d.cwd)].filter(Boolean).join(" · ");
  const effect = e.options?.length ? `Your answer goes to ${esc(agent)}.`
    : `Approving lets ${esc(agent)} do this${d.project ? ` in ${esc(d.project)}` : ""}, with your access on this PC.`;
  const unseen = pinned && !e.cut && !tailSeen.has(`${d.id}:${e.requestId}`);
  return `<div class="card ${pending ? "pending" : e.approval}${unseen ? " tail-unseen" : ""}" data-request="${esc(`${d.id}:${e.requestId}`)}">
    ${pinned ? '<div class="card-read">' : ""}
    <div class="card-h">${pending ? '<span class="bang">!</span> ' : ""}${esc(e.title ?? "Approval")}</div>
    ${pending && where ? `<div class="card-where">In ${esc(where)}</div>` : ""}
    ${pending && e.cut ? `<div class="preview-cut" role="alert">! ${e.incomplete ? INCOMPLETE_REQUEST : "Part of this request is not shown here. To approve it, read it in full in Familiar's control panel on your PC — or Deny."}</div>` : ""}
    ${preview.shortened ? `<span class="btn preview-toggle" aria-expanded="${!!e.expanded}" data-act="${attr({ type: "approvalPreview", thread: d.id, id: e.id })}"><span aria-hidden="${!!e.expanded}">Show more of preview</span><span aria-hidden="${!e.expanded}">Collapse preview</span></span>` : ""}
    <pre class="card-b approval-preview">${diffHtml(preview.text)}${preview.shortened && !e.expanded ? "\n… [More preview text hidden]" : ""}</pre>
    ${pending ? `<div class="card-what">${effect} <span class="preview-note">The agent wrote this itself. Unsure? Deny: nothing has happened yet.</span></div>` : `<div class="card-s">${approvalText(e.approval, d.agent)}</div>`}
    ${pinned ? "</div>" : ""}${ask}
    ${pending && e.refused ? `<div class="card-refused" role="alert">✗ ${esc(e.refused)}</div>` : ""}
  </div>`;
}

// ---- the pinned request ---------------------------------------------------------------------------
// Pinned under the transcript while it waits. Its request scrolls inside the card, after the transcript
// (wheel down: transcript, then request; up: request, then transcript), so the card never grows past
// its share of the pane and its buttons never move. A pending card is never shortened, and approving
// must not skip its tail: the grant (key line, Approve, answers) shows once the end has been in view.
const tailSeen = new Set<string>(); // "<thread>:<requestId>"
function pin(el: HTMLElement | undefined) {
  const box = els.pinned;
  if (!el) {
    if (box.firstChild) box.replaceChildren();
    box.classList.remove("on");
    return;
  }
  if (box.firstChild !== el || box.childNodes.length !== 1) box.replaceChildren(el);
  box.classList.add("on");
  syncPinned();
}
// Rendering can measure the card before a pending Focus/Full layout has reached the DOM.
const pinnedPreview = () => els.pinned.querySelector<HTMLElement>(els.detail.classList.contains("focused") ? ".card.pending .card-read" : ".card.pending .approval-preview");
function syncPinned() {
  const pre = pinnedPreview();
  const card = pre?.closest<HTMLElement>(".card");
  if (!pre || !card || !pre.clientHeight) return; // not laid out yet (hidden pane): nothing is seen
  const below = pre.scrollTop + pre.clientHeight < pre.scrollHeight - 2;
  if (!below) tailSeen.add(card.dataset.request ?? "");
  pre.classList.toggle("more-below", below);
  card.classList.toggle("tail-unseen", !tailSeen.has(card.dataset.request ?? "") && !!card.querySelector(".tail-hint"));
}

// The welcome page is the quest giver: its face and first lines follow what the model already says
// (no new field). Unlinked, or linked with no familiar ready, it is puzzled; no quests, asleep;
// a request waiting on you, asking; something running, working; otherwise idle.
type WelcomeModel = Extract<DetailModel, { kind: "welcome" }>;
type Expr = "idle" | "working" | "asleep" | "puzzled" | "asking";
function welcomeHead(d: WelcomeModel): { expr: Expr; big: string; sub: string } {
  const link = d.linkedChar ? esc(d.linkedChar) : "the game";
  if (!d.linked) return { expr: "puzzled", big: "I can't see the game yet.", sub: "Waiting for the game link. Familiar on your PC says what it sees (tray → Open Familiar)." };
  if (!d.backends.some((b) => b.ready)) return { expr: "puzzled", big: "Well met.", sub: "No familiar is ready yet. Open Familiar from the tray icon on your PC to sign in." };
  if (d.counts.total === 0) return { expr: "asleep", big: "No quests yet.", sub: "Wake me with + Quest, or ask a question with + Chat." };
  if (d.counts.approval > 0) return { expr: "asking", big: "Well met.", sub: `Linked to ${link} · ${needYou(d.counts.approval)}.` };
  if (d.counts.running > 0) return { expr: "working", big: "Well met.", sub: `Linked to ${link} · ${d.counts.running} working.` };
  return { expr: "idle", big: "Well met.", sub: `Linked to ${link}.` };
}
// A face whose file is missing (asking-192.png ships with its own asset change) falls back to the idle
// one, once: the welcome is re-rendered on every model push, so a failed file is remembered.
const missingFaces = new Set<string>();
const faceSrc = (expr: Expr) => (missingFaces.has(expr) ? "assets/idle-192.png" : `assets/${expr}-192.png`);
els.content.addEventListener("error", (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.classList.contains("portrait")) return;
  const expr = img.dataset.expr;
  if (!expr || expr === "idle" || missingFaces.has(expr)) return;
  missingFaces.add(expr);
  img.src = faceSrc(expr as Expr);
}, true);

// The welcome's rows should never wait below the fold half-cut: when they overflow the pane (a large Text
// size in a default-sized window), first the face steps aside, then the greeting takes one line. Past that it scrolls.
function fitWelcome() {
  const w = els.content.querySelector<HTMLElement>(".welcome:has(> .offers)");
  const s = els.detailScroll;
  if (!w || !s.clientHeight) return;
  w.classList.remove("faceless", "tight");
  for (const step of ["faceless", "tight"]) {
    if (s.scrollHeight <= s.clientHeight + 1) break;
    w.classList.add(step);
  }
}

// One offer row: the "!" (a glyph, never colour alone), the name over one dim line, then its actions.
const offerRow = (cls: string, name: string, sub: string, actions = "", subCls = "") =>
  `<div class="offer ${cls}"><span class="ob" aria-hidden="true">!</span><div class="ot"><div class="on">${name}</div><div class="os${subCls ? " " + subCls : ""}">${sub}</div></div>${actions ? `<div class="oa">${actions}</div>` : ""}</div>`;

function staticDetail(d: DetailModel): string {
  if (d.kind === "models")
    return `<div class="welcome models"><div class="big">${d.chat ? "Chat model" : "Model"}</div>
      ${d.groups
        .map(
          (g) => `<div class="mgroup"><div class="mg-h">${AGENT_ICON[g.agent]} ${esc(g.label)}</div>${g.models
            .map(
              (m) =>
                `<div class="mrow${m.current ? " cur" : ""}" data-act="${attr({ type: "pickModel", agent: g.agent, model: m.id })}">${m.current ? "● " : ""}${esc(m.label)}${m.newChat ? ' <span class="s">(new chat)</span>' : ""}</div>`,
            )
            .join("") || '<div class="hint">Starts when World of Warcraft is running…</div>'}</div>`,
        )
        .join("")}
      ${d.effort ? `<div class="mgroup"><div class="mg-h">Effort</div>${d.effort.options.map((o) => `<span class="btn${o === d.effort!.current ? " cur" : ""}" data-act="${attr({ type: "pickEffort", effort: o })}">${esc(o)}</span>`).join(" ")}</div>` : ""}
      <div class="hint">${d.chat ? "Your pick is used for new chats too. Lower effort answers faster." : "Applies to this quest from its next message."} <span class="btn" data-act="${attr({ type: "closePicker" })}">Close</span></div></div>`;
  if (d.kind === "welcome") {
    // Four quest rows (round 7 §2.1): name, one dim line, the actions on the right. Who is ready is the
    // status bar's job; the counts ride on the greeting. A hub without `zones` draws nothing extra.
    const noProjects = (d as { zones?: number }).zones === 0;
    const ready = d.backends.filter((b) => b.ready);
    // + Claude / + Codex open the same folder picker as the toolbar keys; another familiar starts with /fam <id>.
    const starts = ready.map((b) => b.id === "claude" || b.id === "codex" ? `<span class="btn" data-act="${attr({ type: "start", agent: b.id })}">+ ${esc(b.label)}</span>` : `<span class="okey cmd">/fam ${esc(b.id)}</span>`).join("");
    const projectSub = noProjects ? "No project folders yet. Add one in Familiar on your PC (tray → Open Familiar → Projects)."
      : ready.length ? "Pick a folder. I work while you play and ask before I change anything." : "No familiar is ready yet. Sign in from the tray on your PC.";
    const { expr, big, sub } = welcomeHead(d);
    return `<div class="welcome ${expr}">
      <div class="whead"><img class="portrait" src="${faceSrc(expr)}" data-expr="${expr}" alt="" decoding="sync"><div class="wtext"><div class="big">${big}</div><div class="sub">${sub}</div></div></div>
      <div class="offers">
        ${offerRow("welcome-chat", "Ask a game question", d.chat.ready ? "Web search only; no files, no commands." : "Chat uses Claude or Codex. Sign in from the tray on your PC.",
          d.chat.ready ? `<span class="btn" data-act="${attr(d.chat.act)}">+ Chat</span>` : "")}
        ${offerRow("welcome-project", "Work on a project", projectSub, starts, noProjects ? "welcome-noprojects" : "")}
        ${offerRow("welcome-continue", "Continue a conversation", "Pick a quest on the left, desktop threads too.")}
        <div class="welcome-tutorial"><span class="ob ag ag-familiar" aria-hidden="true">◆</span><div class="ot"><span class="link" data-act="${attr({ type: "tutorial" })}">Replay A Familiar Face</span><span class="tsub"> · the practice quest</span></div></div>
      </div>
    </div>`;
  }
  if (d.kind === "pick")
    return `<div class="welcome"><div class="big">New ${agentLabel(d.agent)} quest</div>
      <div class="sub">Choose a zone (project folder) on the left.</div>
      <div class="hint">Not listed? Add the folder in Familiar on your PC (tray → Open Familiar → Projects). A folder inside one you added can be typed below.<br>
      Switch familiar: ${Object.keys(PROVIDERS).filter((id) => id !== "familiar").map((id) => `<span class="btn" data-act="${attr({ type: "agent", agent: id })}">${AGENT_ICON[id]} ${esc(agentLabel(id))}</span>`).join(" ")}</div></div>`;
  if (d.kind === "draft" && d.chat)
    return `<div class="welcome"><div class="big">${AGENT_ICON[d.agent]} New chat</div>
      <div class="sub">${agentLabel(d.agent)}${d.model ? ` · ${esc(d.model)}` : ""} · web search only, no files or commands</div>
      ${d.provider ? `<div class="kv"><span>Provider</span> ${esc(d.provider.status)}</div>` : ""}
      <div class="hint">${d.provider && !d.provider.ready ? "Chat uses Claude or Codex. Check provider setup in the control panel, or use Model to choose an enabled Chat provider before sending." : "Ask your question below and press Enter. Use Model to see your chat provider and model choices."}<br>
      Your character's class, level and zone are included so answers fit where you are (/fam ask context off to stop).</div></div>`;
  if (d.kind === "draft")
    return `<div class="welcome"><div class="big">${AGENT_ICON[d.agent]} ${agentLabel(d.agent)} · ${esc(d.project)}</div>
      <div class="sub">${esc(d.cwd)}</div>
      <div class="kv"><span>Mode</span> ${esc(d.mode)} <i>(set in Familiar on your PC)</i></div>
      <div class="kv"><span>Model</span> ${esc(d.model ?? "default")} <i>(Model button lists them)</i></div>
      <div class="hint">Describe the quest below and press Enter. Your familiar will start working in this folder.</div></div>`;
  return "";
}

function renderTracker(lines: TrackerLine[]) {
  setHtml(els.lines, lines
    .map(
      (l) => `<div class="tl st-${l.status}" data-act="${attr({ type: "select", id: l.id })}">
        <div class="tl-h"><span class="ag ag-${l.agent}">${AGENT_ICON[l.agent]}</span> ${esc(l.title)} <span class="s">${esc([l.project, l.progress, l.cost].filter(Boolean).join(" · "))}</span></div>
        <div class="tl-a">${esc(l.activity)}</div></div>`,
    )
    .join(""));
}

function renderToasts(m: RenderModel) {
  const html = m.toasts
    .slice(-3)
    .map((t) => {
      // The moment: the painted seal (cracked on a failure) over the title, and the hub's rewards line when it sent one
      // (`sub`: counts and cost only, never a name; read defensively, a hub without it draws no line).
      if (t.kind !== "done" && t.kind !== "error") return `<div class="toast ${t.kind}">${esc(t.text)}</div>`;
      const sub = (t as { sub?: string }).sub;
      return `<div class="toast ${t.kind}"><img class="seal" src="assets/${t.kind === "done" ? "seal-128" : "seal-cracked-128"}.png" alt=""><div class="t">${esc(t.text)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>`;
    })
    .join("");
  setHtml(els.toasts, html);
}

function render() {
  if (!model) return;
  renderRows(model.list.rows, model.list.title);
  const key = model.detail.kind === "thread" ? `thread:${model.detail.id}` : model.detail.kind;
  // The previous quest's short transcript must not make the next quest follow its latest reply.
  if (key === lastDetailKey && !restorePlace) {
    if (els.detailScroll.clientHeight) {
      if (model.detail.kind === "thread" && els.detailScroll.scrollTop + els.detailScroll.clientHeight >= els.detailScroll.scrollHeight - 8) follow = true;
      if (!follow) restorePlace = currentReadingPlace();
    } else if (!follow) restorePlace = readingPlaces.get(key);
  }
  renderDetail(model.detail);
  // "Messages go to" only says something the quest header does not: no quest open, or a warning.
  const target = "Messages go to: " + model.target.text;
  if (els.target.textContent !== target) els.target.textContent = target;
  els.target.classList.toggle("warn", !!model.target.warn);
  showFoot(model.detail.kind !== "thread" || !!model.target.warn, undefined);
  renderTracker(model.tracker);
  renderToasts(model);
  document.body.classList.toggle("blur", blurOn());
  // The status words, then what is switched on as chips (Stream-safe wins over Hide names: it hides names too).
  const chips = [model.quiet ? "Alerts muted" : "", blurOn() ? "Stream-safe on" : model.private ? "Hide names on" : ""].filter(Boolean);
  const statusHtml = `<span class="st-text">${esc(model.status.text)}</span>` + chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join("");
  if (els.status.dataset.sig !== statusHtml) {
    els.status.innerHTML = statusHtml;
    els.status.dataset.sig = statusHtml;
  }
  els.status.className = `lvl-${model.status.level}`;
  applyLayout();
  if (pendingJump && model.detail.kind === "thread" && pendingJump.thread === model.detail.id && els.detailScroll.clientHeight) {
    const entry = entryCache.get(pendingJump.entry)?.el;
    if (entry?.parentElement === els.pinned) pendingJump = undefined; // already in view, pinned
    else if (entry) {
      follow = false;
      els.detailScroll.scrollTop = Math.max(0, entry.offsetTop - (els.content.querySelector<HTMLElement>(".qhead")?.offsetHeight ?? 0));
      syncDetailScroll();
      pendingJump = undefined;
    }
  }
  rememberReadingPlace();
}

// Long folders keep only their last two parts; a blank folder (Hide names) is left out.
const pathTail = (p: string) => { const s = p.split(/[\\/]/).filter(Boolean); return s.length > 2 ? "…\\" + s.slice(-2).join("\\") : p; };

// What is waiting elsewhere: one line ("1 needs you · 2 replies ready"), the open quest left out (its
// own card or reply is in front of you). The notes open on demand.
function waitingLine(items: { label: string }[]) {
  const replies = items.filter((i) => i.label === REPLY_READY).length;
  return [items.length - replies && needYou(items.length - replies), replies && repliesReady(replies)].filter(Boolean).join(" · ");
}
function renderAttention() {
  if (!model) return;
  const open = model.detail.kind === "thread" ? model.detail.id : undefined;
  const items = (model.attention ?? []).filter((i) => i.thread !== open);
  if (layout?.focus || !items.length) { els.attention.style.display = "none"; return; }
  els.attention.style.display = "";
  const paneHeight = (layout?.detail?.[3] ?? 500) * k;
  const smallFont = Math.max(10, (layout?.fpx ?? layout?.px ?? 1) * k * 10.5 * (model.fontScale ?? 1));
  const pageSize = Math.max(1, Math.min(4, Math.floor((paneHeight * 0.65 - 60) / Math.max(45, smallFont * 4.6))));
  notesPage = Math.min(notesPage, Math.max(0, Math.ceil(items.length / pageSize) - 1));
  const control = (label: string, action: unknown) => `<span class="btn" data-act="${attr(action)}">${label}</span>`;
  const note = (item: (typeof items)[number]) => `<div class="catch-note"><div class="catch-copy"><div class="catch-title"><b>${esc(item.title)}</b><span class="${item.label === REPLY_READY ? "" : "warn"}">${esc(item.label)}</span></div><div class="catch-meta">${esc(agentLabel(item.agent))} · ${esc(item.project)} · ${esc(item.mode)}${item.cwd ? ` · ${esc(pathTail(item.cwd))}` : ""}</div><div class="catch-excerpt">${esc(item.excerpt)}</div></div><div class="catch-actions">${control("Open quest", { type: "local", what: "openUpdate", thread: item.thread, entry: item.entry })}${item.pending ? "" : control("Caught up", { type: "caughtUp", thread: item.thread, entry: item.entry, revision: item.revision })}</div></div>`;
  const pages = items.length > pageSize ? `<div class="catch-pages">${notesPage ? control("Previous", { type: "local", what: "notesPage", page: notesPage - 1 }) : ""}<span>${notesPage * pageSize + 1}–${Math.min(items.length, notesPage * pageSize + pageSize)} of ${items.length}</span>${(notesPage + 1) * pageSize < items.length ? control("Next", { type: "local", what: "notesPage", page: notesPage + 1 }) : ""}</div>` : "";
  const urgent = items.some((i) => i.label !== REPLY_READY);
  setHtml(els.attention, `<div class="catch-head">${control(`<b class="${urgent ? "warn" : ""}">${notesOpen ? "▾" : "▸"} ${waitingLine(items)}</b>`, { type: "local", what: "notes" })}</div>` +
    (notesOpen ? items.slice(notesPage * pageSize, notesPage * pageSize + pageSize).map(note).join("") + pages : ""));
}

// Focus hides cross-thread cards without acknowledging or navigating them. This disclosure is
// read-only; the native Full view control restores the list for an explicit conversation choice.
function renderFocusReview() {
  const selected = model?.detail.kind === "thread" ? model.detail.id : undefined;
  const others = model?.attention?.filter(item => item.thread !== selected) ?? [];
  if (!layout?.focus || !others.length) { els.focusReview.style.display = "none"; return; }
  els.focusReview.style.display = "";
  const urgent = others.some(item => item.label !== REPLY_READY);
  const label = `Other quests: ${waitingLine(others)}${focusReviewOpen ? " · Hide" : ""}`;
  const html = `<span class="btn focus-review-toggle ${urgent ? "warn" : ""}" aria-expanded="${focusReviewOpen}" data-act="${attr({ type: "local", what: "focusReview" })}">${label}</span>` +
    (focusReviewOpen ? `<div class="focus-review-copy">Use Full view below.</div>` : "");
  setHtml(els.focusReview, html);
}

// ---- input from the addon -----------------------------------------------------------------------
function regionEl(r: string): HTMLElement | null {
  return r === "list" ? els.list : r === "detail" ? els.detail : r === "tracker" ? els.tracker : r === "status" ? els.status : null;
}

function pointIn(r: string, x: number, y: number): Element | null {
  const el = regionEl(r);
  if (!el || el.style.display === "none") return null;
  const b = el.getBoundingClientRect();
  return document.elementFromPoint(b.left + x * b.width, b.top + y * b.height);
}

function toLatest() {
  follow = model?.detail.kind === "thread";
  els.detailScroll.scrollTop = els.detailScroll.scrollHeight;
  showFoot(undefined, false);
  rememberReadingPlace();
}

/** Scroll `el` by `px` (down is positive); returns what it could not take. */
function scrollBy(el: HTMLElement, px: number) {
  const before = el.scrollTop;
  el.scrollTop = before + px;
  return px - (el.scrollTop - before);
}

function onInput(ev: any) {
  if (!visible && !devInput) {
    // Never act on clicks the player can't see (the Glass is hidden or not yet aligned).
    if (ev.t === "click") bridge.log(`[glass] ignored ${ev.r} click while hidden`);
    return;
  }
  if (ev.t === "wheel") {
    if (ev.r === "detail" && model?.detail.kind === "thread" && model.detail.loading && !model.detail.entries.length) return;
    const target = ev.r === "list" ? els.listScroll : ev.r === "detail" ? els.detailScroll : ev.r === "tracker" ? els.tracker : null;
    if (!target) return;
    const px = -ev.d * 4 * parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h") || "16");
    const pre = ev.r === "detail" ? pinnedPreview() : null;
    if (pre) {
      // The pinned request reads on after the transcript: down moves the transcript first, up the request.
      // Its box is small, so one tick moves it by most of a box, never past text unread.
      const step = (n: number) => Math.sign(n) * Math.min(Math.abs(n), Math.max(12, pre.clientHeight * 0.8));
      if (px > 0) {
        const rest = scrollBy(target, px);
        if (rest) scrollBy(pre, step(rest));
      } else if (pre.scrollTop > 0) scrollBy(pre, step(px));
      else target.scrollTop += px;
      syncPinned();
    } else target.scrollTop += px;
    if (ev.r === "detail") {
      follow = model?.detail.kind === "thread" && atBottom(target);
      showFoot(undefined, model?.detail.kind === "thread" && !follow);
      rememberReadingPlace();
    }
    schedulePainted(); // the card scrolled
    return;
  }
  if (ev.t === "click") {
    const hit = pointIn(ev.r, ev.x, ev.y)?.closest("[data-act]") as HTMLElement | null;
    if (!hit) return;
    // Right-click fires only an explicit secondary action (data-act2), never falling back to primary data-act.
    const raw = ev.b === "R" ? hit.dataset.act2 : hit.dataset.act;
    if (!raw) return;
    hit.classList.add("pressed");
    setTimeout(() => hit.classList.remove("pressed"), 160);
    const act = JSON.parse(raw);
    if (act.type === "local") {
      if (act.what === "focusReview") { focusReviewOpen = !focusReviewOpen; render(); }
      if (act.what === "details") { detailsOpen = !detailsOpen; render(); }
      if (act.what === "notes") { notesOpen = !notesOpen; render(); }
      if (act.what === "notesPage") { notesPage = act.page; render(); }
      if (act.what === "openUpdate") {
        notesOpen = false;
        pendingJump = { thread: act.thread, entry: act.entry };
        bridge.action({ type: "select", id: act.thread, entry: act.entry });
      }
      if (act.what === "bottom") toLatest();
      if (act.what === "reveal") {
        const id = (hit.closest(".entry") as HTMLElement | null)?.dataset.id;
        if (id && blurOn()) reveal(id);
      }
      return;
    }
    if (act.type === "approvalPreview" || (["more", "retryHistory"].includes(act.type) && model?.detail.kind === "thread" && model.detail.entries.length)) {
      follow = false;
      restorePlace = currentReadingPlace(); // Keep the text being read in place through expansion/recovery.
    }
    const isGrant = (GRANTS.has(act.type) || act.type === "copyReply") && act.decision !== "deny";
    const canEchoHandle =
      ev.b !== "R" &&
      typeof ev.handle === "string" &&
      ev.handle.length > 0 &&
      (!isGrant || (!hit.closest(".card.tail-unseen") && isTopmostFivePoint(hit, hit.getBoundingClientRect())));
    bridge.action(canEchoHandle ? { ...act, clickHandle: ev.handle } : act);
  }
}

// ---- wiring -------------------------------------------------------------------------------------
// Layouts can arrive ~120 times a second while a frame is dragged: apply the newest once per paint.
let layoutFrame = 0;
bridge.on("layout", (l: Layout) => {
  // Capture before changing header height or pane geometry. A layout must never turn a reader
  // into a follower or discard expanded entries/loaded history merely because focus toggled.
  const modeChanged = !!layout?.focus !== !!l.focus;
  const resized = layout?.detail?.[2] !== l.detail?.[2] || layout?.detail?.[3] !== l.detail?.[3];
  if ((modeChanged || resized) && !follow && !restorePlace) restorePlace = currentReadingPlace();
  layout = l;
  if (modeChanged) {
    focusReviewOpen = false;
    render();
  }
  if (!layoutFrame)
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      applyLayout(true);
    });
});
bridge.on("model", (m: RenderModel) => {
  model = m;
  if (m.providers) PROVIDERS = m.providers;
  render(); // render() calls applyLayout()
});
bridge.on("input", onInput);
bridge.on("approve", (a: { byClick?: unknown; key?: unknown }) => {
  approve = { byClick: a?.byClick === true, key: typeof a?.key === "string" ? a.key : "" };
  render();
});
bridge.on("vis", (v: { visible: boolean; devInput?: boolean }) => {
  visible = v.visible;
  devInput = !!v.devInput;
  document.body.classList.toggle("hidden", !visible);
  applyLayout();
});
window.addEventListener("resize", () => applyLayout());

// ---- audio: the six synthesized cues (shared/cues.ts; no assets) ----------------
// Main sends { kind, volume } (volume 0..1, cfg.soundVolume / 100); an older main sends the bare cue
// name, played at the default volume. Anything else is ignored. The context is built on the first cue.
let audio: AudioContext | null = null;
bridge.on("sound", (p: unknown) => {
  const { kind, volume } = (typeof p === "string" ? { kind: p } : (p ?? {})) as { kind?: unknown; volume?: unknown };
  if (typeof kind !== "string" || !(CUES as readonly string[]).includes(kind)) return;
  playCue((audio ??= new AudioContext()), kind as Cue, typeof volume === "number" && Number.isFinite(volume) ? volume : DEFAULT_CUE_VOLUME);
});

// ---- helpers ------------------------------------------------------------------------------------
/** Escape, colouring unified-diff style +/- lines when the text looks like a diff. */
function diffHtml(text: string): string {
  const lines = text.split("\n");
  const looksDiff = lines.filter((l) => /^[+-]/.test(l)).length >= Math.min(2, lines.length);
  if (!looksDiff) return esc(text);
  return lines
    .map((l) =>
      l.startsWith("+") && !l.startsWith("+++")
        ? `<span class="d-add">${esc(l)}</span>`
        : l.startsWith("-") && !l.startsWith("---")
          ? `<span class="d-del">${esc(l)}</span>`
          : l.startsWith("@@")
            ? `<span class="d-hunk">${esc(l)}</span>`
            : esc(l),
    )
    .join("\n");
}

function md(text: string, streaming = false): string {
  if (!streaming) {
    const cached = mdHtmlCache.get(text);
    if (cached !== undefined) return cached;
  }
  highlightCode = !streaming;
  try {
    // Text only: an agent's reply never paints pictures, plays media, or draws anything that covers or
    // passes for the Glass's own controls (forms, dialogs, popovers, positioned or hidden content).
    const html = DOMPurify.sanitize(marked.parse(text, { async: false }) as string, { ALLOW_DATA_ATTR: false, FORBID_ATTR: NO_ATTR, FORBID_TAGS: NO_TAGS });
    if (!streaming) mdHtmlCache.set(text, html);
    return html;
  } catch {
    return esc(text);
  } finally {
    highlightCode = true;
  }
}
// Marked emits none of these for what Familiar renders (its task-list <input> is replaced above).
const NO_TAGS = ["img", "svg", "picture", "video", "audio", "source", "track", "image", "canvas", "math",
  "dialog", "input", "button", "form", "select", "option", "textarea", "details", "summary"];
const NO_ATTR = ["style", "id", "name", "hidden", "open", "popover", "popovertarget", "background", "src", "srcset"];
function esc(s: string) {
  return (s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
function approvalText(a: string | undefined, agent: string) {
  return { approved: "Approved", always: alwaysLabel(agent).done, denied: "Denied", expired: "Request expired. The agent no longer waits for this; send a message to retry." }[a ?? ""] ?? "";
}
