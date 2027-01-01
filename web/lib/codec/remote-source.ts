/**
 * Remote panels from the cross-machine presence cache (Codec roadmap item 2).
 *
 * The presence relay daemon (ADR 0016) already publishes each machine's live
 * sessions E2E-encrypted and caches peers' blobs at
 * `.harnery/presence/remote/<machine>.json`. This module reads that cache with
 * pure fs — deliberately NOT through `core/presence`'s merged reader, whose
 * git-refs floor shells git and would drag a process launcher into the codec
 * import graph (boundary test). Consequence, documented in the plan: remote
 * panels require the relay transport; the git-refs-only floor does not feed
 * this view.
 *
 * A presence blob is a projection of the remote machine's heartbeats, so
 * remote panels carry projection provenance. Their portraits use only
 * validated activity evidence. A stale blob degrades its panels to
 * `unknown` presence before the machine drops.
 */

import fs from "node:fs";
import path from "node:path";

import { harneryDir } from "@/lib/coord-reader";
import { codecRuntimeFields } from "../../../src/core/presence/codec-runtime";
import {
  type CodecActionCategory,
  type CodecActionOutcome,
  type CodecActivity,
  type CodecContextBand,
  type CodecLifecycle,
  type CodecPanelScene,
  type CodecRemoteMachine,
  type Confidence,
  FALLBACK_PACK,
  type Presented,
} from "./contracts";
import { deriveExpressiveChannels, type ExpressiveAction } from "./expression";
import { tuningFromModel } from "./runtime-labels";

/** Blob ages: fresh blobs light presence; older ones degrade; oldest drop. */
const BLOB_FRESH_MS = 120_000;
const BLOB_STALE_MS = 5 * 60_000;
const BLOB_DROP_MS = 10 * 60_000;
const DIGEST_FRESH_MS = 2 * 60_000;
const DIGEST_AGING_MS = 5 * 60_000;
/** Per-agent heartbeat freshness inside a fresh blob (mirrors local active). */
const AGENT_FRESH_MS = 5 * 60_000;
const MAX_LABEL = 120;

// Only the fixed labels emitted by the presence digest may cross into the
// scene. A category and event id alone cannot make arbitrary text safe.
const OPERATION_LABELS: Record<CodecActionCategory, readonly string[]> = {
  research: ["Researching"],
  diagnostic: ["Running a command"],
  build: ["Building"],
  edit: ["Editing files"],
  test: ["Testing"],
  coordinate: ["Coordinating", "Waiting"],
  other: ["Working"],
};

function present<T>(
  value: T,
  provenance: Presented<T>["provenance"],
  confidence: Confidence,
  observedAt: string,
  evidenceEventIds?: string[],
): Presented<T> {
  return {
    value,
    provenance,
    confidence,
    observed_at: observedAt,
    ...(evidenceEventIds?.length ? { evidence_event_ids: evidenceEventIds.slice(-3) } : {}),
  };
}

function clampLabel(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const t = v.trim();
  return t.length > MAX_LABEL ? `${t.slice(0, MAX_LABEL - 1)}…` : t;
}

/** A peer's category is projected evidence, even when it carries a source ID. */
function remoteCue<T>(cue: Presented<T>): Presented<T> {
  return {
    ...cue,
    provenance: cue.provenance === "event" ? "projection" : cue.provenance,
    confidence: cue.confidence === "high" ? "medium" : cue.confidence,
  };
}

export interface RemotePresenceProjection {
  panels: CodecPanelScene[];
  machines: CodecRemoteMachine[];
}

/** Read every peer machine's cached presence blob. Agent panels expire after
 * ten minutes; the machine-only health row remains as an offline observation. */
export function readRemotePresence(
  now = new Date(),
  root = harneryDir(),
): RemotePresenceProjection {
  const dir = path.join(root, "presence", "remote");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return { panels: [], machines: [] }; // no relay cache is a valid empty fleet
  }

  const nowMs = now.getTime();
  const panels: CodecPanelScene[] = [];
  const machines: CodecRemoteMachine[] = [];

  for (const file of files.sort()) {
    let blob: Record<string, unknown>;
    try {
      blob = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (blob?.v !== 1 || typeof blob.machine !== "string" || !Array.isArray(blob.agents)) {
      continue; // fail closed on unknown blob versions
    }
    const publishedAt = iso(blob.published_at, nowMs);
    if (!publishedAt) continue;
    const publishedMs = Date.parse(publishedAt);
    const relayAgeMs = Math.max(0, nowMs - publishedMs);
    const blobFresh = relayAgeMs <= BLOB_FRESH_MS;
    const machine = clampLabel(blob.machine) ?? "remote";
    const panelStart = panels.length;

    if (relayAgeMs > BLOB_DROP_MS) {
      machines.push({
        machine,
        state: "offline",
        age_ms: relayAgeMs,
        observed_at: publishedAt,
        visible_agent_count: 0,
      });
      continue;
    }

    for (const candidate of blob.agents) {
      const raw = record(candidate);
      if (!raw) continue;
      const instanceId = typeof raw.instance_id === "string" ? raw.instance_id : undefined;
      if (!instanceId) continue;

      const heartbeat = iso(raw.last_heartbeat, nowMs);
      // A quiet agent the publisher still sees working is present, not stale.
      const agentFresh =
        heartbeat !== undefined &&
        (raw.open_work === true || nowMs - Date.parse(heartbeat) < AGENT_FRESH_MS);
      const online = blobFresh && agentFresh;

      const activityRaw = raw.activity;
      const activity: CodecActivity =
        activityRaw === "working"
          ? "working"
          : activityRaw === "needs_input"
            ? "needs-input"
            : activityRaw === "idle"
              ? "idle"
              : "unknown";

      const lifecycleRaw = raw.task_state;
      const lifecycle: CodecLifecycle =
        lifecycleRaw === "active" || lifecycleRaw === "blocked" || lifecycleRaw === "done"
          ? lifecycleRaw
          : "unknown";

      const task = clampLabel(raw.task);
      const digest = record(raw.codec);
      const codecObservedAt =
        digest?.schema_version === 1 ? iso(digest.observed_at, nowMs) : undefined;
      const codec = codecObservedAt ? digest : undefined;
      const codecAgeMs = codecObservedAt
        ? Math.max(0, nowMs - Date.parse(codecObservedAt))
        : undefined;
      const harness = clampLabel(raw.platform) ?? null;
      const runtime = record(codec?.runtime);
      const runtimeId = eventId(runtime?.event_id);
      const runtimeAt = iso(runtime?.observed_at, nowMs);
      const settings = codecRuntimeFields(runtime && runtimeId && runtimeAt ? runtime : {});
      const hasSettings = Object.keys(settings).length > 0;
      const derived = tuningFromModel(harness, settings.model ?? null);
      const operationRaw = record(codec?.operation);
      const operationCategory = actionCategory(operationRaw?.category);
      const operationLabel = operationRaw?.label;
      const operationEventId = eventId(operationRaw?.event_id);
      const operationObservedAt = iso(operationRaw?.observed_at, nowMs);
      const digestLive = online && codecAgeMs !== undefined && codecAgeMs <= DIGEST_AGING_MS;
      const operation =
        digestLive &&
        (activity === "working" || operationLabel === "Waiting") &&
        operationCategory &&
        typeof operationLabel === "string" &&
        OPERATION_LABELS[operationCategory].includes(operationLabel) &&
        operationObservedAt &&
        operationEventId
          ? present(
              { category: operationCategory, label: operationLabel, state: "active" as const },
              "projection",
              "medium",
              operationObservedAt,
              [operationEventId],
            )
          : undefined;
      const contextRaw = record(codec?.context);
      const contextEventId = eventId(contextRaw?.event_id);
      const contextObservedAt = iso(contextRaw?.observed_at, nowMs);
      const contextPercent =
        contextEventId && contextObservedAt ? boundedPercent(contextRaw?.used_percent) : undefined;
      const contextBand: Presented<CodecContextBand> =
        contextPercent === undefined || !contextObservedAt
          ? present("unknown", "unknown", "low", publishedAt)
          : present(
              contextPercent >= 85 ? "low" : contextPercent >= 65 ? "reduced" : "ample",
              "projection",
              contextRaw?.confidence === "exact" ? "high" : "medium",
              contextObservedAt,
              contextEventId ? [contextEventId] : undefined,
            );
      const recentActions = codec
        ? (Array.isArray(codec.recent_actions) ? codec.recent_actions : [])
            .map((action) => remoteAction(action, nowMs))
            .filter((action): action is NonNullable<typeof action> => action !== undefined)
            .slice(-3)
        : [];
      // A relay keepalive cannot establish when a task finished or refresh
      // an old action. Only blocked has a persistent lifecycle expression.
      const openWait =
        operation?.value.label === "Waiting" && operationEventId
          ? { ts: operation.observed_at, event_id: operationEventId }
          : undefined;
      const actions: ExpressiveAction[] =
        digestLive && !openWait
          ? recentActions
              .filter((action) => nowMs - Date.parse(action.observed_at) <= DIGEST_FRESH_MS)
              .map(({ category, outcome, event_id, observed_at }) => ({
                category,
                outcome,
                event_id,
                ts: observed_at,
              }))
          : [];
      if (operation && operationEventId && !openWait) {
        actions.push({
          category: operation.value.category,
          outcome: "started",
          event_id: operationEventId,
          ts: operation.observed_at,
        });
      }
      actions.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
      // The relay has no operation fingerprints or failure classes. The
      // latest error can show friction, but cannot prove a blocker or retry.
      const latest = actions.at(-1);
      if (latest?.outcome === "error") {
        latest.failure = {
          severity: "failure",
          first_event_id: latest.event_id,
          first_observed_at: latest.ts,
        };
      }
      const { expression, attention } = deriveExpressiveChannels(
        {
          presence: online ? "online" : "unknown",
          activity,
          lastObservedAt: heartbeat ?? publishedAt,
          lifecycleState:
            lifecycle === "blocked" ? { value: lifecycle, ts: publishedAt } : undefined,
          contextBand: contextBand.value,
          openWait,
          actions,
          openSubagents: 0,
        },
        now.toISOString(),
      );
      panels.push({
        instance_id: instanceId,
        identity: {
          display_name: clampLabel(raw.name) ?? instanceId.slice(0, 8),
          ...(task ? { task: present(task, "projection", "medium", publishedAt) } : {}),
        },
        machine,
        remote_source: {
          relay: present(
            {
              state:
                relayAgeMs <= BLOB_FRESH_MS
                  ? "fresh"
                  : relayAgeMs <= BLOB_STALE_MS
                    ? "aging"
                    : "stale",
              age_ms: relayAgeMs,
            },
            "projection",
            blobFresh ? "high" : "medium",
            publishedAt,
          ),
          ...(codecObservedAt && codecAgeMs !== undefined
            ? {
                digest: present(
                  {
                    state:
                      codecAgeMs <= DIGEST_FRESH_MS
                        ? "fresh"
                        : codecAgeMs <= DIGEST_AGING_MS
                          ? "aging"
                          : "stale",
                    age_ms: codecAgeMs,
                  },
                  "projection",
                  codecAgeMs <= DIGEST_FRESH_MS ? "high" : "medium",
                  codecObservedAt,
                ),
              }
            : {}),
        },
        presence: online
          ? present("online", "projection", "medium", publishedAt)
          : present("unknown", "projection", "low", publishedAt),
        activity: present(
          activity,
          activity === "unknown" ? "unknown" : "projection",
          online ? "high" : "low",
          publishedAt,
        ),
        // The blob cannot distinguish a declared task_state from its
        // compatibility default, so remote lifecycle never claims better
        // than medium confidence.
        lifecycle: present(lifecycle, "projection", "medium", publishedAt),
        expression: remoteCue(expression),
        attention: remoteCue(attention),
        context_band: contextBand,
        runtime: present(
          {
            harness,
            ...settings,
            model: settings.model ?? null,
            effort: settings.effort ?? derived.effort,
            speed: settings.speed ?? derived.speed,
          },
          harness || hasSettings ? "projection" : "unknown",
          online && (harness || hasSettings) ? "medium" : "low",
          hasSettings && runtimeAt ? runtimeAt : publishedAt,
          hasSettings && runtimeId ? [runtimeId] : undefined,
        ),
        ...(contextPercent !== undefined && contextObservedAt
          ? {
              context_usage: present(
                {
                  used_percent: contextPercent,
                  remaining_percent: Math.max(0, 100 - contextPercent),
                },
                "projection",
                contextRaw?.confidence === "exact" ? "high" : "medium",
                contextObservedAt,
                contextEventId ? [contextEventId] : undefined,
              ),
            }
          : {}),
        progress_rhythm: present("unknown", "unknown", "low", publishedAt),
        recent_actions: recentActions,
        ...(operation ? { operation } : {}),
        character: { ...FALLBACK_PACK }, // pack assets are machine-local
        updated_at: publishedAt,
      });
    }
    machines.push({
      machine,
      state: relayAgeMs <= BLOB_FRESH_MS ? "fresh" : "aging",
      age_ms: relayAgeMs,
      observed_at: publishedAt,
      visible_agent_count: panels.length - panelStart,
    });
  }
  return {
    panels,
    machines: machines.sort((a, b) => a.machine.localeCompare(b.machine)),
  };
}

/** Compatibility seam for callers and tests concerned only with live-safe panels. */
export function readRemotePanels(now = new Date(), root = harneryDir()): CodecPanelScene[] {
  return readRemotePresence(now, root).panels;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function eventId(value: unknown): string | undefined {
  return typeof value === "string" && /^evt_[a-zA-Z0-9_-]+$/.test(value) ? value : undefined;
}

function iso(value: unknown, nowMs: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  // Allow small clock differences between peers. A timestamp farther ahead
  // than an entire relay freshness window cannot prove live work.
  if (!Number.isFinite(time) || time > nowMs + BLOB_FRESH_MS) return undefined;
  return new Date(time).toISOString();
}

function boundedPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

function actionCategory(value: unknown): CodecActionCategory | undefined {
  return value === "research" ||
    value === "diagnostic" ||
    value === "build" ||
    value === "edit" ||
    value === "test" ||
    value === "coordinate" ||
    value === "other"
    ? value
    : undefined;
}

function remoteAction(
  value: unknown,
  nowMs: number,
):
  | {
      category: CodecActionCategory;
      outcome: CodecActionOutcome;
      event_id: string;
      observed_at: string;
    }
  | undefined {
  const action = record(value);
  const category = actionCategory(action?.category);
  const outcome = action?.outcome;
  const id = eventId(action?.event_id);
  const observedAt = iso(action?.observed_at, nowMs);
  if (
    !category ||
    (outcome !== "ok" && outcome !== "error" && outcome !== "unknown") ||
    !id ||
    !observedAt
  ) {
    return undefined;
  }
  return { category, outcome, event_id: id, observed_at: observedAt };
}
