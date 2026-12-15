// "Which agents do you want Familiar to use?" — detection for the control panel's onboarding.
// Familiar never installs agents by itself and never touches credentials: it checks whether each
// harness is installed and whether its own sign-in exists (file presence / env var only — never
// reading the contents), opens the vendor's install page, and starts the vendor's own login in a
// visible terminal. Everything stays on this PC; nothing is sent anywhere by Familiar.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { peekConfig } from "../hub/config";
import { claudeNotDownloaded } from "./claude-download";
import { findCodexExe } from "./codex";
import { hermesHome } from "./hermes";
import { AcpProviderConfig, DEFAULT_ACP_PROVIDERS, providerInfo } from "./providers";
import { CommandResolver, createCommandResolver, resolveCommand } from "./which";

export interface ProviderSetup {
  id: string;
  label: string;
  glyph: string;
  installed: boolean;
  /** true / false, or undefined when Familiar can't tell (custom ACP agents). */
  signedIn?: boolean;
  /** "Use in Familiar". */
  enabled: boolean;
  /** One line: what's missing or how it signs in. */
  detail: string;
  installUrl?: string;
  /** Shown to copy; never run by Familiar. */
  installCommand?: string;
  canLogin: boolean;
}

interface Known {
  installUrl: string;
  installCommand?: string;
  installed(resolve?: CommandResolver): string | null;
  /** Why it isn't installed, when Familiar knows the fix (shown instead of "Not installed" and Install…). */
  why?(): string | undefined;
  signedIn(): boolean;
  how: string;
  /** Product name for "<name> found (<exe>)"; set when the path tells the user which install is used. */
  found?: string;
  /** Command line for the vendor's own sign-in (run in a visible terminal). */
  login(exe: string): string[] | null;
}

const home = os.homedir();
const exists = (...p: string[]) => fs.existsSync(path.join(...p));

let codexExeCache: { at: number; override?: string; exe: string | null } | undefined;
function cachedCodexExe(override?: string, resolve: CommandResolver = resolveCommand): string | null {
  const now = Date.now();
  if (codexExeCache && codexExeCache.override === override && now - codexExeCache.at < 30_000) {
    return codexExeCache.exe;
  }
  const exe = findCodexExe(override, resolve) ?? null;
  codexExeCache = { at: now, override, exe };
  return exe;
}

const KNOWN: Record<string, Known> = {
  claude: {
    installUrl: "https://docs.claude.com/en/docs/claude-code/setup",
    // The Agent SDK ships its own Claude Code; the CLI is only needed to sign in.
    installed: (resolve = resolveCommand) => (claudeNotDownloaded() ? null : resolve("claude") ?? "sdk"),
    why: claudeNotDownloaded,
    signedIn: () => exists(home, ".claude", ".credentials.json") || !!process.env.ANTHROPIC_API_KEY,
    how: "ANTHROPIC_API_KEY, or your installed Claude Code's existing sign-in",
    login: (exe) => (exe === "sdk" ? null : [exe, "/login"]),
  },
  codex: {
    installUrl: "https://openai.com/codex/",
    installCommand: "npm i -g @openai/codex",
    // Same resolver the backend runs: override, CLI on PATH (winget/scoop/npm), then the Codex app.
    installed: (resolve = resolveCommand) => cachedCodexExe(peekConfig().codexExe, resolve),
    signedIn: () => exists(process.env.CODEX_HOME || path.join(home, ".codex"), "auth.json") || !!process.env.OPENAI_API_KEY,
    how: "Codex app or `npm i -g @openai/codex`; signs in with a ChatGPT account or OPENAI_API_KEY",
    found: "Codex",
    login: (exe) => [exe, "login"],
  },
  hermes: {
    installUrl: "https://hermes-agent.nousresearch.com/",
    installed: (resolve = resolveCommand) => resolve("hermes"),
    signedIn: () => exists(hermesHome(), "auth.json") || exists(hermesHome(), ".env"),
    how: "Nous Portal, OpenRouter, Anthropic, OpenAI, xAI or a local model (set up in Hermes)",
    login: (exe) => [exe, "setup"],
  },
  grok: {
    installUrl: "https://x.ai/cli",
    installCommand: "winget install -e --id xAI.GrokBuild",
    installed: (resolve = resolveCommand) => resolve("grok"),
    signedIn: () => exists(process.env.GROK_HOME ?? path.join(home, ".grok"), "auth.json") || !!process.env.XAI_API_KEY,
    how: "Grok / SuperGrok account (browser sign-in) or XAI_API_KEY",
    login: (exe) => [exe, "login"],
  },
};

/** Whether a known agent is installed and its own sign-in exists (file presence / env var only, as
 * on the Familiars card); undefined for agents Familiar can't check (custom ACP agents). */
export function providerAvailable(id: string): boolean | undefined {
  const k = KNOWN[id];
  return k ? !!k.installed() && k.signedIn() : undefined;
}

export function providerSetup(
  enabled: (id: string) => boolean,
  custom: Record<string, Partial<AcpProviderConfig>> = {},
  opts?: { codexExe?: string; refresh?: boolean },
): ProviderSetup[] {
  if (opts?.refresh) codexExeCache = undefined;
  const resolve = createCommandResolver();
  const ids = [...new Set(["claude", "codex", ...Object.keys(DEFAULT_ACP_PROVIDERS), ...Object.keys(custom)])];
  return ids.map((id) => {
    const info = providerInfo(id);
    const k = KNOWN[id];
    if (!k) {
      const cmd = custom[id]?.command ?? "";
      const installed = !!resolve(cmd);
      return {
        id,
        label: custom[id]?.label ?? info.label,
        glyph: custom[id]?.glyph ?? info.glyph,
        installed,
        enabled: installed && enabled(id),
        detail: installed ? `ACP agent: ${path.basename(cmd)} (${custom[id]?.args?.length ?? 0} args)` : `${path.basename(cmd) || "(no command)"} not found on PATH`,
        canLogin: false,
      };
    }
    const exe = id === "codex" && opts && "codexExe" in opts ? cachedCodexExe(opts.codexExe, resolve) : k.installed(resolve);
    const signedIn = !!exe && k.signedIn();
    const why = exe ? undefined : k.why?.();
    return {
      id,
      label: info.label,
      glyph: info.glyph,
      installed: !!exe,
      signedIn,
      enabled: !!exe && enabled(id),
      detail: k.found
        ? exe ? `${k.found} found (${exe}) · ${signedIn ? "signed in" : "not signed in"}` : `Not installed · ${k.how}`
        : !exe ? why ?? "Not installed" : signedIn ? `Signed in · ${k.how}` : `Not signed in · ${k.how}`,
      installUrl: why ? undefined : k.installUrl,
      installCommand: k.installCommand,
      canLogin: !!exe && !!k.login(exe),
    };
  });
}

/** Open the vendor's own sign-in in a terminal window the user can see and type into. */
export function startLogin(id: string): string {
  const k = KNOWN[id];
  const exe = k?.installed();
  const cmd = exe && k.login(exe);
  if (!cmd) throw new Error(`No sign-in command for ${providerInfo(id).label}`);
  const line = cmd.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
  const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start", `"Sign in to ${providerInfo(id).label}"`, "cmd.exe", "/k", line], {
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: true,
  });
  child.unref();
  return line;
}
