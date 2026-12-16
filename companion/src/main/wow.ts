// WoW install discovery, addon installation (junction to this repo, or a marked copy from the
// installed app) and the saved status (FamiliarSync) the addon loads at login / reload.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Config, writeFileAtomic } from "../hub/config";
import { FONT_MAX, FONT_MIN, Hub } from "../hub/hub";

export const DEFAULT_WOW_ROOT = "C:\\Program Files (x86)\\World of Warcraft";
const CONFIG_HINT = "Set wowRoot/wowFlavor in %APPDATA%\\Familiar\\config.json";

export interface WowInstall {
  root: string;
  flavor: string;
  dir: string;
  addons: string;
  /** Battle.net product from `.flavor.info` (e.g. `wow_classic_beta`). */
  product?: string;
  /** Client version from the root's `.build.info` (e.g. `1.60.2.70500`). */
  version?: string;
  /** Interface number the client expects, computed from `version`. */
  iface?: number;
  source: "running" | "config" | "build.info";
}

export interface FlavorInfo {
  root: string;
  flavor: string;
  dir: string;
  product?: string;
  version?: string;
}

export interface WowProbe {
  install: WowInstall | null;
  roots: string[];
  flavors: FlavorInfo[];
  error?: string;
}

/** `## Interface:` numbers of a toc (comma lists allowed). */
export function tocInterfaces(tocPath: string): number[] {
  let text = "";
  try {
    text = fs.readFileSync(tocPath, "utf8");
  } catch {
    return [];
  }
  const m = /^## Interface:\s*(.+?)\s*$/m.exec(text);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

/** `<root>\.build.info`: pipe-delimited with a header row (`Version!STRING:0`, `Product!STRING:0`, ...). */
export function readBuildInfo(root: string): Map<string, { version: string }> {
  const out = new Map<string, { version: string }>();
  let text = "";
  try {
    text = fs.readFileSync(path.join(root, ".build.info"), "utf8");
  } catch {
    return out;
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return out;
  const header = lines[0].split("|").map((h) => h.split("!")[0].trim());
  const iv = header.indexOf("Version");
  const ip = header.indexOf("Product");
  if (iv < 0 || ip < 0) return out;
  for (const line of lines.slice(1)) {
    const cols = line.split("|");
    const product = cols[ip]?.trim();
    const version = cols[iv]?.trim();
    if (product && version && !out.has(product)) out.set(product, { version });
  }
  return out;
}

/** `<flavor dir>\.flavor.info`: line 2 is the product (`wow_classic_beta`). */
export function readFlavorInfo(dir: string): string | null {
  try {
    const line = fs.readFileSync(path.join(dir, ".flavor.info"), "utf8").split(/\r?\n/)[1]?.trim();
    return line || null;
  } catch {
    return null;
  }
}

/** `a.b.c[.build]` -> a*10000 + b*100 + c (1.60.2 -> 16002). */
export function ifaceOf(version: string | undefined): number | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return undefined;
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}

function hasInterface(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, "Interface")).isDirectory();
  } catch {
    return false;
  }
}

function flavorInfo(root: string, flavor: string, build?: Map<string, { version: string }>): FlavorInfo {
  const dir = path.join(root, flavor);
  const product = readFlavorInfo(dir) ?? undefined;
  const version = product ? (build ?? readBuildInfo(root)).get(product)?.version : undefined;
  return { root, flavor, dir, product, version };
}

function toInstall(f: FlavorInfo, source: WowInstall["source"]): WowInstall {
  return { root: f.root, flavor: f.flavor, dir: f.dir, addons: path.join(f.dir, "Interface", "AddOns"), product: f.product, version: f.version, iface: ifaceOf(f.version), source };
}

function listFlavors(root: string): FlavorInfo[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root).filter((d) => /^_.+_$/.test(d) && hasInterface(path.join(root, d)));
  } catch {
    return [];
  }
  const build = readBuildInfo(root);
  return names.map((f) => flavorInfo(root, f, build));
}

const isForeverVersion = (v?: string) => {
  const m = /^(\d+)\.(\d+)\./.exec(v ?? "");
  return !!m && Number(m[1]) === 1 && Number(m[2]) >= 60;
};

/** The Forever client among `flavors`: folder name, then product, then version, then the old beta folder. */
function pickForever(flavors: FlavorInfo[]): FlavorInfo | undefined {
  return (
    flavors.find((f) => f.flavor.toLowerCase() === "_forever_") ??
    flavors.find((f) => /forever|camelot/i.test(f.product ?? "")) ??
    flavors.find((f) => isForeverVersion(f.version)) ??
    flavors.find((f) => f.flavor.toLowerCase() === "_classic_beta_")
  );
}

const found = (flavors: FlavorInfo[]) => (flavors.length ? `found: ${flavors.map((f) => f.flavor).join(", ")}` : "found no client folders");

/**
 * Find the WoW: Forever client. Order: the running game's folder, an explicit `wowRoot`+`wowFlavor`
 * (an error if that folder is missing, never a guess), then the Forever flavor under `wowRoot` and
 * the default install root. Other flavors (`_retail_`, `_anniversary_`) are never picked.
 */
export function findWowInstall(cfg: Config, runningExePath?: string, opts: { defaultRoot?: string } = {}): WowProbe {
  const defaultRoot = opts.defaultRoot ?? DEFAULT_WOW_ROOT;
  if (runningExePath) {
    const dir = path.dirname(runningExePath);
    if (hasInterface(dir)) {
      const root = path.dirname(dir);
      const fi = flavorInfo(root, path.basename(dir));
      // Only a Forever client counts: a retail or Anniversary window must never become the install.
      if (pickForever([fi])) return { install: toInstall(fi, "running"), roots: [root], flavors: [] };
    }
  }
  const roots = [...new Set([cfg.wowRoot, defaultRoot].filter((r) => !!r))];
  if (cfg.wowFlavor) {
    const root = cfg.wowRoot || defaultRoot;
    const dir = path.join(root, cfg.wowFlavor);
    const flavors = listFlavors(root);
    if (hasInterface(dir)) return { install: toInstall(flavorInfo(root, cfg.wowFlavor), "config"), roots: [root], flavors };
    return { install: null, roots: [root], flavors, error: `wowFlavor '${cfg.wowFlavor}' not found under ${root}; ${found(flavors)}. ${CONFIG_HINT}.` };
  }
  const flavors = roots.flatMap(listFlavors);
  if (!flavors.length) return { install: null, roots, flavors, error: `World of Warcraft not found under ${roots.join(" or ")}. ${CONFIG_HINT}.` };
  const best = pickForever(flavors);
  if (!best) return { install: null, roots, flavors, error: `No WoW: Forever client under ${roots.join(" or ")} (${found(flavors)}). Install Forever in Battle.net, or set wowRoot/wowFlavor in %APPDATA%\\Familiar\\config.json.` };
  return { install: toInstall(best, "build.info"), roots, flavors };
}

export interface InterfaceCheck {
  level: "ok" | "warn";
  text: string;
}

/** Does the addon's `## Interface:` list cover the detected client? */
export function interfaceCheck(install: WowInstall, tocIfaces: number[]): InterfaceCheck {
  const list = tocIfaces.join(", ");
  const ver = install.version?.split(".").slice(0, 3).join(".");
  if (!install.iface) return { level: "warn", text: `client version unknown (no .build.info row for ${install.flavor}); addon lists ${list}. If WoW marks Familiar out of date, tick "Load out of date AddOns".` };
  if (tocIfaces.includes(install.iface)) return { level: "ok", text: `client ${ver} = ${install.iface}, addon lists ${list} -> OK` };
  return { level: "warn", text: `This client is ${ver} (interface ${install.iface}); the Familiar addon lists ${list}. WoW will call it out of date: tick "Load out of date AddOns" in the AddOns list, or update Familiar.` };
}

export interface InstallResult {
  ok: boolean;
  changed: boolean;
  messages: string[];
}

/** Compare folders; either may be a junction target (`\??\C:\...`) or no longer exist. */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => {
    p = p.replace(/^\\\\\?\\|^\\\?\?\\/, "");
    try {
      p = fs.realpathSync.native(p);
    } catch {
      p = path.resolve(p);
    }
    return p.replace(/[\\/]+$/, "").toLowerCase();
  };
  return norm(a) === norm(b);
}

/** Link mode: junction to `repoAddonDir`, re-pointing a stale or broken junction or replacing our
 * marked copy; any other real folder is left alone. */
function linkAddon(link: string, repoAddonDir: string, messages: string[]): boolean {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(link); // never follows the link: a dangling junction still shows up
  } catch {
    /* nothing there */
  }
  if (st?.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(link);
    } catch {
      /* unreadable reparse point */
    }
    if (target && fs.existsSync(link) && sameDir(target, repoAddonDir)) return false;
    fs.unlinkSync(link);
    messages.push(target && fs.existsSync(target) ? `Re-pointed Familiar link (was ${target}).` : "Removed a broken Familiar link.");
  } else if (st?.isDirectory() && readMarker(link)) {
    // The installed app's copy (copy mode): a source run takes over with its live link.
    fs.rmSync(link, { recursive: true, force: true });
    messages.push("Replaced the installed app's Familiar copy with a link.");
  } else if (st) {
    messages.push("Interface/AddOns/Familiar is a real folder; leaving it alone (remove it to use the live repo copy).");
    return false;
  }
  fs.symlinkSync(repoAddonDir, link, "junction");
  messages.push(`Linked ${link} -> ${repoAddonDir}`);
  return true;
}

/** Marks Interface/AddOns/Familiar as a copy the installed companion made (copy mode). */
export const MANAGED_MARKER = ".familiar-managed";

/** What a copy holds: the TOC's ## Version, and a digest of every file (any change recopies). */
function addonStamp(dir: string): { version: string; digest: string } {
  const hash = createHash("sha256");
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (r !== MANAGED_MARKER) hash.update(r + "\0").update(fs.readFileSync(path.join(dir, r))).update("\0");
    }
  };
  walk("");
  const toc = fs.readFileSync(path.join(dir, "Familiar.toc"), "utf8");
  return { version: /^## Version:\s*(\S+)/m.exec(toc)?.[1] ?? "?", digest: hash.digest("hex") };
}

function readMarker(dir: string): { version?: string; digest?: string } | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANAGED_MARKER), "utf8"));
    return m && typeof m === "object" ? m : null;
  } catch {
    return null;
  }
}

/** Copy mode: replace a junction (from a source run) or an outdated marked copy with a fresh copy;
 * a folder without our marker (addon manager, manual install) is never touched. */
function copyAddon(target: string, srcDir: string, messages: string[]): boolean {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(target);
  } catch {
    /* nothing there */
  }
  const stamp = addonStamp(srcDir);
  let old: ReturnType<typeof readMarker> = null;
  if (st && !st.isSymbolicLink()) {
    old = st.isDirectory() ? readMarker(target) : null;
    if (!old) {
      messages.push("Interface/AddOns/Familiar was not installed by Familiar (an addon manager or a manual copy); leaving it alone. Remove it to let Familiar install its own copy.");
      return false;
    }
    if (old.digest === stamp.digest) return false;
  }
  // Build the new copy beside the old one, then swap, so a failure never leaves half an addon.
  const next = target + ".familiar-new";
  fs.rmSync(next, { recursive: true, force: true });
  fs.cpSync(srcDir, next, { recursive: true });
  fs.writeFileSync(path.join(next, MANAGED_MARKER), JSON.stringify(stamp) + "\n");
  if (st?.isSymbolicLink()) fs.unlinkSync(target);
  else if (st) fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(next, target);
  if (st?.isSymbolicLink()) messages.push(`Replaced the Familiar link with a copy at ${target}`);
  else if (old) messages.push(`Updated the Familiar addon at ${target} (${old.version ?? "?"} -> ${stamp.version})`);
  else messages.push(`Copied the Familiar addon to ${target}`);
  return true;
}

/**
 * Install Interface/AddOns/Familiar and create the FamiliarSync data addon. "link" (source runs):
 * a junction to the repo's addon, so edits show on /reload. "copy" (installed app): a copy carrying
 * MANAGED_MARKER, refreshed when the installed addon changes.
 */
export function installAddon(install: WowInstall, repoAddonDir: string, mode: "link" | "copy" = "link"): InstallResult {
  const messages: string[] = [];
  let changed = false;
  try {
    fs.mkdirSync(install.addons, { recursive: true });
    const link = path.join(install.addons, "Familiar");
    changed = mode === "copy" ? copyAddon(link, repoAddonDir, messages) : linkAddon(link, repoAddonDir, messages);
    const sync = path.join(install.addons, "FamiliarSync");
    fs.mkdirSync(sync, { recursive: true });
    const toc = path.join(sync, "FamiliarSync.toc");
    // Same Interface list as the addon, so WoW treats both the same way (out of date or not).
    const ifaces = tocInterfaces(path.join(repoAddonDir, "Familiar.toc"));
    const tocText = [
      `## Interface: ${ifaces.join(", ")}`,
      "## Title: Familiar Sync",
      "## Notes: Snapshot written by the Familiar companion; loaded at login and /reload.",
      "## Group: Familiar",
      "",
      "FamiliarSync.lua",
      "",
    ].join("\n");
    if (!fs.existsSync(toc) || fs.readFileSync(toc, "utf8") !== tocText) {
      fs.writeFileSync(toc, tocText);
      changed = true;
    }
    const lua = path.join(sync, "FamiliarSync.lua");
    if (!fs.existsSync(lua)) {
      fs.writeFileSync(lua, "-- Written by the Familiar companion.\nFamiliarSyncData = nil\n");
      changed = true;
    }
    if (changed) messages.push("Addon files changed: restart WoW (new files are only seen at client start), or /reload if WoW was already restarted since install.");
    return { ok: true, changed, messages };
  } catch (e: any) {
    messages.push("Install failed: " + (e?.message ?? e));
    return { ok: false, changed, messages };
  }
}

/** Remove what installAddon created: the Familiar link or our marked copy (never another folder)
 * and FamiliarSync. */
export function uninstallAddon(install: WowInstall): string[] {
  const messages: string[] = [];
  const link = path.join(install.addons, "Familiar");
  try {
    if (fs.lstatSync(link).isSymbolicLink()) {
      fs.unlinkSync(link);
      messages.push(`Removed the Familiar link at ${link}.`);
    } else if (readMarker(link)) {
      fs.rmSync(link, { recursive: true, force: true });
      messages.push(`Removed the Familiar addon copy at ${link}.`);
    } else messages.push(`${link} is a real folder; left in place.`);
  } catch {
    /* no link */
  }
  const sync = path.join(install.addons, "FamiliarSync");
  if (fs.existsSync(sync)) {
    fs.rmSync(sync, { recursive: true, force: true });
    messages.push("Removed FamiliarSync.");
  }
  return messages;
}

// ---- native snapshot ---------------------------------------------------------------------------

/** WoW's fonts lack many Unicode glyphs; fold common punctuation to ASCII. */
const WOW_SAFE: Record<string, string> = { "…": "...", "—": "-", "–": "-", "‘": "'", "’": "'", "“": '"', "”": '"', "→": "->", "←": "<-", "•": "*", "✓": "v", "✗": "x" };

export function luaString(s: string): string {
  let out = '"';
  for (const raw of s) {
    const ch = WOW_SAFE[raw] ?? raw;
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") continue;
    else if (ch === "|") out += "||"; // WoW escape sequences: show a literal pipe
    else if (c < 32) out += "\\" + c.toString().padStart(3, "0");
    else out += ch;
  }
  return out + '"';
}

/**
 * The saved in-game copy: a timestamp and status only. No transcript and no quest titles: the file
 * sits in the WoW folder, outside Familiar's control, and the conversation lives on the Glass.
 * Every write replaces the whole file, so a copy written by an older version is gone after the first.
 */
export function buildSnapshot(hub: Hub, opts: { stopping?: boolean } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return [
    "-- Written by the Familiar companion. Do not edit; it is replaced continuously.",
    "FamiliarSyncData = {",
    `  generatedAt = ${now},`,
    // Companion clock (epoch seconds). The addon compares it with its own outbox timestamps.
    ...(opts.stopping ? [`  stoppedAt = ${now},`] : []),
    // Prompt ids the companion handled: the addon drops them from its outbox at login / reload.
    `  acked = { ${hub.acked.slice(-60).map(luaString).join(", ")} },`,
    // The control panel's Text size: the addon sizes its quest-list rows by it at login / reload.
    `  fontScale = ${luaScale(hub.cfg().fontScale)},`,
    // Provider ids the addon accepts in /fam <provider> <text> and /fam show <provider>.
    `  providers = { ${Object.keys(hub.backends).filter((id) => hub.enabled(id)).map(luaString).join(", ")} },`,
    // Saved-quests storage guidance (already free of names and message text), shown in the window.
    ...(hub.storage ? [`  notice = ${luaString(hub.storage.text)},`] : []),
    "}",
    "",
  ].join("\n");
}

/** A Lua number literal for the font scale, within the range the hub allows. */
function luaScale(s: number): string {
  return String(Number.isFinite(s) ? Math.round(Math.min(FONT_MAX, Math.max(FONT_MIN, s)) * 100) / 100 : 1);
}

export class SnapshotWriter {
  private static readonly MAX_RETRIES = 3;
  private static readonly RETRY_BASE_MS = 2000;
  private timer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private retries = 0;
  private last?: { path: string; body: string };
  constructor(private hub: Hub, private file: () => string | null, private log: (s: string) => void) {}
  schedule() {
    this.retries = 0;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.writeNow();
    }, 3000);
  }
  /** `force`: write even if nothing changed (heartbeat); `stopping`: mark the companion as closed. */
  writeNow(opts: { force?: boolean; stopping?: boolean } = {}): boolean {
    if (opts.stopping) {
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    }
    const f = this.file();
    if (!f || !fs.existsSync(path.dirname(f))) return false;
    const text = buildSnapshot(this.hub, opts);
    const body = text.replace(/generatedAt = \d+/, "");
    if (this.last?.path === f && this.last.body === body && !opts.force && !opts.stopping) return true;
    try {
      writeFileAtomic(f, text);
      this.last = { path: f, body };
      this.retries = 0;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      return true;
    } catch (e) {
      this.log("[sync] write failed: " + e);
      if (!opts.stopping && this.retries < SnapshotWriter.MAX_RETRIES && !this.retryTimer && !this.timer) {
        const delay = SnapshotWriter.RETRY_BASE_MS * (1 << this.retries);
        this.retries++;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          this.writeNow();
        }, delay);
      }
      return false;
    }
  }
}
