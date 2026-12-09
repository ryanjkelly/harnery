/**
 * Fast, zero-subprocess Windows process inspection via kernel32.dll when
 * running under Bun.
 *
 * On Windows, spawning `powershell.exe` to read a process start time costs
 * hundreds of milliseconds on a fast desktop and seconds under dual AV/EDR
 * real-time scanning (AMSI inspects every PowerShell command invocation).
 * Calling `kernel32.dll`'s documented `GetProcessTimes` and
 * `CreateToolhelp32Snapshot` APIs in-process via `bun:ffi` returns the exact
 * same UTC ticks and parent-process chain in sub-millisecond to low-millisecond
 * time without creating any child process.
 *
 * Loaded lazily through `createRequire` only on `win32` under Bun so Node
 * builds (`tsc` / `dist/`) keep zero static dependency on `bun:ffi` and fall
 * back cleanly to the existing subprocess paths.
 */

import { createRequire } from "node:module";

/**
 * Exact 100-nanosecond tick offset between Windows FILETIME epoch
 * (1601-01-01T00:00:00Z) and .NET DateTime.Ticks epoch (0001-01-01T00:00:00Z).
 * 1600 years = 584,388 days * 86,400 s/day * 10,000,000 ticks/s.
 */
const FILETIME_TO_DOTNET_TICKS = 504_911_232_000_000_000n;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x0000_0002;

interface BunFfiModule {
  dlopen: (
    path: string,
    symbols: Record<string, { args: readonly unknown[]; returns: unknown }>,
  ) => {
    symbols: Record<string, (...args: unknown[]) => unknown>;
  };
  FFIType: { u32: unknown; i32: unknown; ptr: unknown };
  ptr: (buffer: ArrayBufferView) => unknown;
}

interface Kernel32Bindings {
  ffi: BunFfiModule;
  OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  GetProcessTimes: (
    handle: unknown,
    creation: unknown,
    exit: unknown,
    kernel: unknown,
    user: unknown,
  ) => number;
  CreateToolhelp32Snapshot: (flags: number, pid: number) => unknown;
  Process32FirstW: (snapshot: unknown, entry: unknown) => number;
  Process32NextW: (snapshot: unknown, entry: unknown) => number;
  CloseHandle: (handle: unknown) => number;
}

let cachedKernel32: Kernel32Bindings | null | undefined;

function loadKernel32(): Kernel32Bindings | null {
  if (cachedKernel32 !== undefined) return cachedKernel32;
  if (process.platform !== "win32" || typeof (globalThis as { Bun?: unknown }).Bun !== "object") {
    cachedKernel32 = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const modName = "bun:ffi";
    const ffi = req(modName) as BunFfiModule;
    const { FFIType } = ffi;
    const lib = ffi.dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    cachedKernel32 = {
      ffi,
      OpenProcess: lib.symbols.OpenProcess as Kernel32Bindings["OpenProcess"],
      GetProcessTimes: lib.symbols.GetProcessTimes as Kernel32Bindings["GetProcessTimes"],
      CreateToolhelp32Snapshot: lib.symbols
        .CreateToolhelp32Snapshot as Kernel32Bindings["CreateToolhelp32Snapshot"],
      Process32FirstW: lib.symbols.Process32FirstW as Kernel32Bindings["Process32FirstW"],
      Process32NextW: lib.symbols.Process32NextW as Kernel32Bindings["Process32NextW"],
      CloseHandle: lib.symbols.CloseHandle as Kernel32Bindings["CloseHandle"],
    };
  } catch {
    cachedKernel32 = null;
  }
  return cachedKernel32;
}

export type WindowsStartTicksResult =
  | { available: true; ticks: string | null }
  | { available: false };

/**
 * Read a Windows process's creation time in invariant UTC .NET ticks
 * (matching `(Get-Process -Id <pid>).StartTime.ToUniversalTime().Ticks`).
 *
 * Distinguishes `available: false` (runtime has no FFI — caller may fall back
 * to PowerShell) from `available: true, ticks: null` (FFI ran and the PID is
 * gone or inaccessible — caller must NOT spawn PowerShell).
 */
export function windowsProcessStartTicks(pid: number): WindowsStartTicksResult {
  const k32 = loadKernel32();
  if (!k32) return { available: false };
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) {
    return { available: true, ticks: null };
  }
  const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return { available: true, ticks: null };
  try {
    const times = new BigUint64Array(4);
    const ok = k32.GetProcessTimes(
      handle,
      k32.ffi.ptr(times.subarray(0, 1)),
      k32.ffi.ptr(times.subarray(1, 2)),
      k32.ffi.ptr(times.subarray(2, 3)),
      k32.ffi.ptr(times.subarray(3, 4)),
    );
    if (!ok || times[0] === 0n) return { available: true, ticks: null };
    return { available: true, ticks: String(times[0]! + FILETIME_TO_DOTNET_TICKS) };
  } catch {
    return { available: true, ticks: null };
  } finally {
    try {
      k32.CloseHandle(handle);
    } catch {
      /* best-effort handle cleanup */
    }
  }
}

export interface WindowsProcessHop {
  pid: number;
  ppid: number;
  comm: string;
}

function isInvalidHandle(handle: unknown): boolean {
  if (!handle) return true;
  const n = Number(handle);
  return n === 0 || n === -1;
}

function snapshotWindowsProcesses(
  k32: Kernel32Bindings,
): Map<number, { ppid: number; comm: string }> {
  const table = new Map<number, { ppid: number; comm: string }>();
  const snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (isInvalidHandle(snap)) return table;
  try {
    // PROCESSENTRY32W struct layout:
    //   64-bit (x64/arm64): size=568, th32ProcessID@8, th32ParentProcessID@32, szExeFile@44
    //   32-bit (ia32):      size=556, th32ProcessID@8, th32ParentProcessID@24, szExeFile@36
    const is64 = process.arch === "x64" || process.arch === "arm64";
    const structSize = is64 ? 568 : 556;
    const ppidOffset = is64 ? 32 : 24;
    const exeOffset = is64 ? 44 : 36;
    const buf = new Uint8Array(structSize);
    const view = new DataView(buf.buffer);
    view.setUint32(0, structSize, true);
    const bufPtr = k32.ffi.ptr(buf);
    let ok = k32.Process32FirstW(snap, bufPtr);
    while (ok) {
      const pid = view.getUint32(8, true);
      const ppid = view.getUint32(ppidOffset, true);
      let end = exeOffset;
      while (end + 1 < structSize && (buf[end] !== 0 || buf[end + 1] !== 0)) end += 2;
      const comm = Buffer.from(buf.buffer, exeOffset, end - exeOffset).toString("utf16le");
      table.set(pid, { ppid, comm });
      ok = k32.Process32NextW(snap, bufPtr);
    }
  } finally {
    try {
      k32.CloseHandle(snap);
    } catch {
      /* best-effort handle cleanup */
    }
  }
  return table;
}

/**
 * Walk up the Windows parent-PID chain starting at `startPid` (nearest first),
 * returning null only when native FFI is unavailable.
 */
export function windowsProcessChain(startPid: number, maxHops = 20): WindowsProcessHop[] | null {
  const k32 = loadKernel32();
  if (!k32) return null;
  if (!Number.isSafeInteger(startPid) || startPid <= 0) return [];
  const table = snapshotWindowsProcesses(k32);
  const chain: WindowsProcessHop[] = [];
  const seen = new Set<number>();
  let pid = startPid;
  for (let hop = 0; hop < maxHops; hop++) {
    if (seen.has(pid)) break;
    seen.add(pid);
    const entry = table.get(pid);
    if (!entry) break;
    chain.push({ pid, ppid: entry.ppid, comm: entry.comm });
    if (!Number.isFinite(entry.ppid) || entry.ppid <= 0 || entry.ppid === pid) break;
    pid = entry.ppid;
  }
  return chain;
}

/** Read a single process's parent PID on Windows without spawning a subprocess. */
export function windowsParentPid(pid: number): number | null {
  if (pid === process.pid && Number.isFinite(process.ppid) && process.ppid > 0) {
    return process.ppid;
  }
  const chain = windowsProcessChain(pid, 1);
  const ppid = chain?.[0]?.ppid;
  return typeof ppid === "number" && ppid > 0 ? ppid : null;
}
