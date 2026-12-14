import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processAlive } from "../process-alive.ts";
import { tunnelDir } from "../tunnel/state.ts";
import type { HandoffRoute } from "./handoff-route.ts";

export interface HandoffRequest {
  id: string;
  url: string;
  token: string;
  minutes: number;
  route?: HandoffRoute;
}

export type HandoffEnd = "failed" | "expired" | "finished" | "stopped";
export interface HandoffStatus {
  id: string;
  pid: number;
  state: "waiting" | "connected" | "disconnected" | HandoffEnd;
  expiresAt: number;
  message?: string;
}

export function handoffFiles(id: string, root = process.cwd()) {
  if (!/^[0-9a-f]{24}$/.test(id)) throw new Error("Invalid handoff ID.");
  const dir = join(tunnelDir(root), "handoffs");
  const name = `handoff-${id}`;
  return {
    dir,
    name,
    status: join(dir, `${id}.json`),
    stop: join(dir, `${id}.stop`),
    path: `/handoff/${id}`,
  };
}

export function saveHandoff(status: HandoffStatus) {
  const files = handoffFiles(status.id);
  mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  const tmp = `${files.status}.tmp`;
  writeFileSync(tmp, JSON.stringify(status), { mode: 0o600, flag: "wx" });
  renameSync(tmp, files.status);
}

export function active(status: HandoffStatus) {
  return ["waiting", "connected", "disconnected"].includes(status.state);
}

export function readHandoff(id: string, root: string): HandoffStatus | null {
  const path = handoffFiles(id, root).status;
  if (!existsSync(path)) return null;
  const status: HandoffStatus = JSON.parse(readFileSync(path, "utf8"));
  if (status.id !== id || !Number.isSafeInteger(status.expiresAt))
    throw new Error("Invalid handoff status.");
  if (active(status) && !processAlive(status.pid)) {
    return { ...status, state: "failed", message: "The browser worker exited unexpectedly." };
  }
  return status;
}
