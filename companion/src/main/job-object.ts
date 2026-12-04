// Windows Job Object process supervisor (via koffi / kernel32.dll, zero native compile).
// Assigns spawned agent child processes (Claude, Codex, ACP) to a Job Object configured with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so crashes, Task Manager kills or abrupt Electron exits
// terminate the entire process tree (children + grandchildren) in the kernel with zero orphans.
// On non-Windows platforms or if Win32 job assignment is denied (e.g. older OS nested-job
// restrictions), degrades cleanly to a logged no-op without throwing.
import { ChildProcess, spawn } from "node:child_process";
import koffi from "koffi";

export const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
export const PROCESS_TERMINATE = 0x0001;
export const PROCESS_SET_QUOTA = 0x0100;
export const PROCESS_JOB_ASSIGN_ACCESS = PROCESS_SET_QUOTA | PROCESS_TERMINATE;

// Anonymous structs avoid global koffi type-name collisions with win32.ts and across test reloads.
const JOBOBJECT_BASIC_LIMIT_INFORMATION = koffi.struct({
  PerProcessUserTimeLimit: "int64_t",
  PerJobUserTimeLimit: "int64_t",
  LimitFlags: "uint32_t",
  MinimumWorkingSetSize: "size_t",
  MaximumWorkingSetSize: "size_t",
  ActiveProcessLimit: "uint32_t",
  Affinity: "uintptr_t",
  PriorityClass: "uint32_t",
  SchedulingClass: "uint32_t",
});

const IO_COUNTERS = koffi.struct({
  ReadOperationCount: "uint64_t",
  WriteOperationCount: "uint64_t",
  OtherOperationCount: "uint64_t",
  ReadTransferCount: "uint64_t",
  WriteTransferCount: "uint64_t",
  OtherTransferCount: "uint64_t",
});

const JOBOBJECT_EXTENDED_LIMIT_INFORMATION = koffi.struct({
  BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
  IoInfo: IO_COUNTERS,
  ProcessMemoryLimit: "size_t",
  JobMemoryLimit: "size_t",
  PeakProcessMemoryUsed: "size_t",
  PeakJobMemoryUsed: "size_t",
});

export interface ExtendedLimitInfoLayout {
  basicSize: number;
  ioSize: number;
  totalSize: number;
  limitFlagsOffset: number;
  ioOffset: number;
}

/** Native C ABI layout of JOBOBJECT_EXTENDED_LIMIT_INFORMATION for the current architecture. */
export function extendedLimitInfoLayout(): ExtendedLimitInfoLayout {
  return {
    basicSize: koffi.sizeof(JOBOBJECT_BASIC_LIMIT_INFORMATION),
    ioSize: koffi.sizeof(IO_COUNTERS),
    totalSize: koffi.sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION),
    limitFlagsOffset: koffi.offsetof(JOBOBJECT_BASIC_LIMIT_INFORMATION, "LimitFlags"),
    ioOffset: koffi.offsetof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION, "IoInfo"),
  };
}

/** Zero-initialized JOBOBJECT_EXTENDED_LIMIT_INFORMATION buffer with BasicLimitInformation.LimitFlags set. */
export function encodeExtendedLimitInfo(limitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE): Buffer {
  const buf = Buffer.alloc(koffi.sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
  koffi.encode(buf, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, {
    BasicLimitInformation: { LimitFlags: limitFlags },
  });
  return buf;
}

export type JobHandle = bigint | number | object;

export interface JobObjectWin32Api {
  CreateJobObjectW(lpJobAttributes: null, lpName: null): JobHandle | null;
  SetInformationJobObject(
    hJob: JobHandle,
    infoClass: number,
    lpJobObjectInformation: Buffer,
    cbJobObjectInformationLength: number,
  ): boolean;
  OpenProcess(dwDesiredAccess: number, bInheritHandle: boolean, dwProcessId: number): JobHandle | null;
  AssignProcessToJobObject(hJob: JobHandle, hProcess: JobHandle): boolean;
  CloseHandle(hObject: JobHandle): boolean;
  GetLastError(): number;
}

let cachedWin32Api: JobObjectWin32Api | null = null;

function loadWin32Api(): JobObjectWin32Api {
  if (cachedWin32Api) return cachedWin32Api;
  const kernel32 = koffi.load("kernel32.dll");
  cachedWin32Api = {
    CreateJobObjectW: kernel32.func("void * __stdcall CreateJobObjectW(void *lpJobAttributes, const uint16_t *lpName)"),
    SetInformationJobObject: kernel32.func(
      "bool __stdcall SetInformationJobObject(void *hJob, int JobObjectInformationClass, void *lpJobObjectInformation, uint32_t cbJobObjectInformationLength)",
    ),
    OpenProcess: kernel32.func("void * __stdcall OpenProcess(uint32_t dwDesiredAccess, bool bInheritHandle, uint32_t dwProcessId)"),
    AssignProcessToJobObject: kernel32.func("bool __stdcall AssignProcessToJobObject(void *hJob, void *hProcess)"),
    CloseHandle: kernel32.func("bool __stdcall CloseHandle(void *hObject)"),
    GetLastError: kernel32.func("uint32_t __stdcall GetLastError()"),
  };
  return cachedWin32Api;
}

const INVALID_HANDLE_VALUE_64 = 0xffffffffffffffffn;
const INVALID_HANDLE_VALUE_32 = 0xffffffffn;

function isValidHandle(h: JobHandle | null | undefined): h is JobHandle {
  if (h === null || h === undefined) return false;
  if (typeof h === "bigint") return h !== 0n && h !== INVALID_HANDLE_VALUE_64 && h !== INVALID_HANDLE_VALUE_32;
  if (typeof h === "number") return h !== 0 && h !== -1;
  return true;
}

/** Minimal supervision contract injected into agent backends. */
export interface ProcessSupervisor {
  attach(pid: number | undefined): boolean;
  close(): void;
}

export interface ProcessJobObjectOptions {
  log?: (s: string) => void;
  /** Override for tests (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Override Win32 FFI calls for unit tests. */
  win32?: JobObjectWin32Api;
}

/**
 * Owns a single anonymous Windows Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
 * Attach every spawned agent child PID; call close() on clean app exit (idempotent).
 */
export class ProcessJobObject implements ProcessSupervisor {
  private readonly log?: (s: string) => void;
  private api: JobObjectWin32Api | null = null;
  private handle: JobHandle | null = null;
  private closed = false;
  private warned = new Set<string>();

  constructor(opts: ProcessJobObjectOptions = {}) {
    this.log = opts.log;
    const platform = opts.platform ?? process.platform;
    if (platform !== "win32") return;

    let api: JobObjectWin32Api;
    try {
      api = opts.win32 ?? loadWin32Api();
    } catch (e) {
      this.warnOnce("load", `[job-object] Win32 FFI unavailable (${e}); continuing without job-object supervision`);
      return;
    }

    let hJob: JobHandle | null = null;
    try {
      hJob = api.CreateJobObjectW(null, null);
      if (!isValidHandle(hJob)) {
        this.warnOnce("create", `[job-object] CreateJobObjectW failed (win32 error ${api.GetLastError()}); continuing without job-object supervision`);
        return;
      }
      const info = encodeExtendedLimitInfo(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
      const ok = api.SetInformationJobObject(hJob, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, info.length);
      if (!ok) {
        const err = api.GetLastError();
        try {
          api.CloseHandle(hJob);
        } catch {
          /* ignore cleanup error */
        }
        this.warnOnce("limit", `[job-object] SetInformationJobObject failed (win32 error ${err}); continuing without job-object supervision`);
        return;
      }
      this.api = api;
      this.handle = hJob;
    } catch (e) {
      if (isValidHandle(hJob)) {
        try {
          api.CloseHandle(hJob);
        } catch {
          /* ignore cleanup error */
        }
      }
      this.warnOnce("init", `[job-object] initialization failed (${e}); continuing without job-object supervision`);
    }
  }

  /** True when a live Windows Job Object handle is open and accepting process assignments. */
  get active(): boolean {
    return !this.closed && this.handle !== null && this.api !== null;
  }

  /** Assign a spawned child PID to the Job Object. Never throws. */
  attach(pid: number | undefined): boolean {
    if (!this.active || !this.handle || !this.api) return false;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;

    let hProc: JobHandle | null = null;
    try {
      hProc = this.api.OpenProcess(PROCESS_JOB_ASSIGN_ACCESS, false, pid);
      if (!isValidHandle(hProc)) {
        const err = this.api.GetLastError();
        this.warnOnce("open", `[job-object] OpenProcess failed for pid ${pid} (win32 error ${err})`);
        return false;
      }
      const assigned = this.api.AssignProcessToJobObject(this.handle, hProc);
      if (!assigned) {
        const err = this.api.GetLastError();
        this.warnOnce("assign", `[job-object] AssignProcessToJobObject failed (win32 error ${err}); continuing without job-object supervision`);
        return false;
      }
      return true;
    } catch (e) {
      this.warnOnce("attach", `[job-object] attach failed (${e}); continuing without job-object supervision`);
      return false;
    } finally {
      if (isValidHandle(hProc)) {
        try {
          this.api.CloseHandle(hProc);
        } catch {
          /* ignore handle close failure */
        }
      }
    }
  }

  /** Close the Job Object handle (terminates all attached processes and descendants on Windows). Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const h = this.handle;
    const api = this.api;
    this.handle = null;
    this.api = null;
    if (isValidHandle(h) && api) {
      try {
        api.CloseHandle(h);
      } catch (e) {
        this.warnOnce("close", `[job-object] CloseHandle failed (${e})`);
      }
    }
  }

  private warnOnce(key: string, msg: string) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log?.(msg);
  }
}

export type KillableProcess = Pick<ChildProcess, "pid" | "killed" | "exitCode" | "signalCode" | "kill">;

export interface KillProcessTreeOptions {
  platform?: NodeJS.Platform;
  /** Override for tests to observe taskkill invocation without spawning taskkill.exe. */
  runTaskkill?: (pid: number, onFallback: () => void) => void;
}

/**
 * Explicit per-process tree termination for thread cancellation / backend stop.
 * On Windows, invokes `taskkill /PID <pid> /T /F` first so cmd.exe shims and grandchild tools are
 * killed together before the parent disappears from the process table, falling back to `child.kill`
 * if taskkill cannot run or exits without stopping the child.
 */
export function killProcessTree(
  child: KillableProcess,
  signal?: NodeJS.Signals,
  opts: KillProcessTreeOptions = {},
): boolean {
  const platform = opts.platform ?? process.platform;
  const pid = child.pid;
  const alive = child.exitCode === null && child.signalCode == null;
  const directKill = (): boolean => {
    try {
      return signal ? child.kill(signal) : child.kill();
    } catch {
      return false;
    }
  };

  if (platform === "win32" && alive && typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    if (opts.runTaskkill) {
      opts.runTaskkill(pid, () => {
        if (child.exitCode === null && child.signalCode == null) directKill();
      });
      return true;
    }
    try {
      const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      let fellBack = false;
      const fallback = () => {
        if (fellBack) return;
        fellBack = true;
        if (child.exitCode === null && child.signalCode == null) directKill();
      };
      tk.once("error", fallback);
      tk.once("exit", (code) => {
        if (code !== 0) fallback();
      });
      tk.unref();
      return true;
    } catch {
      return directKill();
    }
  }

  return directKill();
}
