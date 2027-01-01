/**
 * Stale-sweep: prune dead heartbeats + orphaned pid-map + prompt hash
 * files.
 *
 * Runs after session.started to clean up crashed-peer detritus before the new
 * session's UX layer reads peer state.
 *
 * Freshness threshold defaults to 600s; configurable via the
 * HARNERY_AGENT_COORD_FRESHNESS env var or `.harnery/config.jsonc`
 * `coord.freshness_seconds` (see `coordFreshnessSeconds`).
 */

import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { coordFreshnessSeconds } from "../../config.ts";
import { type EventAdapterIdV3, eventAdapterIdV3FromPlatform } from "../../events/v3/adapter-id.ts";
import { readCoordinationViewV3 } from "../../events/v3/coordination-view.ts";
import { writeProducerDiagnosticV3 } from "../../events/v3/producers/intake.ts";
import {
  liveSubjectGenerationWaitingV3,
  recordLiveSweepObservationV3,
} from "../live-lifecycle-v3.ts";
import { listSessionFinalizationRequestsV3 } from "../session-finalization-state-v3.ts";
import { hasOpenWork } from "./open-work.ts";
import { pruneOpenWork } from "./open-work-writer.ts";
import { pruneSessionTitleMemory } from "./session-title-memory.ts";

/**
 * Record the sweep before deleting disposable cache state.
 *
 * A joinable generation owns the canonical provisional observation. Once that
 * generation is terminal or unavailable, it must not be reopened merely to
 * authorize cache housekeeping. Preserve the failed observation in the V3
 * diagnostics spool instead. If neither durable record can be written, fail
 * closed and keep the file.
 *
 * While the ledger door holds rows of the subject's generation, nothing is
 * recorded and the file is kept, so the next sweep retries. That holds on the
 * failure path too: a waiting generation never takes the diagnostic route.
 */
function emitSwept(
  coordRoot: string,
  instanceId: string,
  adapter: EventAdapterIdV3,
  sessionId: string,
  reason: "stale" | "unparseable" | "missing_ts",
  ageSecs?: number,
): boolean {
  const subject = { coordRoot, owner: instanceId, nativeSessionId: sessionId, adapter };
  try {
    const result = recordLiveSweepObservationV3({
      ...subject,
      observation:
        reason === "stale"
          ? "stale_heartbeat"
          : reason === "unparseable"
            ? "unparseable_heartbeat"
            : "missing_timestamp",
      ageMs: Math.max(0, (ageSecs ?? 0) * 1_000),
    });
    return result.state === "recorded";
  } catch (error) {
    if (liveSubjectGenerationWaitingV3(subject)) return false;
    return Boolean(
      writeProducerDiagnosticV3(coordRoot, "heartbeat_sweep_unrecorded", {
        adapter,
        instance_id: instanceId,
        signal: "lifecycle.sweep_observed",
        reason: error instanceof Error ? error.message : String(error),
        state: "cache_cleanup_pending",
        observation: reason,
        age_ms: Math.max(0, (ageSecs ?? 0) * 1_000),
      }),
    );
  }
}

/** File mtime in epoch-seconds, or +Infinity if it can't be read (treat as fresh → don't reap). */
function mtimeSecs(path: string): number {
  try {
    return Math.floor(statSync(path).mtimeMs / 1000);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Last ledger activity per live session, in epoch seconds. Empty when unreadable. */
function ledgerActivityByInstance(coordRoot: string): Map<string, number> {
  const activity = new Map<string, number>();
  try {
    const view = readCoordinationViewV3(coordRoot);
    if (!view.source_complete || !view.authority_safe) return activity;
    for (const row of Object.values(view.instances)) {
      const observed = Date.parse(row.last_observed_at);
      if (row.phase !== "live" || !Number.isFinite(observed)) continue;
      activity.set(row.instance_id.replace(/^inst_/, ""), Math.floor(observed / 1000));
    }
  } catch {
    /* fall back to the cache timestamps alone */
  }
  return activity;
}

export function staleSweep(
  coordRoot: string,
  nowMs: number = Date.now(),
): {
  heartbeatsRemoved: string[];
  silentGenerationsSwept: number;
  pidmapsRemoved: number;
  peerHashesRemoved: number;
  resourceHashesRemoved: number;
  sessionStampsRemoved: number;
  leaseDirsRemoved: number;
} {
  const heartbeatsRemoved: string[] = [];
  let silentGenerationsSwept = 0;
  let pidmapsRemoved = 0;
  let peerHashesRemoved = 0;
  let resourceHashesRemoved = 0;
  let sessionStampsRemoved = 0;
  let leaseDirsRemoved = 0;

  const freshness = coordFreshnessSeconds(coordRoot);
  const nowSec = Math.floor(nowMs / 1000);
  const cutoff = nowSec - freshness;

  // 1. Prune stale rows from the disposable V3 coordination cache.
  //
  // Two deletion regimes, deliberately asymmetric:
  //   • Valid JSON with an OLD last_heartbeat → the legitimate dead/idle-agent
  //     prune. Delete (this is the whole point of stale-sweep; idle agents get
  //     healed back on their next tool call).
  //   • Can't-trust-content (JSON.parse failed, or no/NaN last_heartbeat) →
  //     fall back to file MTIME as the liveness signal. Only delete if the file
  //     is also mtime-old. A fresh-mtime file failing to parse is almost always
  //     a transient (mid-write / partial read), and deleting it would nuke a
  //     LIVE agent's heartbeat, the worst possible outcome. So: never reap a
  //     fresh file on a content failure.
  // Every deletion leaves durable audit evidence. A joinable generation gets
  // lifecycle.sweep_observed; a terminal or unavailable generation gets a
  // heartbeat_sweep_unrecorded producer diagnostic without being resurrected.
  const liveInstanceIds = new Set<string>();
  const sweptInstanceIds = new Set<string>();
  // The cache row is only rewritten by coordination commands, so its timestamp
  // falls behind while an agent works. The ledger holds the real last activity;
  // without it the sweep deletes the cache of a session that is mid-task.
  const ledgerActivity = ledgerActivityByInstance(coordRoot);
  const d = join(coordRoot, ".harnery", "active");
  if (existsSync(d)) {
    for (const f of readdirSync(d)) {
      if (!f.endsWith(".json")) continue;
      const path = join(d, f);
      const idFromFile = f.replace(/\.json$/, "");
      let parsed: {
        instance_id?: string;
        last_heartbeat?: string;
        platform?: unknown;
        session_id?: string;
      } | null = null;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        parsed = null;
      }

      if (parsed === null) {
        // Unparseable: only reap if the file itself is mtime-old.
        if (mtimeSecs(path) < cutoff) {
          try {
            const ageSecs = nowSec - mtimeSecs(path);
            if (
              !emitSwept(coordRoot, idFromFile, "claude-code", idFromFile, "unparseable", ageSecs)
            ) {
              continue;
            }
            unlinkSync(path);
            heartbeatsRemoved.push(f);
          } catch {
            /* swallow */
          }
        }
        continue;
      }

      const instanceId = parsed.instance_id ?? idFromFile;
      const adapter = eventAdapterIdV3FromPlatform(parsed.platform, { context: "stale-sweep" });
      const sessionId = parsed.session_id ?? instanceId;
      const ts = parsed.last_heartbeat
        ? Math.floor(Date.parse(parsed.last_heartbeat) / 1000)
        : Number.NaN;

      if (!parsed.last_heartbeat || !Number.isFinite(ts)) {
        // No / NaN last_heartbeat: can't trust content; gate on mtime.
        if (mtimeSecs(path) < cutoff) {
          if (
            !emitSwept(
              coordRoot,
              instanceId,
              adapter,
              sessionId,
              "missing_ts",
              nowSec - mtimeSecs(path),
            )
          ) {
            continue;
          }
          unlinkSync(path);
          heartbeatsRemoved.push(f);
        } else if (parsed.instance_id) {
          liveInstanceIds.add(parsed.instance_id);
        }
        continue;
      }

      const lastActivity = Math.max(ts, ledgerActivity.get(instanceId) ?? 0);
      if (
        lastActivity < cutoff &&
        !hasOpenWork(coordRoot, instanceId, lastActivity * 1000, nowMs)
      ) {
        // Legitimate stale prune (valid timestamp, past the freshness cutoff).
        if (!emitSwept(coordRoot, instanceId, adapter, sessionId, "stale", nowSec - lastActivity)) {
          continue;
        }
        unlinkSync(path);
        heartbeatsRemoved.push(f);
        sweptInstanceIds.add(instanceId);
        continue;
      }

      if (parsed.instance_id) liveInstanceIds.add(parsed.instance_id);
    }
  }

  // 1b. Observe silent open V3 generations that no longer have a disposable
  // heartbeat file under `.harnery/active/` (for example subagents that never
  // wrote a cache file, or sessions whose cache file was deleted before a
  // wake-up cancelled an earlier stale_sweep request). Skipping generations
  // that already have a pending stale_sweep request keeps repeated sweeps
  // idempotent.
  try {
    const view = readCoordinationViewV3(coordRoot);
    if (view.source_complete && view.authority_safe) {
      const pendingStaleGenerations = new Set(
        listSessionFinalizationRequestsV3(coordRoot)
          .filter((req) => req.status === "pending" && req.trigger === "stale_sweep")
          .map((req) => req.generation_id),
      );
      for (const row of Object.values(view.instances)) {
        const rawId = row.instance_id.replace(/^inst_/, "");
        if (liveInstanceIds.has(rawId) || existsSync(join(d, `${rawId}.json`))) continue;
        // Recorded above when its cache row was removed.
        if (sweptInstanceIds.has(rawId)) continue;
        if (pendingStaleGenerations.has(row.generation_id as `gen_${string}`)) continue;
        const lastObservedMs = Date.parse(row.last_observed_at);
        if (!Number.isFinite(lastObservedMs)) continue;
        const lastObservedSec = Math.floor(lastObservedMs / 1000);
        if (lastObservedSec >= cutoff) {
          liveInstanceIds.add(rawId);
          continue;
        }
        if (hasOpenWork(coordRoot, rawId, lastObservedMs, nowMs)) {
          liveInstanceIds.add(rawId);
          continue;
        }
        const platform =
          row.runtime_attestation.adapter.state === "observed"
            ? row.runtime_attestation.adapter.value.id
            : "claude-code";
        const adapter = eventAdapterIdV3FromPlatform(platform, { context: "stale-sweep" });
        if (
          emitSwept(
            coordRoot,
            rawId,
            adapter,
            row.session_id || rawId,
            "stale",
            nowSec - lastObservedSec,
          )
        ) {
          silentGenerationsSwept += 1;
        }
      }
    }
  } catch {
    /* swallow: silent V3 sweep is best-effort and never blocks cache cleanup */
  }

  // 1c. Prune empty `.harnery/active/.set-task-leases/*.lease` directories left
  // behind after set-task leases release. `rmdirSync` atomically refuses any
  // non-empty directory if another process just acquired that owner's lease.
  const setTaskLeasesDir = join(d, ".set-task-leases");
  if (existsSync(setTaskLeasesDir)) {
    for (const f of readdirSync(setTaskLeasesDir)) {
      if (!f.endsWith(".lease")) continue;
      const owner = f.slice(0, -".lease".length);
      if (liveInstanceIds.has(owner)) continue;
      const leasePath = join(setTaskLeasesDir, f);
      if (mtimeSecs(leasePath) >= cutoff) continue;
      try {
        if (readdirSync(leasePath).length === 0) {
          rmdirSync(leasePath);
          leaseDirsRemoved += 1;
        }
      } catch {
        /* swallow: concurrent acquisition or non-empty dir */
      }
    }
  }

  // Title memory outlives the cache on purpose: an idle session whose cache
  // was just deleted above recalls its title from it on the next hook. Only
  // memories unchanged for the retention window are removed.
  try {
    pruneSessionTitleMemory(coordRoot, nowSec);
  } catch {
    /* swallow */
  }

  try {
    pruneOpenWork(coordRoot, liveInstanceIds, nowMs);
  } catch {
    /* swallow */
  }

  // 2. Prune pid-map entries whose instance has no live heartbeat.
  const pidmapDir = join(coordRoot, ".harnery", "pid-map");
  if (existsSync(pidmapDir)) {
    for (const f of readdirSync(pidmapDir)) {
      const path = join(pidmapDir, f);
      try {
        const row = readFileSync(path, "utf8").trim();
        const ownerId = row.split("\t")[0]?.trim() ?? "";
        if (!ownerId || !liveInstanceIds.has(ownerId)) {
          unlinkSync(path);
          pidmapsRemoved += 1;
        }
      } catch {
        /* swallow */
      }
    }
  }

  // 3. Prune prompt hashes and aged per-session stamp files for dead owners.
  // Resource hashes retain their own count so existing peer-hash telemetry
  // keeps its original meaning.
  // `.last-intent.*` only bridges a single PreToolUse -> shell-command pair,
  // so dead owners past `cutoff` can be reaped immediately. Turn-ritual /
  // task-nudge / prompt / council / upcoord stamps preserve idle-session state
  // across short pauses and are reaped once untouched for 7 days.
  const LONG_STAMP_TTL_SECS = 7 * 86_400;
  const longStampCutoff = nowSec - LONG_STAMP_TTL_SECS;
  const longStampPrefixes = [
    ".last-turn-ritual.",
    ".last-task-nudge-hash.",
    ".last-prompt.",
    ".last-council-hash.",
    ".upcoord-peers.",
  ] as const;

  const agentsDir = join(coordRoot, ".harnery");
  if (existsSync(agentsDir)) {
    for (const f of readdirSync(agentsDir)) {
      const resourceHash = f.startsWith(".last-resource-hash.");
      const peerHash = f.startsWith(".last-peer-hash.");
      if (resourceHash || peerHash) {
        const prefix = resourceHash ? ".last-resource-hash." : ".last-peer-hash.";
        const owner = f.slice(prefix.length);
        if (resourceHash) {
          // Ignore atomic-write temporary files and preserve hashes when a
          // retained heartbeat's liveness could not be determined safely.
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner)) continue;
          if (existsSync(join(d, `${owner}.json`))) continue;
        }
        if (!liveInstanceIds.has(owner)) {
          try {
            unlinkSync(join(agentsDir, f));
            if (resourceHash) resourceHashesRemoved += 1;
            else peerHashesRemoved += 1;
          } catch {
            /* swallow */
          }
        }
        continue;
      }

      const isIntentStamp = f.startsWith(".last-intent.");
      const longPrefix = isIntentStamp
        ? null
        : (longStampPrefixes.find((prefix) => f.startsWith(prefix)) ?? null);
      if (!isIntentStamp && !longPrefix) continue;

      const owner = f.slice(isIntentStamp ? ".last-intent.".length : longPrefix!.length);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner)) continue;
      if (liveInstanceIds.has(owner) || existsSync(join(d, `${owner}.json`))) continue;
      const fullPath = join(agentsDir, f);
      const stampCutoff = isIntentStamp ? cutoff : longStampCutoff;
      if (mtimeSecs(fullPath) < stampCutoff) {
        try {
          unlinkSync(fullPath);
          sessionStampsRemoved += 1;
        } catch {
          /* swallow */
        }
      }
    }
  }

  return {
    heartbeatsRemoved,
    silentGenerationsSwept,
    pidmapsRemoved,
    peerHashesRemoved,
    resourceHashesRemoved,
    sessionStampsRemoved,
    leaseDirsRemoved,
  };
}
