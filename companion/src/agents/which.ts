// Find an executable on PATH the way the Windows shell would (PATHEXT), without running a shell.
import * as fs from "node:fs";
import * as path from "node:path";

export type CommandResolver = (cmd: string) => string | null;

function pathExts(): string[] {
  return process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map((e) => e.toLowerCase())
    : [""];
}

function searchDirs(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const ci = process.platform === "win32";
  for (const raw of [...(process.env.PATH ?? "").split(path.delimiter), ...installDirs()]) {
    if (!raw) continue;
    const dir = raw.replace(/^"|"$/g, "");
    if (!dir) continue;
    const key = ci ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function candidateNames(cmd: string, exts: string[]): string[] {
  return path.extname(cmd) ? [cmd] : [...exts.map((e) => cmd + e), cmd];
}

export function resolveCommand(cmd: string): string | null {
  if (!cmd) return null;
  const exts = pathExts();
  if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    const resolved = path.resolve(cmd);
    const list = path.extname(resolved) ? [resolved] : [...exts.map((e) => resolved + e), resolved];
    return list.find(isFile) ?? null;
  }
  const names = candidateNames(cmd, exts);
  // PATH as Familiar was started with, plus where installers put CLIs (so an agent installed while
  // Familiar runs is found without a restart).
  for (const dir of searchDirs()) {
    if (!isDir(dir)) continue;
    for (const name of names) {
      const hit = path.join(dir, name);
      if (isFile(hit)) return hit;
    }
  }
  return null;
}

/** Build a single-scan command resolver sharing PATH directory listings across multiple lookups. */
export function createCommandResolver(): CommandResolver {
  const exts = pathExts();
  const dirs = searchDirs();
  const ci = process.platform === "win32";
  const dirCache = new Map<string, Set<string> | null>();

  const entriesFor = (dir: string): Set<string> | null => {
    let cached = dirCache.get(dir);
    if (cached !== undefined) return cached;
    try {
      const raw = fs.readdirSync(dir);
      cached = new Set(ci ? raw.map((f) => f.toLowerCase()) : raw);
    } catch {
      cached = null;
    }
    dirCache.set(dir, cached);
    return cached;
  };

  return (cmd: string): string | null => {
    if (!cmd) return null;
    if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
      const resolved = path.resolve(cmd);
      const list = path.extname(resolved) ? [resolved] : [...exts.map((e) => resolved + e), resolved];
      return list.find(isFile) ?? null;
    }
    const names = candidateNames(cmd, exts);
    for (const dir of dirs) {
      const entries = entriesFor(dir);
      if (!entries) continue;
      for (const name of names) {
        if (!entries.has(ci ? name.toLowerCase() : name)) continue;
        const hit = path.join(dir, name);
        if (isFile(hit)) return hit;
      }
    }
    return null;
  };
}

function isFile(p: string) {
  return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
}

function isDir(p: string) {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

function installDirs(): string[] {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roaming = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  return [
    path.join(local, "Microsoft", "WinGet", "Links"),
    path.join(home, ".grok", "bin"),
    path.join(local, "hermes", "bin"),
    path.join(roaming, "npm"),
    path.join(home, ".local", "bin"),
  ];
}
