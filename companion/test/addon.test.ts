// Runs the real Familiar addon headlessly (fengari + test/wowmock.lua): boots it, drives the UI
// and slash commands, decodes everything it transmits over the Runestrip, and checks every widget
// method / global it touches against the WoW: Forever API surface.
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { Reassembler, symbolsToBytes, parseFrameBytes, FINDER_CELLS, frameCapacity } from "../src/link/codec";
import { ADDON_DIR, LuaVM } from "./lua";

const api = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/wow-api.json"), "utf8"));
const widget = new Set<string>([...api.widgetMethods, ...api.mixinMethods]);
const globalsApi = new Set<string>([...api.functions, ...api.luaGlobals]);

const tocFiles = fs
  .readFileSync(path.join(ADDON_DIR, "Familiar.toc"), "utf8")
  .split(/\r?\n/)
  .filter((l) => l.trim() && !l.startsWith("#"));

let vm: LuaVM;
const messages: any[] = [];
const ra = new Reassembler((_, p) => messages.push(JSON.parse(new TextDecoder().decode(p))));

function drain() {
  const out = vm.run(`
    local t = MOCK.out or {}
    MOCK.out = {}
    local parts = {}
    for i, f in ipairs(t) do parts[i] = f.cols .. ";" .. f.rows .. ";" .. f.cells end
    return table.concat(parts, "|")`);
  if (!out) return;
  for (const rec of out.split("|")) {
    const [cols, rows, list] = rec.split(";");
    const cells = list.split(",").map(Number);
    const syms = cells.slice(FINDER_CELLS);
    const bytes = symbolsToBytes(syms, frameCapacity(Number(cols), Number(rows)));
    const r = parseFrameBytes(bytes);
    expect(r.ok).toBe(true);
    if (r.ok) ra.push(r.frame);
  }
}

function advance(s: number) {
  vm.run(`MOCK.advance(${s})`);
  drain();
}

const last = (t: string) => [...messages].reverse().find((m) => m.t === t);

beforeAll(() => {
  vm = new LuaVM();
  vm.runFile(path.join(__dirname, "wowmock.lua"));
  vm.loadAddon(...tocFiles);
  vm.run(`
    local orig = NS.Link.Step
    NS.Link.Step = function(now)
      local cells, cols, rows = orig(now)
      if cells then
        MOCK.out = MOCK.out or {}
        table.insert(MOCK.out, { cols = cols, rows = rows, cells = table.concat(cells, ",") })
      end
      return cells, cols, rows
    end
    MOCK.event("ADDON_LOADED", "Familiar")
    MOCK.event("PLAYER_LOGIN")`);
  advance(3);
});

describe("Familiar addon (headless)", () => {
  it("boots, greets, and reports layout", () => {
    expect(last("hello")).toMatchObject({ t: "hello", char: "Grailz", realm: "Deathweaver", iface: 16001, addon: "0.1.0-test" });
    const l = last("layout");
    expect(l.scr).toEqual([1739, 979]);
    expect(l.panel).toBe(false);
    expect(vm.run(`return MOCK.chat[#MOCK.chat]`)).toContain("ready");
    expect(l.mini).toEqual(JSON.parse(vm.run(`return "[" .. table.concat(NS.Layout.prect(FamiliarMinimapButton), ",") .. "]"`))); // window closed
    expect(l.mini).toHaveLength(4);
  });

  it("opens the window via /fam and reports touch-surface rects", () => {
    vm.run(`SlashCmdList.FAMILIAR("")`);
    advance(1);
    const l = last("layout");
    expect(l.panel).toBe(true);
    for (const k of ["list", "detail", "status", "win"]) expect(Array.isArray(l[k]), k).toBe(true);
    expect(l.rowH).toBeGreaterThan(0);
    // The Glass glows Stop: the only button rect the addon sends.
    expect(Object.keys(l.keys)).toEqual(["stop"]);
    // No native Approve / Always / Mode buttons: approving is the Approve key (or the Glass card), modes are the PC's.
    expect(vm.run(`return tostring(NS.UI.keys.approve) .. "/" .. tostring(NS.UI.keys.always) .. "/" .. tostring(NS.UI.keys.native) .. "/" .. tostring(NS.UI.keys.mode)`)).toBe("nil/nil/nil/nil");
    expect(l.native).toBeUndefined();
    expect(l.mini).toHaveLength(4); // and still there with the window open
  });

  it("sends a prompt from the composer (Enter) and keeps history", () => {
    vm.run(`
      FamiliarComposer:SetText("  Fix the failing tests in the parser  ")
      MOCK.fire(FamiliarComposer, "OnEnterPressed")`);
    advance(1.5);
    expect(last("prompt").text).toBe("Fix the failing tests in the parser");
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("");
    expect(vm.run(`return FamiliarDB.history[#FamiliarDB.history]`)).toBe("Fix the failing tests in the parser");
  });

  it("Shift+Enter inserts a newline instead of sending", () => {
    const before = messages.filter((m) => m.t === "prompt").length;
    vm.run(`
      FamiliarComposer:SetText("line one")
      MOCK.shift = true
      MOCK.fire(FamiliarComposer, "OnEnterPressed")
      MOCK.shift = false`);
    advance(1);
    expect(messages.filter((m) => m.t === "prompt").length).toBe(before);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("line one\n");
  });

  it("Ctrl+Up / Down returns to the unfinished draft without sending or changing history", () => {
    const before = messages.filter((m) => m.t === "prompt").length;
    vm.run(`
      NS.db.history = { "older message", "latest message" }
      NS.UI.histIdx = nil
      FamiliarComposer:SetText("unfinished draft\\nwith a second line")
      MOCK.ctrl = true
      MOCK.fire(FamiliarComposer, "OnKeyDown", "UP")`);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("latest message");
    vm.run(`MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") MOCK.fire(FamiliarComposer, "OnKeyDown", "UP")`);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("older message");
    vm.run(`MOCK.fire(FamiliarComposer, "OnKeyDown", "DOWN")`);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("latest message");
    vm.run(`MOCK.fire(FamiliarComposer, "OnKeyDown", "DOWN") MOCK.fire(FamiliarComposer, "OnKeyDown", "DOWN") MOCK.ctrl = false`);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("unfinished draft\nwith a second line");
    advance(1);
    expect(messages.filter((m) => m.t === "prompt").length).toBe(before);
    expect(vm.run(`return table.concat(NS.db.history, "|")`)).toBe("older message|latest message");
    vm.run(`FamiliarComposer:SetText("")`);
  });

  it("a separate slash send preserves the draft buffered during history navigation", () => {
    vm.run(`
      FamiliarComposer:SetText("unfinished draft")
      MOCK.ctrl = true
      MOCK.fire(FamiliarComposer, "OnKeyDown", "UP")
      SlashCmdList.FAMILIAR("separate slash prompt")
      MOCK.fire(FamiliarComposer, "OnKeyDown", "DOWN")
      MOCK.ctrl = false`);
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("unfinished draft");
    advance(2);
    expect(last("prompt").text).toBe("separate slash prompt");
    vm.run(`FamiliarComposer:SetText("")`);
  });

  it("long pasted prompts are chunked and reassembled", () => {
    const long = "Refactor the ingest pipeline. ".repeat(80);
    vm.run(`FamiliarComposer:SetText(${JSON.stringify(long)}) MOCK.fire(FamiliarComposer, "OnEnterPressed")`);
    advance(6);
    expect(last("prompt").text).toBe(long.trim());
  });

  it("turns surface clicks and wheel into region-relative events", () => {
    vm.run(`
      local detail = NS.UI.detailPane.content
      detail.__x, detail.__y, detail.__w, detail.__h = 300, 200, 400, 300
      local s = detail:GetEffectiveScale()
      MOCK.cursor = { (300 + 100) * s, (200 + 225) * s }
      MOCK.fire(detail, "OnMouseUp", "LeftButton")
      MOCK.fire(detail, "OnMouseWheel", -1)
      MOCK.fire(detail, "OnMouseWheel", -1)`);
    advance(1);
    const c = last("click");
    expect(c).toMatchObject({ r: "detail", b: "L" });
    expect(c.x).toBeCloseTo(0.25, 3);
    expect(c.y).toBeCloseTo(0.25, 3);
    expect(last("wheel")).toMatchObject({ r: "detail", d: -2 });
    // Window-level fallback: if another frame wins the mouse, the window still routes the wheel.
    vm.run(`MOCK.mouseOver = NS.UI.listPane MOCK.fire(FamiliarFrame, "OnMouseWheel", 1) MOCK.mouseOver = nil`);
    advance(0.5);
    expect(last("wheel")).toMatchObject({ r: "list", d: 1 });
  });

  it("buttons and slash commands send keys and quick quests", () => {
    vm.run(`NS.UI.keys.stop:GetScript("OnClick")()`);
    vm.run(`SlashCmdList.FAMILIAR("deny")`);
    vm.run(`SlashCmdList.FAMILIAR("codex summarize the open PRs")`);
    vm.run(`SlashCmdList.FAMILIAR("what changed today?")`);
    advance(3);
    const keys = messages.filter((m) => m.t === "key").map((m) => m.k);
    expect(keys).toContain("stop");
    expect(keys).toContain("deny");
    expect(messages.filter((m) => m.t === "key" && m.k === "stop").at(-1)).toMatchObject({ src: "button" });
    expect(messages.filter((m) => m.t === "key" && m.k === "deny").at(-1)).toMatchObject({ src: "slash" });
    expect(last("quick")).toMatchObject({ agent: "codex", text: "summarize the open PRs" });
    expect(last("prompt").text).toBe("what changed today?");
  });

  it("a single unknown word names the closest verb and starts no turn", () => {
    const before = messages.length;
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("stpo") SlashCmdList.FAMILIAR("tracer") SlashCmdList.FAMILIAR("continue")`);
    advance(2);
    const sent = messages.slice(before).filter((m) => ["prompt", "quick", "ask", "key"].includes(m.t));
    expect(sent).toEqual([]);
    const chat = vm.run(`return table.concat(MOCK.chat, " || ")`) as string;
    expect(chat).toContain('Unknown command "stpo" - did you mean /fam stop?');
    expect(chat).toContain("did you mean /fam tracker?");
    expect(chat).toContain('Unknown command "continue"');
    expect(chat).toContain("type it in the Familiar window");
    // Two or more words that don't start with a verb are a message for the selected quest.
    vm.run(`SlashCmdList.FAMILIAR("continue please")`);
    advance(1);
    expect(last("prompt").text).toBe("continue please");
  });

  it("a verb with arguments it doesn't take prints that verb's usage and starts no turn", () => {
    const before = messages.length;
    vm.run(`MOCK.chat = {}
      SlashCmdList.FAMILIAR("help me fix the build")
      SlashCmdList.FAMILIAR("strip the dead code")
      SlashCmdList.FAMILIAR("stop the build")
      SlashCmdList.FAMILIAR("sound loud")
      SlashCmdList.FAMILIAR("show me the diff")
      SlashCmdList.FAMILIAR("claude")`);
    advance(2);
    expect(messages.slice(before).filter((m) => ["prompt", "quick", "ask", "key"].includes(m.t))).toEqual([]);
    const chat = vm.run(`return table.concat(MOCK.chat, " || ")`) as string;
    expect(chat).toContain("/fam - open or close the window"); // help with words is still help
    expect(chat).toContain("To send that as a message, type it in the Familiar window."); // and says where the sentence goes
    for (const usage of ["usage: /fam tutorial | reload | diag | strip", "usage: /fam stop | deny", "usage: /fam sound [on | off | 0-100]", "usage: /fam show all", "usage: /fam claude | codex <message>"])
      expect(chat).toContain(usage);
  });

  it("removed verbs are gone: they say where the setting went and send nothing", () => {
    const before = messages.length;
    const removed = ["approve", "always", "autostart off", "warnings on", "quiet on", "font bigger", "opacity 40", "private on", "suggest an idea", "native", "view focus", "draft discard", "caughtup"];
    vm.run(`MOCK.chat = {} ${removed.map((c) => `SlashCmdList.FAMILIAR(${JSON.stringify(c)})`).join(" ")}`);
    advance(2);
    expect(messages.slice(before).filter((m) => ["prompt", "quick", "ask", "key"].includes(m.t))).toEqual([]);
    const chat = vm.run(`return table.concat(MOCK.chat, " || ")`) as string;
    for (const c of removed) expect(chat).toContain(`/fam ${c.split(" ")[0]} is gone:`);
    expect(chat).toContain("Approve key");
    expect(chat).toContain("Options -> AddOns -> Familiar");
    // Legacy aliases and verbs without a replacement are simply unknown.
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("hide") SlashCmdList.FAMILIAR("unhide") SlashCmdList.FAMILIAR("sync") SlashCmdList.FAMILIAR("pin") SlashCmdList.FAMILIAR("archived")`);
    advance(1);
    expect((vm.run(`return table.concat(MOCK.chat, " || ")`) as string).match(/Unknown command/g)).toHaveLength(5);
    expect(messages.slice(before).filter((m) => ["prompt", "quick", "ask", "key"].includes(m.t))).toEqual([]);
  });

  it("/fam help is about ten lines", () => {
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("help")`);
    const lines = (vm.run(`return table.concat(MOCK.chat, "\\n")`) as string).split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(9);
    expect(lines.length).toBeLessThanOrEqual(12);
    for (const verb of ["stop", "deny", "tracker", "log", "stream", "sound", "diag", "ask", "strip", "reload", "tutorial", "archive", "unarchive", "open"])
      expect(lines.join(" "), verb).toMatch(new RegExp(`\\b${verb}\\b`));
    expect(lines.join(" ")).not.toMatch(/approve \||always|autostart|warnings|quiet|opacity|private|native|font/);
  });

  it("un-escapes typed pipes and refuses oversized text", () => {
    // WoW edit boxes hand us a typed "|" as "||".
    vm.run(`FamiliarComposer:SetText("grep x || wc -l") MOCK.fire(FamiliarComposer, "OnEnterPressed")`);
    advance(1.5);
    expect(last("prompt").text).toBe("grep x | wc -l");
    const huge = "x".repeat(50_000);
    vm.run(`FamiliarComposer:SetText(string.rep("x", 50000)) MOCK.fire(FamiliarComposer, "OnEnterPressed")`);
    advance(0.5);
    expect(vm.run(`return tostring(#FamiliarComposer:GetText())`)).toBe(String(huge.length));
    expect(vm.run(`return MOCK.chat[#MOCK.chat]`)).toContain("too long");
    vm.run(`FamiliarComposer:SetText("")`);
  });

  it("a newer layout never cuts off a layout already on screen", () => {
    const before = messages.filter((m) => m.t === "layout").length;
    vm.run(`NS.Layout.Send()`);
    advance(0.1); // first chunks of that layout are now showing
    vm.run(`NS.Layout.Send() NS.Layout.Send()`);
    advance(2);
    expect(messages.filter((m) => m.t === "layout").length).toBeGreaterThanOrEqual(before + 2);
  });

  it("strip geometry is pixel-perfect (1 unit = 1 physical px)", () => {
    const eff = Number(vm.run(`return FamiliarRunestrip:GetEffectiveScale()`));
    expect(eff).toBeCloseTo(768 / 979, 6);
    vm.run(`SlashCmdList.FAMILIAR("strip br")`);
    expect(vm.run(`return FamiliarDB.stripPos`)).toBe("BOTTOMRIGHT");
    vm.run(`SlashCmdList.FAMILIAR("strip tl")`);
  });

  it("toggles the tracker, prints help and diagnostics without errors; strip dim / vivid are gone", () => {
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("tracker") SlashCmdList.FAMILIAR("tracker") SlashCmdList.FAMILIAR("help") SlashCmdList.FAMILIAR("diag") SlashCmdList.FAMILIAR("strip dim") SlashCmdList.FAMILIAR("strip vivid")`);
    const chat = vm.run(`return table.concat(MOCK.chat, " | ")`);
    expect(chat).toContain("native JSON");
    expect(chat.match(/usage: \/fam tutorial \| reload \| diag \| strip/g)).toHaveLength(2);
    vm.run(`Familiar_OnCompartmentClick(nil, "LeftButton")`);
    advance(1);
  });

  it("right-clicking the tracker's header hides it and says how to bring it back", () => {
    vm.run(`MOCK.chat = {} NS.Tracker.frame:Show()`);
    const header = `(function() for _, f in ipairs(MOCK.frames) do if f.__parent == NS.Tracker.frame and f:GetScript("OnDragStart") then return f end end end)()`;
    vm.run(`MOCK.fire(${header}, "OnMouseUp", "RightButton")`);
    expect(vm.run(`return tostring(NS.Tracker.IsShown())`)).toBe("false");
    expect(vm.run(`return MOCK.chat[#MOCK.chat]`)).toMatch(/right-click the minimap button or type \/fam tracker/);
    vm.run(`SlashCmdList.FAMILIAR("tracker")`);
    expect(vm.run(`return tostring(NS.Tracker.IsShown())`)).toBe("true");
  });

  it("reload command calls C_UI.Reload", () => {
    vm.run(`SlashCmdList.FAMILIAR("reload")`);
    expect(vm.run(`return tostring(MOCK.reloaded)`)).toBe("true");
  });

  it("window opacity: the Options slider fades the backgrounds and tells the Glass", () => {
    // Options -> AddOns -> Familiar has the slider, at the saved value (solid by default).
    expect(vm.run(`return MOCK.settings.category`)).toBe("Familiar");
    expect(vm.run(`local s = MOCK.settings.slider return s.name .. " " .. s.min .. "-" .. s.max .. " step " .. s.step`)).toBe("Window opacity 60-100 step 5");
    expect(vm.run(`return MOCK.settings.registered and "yes" or "no"`)).toBe("yes");
    expect(last("layout").op).toBeUndefined();

    vm.run(`MOCK.settings.setting:SetValue(60)`);
    advance(1);
    expect(last("layout").op).toBe(60);
    expect(vm.run(`return FamiliarDB.opacity`)).toBe("60");
    expect(Number(vm.run(`return FamiliarFrame.__bg[4]`))).toBeCloseTo(0.6);
    expect(Number(vm.run(`return NS.UI.listPane.__bg[4]`))).toBeCloseTo(0.85 * 0.6);
    expect(Number(vm.run(`return NS.UI.detailPane.__bg[4]`))).toBeCloseTo(0.85 * 0.6);
    // Only the backgrounds fade: borders stay as they were.
    expect(Number(vm.run(`return NS.UI.listPane.__border[4]`))).toBeCloseTo(0.9);

    vm.run(`MOCK.settings.setting:SetValue(100)`);
    advance(1);
    expect(last("layout").op).toBeUndefined();
    expect(Number(vm.run(`return FamiliarFrame.__bg[4]`))).toBeCloseTo(1);
  });

  it("a saved Runestrip palette from an older version is dropped at load", () => {
    const state = draftBoot(`FamiliarDB = { palette = "vivid", opacity = 40 }`);
    expect(state.run(`return tostring(FamiliarDB.palette)`)).toBe("nil");
    expect(state.run(`return tostring(FamiliarDB.opacity)`)).toBe("40");
    // The strip is drawn in the one fixed set of levels whatever was saved.
    expect(Number(state.run(`local r = NS.Link.FinderColor(6) return math.floor(r * 255 + 0.5)`))).toBe(84);
  });

  it("saved protocol constants and settings without a setter are dropped at load", () => {
    const state = draftBoot(`FamiliarDB = { cols = 32, rows = 8, cell = 9, hold = 1, stripInset = 5, stripPos = "TOPRIGHT",
      hover = true, hideInCombat = true, enterSends = false, minimap = { angle = 10, hide = true }, opacity = 80 }`);
    expect(state.run(`local t = {} for _, k in ipairs({ "cols", "rows", "cell", "hold", "stripInset", "hover", "hideInCombat", "enterSends" }) do t[#t + 1] = k .. "=" .. tostring(FamiliarDB[k]) end return table.concat(t, " ")`))
      .toBe("cols=nil rows=nil cell=nil hold=nil stripInset=nil hover=nil hideInCombat=nil enterSends=nil");
    expect(state.run(`return tostring(FamiliarDB.minimap.hide) .. "/" .. FamiliarDB.minimap.angle`)).toBe("nil/10");
    // Real settings survive; the strip uses Link.lua's constants whatever was saved.
    expect(state.run(`return FamiliarDB.stripPos .. "/" .. FamiliarDB.opacity .. "/" .. tostring(FamiliarDB.logCollapsed)`)).toBe("TOPRIGHT/80/false");
    expect(state.run(`return NS.Link.cols .. "x" .. NS.Link.rows .. " @" .. NS.Link.cell .. " hold " .. NS.Link.hold .. " inset " .. NS.Link.inset`)).toBe("64x4 @4 hold 0.07 inset 0");
    expect(state.run(`return tostring(FamiliarRunestrip:GetWidth()) .. "x" .. tostring(FamiliarRunestrip:GetHeight())`)).toBe("256x16");
    expect(state.run(`local p, _, _, x, y = FamiliarRunestrip:GetPoint() return p .. ":" .. x .. ":" .. y`)).toBe("TOPRIGHT:0:0");
    // The minimap button exists again (hide had no way to be set or undone in game).
    expect(state.run(`return tostring(FamiliarMinimapButton ~= nil)`)).toBe("true");
    // Enter sends (enterSends = false is gone with it).
    state.run(`FamiliarComposer:SetText("hello there") MOCK.fire(FamiliarComposer, "OnEnterPressed")`);
    expect(state.run(`return #NS.db.outbox .. ":" .. FamiliarComposer:GetText()`)).toBe("1:");
    expect(state.run(`return tostring(NS.Link.SetVisible)`)).toBe("nil");
  });

  it("a saved window opacity applies at login and survives focus view and back", () => {
    const state = draftBoot(`FamiliarDB = { opacity = 40 }`);
    expect(Number(state.run(`return FamiliarFrame.__bg[4]`))).toBeCloseTo(0.4);
    state.run(`NS.UI.SetFocusMode(true)`);
    expect(Number(state.run(`return FamiliarFrame.__bg[4]`))).toBeCloseTo(0.4);
    state.run(`NS.UI.SetFocusMode(false)`);
    expect(Number(state.run(`return FamiliarFrame.__bg[4]`))).toBeCloseTo(0.4);
  });

  it("exports only the keybinding wrappers: no Send, Link or settings for other addons", () => {
    expect(vm.run(`return type(Familiar.Send) .. ":" .. type(Familiar.SendTracked) .. ":" .. type(Familiar.Link) .. ":" .. type(Familiar.db) .. ":" .. type(Familiar.UI)`)).toBe("nil:nil:nil:nil:nil");
    const xml = fs.readFileSync(path.join(ADDON_DIR, "Bindings.xml"), "utf8");
    const called = [...xml.matchAll(/Familiar\.(\w+)\(/g)].map((m) => m[1]);
    expect(called.length).toBeGreaterThan(5);
    for (const name of new Set(called)) expect(vm.run(`return type(Familiar.${name})`), name).toBe("function");
    const before = messages.length;
    vm.run(`Familiar.Key("approve") Familiar.Key("mode") Familiar.Key("always")`);
    advance(2);
    const sent = messages.slice(before).filter((m) => m.t === "key");
    expect(sent).toEqual([expect.objectContaining({ k: "approve", src: "bind" })]); // mode / always have no binding
  });

  it("only uses widget methods that exist in WoW: Forever", () => {
    const called = vm.run(`local t = {} for k in pairs(MOCK.methodsCalled) do t[#t+1] = k end return table.concat(t, ",")`).split(",");
    const unknown = called.filter((m) => !m.startsWith("__") && !widget.has(m));
    expect(unknown).toEqual([]);
  });

  it("only uses globals that exist in WoW: Forever (or its own)", () => {
    const missing = vm.run(`local t = {} for k in pairs(MOCK.missingGlobals) do t[#t+1] = k end return table.concat(t, ",")`).split(",").filter(Boolean);
    // Saved variables / optional data the addon checks for on purpose.
    const expected = new Set(["FamiliarDB", "FamiliarCharDB", "FamiliarSyncData", "C_EncodingUtil"]);
    expect(missing.filter((g) => !expected.has(g) && !globalsApi.has(g))).toEqual([]);
    const mocked = vm.run(`local t = {} for k in pairs(MOCK.defined) do t[#t+1] = k end return table.concat(t, ",")`).split(",");
    const luaStd = new Set(["_G", "_VERSION", "assert", "collectgarbage", "coroutine", "debug", "dofile", "error", "getmetatable", "io", "ipairs", "load", "loadfile", "math", "next", "os", "package", "pairs", "pcall", "print", "rawequal", "rawget", "rawlen", "rawset", "require", "select", "setmetatable", "string", "table", "tonumber", "tostring", "type", "utf8", "xpcall", "unpack", "bit", "NS", "MOCK", "loadAddonFile", "date", "fengari"]);
    // Core engine globals that the generated docs don't list as plain names.
    const core = new Set(["CreateFrame", "UIParent", "WorldFrame", "Minimap", "SlashCmdList", "DEFAULT_CHAT_FRAME", "UISpecialFrames"]);
    const isNamespace = (g: string) => api.functions.some((f: string) => f.startsWith(g + "."));
    const notInForever = mocked.filter(
      (g) => !luaStd.has(g) && !globalsApi.has(g) && !core.has(g) && !isNamespace(g) && !g.startsWith("Familiar") && !g.startsWith("SLASH_") && !g.startsWith("BINDING_"),
    );
    expect(notInForever).toEqual([]);
  });
});

// Recreate the Lua VM with only the SavedVariables carried across, just as WoW reloads the UI.
// Each boot uses its own mocked character SavedVariables; account-wide settings remain separate.
function draftBoot(saved = "", beforeLogin = "") {
  const state = new LuaVM();
  state.runFile(path.join(__dirname, "wowmock.lua"));
  state.run(saved);
  state.loadAddon(...tocFiles);
  state.run(beforeLogin);
  state.run(`
    draftSent = {}
    local send = NS.Send
    NS.Send = function(msg, reliable, key)
      draftSent[#draftSent + 1] = msg.t
      return send(msg, reliable, key)
    end
    MOCK.event("ADDON_LOADED", "Familiar")
    MOCK.event("PLAYER_LOGIN")`);
  return state;
}

function savedDraftState(state: LuaVM) {
  return state.run(`
    local function literal(value)
      if type(value) == "string" then return string.format("%q", value) end
      if type(value) ~= "table" then return tostring(value) end
      local parts = {}
      for key, item in pairs(value) do parts[#parts + 1] = "[" .. literal(key) .. "]=" .. literal(item) end
      return "{" .. table.concat(parts, ",") .. "}"
    end
    return "FamiliarDB = " .. literal(FamiliarDB) .. "\\nFamiliarCharDB = " .. literal(FamiliarCharDB)`);
}

describe("character-local unfinished composer recovery", () => {
  it("persists ordinary reload/logout without sending or claiming a conversation", () => {
    const state = draftBoot(`FamiliarDB = { sendFocus = "stay", history = { "earlier" } }`);
    state.run(`FamiliarComposer:SetText("Unsent || code\\nsecond line") MOCK.event("PLAYER_LOGOUT")`);
    const restored = draftBoot(savedDraftState(state) + `\nFamiliarSyncData = { generatedAt = GetServerTime(), acked = {} }`);
    expect(restored.run(`return FamiliarComposer:GetText()`)).toBe("Unsent || code\nsecond line");
    expect(restored.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("true");
    expect(restored.run(`return tostring(NS.UI.draftDiscard:IsShown())`)).toBe("true");
    expect(restored.run(`return NS.UI.draftNotice:GetText()`)).toContain("check the message target");
    expect(restored.run(`return tostring(FamiliarComposer:HasFocus())`)).toBe("false");
    expect(restored.run(`return tostring(#NS.db.outbox)`)).toBe("0");
    expect(restored.run(`return table.concat(draftSent, ",")`)).not.toMatch(/prompt|quick|ask/);
    expect(restored.run(`return tostring(NS.db.sendFocus) .. "/" .. NS.db.history[1]`)).toBe("stay/earlier");
  });

  it("does not overwrite a saved draft when composer initialization fails before restore", () => {
    const state = draftBoot(`FamiliarCharDB = { composerDraft = "saved before UI failure" }`,
      `NS.UI.RestoreDraft = function() error("synthetic composer restore failure") end`);
    expect(state.run(`return table.concat(MOCK.chat, "|")`)).toContain("synthetic composer restore failure");
    state.run(`MOCK.event("PLAYER_LOGOUT")`);
    expect(state.run(`return NS.charDB.composerDraft`)).toBe("saved before UI failure");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("saved before UI failure");
  });

  it("keeps the underlying draft across reload while browsing history, including slash sends", () => {
    const state = draftBoot(`FamiliarDB = { history = { "old message", "latest message" } }`);
    state.run(`FamiliarComposer:SetText("draft before history") MOCK.ctrl = true MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") MOCK.event("PLAYER_LOGOUT")`);
    expect(state.run(`return FamiliarComposer:GetText()`)).toBe("latest message");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("draft before history");
    state.run(`SlashCmdList.FAMILIAR("a separate prompt") MOCK.event("PLAYER_LOGOUT")`);
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("draft before history");
    expect(state.run(`return NS.db.history[#NS.db.history]`)).toBe("a separate prompt");
  });

  it("preserves newer typing and treats editing recalled history as a new draft", () => {
    const state = draftBoot(`FamiliarCharDB = { composerDraft = "recovered" } FamiliarDB = { history = { "history" } }`);
    state.run(`FamiliarComposer:SetText("newer typing") MOCK.fire(FamiliarComposer, "OnTextChanged", true) NS.UI.RestoreDraft()`);
    expect(state.run(`return FamiliarComposer:GetText()`)).toBe("newer typing");
    expect(state.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("true");
    expect(state.run(`return tostring(NS.UI.draftDiscard:IsShown())`)).toBe("true");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("newer typing");
    state.run(`MOCK.ctrl = true MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") FamiliarComposer:SetText("edited history") MOCK.fire(FamiliarComposer, "OnTextChanged", true) MOCK.event("PLAYER_LOGOUT")`);
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("edited history");
  });

  it("keeps Shift+Enter edits to recalled history rather than restoring the underlying draft", () => {
    const state = draftBoot(`FamiliarCharDB = { composerDraft = "underlying draft" } FamiliarDB = { history = { "recalled message" } }`);
    state.run(`
      MOCK.ctrl = true MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") MOCK.ctrl = false
      MOCK.shift = true MOCK.fire(FamiliarComposer, "OnEnterPressed") MOCK.shift = false
      -- WoW Insert invokes this callback with user=false; the tiny mock only updates text.
      MOCK.fire(FamiliarComposer, "OnTextChanged", false)
      MOCK.event("PLAYER_LOGOUT")`);
    expect(state.run(`return tostring(NS.UI.histIdx)`)).toBe("nil");
    expect(state.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("true");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("recalled message\n");
    expect(state.run(`return tostring(#NS.db.outbox)`)).toBe("0");
  });

  it("Enter on a recalled message sends it and gives back the unfinished or recovered draft", () => {
    for (const { saved, draft } of [
      { saved: `FamiliarDB = { history = { "old message" } }`, draft: "my long unfinished draft" },
      { saved: `FamiliarDB = { history = { "old message" } } FamiliarCharDB = { composerDraft = "recovered draft text" }`, draft: "recovered draft text" },
    ]) {
      const state = draftBoot(saved);
      if (state.run(`return FamiliarComposer:GetText()`) === "") state.run(`FamiliarComposer:SetText("${draft}")`);
      state.run(`MOCK.ctrl = true MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") MOCK.ctrl = false`);
      expect(state.run(`return FamiliarComposer:GetText()`)).toBe("old message");
      state.run(`MOCK.fire(FamiliarComposer, "OnEnterPressed") MOCK.event("PLAYER_LOGOUT")`);
      expect(state.run(`return #NS.db.outbox .. " " .. NS.db.outbox[1].text`)).toBe("1 old message");
      expect(state.run(`return FamiliarComposer:GetText()`)).toBe(draft);
      expect(state.run(`return tostring(NS.charDB.composerDraft)`)).toBe(draft);
      expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe(draft);
    }
  });

  it("keeps failed sends and clears only the successfully queued composer, never a newer draft via ack", () => {
    const state = draftBoot(`FamiliarCharDB = { composerDraft = "recover me" }`);
    state.run(`local send = NS.SendTracked NS.SendTracked = function() return false end NS.UI.Submit() NS.SendTracked = send`);
    expect(state.run(`return NS.charDB.composerDraft`)).toBe("recover me");
    expect(state.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("true");
    state.run(`NS.UI.Submit()`);
    expect(state.run(`return tostring(NS.charDB.composerDraft) .. "/" .. #NS.db.outbox`)).toBe("nil/1");
    expect(state.run(`return FamiliarComposer:GetText()`)).toBe("");
    state.run(`FamiliarComposer:SetText("a newer unfinished draft") FamiliarSyncData = { acked = { NS.db.outbox[1].id }, generatedAt = GetServerTime() } NS.ReconcileOutbox()`);
    expect(state.run(`return NS.charDB.composerDraft .. "/" .. #NS.db.outbox`)).toBe("a newer unfinished draft/0");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("a newer unfinished draft");
  });

  it("discards the composer explicitly without touching submitted history or outbox", () => {
    const state = draftBoot(`FamiliarCharDB = { composerDraft = "discard me" }`);
    state.run(`SlashCmdList.FAMILIAR("a submitted prompt") MOCK.ctrl = true MOCK.fire(FamiliarComposer, "OnKeyDown", "UP") MOCK.fire(NS.UI.draftDiscard, "OnClick")`);
    expect(state.run(`return FamiliarComposer:GetText()`)).toBe("");
    expect(state.run(`return tostring(NS.UI.histIdx) .. "/" .. tostring(NS.charDB.composerDraft)`)).toBe("nil/nil");
    expect(state.run(`return tostring(#NS.db.outbox) .. "/" .. NS.db.history[#NS.db.history]`)).toBe("1/a submitted prompt");
    expect(state.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("false");
    expect(draftBoot(savedDraftState(state)).run(`return FamiliarComposer:GetText()`)).toBe("");
    expect(state.run(`return tostring(NS.UI.draftDiscard:IsShown())`)).toBe("false");
    // "/fam draft discard" is gone: it points at the Discard button and leaves the text alone.
    state.run(`FamiliarComposer:SetText("shortcut discard") SlashCmdList.FAMILIAR("draft discard")`);
    expect(state.run(`return tostring(NS.charDB.composerDraft)`)).toBe("shortcut discard");
    expect(state.run(`return MOCK.chat[#MOCK.chat]`)).toContain("Discard button");
  });

  it("bounds storage without truncating text and handles missing or malformed older state", () => {
    const state = draftBoot();
    state.run(`FamiliarComposer:SetText("last bounded version") FamiliarComposer:SetText(string.rep("x", 65537)) MOCK.event("PLAYER_LOGOUT")`);
    expect(state.run(`return tostring(#FamiliarComposer:GetText())`)).toBe("65537");
    expect(state.run(`return NS.charDB.composerDraft`)).toBe("last bounded version");
    expect(state.run(`return NS.UI.draftNotice:GetText()`)).toContain("latest edits aren't saved");
    const restored = draftBoot(savedDraftState(state));
    expect(restored.run(`return FamiliarComposer:GetText()`)).toBe("last bounded version");
    expect(restored.run(`return table.concat(MOCK.chat, "|")`)).toContain("last saved version");
    for (const saved of ["", "FamiliarCharDB = false", "FamiliarCharDB = { composerDraft = {} }", 'FamiliarCharDB = { composerDraft = string.rep("x", 65537) }'])
      expect(draftBoot(saved).run(`return FamiliarComposer:GetText()`)).toBe("");
  });

  it("saves the complete 64 KB boundary and keeps an oversized rejected prompt recoverable", () => {
    const state = draftBoot();
    state.run(`FamiliarComposer:SetText(string.rep("x", 65536)) MOCK.event("PLAYER_LOGOUT")`);
    expect(state.run(`return tostring(#NS.charDB.composerDraft)`)).toBe("65536");
    expect(state.run(`return tostring(NS.charDB.draftOverflow)`)).toBe("nil");
    state.run(`NS.UI.Submit()`); // The actual transport rejects this oversized message.
    expect(state.run(`return tostring(#FamiliarComposer:GetText()) .. "/" .. #NS.charDB.composerDraft .. "/" .. #NS.db.outbox`)).toBe("65536/65536/0");
    const restored = draftBoot(savedDraftState(state));
    expect(restored.run(`return tostring(#FamiliarComposer:GetText())`)).toBe("65536");
    restored.run(`FamiliarComposer:SetText("") MOCK.fire(FamiliarComposer, "OnTextChanged", true)`);
    expect(restored.run(`return tostring(NS.charDB.composerDraft)`)).toBe("nil");
    expect(restored.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("false");
    expect(restored.run(`return tostring(NS.UI.draftDiscard:IsShown())`)).toBe("false");
  });

  it("uses per-character SavedVariables rather than leaking a draft through account settings", () => {
    expect(fs.readFileSync(path.join(ADDON_DIR, "Familiar.toc"), "utf8")).toContain("## SavedVariablesPerCharacter: FamiliarCharDB");
    const first = draftBoot(`FamiliarDB = { sendFocus = "stay" } FamiliarCharDB = { composerDraft = "character one" }`);
    const second = draftBoot(`FamiliarDB = { sendFocus = "stay" }`);
    expect(first.run(`return FamiliarComposer:GetText()`)).toBe("character one");
    expect(first.run(`return tostring(NS.db.composerDraft)`)).toBe("nil");
    expect(second.run(`return FamiliarComposer:GetText()`)).toBe("");
    expect(second.run(`return tostring(NS.db.sendFocus)`)).toBe("stay");
  });
});

describe("outbox (prompts the companion may not have received)", () => {
  const chatTail = () => vm.run(`return MOCK.chat[#MOCK.chat]`) as string;

  it("prompts carry ids and wait; login drops confirmed ones and reports the rest; resend reuses ids", () => {
    vm.run(`NS.db.outbox = {}`);
    vm.run(`SlashCmdList.FAMILIAR("first question")`);
    vm.run(`SlashCmdList.FAMILIAR("second question")`);
    advance(2);
    const sent = messages.filter((m) => m.t === "prompt" && /question$/.test(m.text));
    expect(sent.map((m) => m.text)).toEqual(["first question", "second question"]);
    expect(sent[0].id).toMatch(/^[0-9a-f]+$/);
    expect(sent[1].id).not.toBe(sent[0].id);
    expect(vm.run(`return tostring(#NS.db.outbox)`)).toBe("2");
    // A snapshot written a minute later confirms only the first one.
    vm.run(`FamiliarSyncData = { generatedAt = GetServerTime() + 60, acked = { "${sent[0].id}" }, list = {} }`);
    vm.run(`NS.ReconcileOutbox()`);
    expect(vm.run(`return NS.db.outbox[1].id .. "/" .. #NS.db.outbox`)).toBe(`${sent[1].id}/1`);
    expect(chatTail()).toContain("1 message did not reach Familiar");
    vm.run(`SlashCmdList.FAMILIAR("resend")`);
    advance(2);
    expect(last("prompt")).toMatchObject({ id: sent[1].id, text: "second question" });
    vm.run(`SlashCmdList.FAMILIAR("discard")`);
    expect(vm.run(`return tostring(#NS.db.outbox)`)).toBe("0");
    // Ctrl+Up history includes /fam <text> sends.
    expect(vm.run(`return NS.db.history[#NS.db.history]`)).toBe("second question");
  });

  it("not-yet-snapshotted prompts stay quiet; a closed companion is reported", () => {
    vm.run(`NS.db.outbox = {}`);
    vm.run(`SlashCmdList.FAMILIAR("third question")`);
    advance(1);
    const before = vm.run(`return tostring(#MOCK.chat)`);
    vm.run(`FamiliarSyncData = { generatedAt = GetServerTime() - 30, acked = {}, list = {} }`);
    vm.run(`NS.ReconcileOutbox()`);
    expect(vm.run(`return tostring(#MOCK.chat)`)).toBe(before); // snapshot predates it and the companion is alive
    expect(vm.run(`return tostring(#NS.db.outbox)`)).toBe("1");
    vm.run(`FamiliarSyncData = { generatedAt = GetServerTime() - 30, stoppedAt = GetServerTime() - 30, acked = {}, list = {} }`);
    vm.run(`NS.ReconcileOutbox()`);
    expect(vm.run(`return table.concat(MOCK.chat, " | ", ${Number(before) + 1})`)).toMatch(/did not reach[\s\S]*Familiar was closed \d{4}-\d\d-\d\d \d\d:\d\d - start it on your PC/);
  });

  it("login never sends old prompts again by itself; only /fam resend does", () => {
    const state = draftBoot(`FamiliarDB = { outbox = { { id = "w1", t = "prompt", text = "waiting since yesterday", at = GetServerTime() - 3600 } } }
      FamiliarSyncData = { generatedAt = GetServerTime(), acked = {} }`);
    state.run(`MOCK.advance(30)`);
    expect(state.run(`return table.concat(draftSent, ",")`)).not.toMatch(/prompt|quick|ask/);
    expect(state.run(`return tostring(#NS.db.outbox)`)).toBe("1");
    expect(state.run(`return table.concat(MOCK.chat, " | ")`)).toContain("/fam resend sends it again");
    state.run(`SlashCmdList.FAMILIAR("resend")`);
    expect(state.run(`return table.concat(draftSent, ",")`)).toMatch(/prompt/);
  });

  it("sending while Familiar is known closed says the message waits in the outbox, not 'summoning'", () => {
    const chatOf = (state: LuaVM) => state.run(`return table.concat(MOCK.chat, " | ")`) as string;
    for (const sync of ["", `FamiliarSyncData = { generatedAt = GetServerTime() - 60, stoppedAt = GetServerTime() - 60, acked = {} }`]) {
      const state = draftBoot(sync);
      state.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("claude tidy the notes") SlashCmdList.FAMILIAR("ask where is Auberdine?") SlashCmdList.FAMILIAR("fix the build please")`);
      const chat = chatOf(state);
      expect(chat.match(/kept in the outbox - Familiar isn't running/g)).toHaveLength(3);
      expect(chat).not.toMatch(/summoning|asking/);
      expect(state.run(`return tostring(#NS.db.outbox)`)).toBe("3");
    }
    // Running (a status saved without stoppedAt): the familiar is summoned as before.
    const live = draftBoot(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {} }`);
    live.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("claude tidy the notes") SlashCmdList.FAMILIAR("fix the build please")`);
    expect(chatOf(live)).toBe("|cff9d7cffFamiliar|r: summoning claude...");
  });

  it("says how many older messages it dropped: more than 20 waiting, or a day old", () => {
    const chat = (state: LuaVM) => state.run(`return table.concat(MOCK.chat, " || ")`) as string;
    const relog = (state: LuaVM, sync: string) => draftBoot(`${savedDraftState(state)}\n${sync}`);
    // Familiar is closed on the PC: 25 messages wait, and the outbox keeps the newest 20.
    let state = draftBoot();
    state.run(`for i = 1, 25 do SlashCmdList.FAMILIAR("question " .. i) end`);
    expect(state.run(`return #NS.db.outbox .. " " .. NS.db.outbox[1].text`)).toBe("20 question 6");
    let next = relog(state, `FamiliarSyncData = { generatedAt = GetServerTime() + 60, acked = {}, list = {} }`);
    expect(chat(next)).toContain("20 messages did not reach Familiar");
    expect(chat(next)).toContain("5 older messages were dropped");
    expect(chat(relog(next, `FamiliarSyncData = { generatedAt = GetServerTime() + 60, acked = {}, list = {} }`))).not.toContain("dropped");

    // Familiar was running and confirmed what the outbox still holds: nothing to report.
    state = draftBoot();
    state.run(`for i = 1, 25 do SlashCmdList.FAMILIAR("question " .. i) end`);
    const ids = state.run(`local t = {} for i, m in ipairs(NS.db.outbox) do t[i] = string.format("%q", m.id) end return table.concat(t, ",")`);
    next = relog(state, `FamiliarSyncData = { generatedAt = GetServerTime() + 60, acked = { ${ids} }, list = {} }`);
    expect(next.run(`return tostring(#NS.db.outbox)`)).toBe("0");
    expect(chat(next)).not.toMatch(/dropped|did not reach/);

    // A message older than a day that never arrived.
    next = draftBoot(`FamiliarDB = { outbox = { { id = "old1", t = "prompt", text = "sent while the PC was off", at = GetServerTime() - 90000 } } }
      FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {} }`);
    expect(next.run(`return tostring(#NS.db.outbox)`)).toBe("0");
    expect(chat(next)).toContain("1 older message was dropped");
  });

  it("/fam sound <0-100> and <n>% go to Familiar as the sound key; other words print its usage", () => {
    advance(30);
    const prompts = () => messages.filter((m) => m.t === "prompt").length;
    const before = prompts();
    for (const arg of ["40", "55%", "250"]) {
      vm.run(`SlashCmdList.FAMILIAR("sound ${arg}")`);
      advance(1);
      expect(last("key")).toMatchObject({ k: "sound", a: arg });
    }
    expect(prompts()).toBe(before);
    vm.run(`SlashCmdList.FAMILIAR("sound loud")`);
    advance(2);
    expect(last("key")).toMatchObject({ k: "sound", a: "250" }); // not a setting
    expect(prompts()).toBe(before); // and not a message either
    expect(vm.run(`return MOCK.chat[#MOCK.chat]`)).toContain("usage: /fam sound");
    vm.run(`SlashCmdList.FAMILIAR("sound off")`);
    advance(1);
    expect(last("key")).toMatchObject({ k: "sound", a: "off" });
  });
});

describe("chat from the game", () => {
  it("+ Chat and /fam ask; prompts carry the character's context unless switched off", () => {
    vm.run(`NS.UI.keys.newChat:GetScript("OnClick")()`);
    vm.run(`SlashCmdList.FAMILIAR("ask where is the poison quest?")`);
    vm.run(`SlashCmdList.FAMILIAR("ask new best rogue talents at 20")`);
    advance(3);
    expect(messages.filter((m) => m.t === "key").map((m) => m.k)).toContain("newChat");
    const asks = messages.filter((m) => m.t === "ask");
    const ctx = "level 20 Night Elf Rogue (Alliance) in Darkshore - Auberdine";
    expect(asks.at(-2)).toMatchObject({ text: "where is the poison quest?", ctx });
    expect(asks.at(-2).new).toBeUndefined();
    expect(asks.at(-1)).toMatchObject({ text: "best rogue talents at 20", new: true, ctx });
    vm.run(`SlashCmdList.FAMILIAR("ask context off")`);
    vm.run(`SlashCmdList.FAMILIAR("anything new?")`);
    advance(2);
    expect(last("prompt").text).toBe("anything new?");
    expect(last("prompt").ctx).toBeUndefined();
    expect(last("prompt").noCtx).toBe(true);
    expect(last("quests").text).toBeUndefined(); // disabled is not an empty quest log

    // Immediate /fam ask after disabling context preempts the background quests clear AND carries noCtx=true,
    // which is also retained in the outbox across /fam resend even if context is later re-enabled.
    const beforeOff = messages.length;
    vm.run(`
      NS.db.outbox = {}
      MOCK.quests = { { id = 111, title = "Secret Quest", level = 20, complete = false, objectives = {} } }
      SlashCmdList.FAMILIAR("ask context on")
      SlashCmdList.FAMILIAR("ask context off")
      SlashCmdList.FAMILIAR("ask quiet question")
    `);
    advance(3);
    const seqMsgs = messages.slice(beforeOff);
    const askIdx = seqMsgs.findIndex((m) => m.t === "ask" && m.text === "quiet question");
    const clearIdx = seqMsgs.findIndex((m) => m.t === "quests" && m.text === undefined);
    expect(askIdx).toBeGreaterThanOrEqual(0);
    expect(clearIdx).toBeGreaterThan(askIdx); // urgent ask preempted background quests clear
    expect(seqMsgs[askIdx].noCtx).toBe(true);
    expect(seqMsgs[askIdx].ctx).toBeUndefined();
    expect(vm.run(`return tostring(NS.db.outbox[1].noCtx)`)).toBe("true");
    // Re-enable context and resend: the previously suppressed outbox item still carries noCtx=true!
    const beforeResend = messages.length;
    vm.run(`MOCK.quests = {}; SlashCmdList.FAMILIAR("ask context on"); SlashCmdList.FAMILIAR("resend")`);
    advance(3);
    const resent = messages.slice(beforeResend).find((m) => m.t === "ask" && m.text === "quiet question");
    expect(resent?.noCtx).toBe(true);
    expect(resent?.ctx).toBeUndefined();
    expect(last("quests").text).toBe(""); // explicitly enabled, genuinely empty
  });
});

describe("providers beyond Claude and Codex", () => {
  it("/fam <provider> and /fam show <provider> follow the companion's installed providers", () => {
    vm.run(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {}, providers = { "claude", "codex", "hermes" } }`);
    vm.run(`SlashCmdList.FAMILIAR("hermes tidy the notes folder")`);
    vm.run(`SlashCmdList.FAMILIAR("show hermes, codex")`);
    vm.run(`SlashCmdList.FAMILIAR("grok is not installed here")`);
    advance(3);
    expect(last("quick")).toMatchObject({ agent: "hermes", text: "tidy the notes folder" });
    expect(last("key")).toMatchObject({ k: "show", a: "hermes, codex" });
    expect(last("prompt").text).toBe("grok is not installed here");
  });
});

describe("quest log for chats", () => {
  it("sends your quests and objective progress when the log changes (read-only)", () => {
    vm.run(`MOCK.quests = {
      { header = "Westfall" },
      { id = 2359, title = "Klaven's Tower", level = 20, complete = false,
        objectives = { { text = "Defias Tower Key: 0/1", finished = false }, { text = "Talk to Agent Kearnen", finished = true } } },
      { id = 2360, title = "Mathias and the Defias", level = 20, complete = true, objectives = {} },
    }`);
    vm.run(`MOCK.event("QUEST_LOG_UPDATE")`);
    vm.run(`MOCK.event("QUEST_LOG_UPDATE")`); // debounced: one send
    advance(6);
    const sent = messages.filter((m) => m.t === "quests");
    expect(sent.at(-1).text).toBe(
      "Klaven's Tower [lvl 20, id 2359]: [ ] Defias Tower Key: 0/1; [x] Talk to Agent Kearnen\n" +
        "Mathias and the Defias [lvl 20, id 2360] (ready to turn in): no objectives listed",
    );
    const n = sent.length;
    vm.run(`MOCK.event("QUEST_LOG_UPDATE")`);
    advance(6);
    expect(messages.filter((m) => m.t === "quests").length).toBe(n); // unchanged: not re-sent
  });
});

describe("responsiveness: priority, drag, resize grip", () => {
  it("urgent messages (wheel, keys, layout) jump ahead of a queued quest log", () => {
    advance(30); // drain
    vm.run(`MOCK.quests = {}
      for i = 1, 20 do MOCK.quests[i] = { id = 9000 + i, title = "Quest number " .. i .. " with a long name", level = 20, complete = false,
        objectives = { { text = "Kill 10 things in a faraway place", finished = false }, { text = "Collect 8 items", finished = false } } } end`);
    vm.run(`NS.Quests.Send(true)`); // ~2 KB: many frames
    vm.run(`NS.UI.Wheel("detail", -1)`);
    advance(0.05); // wheel flush (0.03 s)
    const order: string[] = [];
    const before = messages.length;
    advance(6);
    for (const m of messages.slice(before)) order.push(m.t);
    expect(order.indexOf("wheel")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("wheel")).toBeLessThan(order.indexOf("quests"));
  });

  it("dragging sends one dragstart (rect + cursor), then dragstop and the exact layout on release", () => {
    advance(30);
    vm.run(`NS.UI.Show()`);
    advance(1);
    const before = messages.length;
    vm.run(`MOCK.cursor = { 400, 300 }`);
    vm.run(`MOCK.fire(FamiliarFrame, "OnDragStart")`);
    for (let i = 1; i <= 3; i++) {
      vm.run(`FamiliarFrame.__x = FamiliarFrame.__x + 40`);
      advance(0.3);
    }
    vm.run(`MOCK.fire(FamiliarFrame, "OnDragStop")`);
    advance(1);
    const after = messages.slice(before);
    const start = after.find((m) => m.t === "dragstart");
    expect(start).toMatchObject({ kind: "move", target: "win" });
    expect(start.rect).toHaveLength(4);
    expect(typeof start.cx).toBe("number");
    expect(after.filter((m) => m.t === "move")).toHaveLength(0); // the companion follows the cursor itself
    const stop = after.findIndex((m) => m.t === "dragstop");
    expect(stop).toBeGreaterThan(after.indexOf(start));
    expect(after.slice(stop + 1).some((m) => m.t === "layout")).toBe(true);
  });

  it("collapsing the quest log leaves just the quest, keeps it in place, and remembers it", () => {
    vm.run(`NS.UI.Show()`);
    advance(1);
    const w0 = Number(vm.run(`return tostring(FamiliarFrame:GetWidth())`));
    vm.run(`SlashCmdList.FAMILIAR("log")`);
    advance(1);
    expect(vm.run(`return tostring(NS.UI.listPane:IsShown())`)).toBe("false");
    expect(vm.run(`return tostring(FamiliarDB.logCollapsed)`)).toBe("true");
    expect(Number(vm.run(`return tostring(FamiliarFrame:GetWidth())`))).toBeLessThan(w0);
    expect(last("layout").list).toBeUndefined(); // the overlay hides the quest log too
    vm.run(`NS.UI.ToggleLog()`);
    advance(1);
    expect(vm.run(`return tostring(NS.UI.listPane:IsShown())`)).toBe("true");
    expect(Number(vm.run(`return tostring(FamiliarFrame:GetWidth())`))).toBe(w0);
  });

  it("compact view crops native chrome, preserves the composer, and restores full view without saving its geometry", () => {
    vm.run(`
      NS.UI.SetLogCollapsed(false)
      FamiliarFrame:SetSize(720, 440)
      FamiliarFrame.__x, FamiliarFrame.__y = 100, 100
      FamiliarFrame:SetPoint("TOPLEFT", UIParent, "TOPLEFT", 100, -228)
      NS.Tracker.frame:Show()
      FamiliarComposer:SetText("unfinished\\nreply")
      FamiliarComposer:SetFocus()
      FamiliarComposer:SetCursorPosition(5)
      FamiliarComposer:HighlightText(2, 5)
      FOCUS_COMPOSER = FamiliarComposer
      FOCUS_SAVED = NS.Json.encode(NS.db.window)
      NS.UI.SetFocusMode(true)`);
    expect(vm.run(`return tostring(FamiliarFrame:GetWidth()) .. ":" .. tostring(FamiliarFrame:GetHeight())`)).toBe("484:400");
    expect(vm.run(`return tostring(NS.UI.focusMode) .. ":" .. tostring(NS.UI.viewBtn:IsShown()) .. ":" .. NS.UI.viewBtn:GetText()`)).toBe("true:true:Full view");
    expect(vm.run(`local p, _, _, x, y = FamiliarFrame:GetPoint() return p .. ":" .. x .. ":" .. y`)).toBe("TOPLEFT:336:-268");
    expect(vm.run(`local w, h = FamiliarFrame:GetResizeBounds() return w .. ":" .. h`)).toBe("324:300");
    // Without the Glass, the pane under it says it holds a saved status, not the conversation.
    expect(vm.run(`return NS.UI.savedNote:GetText()`)).toContain("This is a saved status, not the conversation");
    expect(vm.run(`return tostring(NS.UI.listPane:IsShown()) .. ":" .. tostring(NS.UI.status:IsShown()) .. ":" .. tostring(NS.Tracker.IsShown())`)).toBe("false:false:false");
    expect(vm.run(`return tostring(FOCUS_COMPOSER == FamiliarComposer) .. ":" .. tostring(FamiliarComposer:HasFocus()) .. ":" .. tostring(FamiliarComposer:GetCursorPosition())`)).toBe("true:true:5");
    expect(vm.run(`return tostring(FamiliarComposer.__selection[1]) .. ":" .. tostring(FamiliarComposer.__selection[2])`)).toBe("2:5");
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("unfinished\nreply");
    advance(2);
    expect(last("layout")).toMatchObject({ focus: true, panel: true });
    for (const field of ["list", "status", "tracker"]) expect(last("layout")[field]).toBeUndefined();
    expect(last("layout").keys.approve).toBeUndefined();
    vm.run(`NS.UI.Hide() NS.UI.Show() FamiliarFrame:SetSize(600, 500) MOCK.fire(NS.UI.grip, "OnMouseUp")`);
    expect(vm.run(`return tostring(NS.UI.focusMode) .. ":" .. tostring(NS.Json.encode(NS.db.window) == FOCUS_SAVED)`)).toBe("true:true");
    vm.run(`MOCK.fire(FamiliarFrame, "OnDragStop") MOCK.fire(NS.UI.viewBtn, "OnClick")`);
    expect(vm.run(`local p, _, _, x, y = FamiliarFrame:GetPoint() return p .. ":" .. x .. ":" .. y`)).toBe("TOPLEFT:100:-228");
    expect(vm.run(`return tostring(FamiliarFrame:GetWidth()) .. ":" .. tostring(FamiliarFrame:GetHeight())`)).toBe("720:440");
    expect(vm.run(`return tostring(NS.UI.focusMode) .. ":" .. tostring(NS.UI.listPane:IsShown()) .. ":" .. tostring(NS.Tracker.IsShown())`)).toBe("false:true:true");
    for (const width of [560, 720, 1100]) {
      vm.run(`FamiliarFrame:SetSize(${width}, 440) NS.UI.SetFocusMode(true)`);
      expect(Number(vm.run(`return tostring(FamiliarFrame:GetWidth())`))).toBe(width - 236);
      vm.run(`NS.UI.SetFocusMode(true) NS.UI.SetFocusMode(false)`);
      expect(Number(vm.run(`return tostring(FamiliarFrame:GetWidth())`))).toBe(width);
    }
    vm.run(`FamiliarFrame:SetPoint("BOTTOMRIGHT", UIParent, "CENTER", 50, 75)`);
    for (let i = 0; i < 3; i++) {
      vm.run(`NS.UI.SetFocusMode(true) FamiliarFrame:SetSize(400, 360) MOCK.fire(FamiliarFrame, "OnDragStop") NS.UI.SetFocusMode(false)`);
      expect(vm.run(`local p, rel, rp, x, y = FamiliarFrame:GetPoint() return p .. ":" .. tostring(rel == UIParent) .. ":" .. rp .. ":" .. x .. ":" .. y`)).toBe("BOTTOMRIGHT:true:CENTER:50:75");
    }
    vm.run(`NS.UI.SetLogCollapsed(true) FOCUS_WIDTH = FamiliarFrame:GetWidth() NS.Tracker.frame:Hide() NS.UI.SetFocusMode(true) NS.UI.SetFocusMode(false)`);
    expect(vm.run(`return tostring(FamiliarFrame:GetWidth() == FOCUS_WIDTH) .. ":" .. tostring(NS.UI.logCollapsed) .. ":" .. tostring(NS.Tracker.IsShown())`)).toBe("true:true:false");
    vm.run(`NS.UI.SetLogCollapsed(false) FamiliarFrame:SetSize(720, 440) FamiliarComposer:SetText("") FamiliarComposer:ClearFocus()`);
  });

  it("keys and slash decisions in compact view carry immediate context; navigation restores full view and preserves draft", () => {
    vm.run(`NS.UI.SetFocusMode(true) FamiliarComposer:SetText("check target") NS.UI.Key("next") SlashCmdList.FAMILIAR("deny")`);
    expect(vm.run(`return NS.UI.draftNotice:GetText()`)).toContain("check the message target");
    advance(2);
    expect(messages.filter(m => m.t === "key" && m.k === "deny").at(-1)).toMatchObject({ view: "focus", src: "slash" });
    vm.run(`NS.UI.Key("back")`);
    expect(vm.run(`return tostring(NS.UI.focusMode)`)).toBe("false");
    expect(vm.run(`return FamiliarComposer:GetText()`)).toBe("check target");
    advance(2);
    expect(last("key")).toMatchObject({ k: "back", view: "full" });
    vm.run(`NS.UI.SetFocusMode(true) SlashCmdList.FAMILIAR("ask")`);
    expect(vm.run(`return tostring(NS.UI.focusMode)`)).toBe("false");
    vm.run(`NS.UI.SetFocusMode(true) MOCK.fire(FamiliarComposer, "OnEscapePressed")`);
    expect(vm.run(`return tostring(NS.UI.focusMode) .. ":" .. tostring(FamiliarComposer:HasFocus())`)).toBe("true:false");
    vm.run(`NS.UI.SetFocusMode(false) FamiliarComposer:SetText("")`);
    // A fresh addon instance reads full-size saved settings, never the session focus rectangle.
    const fresh = new LuaVM();
    fresh.runFile(path.join(__dirname, "wowmock.lua"));
    fresh.loadAddon(...tocFiles);
    fresh.run(`MOCK.event("ADDON_LOADED", "Familiar") MOCK.event("PLAYER_LOGIN")`);
    expect(fresh.run(`return tostring(NS.UI.focusMode) .. ":" .. tostring(FamiliarFrame:GetWidth())`)).toBe("false:720");
  });

  it("the resize grip has its own corner, above everything in the window", () => {
    const lv = vm.run(`return NS.UI.grip:GetFrameLevel() - FamiliarFrame:GetFrameLevel()`);
    expect(Number(lv)).toBeGreaterThanOrEqual(20);
  });
});

describe("send feedback is the same for every way of sending", () => {
  const lastChat = () => vm.run(`return MOCK.chat[#MOCK.chat]`) as string;
  const history = () => vm.run(`return table.concat(NS.db.history, " || ")`) as string;

  it("/fam ask and /fam <provider> say when a message is too long, and only remember what was sent", () => {
    vm.run(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {}, providers = { "claude", "codex", "hermes" } }`);
    const huge = `string.rep("x", 60000)`;
    for (const cmd of ["ask ", "hermes "]) {
      const outbox = vm.run(`return tostring(#NS.db.outbox)`);
      vm.run(`SlashCmdList.FAMILIAR("${cmd}" .. ${huge})`);
      expect(lastChat()).toContain("too long");
      expect(lastChat()).not.toMatch(/asking|summoning/);
      expect(vm.run(`return tostring(#NS.db.outbox)`)).toBe(outbox);
      expect(history()).not.toContain("xxxxxxxxxx");
    }
    vm.run(`SlashCmdList.FAMILIAR("hermes tidy the notes folder")`);
    expect(lastChat()).toContain("summoning hermes");
    expect(history().split(" || ").at(-1)).toBe("tidy the notes folder"); // Ctrl+Up recalls it like any other send
  });

  it("on/off words work in any case instead of going to the familiar as a prompt", () => {
    const prompts = messages.filter((m) => m.t === "prompt").length;
    vm.run(`SlashCmdList.FAMILIAR("sound ON")`);
    advance(1);
    expect(last("key")).toMatchObject({ k: "sound", a: "on" });
    expect(messages.filter((m) => m.t === "prompt").length).toBe(prompts);
  });

  it("the composer warns once a message is longer than Familiar can send", () => {
    const cap = Number(vm.run(`return tostring(NS.Link.maxPayload())`));
    expect(cap).toBeGreaterThan(30_000);
    vm.run(`FamiliarComposer:SetText(string.rep("x", ${cap})) MOCK.fire(FamiliarComposer, "OnTextChanged", true)`);
    expect(vm.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("true");
    expect(vm.run(`return NS.UI.draftNotice:GetText()`)).toMatch(/too long to send/i);
    vm.run(`FamiliarComposer:SetText("short") MOCK.fire(FamiliarComposer, "OnTextChanged", true)`);
    expect(vm.run(`return tostring(NS.UI.draftNotice:IsShown())`)).toBe("false");
    vm.run(`FamiliarComposer:SetText("") MOCK.fire(FamiliarComposer, "OnTextChanged", true)`);
  });
});

describe("continue in the agent's own app", () => {
  it("/fam open asks Familiar to hand the selected quest to its app; with words it prints its usage", () => {
    vm.run(`SlashCmdList.FAMILIAR("open")`);
    advance(1);
    expect(last("key")).toMatchObject({ k: "open" });
    const prompts = messages.filter((m) => m.t === "prompt").length;
    vm.run(`SlashCmdList.FAMILIAR("open the settings file")`);
    advance(1);
    expect(messages.filter((m) => m.t === "prompt").length).toBe(prompts);
    expect(vm.run(`return MOCK.chat[#MOCK.chat]`)).toContain("usage: /fam archive | unarchive | open");
  });
});

describe("UX round 3: keys, text size, combat, tracker", () => {
  it("keybindings: Toggle, type to your familiar, Approve, Deny, Stop, Next, Prev - and nothing else", () => {
    const xml = fs.readFileSync(path.join(ADDON_DIR, "Bindings.xml"), "utf8");
    const names = [...xml.matchAll(/<Binding name="(\w+)"/g)].map((m) => m[1]);
    expect(names).toEqual(["FAMILIAR_TOGGLE", "FAMILIAR_FOCUS", "FAMILIAR_APPROVE", "FAMILIAR_DENY", "FAMILIAR_STOP", "FAMILIAR_NEXT", "FAMILIAR_PREV"]);
    for (const name of names) expect(vm.run(`return tostring(_G.BINDING_NAME_${name})`), name).not.toBe("nil");
    expect(vm.run(`return tostring(Familiar.Scroll) .. tostring(Familiar.ToggleTracker) .. tostring(Familiar.ToggleLog) .. tostring(Familiar.ToggleView)`)).toBe("nilnilnilnil");
    // "Focus" means the keyboard only: the message box binding, and /fam focus game | stay.
    expect(vm.run(`return BINDING_NAME_FAMILIAR_FOCUS`)).toMatch(/keyboard/);
  });

  it("one view button cycles Full -> Quest only -> Compact -> Full", () => {
    vm.run(`NS.UI.SetFocusMode(false) NS.UI.SetLogCollapsed(false) NS.UI.Show()`);
    const state = () => vm.run(`return tostring(NS.UI.logCollapsed) .. ":" .. tostring(NS.UI.focusMode) .. ":" .. NS.UI.viewBtn:GetText()`);
    expect(state()).toBe("false:false:Quest only");
    vm.run(`MOCK.fire(NS.UI.viewBtn, "OnClick")`);
    expect(state()).toBe("true:false:Compact");
    expect(vm.run(`return tostring(NS.UI.listPane:IsShown())`)).toBe("false");
    vm.run(`MOCK.fire(NS.UI.viewBtn, "OnClick")`);
    expect(state()).toBe("true:true:Full view");
    vm.run(`MOCK.fire(NS.UI.viewBtn, "OnClick")`);
    expect(state()).toBe("false:false:Quest only");
    expect(vm.run(`return tostring(NS.UI.listPane:IsShown())`)).toBe("true");
    advance(2);
    expect(last("layout")).toMatchObject({ focus: false, panel: true });
    // /fam log also leaves compact view.
    vm.run(`NS.UI.SetFocusMode(true) SlashCmdList.FAMILIAR("log")`);
    expect(state()).toBe("true:false:Compact");
    vm.run(`SlashCmdList.FAMILIAR("log")`);
    expect(state()).toBe("false:false:Quest only");
  });

  it("+ Quest offers all enabled familiars (including ACP), and starts at once when there is only one", () => {
    const keyMsgsAfter = (run: string) => {
      const before = messages.length;
      vm.run(run);
      advance(1);
      return messages.slice(before).filter((m) => m.t === "key");
    };
    const keysAfter = (run: string) => keyMsgsAfter(run).map((m) => m.k);
    vm.run(`NS.UI.SetFocusMode(false) NS.UI.Show() FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, providers = { "claude", "codex" } }`);
    expect(vm.run(`return tostring(NS.UI.keys.newClaude) .. tostring(NS.UI.keys.newCodex)`)).toBe("nilnil"); // one button now
    expect(keysAfter(`NS.UI.keys.newQuest:GetScript("OnClick")()`)).toEqual([]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("true");
    const shown = () => vm.run(`local t = {} for _, b in ipairs(NS.UI.questMenu.buttons) do if b:IsShown() then t[#t + 1] = b:GetText() end end return table.concat(t, ",")`);
    expect(shown()).toBe("Claude Code,Codex");
    // The menu opens over the quest list, where the Glass paints: it is reported as an occluder.
    expect(last("layout").occ?.length ?? 0).toBeGreaterThanOrEqual(1);
    const codex = `(function() for _, b in ipairs(NS.UI.questMenu.buttons) do if b.key == "newCodex" then return b end end end)()`;
    expect(keysAfter(`MOCK.fire(${codex}, "OnClick")`)).toEqual(["newCodex"]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("false");
    // Enabled ACP familiars (e.g. Hermes, Grok, custom) appear in + Quest and send { k = "new", a = id }.
    vm.run(`FamiliarSyncData.providers = { "claude", "hermes", "gemini" }`);
    expect(keysAfter(`NS.UI.keys.newQuest:GetScript("OnClick")()`)).toEqual([]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("true");
    expect(shown()).toBe("Claude Code,Hermes,Gemini");
    const hermes = `(function() for _, b in ipairs(NS.UI.questMenu.buttons) do if b.id == "hermes" then return b end end end)()`;
    expect(keyMsgsAfter(`MOCK.fire(${hermes}, "OnClick")`)).toEqual([expect.objectContaining({ k: "new", a: "hermes" })]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("false");
    // Only one familiar switched on (built-in or ACP): + Quest starts it directly without a menu.
    vm.run(`FamiliarSyncData.providers = { "claude" }`);
    expect(keysAfter(`NS.UI.keys.newQuest:GetScript("OnClick")()`)).toEqual(["newClaude"]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("false");
    vm.run(`FamiliarSyncData.providers = { "hermes" }`);
    expect(keyMsgsAfter(`NS.UI.keys.newQuest:GetScript("OnClick")()`)).toEqual([expect.objectContaining({ k: "new", a: "hermes" })]);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("false");
    // Closing the window closes the menu (and nil providers falls back to Claude Code + Codex).
    vm.run(`FamiliarSyncData.providers = nil NS.UI.keys.newQuest:GetScript("OnClick")()`);
    expect(shown()).toBe("Claude Code,Codex");
    vm.run(`NS.UI.Hide()`);
    expect(vm.run(`return tostring(FamiliarQuestMenu:IsShown())`)).toBe("false");
    vm.run(`NS.UI.Show()`);
    advance(1);
  });

  it("tooltip show / hide bursts cost one occluder check, and none while nothing of ours is visible", () => {
    const state = draftBoot();
    state.run(`MOCK.advance(5)`);
    const layouts = () => Number(state.run(`local n = 0 for _, t in ipairs(draftSent) do if t == "layout" then n = n + 1 end end return n`));
    // Far from the minimap button: tooltips churn, nothing covers our frames, nothing is sent.
    let before = layouts();
    state.run(`GameTooltip.__x = 900 for i = 1, 20 do GameTooltip:Show() GameTooltip:Hide() end MOCK.advance(0.2)`);
    expect(layouts()).toBe(before);
    // Over the button: one layout for the change, not one per show / hide.
    before = layouts();
    state.run(`GameTooltip.__x, GameTooltip.__y, GameTooltip.__w, GameTooltip.__h = 90, 90, 80, 40 for i = 1, 5 do GameTooltip:Hide() GameTooltip:Show() end MOCK.advance(0.2)`);
    expect(layouts()).toBe(before + 1);
    // Nothing of ours visible (button hidden, window and tracker closed): nothing is sent.
    state.run(`GameTooltip:Hide() MOCK.advance(0.2) if NS.Tracker.IsShown() then NS.Tracker.Toggle() end FamiliarMinimapButton:Hide() MOCK.advance(1)`);
    before = layouts();
    state.run(`for i = 1, 5 do GameTooltip:Show() GameTooltip:Hide() end MOCK.advance(0.2)`);
    expect(layouts()).toBe(before);
    // A failing check stays alive (the guard keeps it) instead of switching occluders off for good.
    state.run(`FamiliarMinimapButton:Show() NS.Minimap.button = setmetatable({}, { __index = function() error("boom") end })
      GameTooltip:Show() MOCK.advance(0.2) NS.Minimap.button = FamiliarMinimapButton`);
    before = layouts();
    state.run(`GameTooltip:Hide() GameTooltip:Show() MOCK.advance(0.2)`);
    expect(layouts()).toBe(before + 1);
  });

  it("the periodic layout resend slows down while the window is closed", () => {
    const state = draftBoot();
    const layouts = () => Number(state.run(`local n = 0 for _, t in ipairs(draftSent) do if t == "layout" then n = n + 1 end end return n`));
    state.run(`NS.UI.Hide() MOCK.advance(5)`);
    let before = layouts();
    state.run(`MOCK.advance(32)`);
    expect(layouts() - before).toBeLessThanOrEqual(2);
    state.run(`NS.UI.Show() MOCK.advance(1)`);
    before = layouts();
    state.run(`MOCK.advance(32)`);
    expect(layouts() - before).toBeGreaterThanOrEqual(7);
  }, 30_000); // simulates 64 s of game time in the Lua VM; slow on a busy PC

  it("the window states what it knows about Familiar: never ran, closed (dated), or a dated saved status", () => {
    const at = (sync: string) => {
      const s = draftBoot(sync);
      const status = s.run(`for _, f in ipairs(MOCK.frames) do if f.__parent == NS.UI.status and f.__kind == "FontString" then return f:GetText() end end`) as string;
      return { status, note: s.run(`return NS.UI.savedNote:GetText()`) as string };
    };
    const date = /\d{4}-\d\d-\d\d \d\d:\d\d/.source;
    const never = at("");
    expect(never.status).toContain("Familiar isn't running on your PC - start it there");
    expect(never.note).toContain("No saved status: Familiar hasn't run on your PC yet");
    const closed = at(`FamiliarSyncData = { generatedAt = GetServerTime() - 600, stoppedAt = GetServerTime() - 600, acked = {} }`);
    expect(closed.status).toMatch(new RegExp(`Familiar was closed ${date} - start it on your PC`));
    expect(closed.note).toMatch(new RegExp(`Familiar was closed on ${date}\\.`));
    const saved = at(`FamiliarSyncData = { generatedAt = GetServerTime() - 60, acked = {}, notice = "Saved quests need attention." }`);
    expect(saved.note).toMatch(new RegExp(`Saved ${date}\\. Live view resumes when the game window is active; if it does not, open Familiar from the tray\\.`));
    expect(saved.status).toMatch(new RegExp(`Saved ${date} - not live`));
    expect(saved.note).toContain("Saved quests need attention.");
    for (const s of [never, closed, saved]) {
      expect(s.note).toContain("This is a saved status, not the conversation");
      expect(s.status + s.note).not.toMatch(/isn't drawing|is it running/);
    }
    // The window never shows titles or text from a saved copy an older version wrote.
    const old = draftBoot(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = { { kind = "thread", text = "OLD-TITLE" } }, selected = { title = "OLD-TITLE", text = "OLD-REPLY" } }`);
    expect(old.run(`local t = {} for _, f in ipairs(MOCK.frames) do if f.__kind == "FontString" then t[#t + 1] = f:GetText() end end return table.concat(t, "|")`)).not.toMatch(/OLD-/);
  });

  it("login adopts the companion's text size from FamiliarSync; without it, the saved size stays", () => {
    const rowHAt = (saved: string) => {
      const s = draftBoot(saved);
      s.run(`NS.UI.Show()`);
      return { rowH: Number(s.run(`return NS.Layout.Build().rowH`)), rows: Number(s.run(`return NS.UI.ROW_H`)) };
    };
    const base = rowHAt(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {} }`);
    expect(base.rows).toBe(16);
    const synced = rowHAt(`FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {}, fontScale = 1.2 }`);
    expect(synced.rows).toBe(19);
    expect(synced.rowH / base.rowH).toBeCloseTo(19 / 16, 2);
    // The companion wins over a size set earlier with /fam font.
    expect(rowHAt(`FamiliarDB = { fontScale = 1.5 } FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {}, fontScale = 1 }`).rows).toBe(16);
    // No snapshot (or none with a size): keep the saved size.
    expect(rowHAt(`FamiliarDB = { fontScale = 1.5 }`).rows).toBe(24);
    expect(rowHAt(`FamiliarDB = { fontScale = 1.5 } FamiliarSyncData = { generatedAt = GetServerTime(), acked = {}, list = {} }`).rows).toBe(24);
    // Out-of-range or unusable values never break the list.
    expect(rowHAt(`FamiliarSyncData = { fontScale = 9 }`).rows).toBe(26);
    expect(rowHAt(`FamiliarSyncData = { fontScale = 0.1 }`).rows).toBe(13);
    expect(rowHAt(`FamiliarSyncData = { fontScale = "big" }`).rows).toBe(16);
  });

  it("/fam stream only turns Stream-safe on; /fam tutorial opens the practice quest; both are in /fam help", () => {
    const keysSince = (before: number) => messages.slice(before).filter((m) => m.t === "key");
    let before = messages.length;
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("stream on") SlashCmdList.FAMILIAR("stream OFF") SlashCmdList.FAMILIAR("stream")`);
    advance(2);
    expect(keysSince(before)).toEqual([expect.objectContaining({ k: "stream", a: "on" }), expect.objectContaining({ k: "stream", a: "on" })]);
    expect(vm.run(`return table.concat(MOCK.chat, " | ")`)).toContain("turn it off in the control panel");
    before = messages.length;
    vm.run(`NS.UI.Hide() SlashCmdList.FAMILIAR("tutorial")`);
    advance(1);
    expect(keysSince(before)).toEqual([expect.objectContaining({ k: "tutorial", src: "slash", view: "full" })]);
    expect(vm.run(`return tostring(NS.UI.IsShown())`)).toBe("true");
    // With extra words these print their usage: no key and no message for a familiar.
    before = messages.length;
    vm.run(`SlashCmdList.FAMILIAR("tutorial for dummies") SlashCmdList.FAMILIAR("stream is blurry")`);
    advance(2);
    expect(messages.slice(before).filter((m) => ["key", "prompt"].includes(m.t))).toEqual([]);
    vm.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("help")`);
    const help = vm.run(`return table.concat(MOCK.chat, " || ")`);
    expect(help).toMatch(/\/fam stream - turn Stream-safe on/);
    expect(help).toMatch(/\/fam tutorial/);
  });

  it("the combat flag keeps flowing: PLAYER_REGEN_DISABLED / ENABLED set layout.combat", () => {
    vm.run(`MOCK.event("PLAYER_REGEN_DISABLED")`);
    advance(1);
    expect(last("layout").combat).toBe(true);
    vm.run(`MOCK.event("PLAYER_REGEN_ENABLED")`);
    advance(1);
    expect(last("layout").combat).toBe(false);
  });

  it("the tracker has no native fill (the Glass paints it): clear background, border kept", () => {
    expect(Number(vm.run(`return NS.Tracker.frame.__bg[4]`))).toBe(0);
    expect(Number(vm.run(`return NS.Tracker.frame.__border[4]`))).toBeGreaterThan(0);
  });
});

describe("minimap and title icons", () => {
  // The two icon textures are the Texture children of the minimap button and of the main window.
  const iconPaths = (state: LuaVM) =>
    state.run(`
      local out = {}
      for _, f in ipairs(MOCK.frames) do
        local p = f.__parent
        if f.__kind == "Texture" and p and (p.__name == "FamiliarMinimapButton" or p.__name == "FamiliarFrame") and f.__texture
            and (f.__texture == NS.ICON or f.__texture == NS.ICON_FALLBACK) then
          out[#out + 1] = p.__name .. "=" .. f.__texture
        end
      end
      table.sort(out)
      return table.concat(out, "|")`);
  const diagLine = (state: LuaVM) => {
    state.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("diag")`);
    return state.run(`return table.concat(MOCK.chat, "|")`).split("|").find((l) => l.includes("icon:")) ?? "";
  };

  it("minimap and title icons use the addon's own texture and fall back to the game's owl icon when the client refuses it", () => {
    const own = draftBoot();
    const ownPath = own.run(`return NS.ICON`);
    expect(ownPath).toBe("Interface\\AddOns\\Familiar\\media\\familiar");
    expect(own.run(`return NS.iconSource`)).toBe("own");
    expect(iconPaths(own)).toBe(`FamiliarFrame=${ownPath}|FamiliarMinimapButton=${ownPath}`);
    expect(diagLine(own)).toMatch(/icon: own$/);

    const refused = draftBoot(`MOCK.textureOk = false`);
    const fallback = refused.run(`return NS.ICON_FALLBACK`);
    expect(fallback).toBe("Interface\\Icons\\Ability_Hunter_Pet_Owl");
    expect(refused.run(`return NS.iconSource`)).toBe("fallback");
    expect(iconPaths(refused)).toBe(`FamiliarFrame=${fallback}|FamiliarMinimapButton=${fallback}`);
    expect(diagLine(refused)).toMatch(/icon: fallback \(game icon\)$/);
  });

  it("SetIcon reports which texture it left on the widget", () => {
    const state = draftBoot();
    expect(state.run(`local t = UIParent:CreateTexture() return NS.SetIcon(t) .. "|" .. t:GetTexture()`)).toBe("own|" + state.run(`return NS.ICON`));
    expect(state.run(`MOCK.textureOk = false local t = UIParent:CreateTexture() local r = NS.SetIcon(t) MOCK.textureOk = true return r .. "|" .. t.__texture`)).toBe(
      "fallback|" + state.run(`return NS.ICON_FALLBACK`),
    );
  });

  it("ships the texture as a 64x64 32-bit TGA the client can load", () => {
    const tga = fs.readFileSync(path.join(ADDON_DIR, "media", "familiar.tga"));
    expect(tga[1]).toBe(0); // no colour map
    expect([2, 10]).toContain(tga[2]); // uncompressed or RLE true-colour
    expect([tga.readUInt16LE(12), tga.readUInt16LE(14)]).toEqual([64, 64]);
    expect(tga[16]).toBe(32);
    expect(tga[17] & 0x0f).toBe(8); // 8 alpha bits
    if (tga[2] === 2) expect(tga.length).toBeGreaterThanOrEqual(18 + tga[0] + 64 * 64 * 4); // all pixel rows present
  });
});

describe("minimap button rect (layout.mini)", () => {
  const sentLayouts = (state: LuaVM) => Number(state.run(`local n = 0 for _, t in ipairs(draftSent) do if t == "layout" then n = n + 1 end end return n`));
  const mini = (state: LuaVM) => state.run(`local m = NS.Layout.Build().mini return m and table.concat(m, ",") or "none"`);

  it("is the button's rect through the shared rect helper, scaled and flipped to physical pixels", () => {
    const state = draftBoot();
    // mock geometry: (100,100) 31x31 in a minimap at UI scale 0.8, 979 px tall screen -> k = 0.8 * 979 / 768
    expect(mini(state)).toBe("102,845,32,32");
    expect(mini(state)).toBe(state.run(`return table.concat(NS.Layout.prect(FamiliarMinimapButton), ",")`));
  });

  it("is there even when an older version saved minimap.hide (it had no way to be set or undone)", () => {
    const state = draftBoot(`FamiliarDB = { minimap = { angle = 210, hide = true } }`);
    expect(state.run(`return tostring(FamiliarDB.minimap.hide)`)).toBe("nil");
    expect(mini(state)).toBe("102,845,32,32");
  });

  it("is absent while the button is hidden, and back when it is shown again", () => {
    const state = draftBoot();
    state.run(`FamiliarMinimapButton:Hide()`);
    expect(mini(state)).toBe("none");
    state.run(`FamiliarMinimapButton:Show() Minimap:Hide()`); // the minimap itself hidden hides its children
    expect(mini(state)).toBe("none");
    state.run(`Minimap:Show()`);
    expect(mini(state)).toBe("102,845,32,32");
  });

  it("a minimap drag stop sends a fresh layout within 0.1 s with the moved rect", () => {
    const state = draftBoot();
    state.run(`MOCK.advance(5)`);
    const before = sentLayouts(state);
    state.run(`FamiliarMinimapButton.__x = 200 MOCK.fire(FamiliarMinimapButton, "OnDragStart") MOCK.fire(FamiliarMinimapButton, "OnDragStop")`);
    expect(sentLayouts(state)).toBe(before); // debounced, not sent synchronously
    state.run(`MOCK.advance(0.1)`);
    expect(sentLayouts(state)).toBe(before + 1);
    expect(mini(state)).toBe("204,845,32,32");
  });

  it("a frame over the button is listed as an occluder even with the window and tracker closed", () => {
    const state = draftBoot();
    state.run(`if NS.Tracker.IsShown() then NS.Tracker.Toggle() end`);
    state.run(`MOCK.advance(5)`); // let the toggle's own layout and the ticker settle
    expect(state.run(`return tostring(NS.UI.IsShown() or NS.Tracker.IsShown())`)).toBe("false");
    expect(state.run(`return tostring(NS.Layout.Build().occ)`)).toBe("nil");
    state.run(`GameTooltip.__x, GameTooltip.__y, GameTooltip.__w, GameTooltip.__h = 90, 90, 80, 40 GameTooltip:Show()`);
    expect(state.run(`local o = NS.Layout.Build().occ return o and #o or 0`)).toBe("1");
    const before = sentLayouts(state);
    state.run(`MOCK.advance(0.1)`);
    expect(sentLayouts(state)).toBe(before + 1); // the OnShow hook noticed (CheckOccluders no longer needs a window)
    state.run(`GameTooltip:Hide() GameTooltip.__x = 900`);
    state.run(`GameTooltip:Show()`); // elsewhere on screen: not an occluder of the button
    expect(state.run(`return tostring(NS.Layout.Build().occ)`)).toBe("nil");
  });

  it("/fam diag prints the button's rect, or 'hidden'", () => {
    const diag = (state: LuaVM) => {
      state.run(`MOCK.chat = {} SlashCmdList.FAMILIAR("diag")`);
      return state.run(`return table.concat(MOCK.chat, "|")`).split("|").find((l) => l.includes("minimap:")) ?? "";
    };
    expect(diag(draftBoot())).toMatch(/minimap: 102,845 32×32$/);
    const hidden = draftBoot();
    hidden.run(`FamiliarMinimapButton:Hide()`);
    expect(diag(hidden)).toMatch(/minimap: hidden$/);
  });
});

describe("performance & correctness regressions (addon)", () => {
  it("dirty-cell paint matches full frame colors/visibility across idle <-> full transitions and O(1) queue ordering", () => {
    const tr = new LuaVM();
    tr.runFile(path.join(__dirname, "wowmock.lua"));
    tr.loadAddon("Json.lua", "Link.lua");
    tr.run(`
      NS.Guard = function(_, f) return f end
      texCalls = { color = 0, show = 0, hide = 0 }
      allTex = {}
      local origCreateFrame = CreateFrame
      function CreateFrame(...)
        local f = origCreateFrame(...)
        local origCT = f.CreateTexture
        function f:CreateTexture(...)
          local t = origCT(self, ...)
          allTex[#allTex + 1] = t
          local sc, sh, hd = t.SetColorTexture, t.Show, t.Hide
          t.SetColorTexture = function(s, r, g, b, a) texCalls.color = texCalls.color + 1; return sc(s, r, g, b, a) end
          t.Show = function(s) texCalls.show = texCalls.show + 1; return sh(s) end
          t.Hide = function(s) texCalls.hide = texCalls.hide + 1; return hd(s) end
          return t
        end
        return f
      end
      NS.Link.Init()
      lastStepped = nil
      local origStep = NS.Link.Step
      NS.Link.Step = function(now)
        local cells, cols, rows = origStep(now)
        if cells then lastStepped = { cells = cells, cols = cols, rows = rows } end
        return cells, cols, rows
      end
      MOCK.advance(0.1)
    `);
    expect(Number(tr.run(`local vis = 0; for i = 1, 256 do if allTex[i]:IsShown() then vis = vis + 1 end end; return vis`))).toBe(32);

    tr.run(`texCalls = { color = 0, show = 0, hide = 0 } MOCK.advance(1.1)`);
    const idleDelta = JSON.parse(tr.run(`return string.format('{"color":%d,"show":%d,"hide":%d}', texCalls.color, texCalls.show, texCalls.hide)`));
    expect(idleDelta.show).toBe(0);
    expect(idleDelta.hide).toBe(0);
    expect(idleDelta.color).toBeLessThan(16);

    // Enqueue background then urgent with key coalescing; urgent must preempt background and coalesce stale key.
    tr.run(`
      NS.Link.Enqueue('{"t":"bg","n":1}')
      NS.Link.Enqueue('{"t":"bg","n":2}')
      NS.Link.Enqueue('{"t":"layout","v":1}', { key = "layout", urgent = true })
      NS.Link.Enqueue('{"t":"layout","v":2}', { key = "layout", urgent = true })
    `);
    expect(Number(tr.run(`return NS.Link.QueueDepth()`))).toBe(3);

    tr.run(`MOCK.advance(0.2)`); // pops urgent layout v2 (first 64x4 frame)
    const mismatch64 = tr.run(`
      local cells, cols, rows = lastStepped.cells, lastStepped.cols, lastStepped.rows
      if cols ~= 64 or rows ~= 4 then return "bad-dims:" .. cols .. "x" .. rows end
      for r = 0, rows - 1 do
        for c = 0, cols - 1 do
          local tex = allTex[r * 64 + c + 1]
          if not tex:IsShown() then return "hidden:" .. r .. "," .. c end
          local sym = cells[r * cols + c + 1]
          local er, eg, eb
          if sym < 0 then er, eg, eb = NS.Link.FinderColor(-sym) else er, eg, eb = NS.Link.symbolColor(sym) end
          local col = tex.__color
          if math.abs(col[1] - er) > 1e-6 or math.abs(col[2] - eg) > 1e-6 or math.abs(col[3] - eb) > 1e-6 then
            return "color:" .. r .. "," .. c
          end
        end
      end
      return "ok"
    `);
    expect(mismatch64).toBe("ok");

    // Finish draining queue back to idle and confirm rows 1..3 hide while row 0 stays exact.
    tr.run(`MOCK.advance(1.5)`);
    expect(Number(tr.run(`return NS.Link.QueueDepth()`))).toBe(0);
    const mismatchIdle = tr.run(`
      local cells, cols, rows = lastStepped.cells, lastStepped.cols, lastStepped.rows
      if cols ~= 32 or rows ~= 1 then return "bad-idle:" .. cols .. "x" .. rows end
      for r = 0, 3 do
        for c = 0, 63 do
          local tex = allTex[r * 64 + c + 1]
          if r == 0 and c < 32 then
            if not tex:IsShown() then return "hidden-idle:" .. c end
            local sym = cells[c + 1]
            local er, eg, eb
          if sym < 0 then er, eg, eb = NS.Link.FinderColor(-sym) else er, eg, eb = NS.Link.symbolColor(sym) end
            local col = tex.__color
            if math.abs(col[1] - er) > 1e-6 or math.abs(col[2] - eg) > 1e-6 or math.abs(col[3] - eb) > 1e-6 then
              return "color-idle:" .. c
            end
          elseif tex:IsShown() then
            return "visible-unused:" .. r .. "," .. c
          end
        end
      end
      return "ok"
    `);
    expect(mismatchIdle).toBe("ok");

    // Verify urgent order preempts queued background and respects in-flight coalescing guard.
    const poppedPayloads = tr.run(`
      local seen = {}
      local origEncode = NS.Link.encodeFrame
      NS.Link.encodeFrame = function(cols, rows, seq, flags, msgId, idx, count, payload)
        if payload ~= "" then seen[#seen + 1] = payload end
        return origEncode(cols, rows, seq, flags, msgId, idx, count, payload)
      end
      NS.Link.Enqueue('bgA')
      NS.Link.Enqueue('urg1', { urgent = true, key = "k" })
      NS.Link.Enqueue('urg2', { urgent = true, key = "k" })
      NS.Link.Enqueue('bgB')
      NS.Link.Enqueue('urg3', { urgent = true })
      MOCK.advance(1.5)
      return table.concat(seen, ",")
    `);
    expect(poppedPayloads).toBe("urg2,urg3,bgA,bgB");

    // Preempted multichunk replacement: A0 -> U0 -> A1 -> A2 -> B0 (A's remaining chunks survive U preemption + B replacement).
    const preemptOrder = tr.run(`
      local cap = NS.Link.payloadCapacity(NS.Link.cols, NS.Link.rows)
      local seq = {}
      local origEncode = NS.Link.encodeFrame
      NS.Link.encodeFrame = function(cols, rows, s, flags, msgId, idx, count, payload)
        if payload ~= "" then
          seq[#seq + 1] = payload:sub(1, 1) .. tostring(idx) .. (flags == NS.Link.FLAG_REPEAT and "r" or "")
        end
        return origEncode(cols, rows, s, flags, msgId, idx, count, payload)
      end
      local msgA = string.rep("A", cap * 2 + 10) -- 3 chunks: A0, A1, A2
      assert(NS.Link.Enqueue(msgA, { key = "quests" }))
      assert(NS.Link.QueueDepth() == 3)
      -- Emit A0
      MOCK.time = MOCK.time + 0.1
      NS.Link.Step(MOCK.time); NS.Link.Step(MOCK.time)
      assert(NS.Link.QueueDepth() == 2)
      -- Urgent U0 preempts A while A1, A2 are still queued
      assert(NS.Link.Enqueue("U-urgent", { urgent = true }))
      MOCK.time = MOCK.time + 0.1
      NS.Link.Step(MOCK.time); NS.Link.Step(MOCK.time)
      -- Now B arrives with the same key "quests" while U0 is current; C then replaces unstarted B!
      assert(NS.Link.Enqueue("B-superseded", { key = "quests" }))
      assert(NS.Link.Enqueue("C-final", { key = "quests" }))
      assert(NS.Link.QueueDepth() == 3) -- A1, A2, C0
      while NS.Link.QueueDepth() > 0 do
        MOCK.time = MOCK.time + 0.1
        NS.Link.Step(MOCK.time); NS.Link.Step(MOCK.time)
      end
      NS.Link.encodeFrame = origEncode
      return table.concat(seq, ",")
    `);
    expect(preemptOrder).toBe("A0,U0,A1,A2,C0");

    // Reliable multi-chunk interleaving with urgent message, 1000 keyed replacements retain 1 node, and maxPayload boundary.
    const lazyChecks = tr.run(`
      local cap = NS.Link.payloadCapacity(NS.Link.cols, NS.Link.rows)
      local seq = {}
      local origEncode = NS.Link.encodeFrame
      NS.Link.encodeFrame = function(cols, rows, s, flags, msgId, idx, count, payload)
        if payload ~= "" then
          seq[#seq + 1] = payload:sub(1, 1) .. tostring(idx) .. (flags == NS.Link.FLAG_REPEAT and "r" or "")
        end
        return origEncode(cols, rows, s, flags, msgId, idx, count, payload)
      end
      assert(NS.Link.Enqueue(string.rep("R", cap + 5), { reliable = true })) -- 2 chunks x 2 passes = 4 frames
      assert(NS.Link.QueueDepth() == 4)
      MOCK.time = MOCK.time + 0.1
      NS.Link.Step(MOCK.time); NS.Link.Step(MOCK.time) -- R0
      assert(NS.Link.Enqueue("U!", { urgent = true }))
      while NS.Link.QueueDepth() > 0 do
        MOCK.time = MOCK.time + 0.1
        NS.Link.Step(MOCK.time); NS.Link.Step(MOCK.time)
      end
      -- 1000 keyed replacements must leave only 1 descriptor in the queue and exact QueueDepth.
      for i = 1, 1000 do
        assert(NS.Link.Enqueue("L" .. tostring(i), { key = "layout", urgent = true }))
      end
      assert(NS.Link.QueueDepth() == 1)
      -- Oversized payload (> maxPayload) fails cleanly without replacing queued keyed message; exact maxPayload succeeds.
      assert(not NS.Link.Enqueue(string.rep("X", NS.Link.maxPayload() + 1), { key = "layout", urgent = true }))
      assert(NS.Link.QueueDepth() == 1)
      assert(NS.Link.Enqueue(string.rep("M", NS.Link.maxPayload()), { key = "max" }))
      assert(NS.Link.QueueDepth() == 256) -- 1 layout + 255 max chunks
      -- Clear max by replacing with 1-chunk keyed message and drain both.
      assert(NS.Link.Enqueue("M1", { key = "max" }))
      assert(NS.Link.QueueDepth() == 2)
      NS.Link.encodeFrame = origEncode
      return table.concat(seq, ",")
    `);
    expect(lazyChecks).toBe("R0,U0,R1,R0r,R1r");
  });

  it("row hover tracking highlights hovered row, switches rows, and clears on leave or hide", () => {
    const state = new LuaVM();
    state.runFile(path.join(__dirname, "wowmock.lua"));
    state.run(`
      capturedRows = {}
      local origCreateFrame = CreateFrame
      function CreateFrame(kind, name, parent, template)
        local f = origCreateFrame(kind, name, parent, template)
        if not name and NS.UI and NS.UI.listPane and parent == NS.UI.listPane.content then
          capturedRows[#capturedRows + 1] = f
        end
        return f
      end
    `);
    state.loadAddon(...tocFiles);
    state.run(`
      MOCK.event("ADDON_LOADED", "Familiar")
      MOCK.event("PLAYER_LOGIN")
      SlashCmdList.FAMILIAR("")
      NS.UI.listPane.content:SetSize(220, 120)
      MOCK.advance(0.1)
      local lp = NS.UI.listPane
      local rowSet = {}
      for _, r in ipairs(capturedRows) do rowSet[r] = true end
      lp.IsMouseOver = function(s) return MOCK.mouseOver == s or rowSet[MOCK.mouseOver] == true end
    `);
    const hoverRes = state.run(`
      assert(#capturedRows >= 2)
      MOCK.mouseOver = capturedRows[1]
      MOCK.advance(0.05)
      local a1, a2 = capturedRows[1].hl:IsShown(), capturedRows[2].hl:IsShown()
      MOCK.mouseOver = capturedRows[2]
      MOCK.advance(0.05)
      local b1, b2 = capturedRows[1].hl:IsShown(), capturedRows[2].hl:IsShown()
      MOCK.mouseOver = nil
      MOCK.advance(0.05)
      local c1, c2 = capturedRows[1].hl:IsShown(), capturedRows[2].hl:IsShown()
      MOCK.mouseOver = capturedRows[1]
      MOCK.advance(0.05)
      local d1 = capturedRows[1].hl:IsShown()
      NS.UI.listPane.content:Hide()
      local e1 = capturedRows[1].hl:IsShown()
      return string.format("%s,%s|%s,%s|%s,%s|%s|%s", tostring(a1), tostring(a2), tostring(b1), tostring(b2), tostring(c1), tostring(c2), tostring(d1), tostring(e1))
    `);
    expect(hoverRes).toBe("true,false|false,true|false,false|true|false");
  });
});
