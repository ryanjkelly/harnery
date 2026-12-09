import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  windowsParentPid,
  windowsProcessChain,
  windowsProcessStartTicks,
} from "./windows-process.ts";

function deadPid(): number {
  for (let candidate = 30000; candidate < 40000; candidate++) {
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no unused pid found");
}

describe("windows-process", () => {
  test.skipIf(process.platform !== "win32")(
    "reads the exact same UTC start ticks as PowerShell without spawning",
    () => {
      const native = windowsProcessStartTicks(process.pid);
      expect(native.available).toBe(true);
      if (!native.available) return;
      expect(native.ticks).toMatch(/^\d+$/);

      const pw = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", timeout: 10_000, windowsHide: true },
      );
      expect(pw.status).toBe(0);
      expect(native.ticks).toBe(pw.stdout.trim());
    },
  );

  test.skipIf(process.platform !== "win32")(
    "returns available:true with null ticks for a dead or invalid pid",
    () => {
      expect(windowsProcessStartTicks(deadPid())).toEqual({ available: true, ticks: null });
      expect(windowsProcessStartTicks(0)).toEqual({ available: true, ticks: null });
      expect(windowsProcessStartTicks(-5)).toEqual({ available: true, ticks: null });
    },
  );

  test.skipIf(process.platform !== "win32")(
    "walks the parent process chain starting at process.pid",
    () => {
      const chain = windowsProcessChain(process.pid, 8);
      expect(chain).not.toBeNull();
      expect(chain!.length).toBeGreaterThanOrEqual(2);
      expect(chain![0]!.pid).toBe(process.pid);
      expect(chain![0]!.ppid).toBe(process.ppid);
      expect(chain![0]!.comm.toLowerCase()).toContain("bun");
      expect(windowsParentPid(process.pid)).toBe(process.ppid);
    },
  );

  test.skipIf(process.platform === "win32")(
    "reports unavailable on non-Windows platforms without throwing",
    () => {
      expect(windowsProcessStartTicks(process.pid)).toEqual({ available: false });
      expect(windowsProcessChain(process.pid)).toBeNull();
    },
  );
});
