// What the Claude desktop app knows about its Code-tab sessions, read from its own plain-JSON files:
//   %APPDATA%\Claude\claude-code-sessions\<account>\<org>\local_<id>.json, or for the Store app
//   %LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\... (title, archived, starred,
//     scheduled-task runs, the project a worktree session belongs to)
//   ~/.claude/sessions/<pid>.json  (sessions whose process is alive right now, and whether busy)
// Read-only. Never touch the *.key files next to the pid files.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Mode } from "./types";

export interface DesktopSession {
  /** Desktop id (local_…). */
  id: string;
  /** Transcript id in ~/.claude/projects — the Agent SDK's sessionId. */
  cliSessionId: string;
  title?: string;
  archived: boolean;
  starred: boolean;
  scheduled: boolean;
  /** The repo a worktree session was started from (zone), when it differs from cwd. */
  originCwd?: string;
  lastActivityAt?: number;
  completedTurns?: number;
  /** The session's permission mode as a game mode (see gameMode). */
  mode?: Mode;
}

const cache = new Map<string, { mtimeMs: number; rec: DesktopSession | null }>();
const IO_CONCURRENCY = 16;

async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Desktop records keyed by cliSessionId. Files are re-parsed only when they change. When a session
 * has records in more than one root, the most recently active one wins. */
export function readDesktopSessions(roots: string | string[] = defaultRoots()): Map<string, DesktopSession> {
  const out = new Map<string, DesktopSession>();
  const seen = new Set<string>();
  for (const file of (Array.isArray(roots) ? roots : [roots]).flatMap(sessionFiles)) {
    if (seen.has(file)) continue;
    seen.add(file);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      cache.delete(file);
      continue;
    }
    let hit = cache.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs) {
      hit = { mtimeMs: st.mtimeMs, rec: parse(file) };
      cache.set(file, hit);
    }
    const prev = hit.rec && out.get(hit.rec.cliSessionId);
    if (hit.rec && (!prev || (hit.rec.lastActivityAt ?? 0) > (prev.lastActivityAt ?? 0))) out.set(hit.rec.cliSessionId, hit.rec);
  }
  for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
  return out;
}

/** Async version of `readDesktopSessions` for periodic discovery without blocking the main thread. */
export async function readDesktopSessionsAsync(roots?: string | string[]): Promise<Map<string, DesktopSession>> {
  const rootList = roots === undefined ? await defaultRootsAsync() : Array.isArray(roots) ? roots : [roots];
  const nested = await mapBounded(rootList, IO_CONCURRENCY, sessionFilesAsync);
  const seen = new Set<string>();
  const files: string[] = [];
  for (const file of nested.flat()) {
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  const records = await mapBounded(files, IO_CONCURRENCY, async (file): Promise<DesktopSession | null> => {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      cache.delete(file);
      return null;
    }
    let hit = cache.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs) {
      let raw: string;
      try {
        raw = await fs.promises.readFile(file, "utf8");
      } catch {
        cache.delete(file);
        return null;
      }
      hit = { mtimeMs: st.mtimeMs, rec: parseContent(file, raw) };
      cache.set(file, hit);
    }
    return hit.rec;
  });
  const out = new Map<string, DesktopSession>();
  for (const rec of records) {
    if (!rec) continue;
    const prev = out.get(rec.cliSessionId);
    if (!prev || (rec.lastActivityAt ?? 0) > (prev.lastActivityAt ?? 0)) out.set(rec.cliSessionId, rec);
  }
  for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
  return out;
}

/** Claude sessions open right now in a desktop-app tab or a terminal (their process is alive),
 * by transcript id, and whether each is working. SDK runs (Familiar's own quests) count only with
 * `withSdk`. */
export function readLiveSessions(dir = path.join(os.homedir(), ".claude", "sessions"), withSdk = false): Map<string, { busy: boolean }> {
  const live = new Map<string, { busy: boolean }>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return live;
  }
  for (const n of names) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (typeof j?.sessionId !== "string" || (!withSdk && /^sdk/i.test(String(j.entrypoint ?? "")))) continue;
      if (pidAlive(Number(j.pid))) live.set(j.sessionId, { busy: j.status === "busy" || !!live.get(j.sessionId)?.busy });
    } catch {
      /* being rewritten */
    }
  }
  return live;
}

/** Async version of `readLiveSessions` for periodic discovery; never reads `*.key` files. */
export async function readLiveSessionsAsync(dir = path.join(os.homedir(), ".claude", "sessions"), withSdk = false): Promise<Map<string, { busy: boolean }>> {
  const live = new Map<string, { busy: boolean }>();
  let names: string[] = [];
  try {
    names = (await fs.promises.readdir(dir)).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return live;
  }
  const rows = await mapBounded(names, IO_CONCURRENCY, async (n) => {
    try {
      const j = JSON.parse(await fs.promises.readFile(path.join(dir, n), "utf8"));
      if (typeof j?.sessionId !== "string" || (!withSdk && /^sdk/i.test(String(j.entrypoint ?? "")))) return null;
      if (!pidAlive(Number(j.pid))) return null;
      return { sessionId: j.sessionId as string, busy: j.status === "busy" };
    } catch {
      return null;
    }
  });
  for (const r of rows) {
    if (!r) continue;
    live.set(r.sessionId, { busy: r.busy || !!live.get(r.sessionId)?.busy });
  }
  return live;
}

/** Transcript ids of Claude sessions whose process is alive and working right now. */
export function readBusySessions(dir?: string): Set<string> {
  return new Set([...readLiveSessions(dir)].filter(([, s]) => s.busy).map(([id]) => id));
}

/** Where the desktop app keeps its records. The Windows app is a Store (MSIX) package: what it writes
 * to %APPDATA% really lands in its package cache, which only the package itself sees at %APPDATA%.
 * Familiar runs outside the package, so it reads the package cache directly, plus the classic path. */
export function defaultRoots(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const appData = env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roots = [path.join(appData, "Claude", "claude-code-sessions")];
  const packages = path.join(localAppData, "Packages");
  try {
    for (const d of fs.readdirSync(packages, { withFileTypes: true }))
      if (d.isDirectory() && /^Claude_[a-z0-9]+$/i.test(d.name))
        roots.push(path.join(packages, d.name, "LocalCache", "Roaming", "Claude", "claude-code-sessions"));
  } catch {
    /* no Store packages */
  }
  return roots;
}

export async function defaultRootsAsync(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<string[]> {
  const appData = env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const roots = [path.join(appData, "Claude", "claude-code-sessions")];
  const packages = path.join(localAppData, "Packages");
  try {
    for (const d of await fs.promises.readdir(packages, { withFileTypes: true }))
      if (d.isDirectory() && /^Claude_[a-z0-9]+$/i.test(d.name))
        roots.push(path.join(packages, d.name, "LocalCache", "Roaming", "Claude", "claude-code-sessions"));
  } catch {
    /* no Store packages */
  }
  return roots;
}

function sessionFiles(root: string): string[] {
  const files: string[] = [];
  const dirs = (p: string) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name));
    } catch {
      return [];
    }
  };
  for (const acct of dirs(root))
    for (const org of dirs(acct)) {
      try {
        for (const n of fs.readdirSync(org)) if (/^local_.*\.json$/.test(n)) files.push(path.join(org, n));
      } catch {
        /* gone */
      }
    }
  return files;
}

async function sessionFilesAsync(root: string): Promise<string[]> {
  const dirs = async (p: string): Promise<string[]> => {
    try {
      return (await fs.promises.readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name));
    } catch {
      return [];
    }
  };
  const accts = await dirs(root);
  const orgs = (await mapBounded(accts, IO_CONCURRENCY, dirs)).flat();
  const perOrg = await mapBounded(orgs, IO_CONCURRENCY, async (org) => {
    try {
      return (await fs.promises.readdir(org)).filter((n) => /^local_.*\.json$/.test(n)).map((n) => path.join(org, n));
    } catch {
      return [];
    }
  });
  return perOrg.flat();
}

function parseContent(file: string, raw: string): DesktopSession | null {
  try {
    const j = JSON.parse(raw);
    if (typeof j?.cliSessionId !== "string" || !j.cliSessionId) return null;
    return {
      id: String(j.sessionId ?? path.basename(file, ".json")),
      cliSessionId: j.cliSessionId,
      title: typeof j.title === "string" && j.title.trim() ? j.title.trim() : undefined,
      archived: j.isArchived === true,
      starred: j.isStarred === true,
      scheduled: !!j.scheduledTaskId,
      originCwd: typeof j.originCwd === "string" && j.originCwd && j.originCwd !== j.cwd ? j.originCwd : undefined,
      lastActivityAt: typeof j.lastActivityAt === "number" ? j.lastActivityAt : undefined,
      completedTurns: typeof j.completedTurns === "number" ? j.completedTurns : undefined,
      mode: gameMode(j.permissionMode),
    };
  } catch {
    return null;
  }
}

function parse(file: string): DesktopSession | null {
  try {
    return parseContent(file, fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** A desktop session's permission mode as a Familiar mode. The game only reaches Ask first and Plan
 * only, so plan stays and every other mode (accept edits, auto, bypass, don't ask, unknown) becomes
 * Ask first; no recorded mode leaves the default. */
function gameMode(permissionMode: unknown): Mode | undefined {
  if (typeof permissionMode !== "string" || !permissionMode) return undefined;
  return permissionMode === "plan" ? "plan" : "ask";
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}
