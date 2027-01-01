/**
 * Start markers for hook runs on adapters that kill a hook at its `timeout`
 * (ADR 0197). A killed process never reaches the completion receipt in
 * `health.ts`. A small marker written at start and removed at completion leaves
 * evidence of that case for doctor.
 *
 * Observer-only: every write, read, and removal swallows its own errors so a
 * marker can never change hook behavior.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processAlive } from "../../lib/process-alive.ts";
import { windowsProcessStartTicks } from "../../lib/windows-process.ts";
import {
  type ProcessGenerationVerdict,
  procfsStartToken,
  startTokenProbe,
  verifyProcessGeneration,
} from "../agents/state/proc-start.ts";

/** Markers older than this are pruned when a new one is written. */
const MARKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** A run is unfinished once its marker outlives the timeout by this much. */
const UNFINISHED_GRACE_MS = 30_000;

export interface HookRunMarker {
  event: string;
  adapter: string;
  pid: number;
  started_at: string;
  timeout_sec: number;
  /** `processStartToken` of `pid`, when it can be read without starting a process. */
  start_token?: string;
}

export function hookRunMarkerDir(coordRoot: string): string {
  return join(coordRoot, ".harnery", "active", "hook-runs");
}

/**
 * The start token of `pid`, or null when reading it would launch `ps` or
 * PowerShell. A hook must not pay for a subprocess before it reads its input.
 */
export function hookStartToken(pid: number): string | null {
  const probe = startTokenProbe();
  if (probe === "procfs") return procfsStartToken(pid);
  if (probe !== "windows") return null;
  const native = windowsProcessStartTicks(pid);
  return native.available && native.ticks ? `w${native.ticks}` : null;
}

/** Write this run's marker; returns its path, or null when it could not be written. */
export function writeHookRunMarker(
  coordRoot: string,
  marker: Omit<HookRunMarker, "started_at" | "start_token">,
  now = new Date(),
  readToken: (pid: number) => string | null = hookStartToken,
): string | null {
  try {
    const dir = hookRunMarkerDir(coordRoot);
    mkdirSync(dir, { recursive: true });
    pruneHookRunMarkers(dir, now.getTime());
    // The suffix keeps a run that reuses a PID from replacing, and then
    // deleting, the marker a killed run left behind.
    const run = `${now.getTime()}-${randomBytes(4).toString("hex")}`;
    const path = join(dir, `${marker.pid}-${safeName(marker.event)}-${run}.json`);
    const startToken = readToken(marker.pid);
    const body: HookRunMarker = {
      ...marker,
      started_at: now.toISOString(),
      ...(startToken ? { start_token: startToken } : {}),
    };
    writeFileSync(path, `${JSON.stringify(body)}\n`);
    return path;
  } catch {
    return null;
  }
}

export function clearHookRunMarker(path: string | null): void {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // Observer-only.
  }
}

export interface UnfinishedHookRuns {
  /** Adapter that started these runs; `unknown` when the marker names none. */
  adapter: string;
  count: number;
  /** Count per event name, most frequent first. */
  events: Array<{ event: string; count: number }>;
  latest: string;
}

/** Process checks, injectable so a test needs no real process. */
export interface HookRunProcessProbe {
  isAlive?: (pid: number) => boolean;
  verify?: (pid: number, startToken: string | undefined) => ProcessGenerationVerdict;
}

/**
 * Markers whose run outlived its timeout plus a grace period and whose
 * process is gone, within the window, grouped by adapter. A live process past
 * its timeout is still running and is not counted, unless its start token
 * shows that the PID now belongs to another process. Without a token on both
 * sides the PID alone decides.
 */
export function findUnfinishedHookRuns(
  coordRoot: string,
  nowMs = Date.now(),
  windowMs = 24 * 60 * 60 * 1000,
  probe: HookRunProcessProbe = {},
): UnfinishedHookRuns[] {
  const isAlive = probe.isAlive ?? processAlive;
  const verify = probe.verify ?? verifyProcessGeneration;
  const groups = new Map<string, { events: Map<string, number>; latest: string }>();
  let names: string[] = [];
  try {
    names = readdirSync(hookRunMarkerDir(coordRoot)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  for (const name of names) {
    let marker: HookRunMarker;
    try {
      marker = JSON.parse(
        readFileSync(join(hookRunMarkerDir(coordRoot), name), "utf8"),
      ) as HookRunMarker;
    } catch {
      continue;
    }
    const started = Date.parse(marker.started_at);
    if (!Number.isFinite(started) || nowMs - started > windowMs) continue;
    if (nowMs - started < marker.timeout_sec * 1000 + UNFINISHED_GRACE_MS) continue;
    if (isAlive(marker.pid) && verify(marker.pid, marker.start_token) !== "different") continue;
    const adapter = marker.adapter || "unknown";
    const group = groups.get(adapter) ?? { events: new Map(), latest: marker.started_at };
    group.events.set(marker.event, (group.events.get(marker.event) ?? 0) + 1);
    if (marker.started_at > group.latest) group.latest = marker.started_at;
    groups.set(adapter, group);
  }
  return [...groups.entries()]
    .map(([adapter, group]) => {
      const events = [...group.events.entries()]
        .map(([event, count]) => ({ event, count }))
        .sort((a, b) => b.count - a.count || a.event.localeCompare(b.event));
      return {
        adapter,
        count: events.reduce((sum, entry) => sum + entry.count, 0),
        events,
        latest: group.latest,
      };
    })
    .sort((a, b) => a.adapter.localeCompare(b.adapter));
}

function pruneHookRunMarkers(dir: string, nowMs: number): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (nowMs - statSync(path).mtimeMs > MARKER_RETENTION_MS) rmSync(path, { force: true });
    } catch {
      // Observer-only.
    }
  }
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64) || "unknown";
}
