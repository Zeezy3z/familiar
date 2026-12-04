// Windows Job Object supervisor + process-tree termination tests:
// struct layout, Win32 FFI bindings, non-Windows fallback, error resilience, backend wiring,
// and live Windows parent+grandchild zero-orphan termination.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpBackend } from "../src/agents/acp";
import { ClaudeBackend } from "../src/agents/claude";
import { CodexBackend } from "../src/agents/codex";
import {
  encodeExtendedLimitInfo,
  extendedLimitInfoLayout,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  type JobObjectWin32Api,
  killProcessTree,
  PROCESS_JOB_ASSIGN_ACCESS,
  PROCESS_SET_QUOTA,
  PROCESS_TERMINATE,
  ProcessJobObject,
  type ProcessSupervisor,
} from "../src/main/job-object";

const isWin = process.platform === "win32";
const cleanupPids = new Set<number>();
const cleanupDirs: string[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM means the process exists even if we cannot signal it; ESRCH means it is gone.
    return e?.code === "EPERM";
  }
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

function readFirstLine(stream: NodeJS.ReadableStream, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for line (got: ${JSON.stringify(buf)})`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        cleanup();
        resolve(buf.slice(0, nl).trim());
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`stream ended before newline (got: ${JSON.stringify(buf)})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
  });
}

afterEach(() => {
  for (const pid of cleanupPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  cleanupPids.clear();
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Win32 Job Object struct layout and constants", () => {
  it("matches native Windows ABI sizes and encodes JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE at LimitFlags", () => {
    expect(JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS).toBe(9);
    expect(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).toBe(0x00002000);
    expect(PROCESS_JOB_ASSIGN_ACCESS).toBe(PROCESS_SET_QUOTA | PROCESS_TERMINATE);
    expect(PROCESS_JOB_ASSIGN_ACCESS).toBe(0x0101);

    const layout = extendedLimitInfoLayout();
    const is64 = process.arch === "x64" || process.arch === "arm64";
    expect(layout).toEqual({
      basicSize: is64 ? 64 : 48,
      ioSize: 48,
      totalSize: is64 ? 144 : 112,
      limitFlagsOffset: 16,
      ioOffset: is64 ? 64 : 48,
    });

    const buf = encodeExtendedLimitInfo();
    expect(buf.length).toBe(layout.totalSize);
    expect(buf.readUInt32LE(layout.limitFlagsOffset)).toBe(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
    // Every other byte in the struct must remain zero-initialized.
    for (let i = 0; i < buf.length; i++) {
      if (i >= layout.limitFlagsOffset && i < layout.limitFlagsOffset + 4) continue;
      expect(buf[i], `byte ${i}`).toBe(0);
    }
  });

  it("coexists cleanly with win32.ts without duplicate koffi type registration errors", async () => {
    if (!isWin) return;
    // win32.ts registers global koffi type names ("HANDLE", "HWND", ...); job-object.ts must not collide.
    const win32 = await import("../src/main/win32");
    expect(typeof win32.hwndKey).toBe("function");
    const job = new ProcessJobObject();
    expect(job.active).toBe(true);
    job.close();
    expect(job.active).toBe(false);
  });
});

describe("ProcessJobObject fallback and Win32 FFI lifecycle", () => {
  function mockApi(overrides: Partial<JobObjectWin32Api> = {}) {
    const api: JobObjectWin32Api = {
      CreateJobObjectW: vi.fn(() => 101n),
      SetInformationJobObject: vi.fn(() => true),
      OpenProcess: vi.fn(() => 202n),
      AssignProcessToJobObject: vi.fn(() => true),
      CloseHandle: vi.fn(() => true),
      GetLastError: vi.fn(() => 5),
      ...overrides,
    };
    return api;
  }

  it("is a silent no-op on non-Windows platforms without touching Win32 APIs", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const api = mockApi();
      const logs: string[] = [];
      const job = new ProcessJobObject({ platform, win32: api, log: (s) => logs.push(s) });
      expect(job.active).toBe(false);
      expect(job.attach(12345)).toBe(false);
      job.close();
      expect(api.CreateJobObjectW).not.toHaveBeenCalled();
      expect(api.OpenProcess).not.toHaveBeenCalled();
      expect(api.CloseHandle).not.toHaveBeenCalled();
      expect(logs).toEqual([]);
    }
  });

  it("creates, configures, attaches, closes process handle immediately, and closes job handle idempotently", () => {
    const api = mockApi();
    const job = new ProcessJobObject({ platform: "win32", win32: api });
    expect(job.active).toBe(true);
    expect(api.CreateJobObjectW).toHaveBeenCalledWith(null, null);
    expect(api.SetInformationJobObject).toHaveBeenCalledTimes(1);
    const [hJob, infoClass, buf, len] = (api.SetInformationJobObject as any).mock.calls[0];
    expect(hJob).toBe(101n);
    expect(infoClass).toBe(JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(len).toBe(buf.length);
    expect(buf.readUInt32LE(16)).toBe(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);

    // Invalid PIDs never hit OpenProcess.
    expect(job.attach(undefined)).toBe(false);
    expect(job.attach(0)).toBe(false);
    expect(job.attach(-42)).toBe(false);
    expect(job.attach(1.5)).toBe(false);
    expect(api.OpenProcess).not.toHaveBeenCalled();

    // Valid PID opens with PROCESS_SET_QUOTA | PROCESS_TERMINATE, assigns, and immediately closes hProc.
    expect(job.attach(4321)).toBe(true);
    expect(api.OpenProcess).toHaveBeenCalledWith(PROCESS_JOB_ASSIGN_ACCESS, false, 4321);
    expect(api.AssignProcessToJobObject).toHaveBeenCalledWith(101n, 202n);
    expect(api.CloseHandle).toHaveBeenCalledWith(202n);

    // close() closes the job handle exactly once; further attaches return false.
    job.close();
    job.close();
    expect(job.active).toBe(false);
    expect(api.CloseHandle).toHaveBeenCalledWith(101n);
    expect(api.CloseHandle).toHaveBeenCalledTimes(2); // 202n + 101n
    expect(job.attach(9999)).toBe(false);
  });

  it("logs once and never throws when AssignProcessToJobObject fails (e.g. nested job restriction)", () => {
    const api = mockApi({
      AssignProcessToJobObject: vi.fn(() => false),
      GetLastError: vi.fn(() => 5), // ERROR_ACCESS_DENIED
    });
    const logs: string[] = [];
    const job = new ProcessJobObject({ platform: "win32", win32: api, log: (s) => logs.push(s) });
    expect(job.attach(1001)).toBe(false);
    expect(job.attach(1002)).toBe(false);
    // Process handle is still closed on every attempt (no kernel handle leak).
    expect(api.CloseHandle).toHaveBeenCalledTimes(2);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("AssignProcessToJobObject failed");
    expect(logs[0]).toContain("5");
    job.close();
  });

  it("cleans up the job handle and logs once when SetInformationJobObject or CreateJobObjectW fails", () => {
    const logs1: string[] = [];
    const failSet = mockApi({ SetInformationJobObject: vi.fn(() => false), GetLastError: vi.fn(() => 87) });
    const j1 = new ProcessJobObject({ platform: "win32", win32: failSet, log: (s) => logs1.push(s) });
    expect(j1.active).toBe(false);
    expect(failSet.CloseHandle).toHaveBeenCalledWith(101n);
    expect(logs1).toHaveLength(1);
    expect(logs1[0]).toContain("SetInformationJobObject failed");

    const logs2: string[] = [];
    const failCreate = mockApi({ CreateJobObjectW: vi.fn(() => null), GetLastError: vi.fn(() => 8) });
    const j2 = new ProcessJobObject({ platform: "win32", win32: failCreate, log: (s) => logs2.push(s) });
    expect(j2.active).toBe(false);
    expect(j2.attach(555)).toBe(false);
    expect(logs2).toHaveLength(1);
    expect(logs2[0]).toContain("CreateJobObjectW failed");
  });
});

describe("killProcessTree (taskkill /T /F fallback)", () => {
  it("runs taskkill on Windows and falls back to child.kill if needed; calls child.kill directly on POSIX", () => {
    const killWin = vi.fn(() => true);
    const taskkillCalls: number[] = [];
    const winChild = { pid: 7777, killed: false, exitCode: null, signalCode: null, kill: killWin };
    expect(
      killProcessTree(winChild, "SIGKILL", {
        platform: "win32",
        runTaskkill: (pid, onFallback) => {
          taskkillCalls.push(pid);
          onFallback();
        },
      }),
    ).toBe(true);
    expect(taskkillCalls).toEqual([7777]);
    expect(killWin).toHaveBeenCalledWith("SIGKILL");

    const killPosix = vi.fn(() => true);
    const posixChild = { pid: 8888, killed: false, exitCode: null, signalCode: null, kill: killPosix };
    expect(killProcessTree(posixChild, "SIGTERM", { platform: "linux" })).toBe(true);
    expect(killPosix).toHaveBeenCalledWith("SIGTERM");
  });

  it("terminates a real nested parent + grandchild process tree on Windows via taskkill /T /F", async () => {
    if (!isWin) return;
    const childScript =
      "const { spawn } = require('node:child_process');" +
      "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });" +
      "process.stdout.write(String(g.pid) + '\\n');" +
      "setTimeout(() => {}, 60000);";
    const parent = spawn(process.execPath, ["-e", childScript], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    expect(parent.pid).toBeTypeOf("number");
    cleanupPids.add(parent.pid!);

    const grandchildPid = Number(await readFirstLine(parent.stdout));
    expect(grandchildPid).toBeGreaterThan(0);
    cleanupPids.add(grandchildPid);

    expect(isPidAlive(parent.pid!)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    killProcessTree(parent);

    const bothDead = await waitUntil(() => !isPidAlive(parent.pid!) && !isPidAlive(grandchildPid), 5000);
    expect(bothDead).toBe(true);
    expect(isPidAlive(parent.pid!)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });
});

describe("Agent backend supervisor wiring", () => {
  it("ClaudeBackend spawnChild attaches spawned PID, forwards stderr, and kills on signal abort", async () => {
    const attached: (number | undefined)[] = [];
    const logs: string[] = [];
    const supervisor: ProcessSupervisor = {
      attach: (pid) => {
        attached.push(pid);
        return true;
      },
      close: () => {},
    };
    const backend = new ClaudeBackend({ log: (s) => logs.push(s), version: "test", supervisor });
    await backend.open({ threadId: "q-job", cwd: process.cwd(), mode: "ask" });
    const live = (backend as any).live.get("q-job");
    const ac = new AbortController();
    const spawned = (backend as any).spawnChild(
      live,
      {
        command: process.execPath,
        args: ["-e", "process.stderr.write('warn: supervised child\\n'); process.stdout.write('ready\\n'); setTimeout(() => {}, 60000);"],
        cwd: process.cwd(),
        env: process.env,
        signal: ac.signal,
      },
      (s: string) => logs.push(s),
    );
    const pid = live.child?.pid as number | undefined;
    expect(pid).toBeGreaterThan(0);
    cleanupPids.add(pid!);
    expect(attached).toEqual([pid]);

    expect(await readFirstLine(spawned.stdout)).toBe("ready");
    await waitUntil(() => logs.some((l) => l.includes("supervised child")));
    expect(logs.some((l) => l.includes("supervised child"))).toBe(true);

    // Aborting the SDK forwarded signal terminates the child cleanly.
    ac.abort();
    expect(await waitUntil(() => !isPidAlive(pid!))).toBe(true);
    await backend.close("q-job");
  });

  it("CodexBackend attaches spawned app-server PID to the supervisor and tears it down on shutdown", async () => {
    const attached: (number | undefined)[] = [];
    const supervisor: ProcessSupervisor = {
      attach: (pid) => {
        attached.push(pid);
        return true;
      },
      close: () => {},
    };
    // Passing node.exe as a stand-in binary spawns a real child immediately (exits quickly on unknown script),
    // which exercises Rpc's spawn + supervisor.attach(pid) path without needing codex.exe installed.
    const backend = new CodexBackend({ exe: process.execPath, log: () => {}, version: "test", supervisor });
    const status = await backend.init();
    expect(status.ready).toBe(false);
    expect(attached.length).toBe(1);
    expect(attached[0]).toBeGreaterThan(0);
    await backend.shutdown();
  });

  it("AcpBackend attaches spawned child PID (including .cmd shims) to the supervisor and kills tree on shutdown", async () => {
    if (!isWin) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "familiar-acp-job-"));
    cleanupDirs.push(dir);
    // A tiny .cmd shim that launches a sleeping node child and writes its PID to a file —
    // exercises AcpBackend's cmd.exe shim path and verifies shutdown() kills the nested child via taskkill /T /F.
    const pidFile = path.join(dir, "nested.pid");
    const shim = path.join(dir, "fake-acp.cmd");
    const nodeCode = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" -e "${nodeCode.replace(/"/g, '\\"')}"\r\n`);

    const attached: (number | undefined)[] = [];
    const job = new ProcessJobObject();
    const supervisor: ProcessSupervisor = {
      attach: (pid) => {
        attached.push(pid);
        return job.attach(pid);
      },
      close: () => job.close(),
    };
    try {
      const backend = new AcpBackend({
        id: "fake-acp",
        command: shim,
        log: () => {},
        version: "test",
        supervisor,
      });
      // Start connect() (it will wait on initialize since fake-acp never replies), then shut down once nested child is up.
      const initPromise = backend.init();
      await waitUntil(() => attached.length === 1 && fs.existsSync(pidFile), 5000);
      const shimPid = attached[0]!;
      const nestedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      cleanupPids.add(shimPid);
      cleanupPids.add(nestedPid);
      expect(shimPid).toBeGreaterThan(0);
      expect(nestedPid).toBeGreaterThan(0);
      expect(isPidAlive(nestedPid)).toBe(true);

      // Explicit backend shutdown must terminate both cmd.exe shim and its nested node child even before job.close().
      await backend.shutdown();
      const bothDead = await waitUntil(() => !isPidAlive(shimPid) && !isPidAlive(nestedPid), 5000);
      expect(bothDead).toBe(true);
      expect(isPidAlive(shimPid)).toBe(false);
      expect(isPidAlive(nestedPid)).toBe(false);
      await initPromise.catch(() => {});
    } finally {
      job.close();
    }
  });
});

describe("Live Windows Job Object integration", () => {
  it("terminates both parent AND nested grandchild PIDs immediately with zero orphans when closed", async () => {
    if (!isWin) return;
    const logs: string[] = [];
    const job = new ProcessJobObject({ log: (s) => logs.push(s) });
    expect(job.active).toBe(true);

    // Parent waits for a stdin signal so it is guaranteed to be inside the Job Object before
    // spawning its grandchild — mirroring real agent startup before tool subprocesses run.
    const parentScript = [
      "const { spawn } = require('node:child_process');",
      "process.stdin.resume();",
      "process.stdin.once('data', () => {",
      "  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });",
      "  process.stdout.write(String(g.pid) + '\\n');",
      "});",
      "setTimeout(() => {}, 60000);",
    ].join(" ");

    const parent = spawn(process.execPath, ["-e", parentScript], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    try {
      expect(parent.pid).toBeTypeOf("number");
      const parentPid = parent.pid!;
      cleanupPids.add(parentPid);

      expect(job.attach(parentPid)).toBe(true);

      // Now trigger the parent (inside the Job Object) to spawn its sleeping grandchild.
      parent.stdin.write("go\n");
      const grandchildPid = Number(await readFirstLine(parent.stdout));
      expect(grandchildPid).toBeGreaterThan(0);
      expect(grandchildPid).not.toBe(parentPid);
      cleanupPids.add(grandchildPid);

      expect(isPidAlive(parentPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      // Closing the Job Object handle must cause Windows to terminate both parent and grandchild immediately.
      job.close();
      expect(job.active).toBe(false);

      const bothGone = await waitUntil(() => !isPidAlive(parentPid) && !isPidAlive(grandchildPid), 3000);
      expect(bothGone).toBe(true);
      expect(isPidAlive(parentPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);
      expect(logs).toEqual([]);
    } finally {
      job.close();
    }
  });
});
