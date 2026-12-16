import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { parseIp } from "./allowlist.ts";

const run = promisify(execFile);
const TTL = 60_000;

function key(address: string): string | null {
  if (!isIP(address) || address.includes("%")) return null;
  const parsed = parseIp(address);
  return parsed ? `${parsed.family}-${parsed.value}` : null;
}

/** Only the embedding application supplies this argv. No shell or request input. */
export async function fetchLeases(encoded: string): Promise<unknown> {
  const argv = JSON.parse(encoded);
  if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === "string")) {
    throw new Error("Invalid lease command");
  }
  const { stdout } = await run(argv[0], argv.slice(1), {
    encoding: "utf8",
    timeout: 12_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

/** One in-flight lookup per gate. A failed refresh discards every temporary grant. */
export function leaseMatcher(load: () => Promise<unknown>, clock = Date.now, failed = () => {}) {
  let grants = new Map<string, number>();
  let next = 0;
  let pending: Promise<void> | undefined;
  async function refresh() {
    grants.clear();
    const until = clock() + TTL;
    try {
      const rows = await load();
      if (!Array.isArray(rows) || rows.length > 512) throw new Error("Invalid lease list");
      const full = new Map<string, number>();
      for (const row of rows) {
        const address = typeof row?.ip === "string" && key(row.ip);
        if (!address || !Number.isSafeInteger(row.expiresAt)) throw new Error("Invalid lease");
        full.set(address, Math.min(row.expiresAt, until));
      }
      grants = full;
      next = until;
    } catch {
      next = clock() + 15_000;
      failed();
    }
  }
  return async (ip: string) => {
    const address = key(ip);
    if (!address) return false;
    if (clock() >= next) {
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
      await pending;
    }
    return (grants.get(address) ?? 0) > clock();
  };
}
