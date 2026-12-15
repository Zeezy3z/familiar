// Runs the real addon Lua files inside fengari (Lua 5.3 in JS) with a tiny WoW shim, so codec
// logic is tested exactly as shipped. WoW is Lua 5.1; we avoid 5.3-only syntax in the addon and
// shim `bit` here.
import * as fs from "node:fs";
import * as path from "node:path";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fengari = require("fengari");
const { lua, lauxlib, lualib, to_luastring } = fengari;

export const ADDON_DIR = path.resolve(__dirname, "../../addon/Familiar");

const PRELUDE = `
bit = {
  bxor = function(a, b) return math.tointeger(a) ~ math.tointeger(b) end,
  band = function(a, b) return math.tointeger(a) & math.tointeger(b) end,
  bor = function(a, b) return math.tointeger(a) | math.tointeger(b) end,
  lshift = function(a, n) return math.tointeger(a) << n end,
  rshift = function(a, n) return math.tointeger(a) >> n end,
}
unpack = table.unpack
NS = {}
function loadAddonFile(path)
  local f = assert(loadfile(path))
  return f("Familiar", NS)
end
`;

type CachedChunk = { mtimeMs?: number; source: string; bytecode: Uint8Array; nameBytes: Uint8Array };
const chunkCache = new Map<string, CachedChunk>();
const preludeKey = "__prelude__";
const preludeNameBytes = to_luastring("=prelude");

function loadSourceOrCached(L: any, key: string, source: string, nameBytes: Uint8Array, mtimeMs?: number) {
  const hit = chunkCache.get(key);
  if (hit && hit.source === source && (mtimeMs === undefined || hit.mtimeMs === mtimeMs)) {
    if (lauxlib.luaL_loadbuffer(L, hit.bytecode, hit.bytecode.length, hit.nameBytes) !== lua.LUA_OK) {
      const err = lua.lua_tojsstring(L, -1);
      lua.lua_pop(L, 1);
      throw new Error("Lua error: " + err);
    }
    return;
  }
  const srcBytes = to_luastring(source);
  if (lauxlib.luaL_loadbuffer(L, srcBytes, srcBytes.length, nameBytes) !== lua.LUA_OK) {
    const err = lua.lua_tojsstring(L, -1);
    lua.lua_pop(L, 1);
    throw new Error("Lua error: " + err);
  }
  // Cache compiled Lua 5.3 bytecode via string.dump so subsequent LuaVMs skip lexing/parsing.
  lua.lua_getglobal(L, to_luastring("string"));
  lua.lua_getfield(L, -1, to_luastring("dump"));
  lua.lua_pushvalue(L, -3);
  if (lua.lua_pcall(L, 1, 1, 0) === lua.LUA_OK) {
    const raw = lua.lua_tolstring(L, -1);
    if (raw) chunkCache.set(key, { mtimeMs, source, bytecode: Uint8Array.from(raw), nameBytes });
  }
  lua.lua_pop(L, 2); // pop dumped string + `string` table, leaving compiled chunk on top
}

function readCachedFile(filePath: string): { source: string; mtimeMs: number; nameBytes: Uint8Array } {
  const mtimeMs = fs.statSync(filePath).mtimeMs;
  const hit = chunkCache.get(filePath);
  if (hit && hit.mtimeMs === mtimeMs) return { source: hit.source, mtimeMs, nameBytes: hit.nameBytes };
  const source = fs.readFileSync(filePath, "utf8");
  return { source, mtimeMs, nameBytes: to_luastring("@" + filePath) };
}

export class LuaVM {
  L: any;
  constructor() {
    this.L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(this.L);
    const L = this.L;
    const top = lua.lua_gettop(L);
    loadSourceOrCached(L, preludeKey, PRELUDE, preludeNameBytes);
    if (lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) {
      const err = lua.lua_tojsstring(L, -1);
      lua.lua_settop(L, top);
      throw new Error("Lua error: " + err);
    }
    lua.lua_settop(L, top);
  }
  run(code: string): string {
    const L = this.L;
    const top = lua.lua_gettop(L);
    if (lauxlib.luaL_loadstring(L, to_luastring(code)) !== lua.LUA_OK || lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) {
      const err = lua.lua_tojsstring(L, -1);
      lua.lua_settop(L, top);
      throw new Error("Lua error: " + err);
    }
    const out = lua.lua_isnil(L, -1) ? "" : lua.lua_tojsstring(L, -1);
    lua.lua_settop(L, top);
    return out;
  }
  runFile(filePath: string): string {
    const p = path.resolve(filePath).replace(/\\/g, "/");
    if (!fs.existsSync(p)) throw new Error("missing " + p);
    const L = this.L;
    const top = lua.lua_gettop(L);
    const { source, mtimeMs, nameBytes } = readCachedFile(p);
    loadSourceOrCached(L, p, source, nameBytes, mtimeMs);
    if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) {
      const err = lua.lua_tojsstring(L, -1);
      lua.lua_settop(L, top);
      throw new Error("Lua error: " + err);
    }
    const out = lua.lua_isnil(L, -1) ? "" : lua.lua_tojsstring(L, -1);
    lua.lua_settop(L, top);
    return out;
  }
  loadAddon(...files: string[]) {
    const L = this.L;
    const top = lua.lua_gettop(L);
    const addonName = to_luastring("Familiar");
    const nsGlobal = to_luastring("NS");
    for (const f of files) {
      const p = path.join(ADDON_DIR, f).replace(/\\/g, "/");
      if (!fs.existsSync(p)) throw new Error("missing " + p);
      const { source, mtimeMs, nameBytes } = readCachedFile(p);
      loadSourceOrCached(L, p, source, nameBytes, mtimeMs);
      lua.lua_pushstring(L, addonName);
      lua.lua_getglobal(L, nsGlobal);
      if (lua.lua_pcall(L, 2, 0, 0) !== lua.LUA_OK) {
        const err = lua.lua_tojsstring(L, -1);
        lua.lua_settop(L, top);
        throw new Error("Lua error: " + err);
      }
    }
    lua.lua_settop(L, top);
  }
}
