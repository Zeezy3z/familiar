// The shipped defaults carry no one's machine: no project roots, only generic exclusions.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, peekConfig } from "../src/hub/config";

describe("DEFAULT_CONFIG", () => {
  it("offers no project roots until the user adds some", () => {
    expect(DEFAULT_CONFIG.projectRoots).toEqual([]);
    expect(DEFAULT_CONFIG.projects).toEqual([]);
  });

  it("excludes only generic folders, never an absolute or personal path", () => {
    // An allowlist rather than a denylist: naming private folders here would publish them.
    const generic = ["\\node_modules", "\\.git\\", "\\appdata\\local\\temp", "\\$recycle.bin"];
    expect(DEFAULT_CONFIG.exclude.length).toBeGreaterThan(0);
    for (const e of DEFAULT_CONFIG.exclude) {
      expect(generic, e).toContain(e);
      expect(e, e).not.toMatch(/^[a-z]:|^\\\\|^\/|dev|archive|migration/i);
    }
    // The one drive path is Blizzard's standard install location, not a user folder.
    expect(DEFAULT_CONFIG.wowRoot).toBe("C:\\Program Files (x86)\\World of Warcraft");
    expect(JSON.stringify({ ...DEFAULT_CONFIG, wowRoot: undefined })).not.toContain("C:\\\\");
  });

  it("plays cues at volume 70 of 100 until the player picks another", () => {
    expect(DEFAULT_CONFIG.soundVolume).toBe(70);
  });

  it("peekConfig caches unchanged config.json reads by mtime+size and refreshes on edits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-cfg-"));
    const before = process.env.APPDATA;
    process.env.APPDATA = tmp;
    try {
      const dir = path.join(tmp, "Familiar");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "config.json");
      const fixed = new Date(1_700_000_000_000);
      fs.writeFileSync(file, '{"soundVolume":42}');
      fs.utimesSync(file, fixed, fixed);
      expect(peekConfig().soundVolume).toBe(42);
      // Same mtime + size -> served from cache without re-reading disk.
      fs.writeFileSync(file, '{"soundVolume":99}');
      fs.utimesSync(file, fixed, fixed);
      expect(peekConfig().soundVolume).toBe(42);
      // Changing size or mtime invalidates the cache immediately.
      fs.writeFileSync(file, '{"soundVolume":88,"codexExe":"C:\\\\bin\\\\codex.exe"}');
      expect(peekConfig().soundVolume).toBe(88);
    } finally {
      if (before === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = before;
    }
  });
});
