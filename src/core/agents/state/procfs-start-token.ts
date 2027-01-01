/**
 * The procfs half of the process start-token probe (`proc-start.ts`). It only
 * reads files, so read-only surfaces that may not launch processes, such as
 * Codec, can import it.
 */

import { readFileSync } from "node:fs";

let cachedBootId: string | null | undefined;

/**
 * A short, stable identifier for the current boot, or null where there is none.
 *
 * Linux counts a process's start in ticks *since boot*, so the number alone
 * repeats every time the machine restarts. Pid-map rows live in the working
 * tree and outlive reboots, which is the whole exposure: a stale row for pid
 * 1234 at 45.23s after boot matches a fresh process that happens to land on the
 * same pid at the same moment of the next boot, and that false match is exactly
 * the bug the token exists to prevent. Scoping the count to its boot removes
 * the coincidence. BSD needs no equivalent, since its token is an absolute
 * date.
 */
function bootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().replace(/-/g, "");
    cachedBootId = /^[0-9a-f]{8,}$/.test(raw) ? raw.slice(0, 8) : null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

/** Forget the cached boot id. Tests only. */
export function resetBootIdCache(): void {
  cachedBootId = undefined;
}

/**
 * `l[<boot>.]<ticks since boot>` from `/proc/<pid>/stat`, with no subprocess.
 *
 * The tick count is field 22, counted from the end of the comm field rather
 * than by splitting the whole line, because comm is the executable name in
 * parentheses and may itself contain spaces and parens. The boot segment is
 * dropped rather than faked when the kernel will not name its boot, which
 * yields the pre-boot-id shape that `verifyProcessGeneration` compares by ticks.
 */
export function procfsStartToken(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null; // dead pid, or no procfs — either way, nothing to say
  }
  const afterComm = stat.slice(stat.lastIndexOf(") ") + 2);
  // Fields after comm, 0-based: 0 is state (field 3), so starttime (field 22)
  // sits at 19.
  const ticks = afterComm.split(" ")[19];
  if (!ticks || !/^\d+$/.test(ticks)) return null;
  const boot = bootId();
  return boot ? `l${boot}.${ticks}` : `l${ticks}`;
}
