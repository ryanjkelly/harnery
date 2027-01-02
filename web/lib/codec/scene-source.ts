/**
 * Server-side scene assembly: read the heartbeat snapshot and a bounded tail
 * of the canonical event log, sanitize at the ingestion boundary, and project
 * one CodecScene. Both codec routes call this; the browser never reduces raw
 * events.
 *
 * Cold-start runtime, timing and context evidence is isolated from the
 * action tail. Recovering measurements must never create live activity.
 */

import fs from "node:fs";
import path from "node:path";

import {
  type AgentsSnapshot,
  coordRoot,
  historyNameForInstance,
  readCachedAgentsForCodec,
} from "@/lib/coord-reader";
import {
  EVENT_V3_LIVE_RELATIVE_ROOT,
  type LiveDisplayRowV3,
  readLiveDisplayV3,
} from "../../../src/core/events/v3/live-feed";
import {
  liveInstanceIdV3,
  nativeInstanceIdV3,
} from "../../../src/core/events/v3/live-route-observer";
import { eventV3Paths } from "../../../src/core/events/v3/reader";
import {
  broadcastConfigured,
  broadcastTitleDirectory,
  readBroadcastTitle,
} from "../../../src/core/presence/broadcast-title";
import { readSemanticServiceStatus } from "../../../src/core/semantic/service-status";
import { resolveMachineLabel } from "../../../src/lib/machine";

import { artifactOwnerInstanceIds } from "../artifact-browser";
import type { CodecScene, CodecSourceEvidence } from "./contracts";
import { hasNeutralArt } from "./neutral-art";
import { allocateCharacters } from "./packs";
import { canonicalInstanceIds, projectScene } from "./projector";
import { deriveRelationships } from "./relationships";
import { readRemotePresence } from "./remote-source";
import { sanitizeLine } from "./sanitize";
import { applySemanticReadModel } from "./semantic";
import { stripCodecSemantic } from "./semantic-contract";
import { recentDepartures } from "./theater-events";
import { leadCaption, NO_WALL_CAPTION } from "./wall-caption";

/** How much of the log tail to fold. ~2KB/row → a few thousand recent rows. */
const TAIL_BYTES = 4_000_000;
const HISTORY_BYTES = 32_000_000;
const HISTORY_GENERATIONS = 128;
const MEASUREMENTS_PER_GENERATION = 256;

interface SanitizedTailRow {
  event: CodecSourceEvidence;
  sourceBytes: number;
}

interface SanitizedTailCache {
  device: bigint;
  inode: bigint;
  size: number;
  byteLimit: number;
  partial: Buffer;
  discardPartial: boolean;
  rows: SanitizedTailRow[];
  rowBytes: number;
  lifecycle: Set<CodecSourceEvidence>;
  earlierMeasurements: Map<string, CodecSourceEvidence[]>;
  earlierRuntime: Map<string, CodecSourceEvidence>;
}

const sanitizedTailCache = new Map<string, SanitizedTailCache>();

interface CachedLiveDisplayFile {
  size: number;
  modifiedAtMs: number;
  rows: LiveDisplayRowV3[];
}

const liveDisplayCache = new Map<string, Map<string, CachedLiveDisplayFile>>();
const LIVE_DISPLAY_HARD_TTL_MS = 60 * 60 * 1_000;

/** Cache unchanged append-only live-display files while rechecking row expiry
 * on every projection. A directory listing plus metadata checks replaces
 * reparsing hundreds of historical generation files every five seconds. */
export function listCachedLiveDisplayForCodec(
  root: string,
  now: Date = new Date(),
): LiveDisplayRowV3[] {
  const liveRoot = path.join(root, EVENT_V3_LIVE_RELATIVE_ROOT);
  let names: string[];
  try {
    names = fs.readdirSync(liveRoot).filter((name) => name.endsWith(".ndjson"));
  } catch {
    liveDisplayCache.delete(root);
    return [];
  }

  const files = liveDisplayCache.get(root) ?? new Map<string, CachedLiveDisplayFile>();
  liveDisplayCache.set(root, files);
  const present = new Set(names);
  const nowMs = now.getTime();
  const rows: LiveDisplayRowV3[] = [];

  for (const name of names) {
    const filePath = path.join(liveRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      files.delete(name);
      continue;
    }
    const cached = files.get(name);
    let fileRows = cached?.rows ?? [];
    if (!cached || cached.size !== stat.size || cached.modifiedAtMs !== stat.mtimeMs) {
      const generationId = name.slice(0, -".ndjson".length);
      try {
        fileRows = readLiveDisplayV3(root, generationId, () => now);
      } catch {
        fileRows = [];
      }
      files.set(name, { size: stat.size, modifiedAtMs: stat.mtimeMs, rows: fileRows });
    }
    rows.push(
      ...fileRows.filter((row) => {
        const writtenAtMs = Date.parse(row.written_at);
        return Date.parse(row.expires_at) > nowMs && writtenAtMs + LIVE_DISPLAY_HARD_TTL_MS > nowMs;
      }),
    );
  }
  for (const name of files.keys()) {
    if (!present.has(name)) files.delete(name);
  }
  return rows;
}

async function readRange(filePath: string, start: number, length: number): Promise<Buffer> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === buffer.length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function sanitizedRows(text: string): SanitizedTailRow[] {
  const rows: SanitizedTailRow[] = [];
  for (const line of text.split("\n")) {
    const event = sanitizeLine(line);
    if (event) rows.push({ event, sourceBytes: Buffer.byteLength(line, "utf8") + 1 });
  }
  return rows;
}

/** The cold scan and incremental evictions share one bounded history. Keep
 * only the newest context observation and runtime report. Lifecycle loss
 * drops the oldest boundary first so timing falls back to lower bounds. */
function retainHistory(cache: SanitizedTailCache, event: CodecSourceEvidence, warm: boolean): void {
  const generation = event.generation_id;
  const type = event.event_type;
  if (!generation || !/^(session|turn|wait|context)\./.test(type)) return;
  const rows = cache.earlierMeasurements.get(generation) ?? [];
  if (rows.some((row) => row.event_id === event.event_id)) return;
  if (type === "session.started" || type === "session.attestation_changed") {
    const prior = cache.earlierRuntime.get(generation);
    if (!prior || Date.parse(event.ts) >= Date.parse(prior.ts)) {
      cache.earlierRuntime.set(generation, event);
    }
  }
  if (type.startsWith("context.")) {
    const prior = rows.findIndex((row) => row.event_type.startsWith("context."));
    if (prior >= 0) {
      if (Date.parse(rows[prior].ts) > Date.parse(event.ts)) return;
      rows.splice(prior, 1);
    }
    rows.push(event);
  } else if (type !== "session.attestation_changed" && type !== "session.termination_observed") {
    rows.push(event);
    // Only events previously seen in the live tail may continue to serve
    // activity projection. Never replay the recovered prefix into that feed.
    if (warm) cache.lifecycle.add(event);
  }
  if (rows.length > MEASUREMENTS_PER_GENERATION) cache.lifecycle.delete(rows.shift()!);
  cache.earlierMeasurements.delete(generation);
  cache.earlierMeasurements.set(generation, rows);
  if (cache.earlierMeasurements.size > HISTORY_GENERATIONS) {
    const oldest = cache.earlierMeasurements.keys().next().value!;
    for (const row of cache.earlierMeasurements.get(oldest)!) cache.lifecycle.delete(row);
    cache.earlierMeasurements.delete(oldest);
    cache.earlierRuntime.delete(oldest);
  }
}

function trimTail(cache: SanitizedTailCache): void {
  while (cache.rowBytes > cache.byteLimit && cache.rows.length > 1) {
    const evicted = cache.rows.shift();
    if (!evicted) break;
    cache.rowBytes -= evicted.sourceBytes;
    retainHistory(cache, evicted.event, true);
  }
}

function mergedTailRows(cache: SanitizedTailCache): CodecSourceEvidence[] {
  const rows = [...cache.lifecycle, ...cache.rows.map(({ event }) => event)];
  rows.sort(
    (left, right) =>
      Date.parse(left.ts) - Date.parse(right.ts) || left.event_id.localeCompare(right.event_id),
  );
  const seen = new Set<string>();
  return rows.flatMap((event) => {
    if (seen.has(event.event_id)) return [];
    seen.add(event.event_id);
    return [event];
  });
}

/** Skip unrelated JSON before validation. This prefix scan runs only when
 * opening a new file or recovering after a gap larger than the tail budget. */
async function readEarlierHistory(filePath: string, end: number, cache: SanitizedTailCache) {
  if (end <= 0) return;
  const start = Math.max(0, end - HISTORY_BYTES);
  const stream = fs.createReadStream(filePath, {
    start,
    end: end - 1,
    encoding: "utf8",
    highWaterMark: 256 * 1024,
  });
  let partial = "";
  let discard = start > 0;
  for await (const chunk of stream) {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!discard && /"event_type"\s*:\s*"(session|turn|wait|context)\./.test(line)) {
        const row = sanitizeLine(line);
        if (row) retainHistory(cache, row, false);
      }
      discard = false;
    }
    if (partial.length > TAIL_BYTES) {
      discard = true;
      partial = "";
    }
  }
}

/** Read a bounded validated tail once, then validate only newly appended
 * complete rows while the active file keeps the same identity. */
export async function readIncrementalSanitizedTail(
  filePath: string,
  byteLimit: number = TAIL_BYTES,
): Promise<CodecSourceEvidence[]> {
  const effectiveByteLimit = Math.max(1, Math.floor(byteLimit));
  const stat = await fs.promises.stat(filePath, { bigint: true });
  const size = Number(stat.size);
  const cached = sanitizedTailCache.get(filePath);
  if (
    cached &&
    cached.device === stat.dev &&
    cached.inode === stat.ino &&
    cached.byteLimit === effectiveByteLimit &&
    size >= cached.size &&
    size - cached.size <= TAIL_BYTES
  ) {
    if (size > cached.size) {
      let appended = await readRange(filePath, cached.size, size - cached.size);
      cached.size = size;
      if (cached.discardPartial) {
        const newline = appended.indexOf(0x0a);
        if (newline < 0) return mergedTailRows(cached);
        appended = appended.subarray(newline + 1);
        cached.discardPartial = false;
      }
      // A writer can stop between UTF-8 bytes. Decode only complete rows so
      // the next append can finish a character without replacement bytes.
      const bytes = Buffer.concat([cached.partial, appended]);
      const finalNewline = bytes.lastIndexOf(0x0a);
      if (finalNewline >= 0) {
        const complete = bytes.subarray(0, finalNewline + 1);
        const added = sanitizedRows(complete.toString("utf8"));
        cached.rows.push(...added);
        cached.rowBytes += added.reduce((sum, row) => sum + row.sourceBytes, 0);
        const partial = bytes.subarray(finalNewline + 1);
        cached.discardPartial = partial.length > cached.byteLimit;
        cached.partial = cached.discardPartial ? Buffer.alloc(0) : Buffer.from(partial);
        trimTail(cached);
      } else {
        // An unfinished row must not grow the cache beyond its byte window.
        // Ignore its remaining bytes until the next actual row boundary.
        cached.discardPartial = bytes.length > cached.byteLimit;
        cached.partial = cached.discardPartial ? Buffer.alloc(0) : bytes;
      }
    }
    return mergedTailRows(cached);
  }

  const start = Math.max(0, size - effectiveByteLimit);
  let bytes = await readRange(filePath, start, size - start);
  let discardPartial = false;
  let historyEnd = 0;
  if (start > 0) {
    const firstNewline = bytes.indexOf(0x0a);
    discardPartial = firstNewline < 0;
    historyEnd = start + firstNewline + 1;
    bytes = firstNewline >= 0 ? bytes.subarray(firstNewline + 1) : Buffer.alloc(0);
  }
  const finalNewline = bytes.lastIndexOf(0x0a);
  const complete = finalNewline >= 0 ? bytes.subarray(0, finalNewline + 1) : Buffer.alloc(0);
  const partial = Buffer.from(finalNewline >= 0 ? bytes.subarray(finalNewline + 1) : bytes);
  const rows = sanitizedRows(complete.toString("utf8"));
  const next: SanitizedTailCache = {
    device: stat.dev,
    inode: stat.ino,
    size,
    byteLimit: effectiveByteLimit,
    partial,
    discardPartial,
    rows,
    rowBytes: rows.reduce((sum, row) => sum + row.sourceBytes, 0),
    lifecycle: new Set(),
    earlierMeasurements: new Map(),
    earlierRuntime: new Map(),
  };
  try {
    await readEarlierHistory(filePath, historyEnd, next);
  } catch {
    // A partial prefix could leave a turn open across a gap in the ledger.
    next.earlierMeasurements.clear();
    next.earlierRuntime.clear();
  }
  trimTail(next);
  sanitizedTailCache.set(filePath, next);
  return mergedTailRows(next);
}

async function readOneSanitizedTail(filePath: string): Promise<CodecSourceEvidence[]> {
  let text: string;
  try {
    const stat = await fs.promises.stat(filePath);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    if (start === 0) {
      text = await fs.promises.readFile(filePath, "utf8");
    } else {
      const fh = await fs.promises.open(filePath, "r");
      try {
        const length = stat.size - start;
        const buf = Buffer.alloc(length);
        await fh.read(buf, 0, length, start);
        text = buf.toString("utf8");
      } finally {
        await fh.close();
      }
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
  } catch {
    return []; // missing log = no event evidence; the snapshot still renders
  }

  const out: CodecSourceEvidence[] = [];
  for (const line of text.split("\n")) {
    const evidence = sanitizeLine(line);
    if (evidence) out.push(evidence);
  }
  return out;
}

export async function readSanitizedTail(filePath?: string): Promise<CodecSourceEvidence[]> {
  if (filePath) return readSanitizedTails([filePath]);

  const root = coordRoot();
  // Codec is a presentation projection, not an authority reader. Reading the
  // complete ledger here retained every parsed event and re-sanitized the
  // entire history on every scene refresh. The active authority can grow to
  // tens of megabytes, while the projector explicitly needs only a bounded
  // latest-wins tail. Each retained row still crosses sanitizeEvent's full V3
  // contract validator; malformed and partial final frames fail closed.
  const activePath = eventV3Paths(root).active;
  if (!fs.existsSync(activePath)) return [];
  const rows = await readIncrementalSanitizedTail(activePath);
  try {
    return applyLiveFeedOverlay(rows, listCachedLiveDisplayForCodec(root));
  } catch {
    return rows;
  }
}

export async function readSanitizedTails(filePaths: string[]): Promise<CodecSourceEvidence[]> {
  const rows = (await Promise.all(filePaths.map(readOneSanitizedTail))).flat();
  rows.sort(
    (left, right) =>
      Date.parse(left.ts) - Date.parse(right.ts) || left.event_id.localeCompare(right.event_id),
  );
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.event_id)) return false;
    seen.add(row.event_id);
    return true;
  });
}

export interface CodecSceneSource {
  snapshot: AgentsSnapshot;
  events: CodecSourceEvidence[];
  earlierRuntime?: ReadonlyMap<string, CodecSourceEvidence>;
  earlierMeasurements?: ReadonlyMap<string, readonly CodecSourceEvidence[]>;
}

export async function readSceneSource(): Promise<CodecSceneSource> {
  const [snapshot, events] = await Promise.all([
    Promise.resolve(readCachedAgentsForCodec()),
    readSanitizedTail(),
  ]);
  const active = eventV3Paths(coordRoot()).active;
  const history = fs.existsSync(active) ? sanitizedTailCache.get(active) : undefined;
  return {
    snapshot,
    events,
    earlierRuntime: history?.earlierRuntime,
    earlierMeasurements: history?.earlierMeasurements,
  };
}

export async function buildScene(now?: string, source?: CodecSceneSource): Promise<CodecScene> {
  const inputs = source ?? (await readSceneSource());
  const { snapshot, events } = inputs;
  let scene = projectScene({ ...inputs, ...(now ? { now } : {}) });
  // A session that only closed its process to wait for a helper has not left.
  const shown = new Set(scene.panels.map((panel) => liveInstanceIdV3(panel.instance_id)));
  const departures = recentDepartures(events, scene.generated_at).filter(
    (departure) => !shown.has(liveInstanceIdV3(departure.instance_id)),
  );
  if (departures.length) scene.departures = departures;
  // Optional semantic meaning is a separate validated presentation channel.
  // It may fill only low-information fields and never weakens the scene.
  try {
    const canonicalInstanceByPanel = new Map(
      [...snapshot.active, ...snapshot.stale, ...snapshot.terminal].map((row) => [
        row.instance_id,
        row.v3_instance_id ?? row.instance_id,
      ]),
    );
    applySemanticReadModel(
      scene,
      events,
      coordRoot(),
      now ? new Date(now) : new Date(),
      canonicalInstanceByPanel,
    );
  } catch {
    // deterministic scene stands
  }
  try {
    const status = readSemanticServiceStatus(coordRoot());
    scene.semantic_service = {
      running: status.running,
      stale: status.stale,
      state: status.record?.state ?? "not-started",
      pending_count: status.pending_count,
      model_calls: status.record?.model_calls ?? 0,
      cache_hits: status.record?.cache_hits ?? 0,
      rolling_calls: status.rolling_calls ?? {
        used: 0,
        limit: 0,
        available: 0,
      },
      routes: status.routes ?? [],
      ...(status.rolling_quality ? { rolling_quality: status.rolling_quality } : {}),
      summary_counts: {
        current: scene.panels.filter((panel) => panel.semantic?.state === "current").length,
        stale: scene.panels.filter(
          (panel) =>
            panel.semantic?.state === "stale" && panel.semantic.reader_outcome === "accepted",
        ).length,
      },
      rolling_usage: status.rolling_usage ?? {
        call_count: 0,
        outcomes: { accepted: 0, invalid: 0, unavailable: 0, deferred: 0 },
        native_tokens: {},
        estimated_tokens: {},
        invalid_reasons: {},
        unreported_calls: 0,
        breakdowns: [],
      },
      process_usage: status.process_usage ?? {
        call_count: 0,
        outcomes: { accepted: 0, invalid: 0, unavailable: 0, deferred: 0 },
        native_tokens: {},
        estimated_tokens: {},
        invalid_reasons: {},
        unreported_calls: 0,
        breakdowns: [],
      },
      ...(status.newest_successful_pass
        ? { newest_successful_pass: status.newest_successful_pass }
        : {}),
      ...(status.record?.last_error_code ? { last_error_code: status.record.last_error_code } : {}),
    };
  } catch {
    // Service health is optional; opening Codec never starts or repairs it.
  }
  // Remote panels from peer machines' presence blobs (relay cache). Local
  // panels win instance-id collisions: the local view is closer to the
  // source when the same session is observed twice.
  try {
    const remote = readRemotePresence(now ? new Date(now) : new Date());
    scene = mergeRemotePanels({ ...scene, remote_machines: remote.machines }, remote.panels);
  } catch {
    // local scene stands
  }
  try {
    const localMachine = resolveMachineLabel().trim();
    if (localMachine) scene = { ...scene, local_machine: localMachine };
  } catch {
    // Local panels fall back to "this machine".
  }
  // Artifact ownership is a local presentation capability. One bounded index
  // scan serves every card; no recursive inventory work and no per-card scan.
  try {
    const artifactOwners = artifactOwnerInstanceIds(coordRoot());
    for (const panel of scene.panels) {
      if (!panel.machine && artifactOwners.has(panel.instance_id)) {
        panel.has_artifact_workspace = true;
      }
    }
  } catch {
    // Missing or unreadable artifacts simply omit the Browse affordance.
  }
  try {
    for (const panel of scene.panels) {
      if (panel.machine) continue;
      const hist = historyNameForInstance(panel.instance_id);
      if (!hist) continue;
      const shortId = nativeInstanceIdV3(panel.instance_id).slice(0, 8);
      if (!panel.identity.display_name.trim() || panel.identity.display_name === shortId) {
        panel.identity.display_name = hist;
      }
    }
  } catch {
    // History is optional presentation; the short-id fallback stands.
  }
  // Character assignment is presentation metadata layered on after the pure
  // projection; a registry failure leaves the fallback pack in place. Every
  // visible panel receives a local presentation pack, including remote,
  // offline, and unknown-presence sessions. Pack assets are served by this
  // dashboard, so the source machine does not need to own the selected pack.
  // Bindings key by the canonical id: a panel's own id flips between the
  // native and canonical spaces as its heartbeat registers or is swept, and
  // keying by the panel id released and rebound the same session's pack at
  // every flip.
  try {
    const canonicalByNative = canonicalInstanceIds(snapshot);
    const bindingKey = (instanceId: string): string =>
      canonicalByNative.get(instanceId) ?? instanceId;
    const characters = allocateCharacters(
      scene.panels.map((panel) => ({
        instance_id: bindingKey(panel.instance_id),
        display_name: panel.identity.display_name,
      })),
      scene.generated_at,
    );
    for (const panel of scene.panels) {
      const assigned = characters.get(bindingKey(panel.instance_id));
      if (assigned) {
        panel.character =
          panel.expression.value === "neutral" &&
          hasNeutralArt(assigned.pack_id, assigned.pack_version)
            ? { ...assigned, neutral_motion: true }
            : assigned;
      }
    }
  } catch {
    // fallback pack stands
  }
  // Relationship edges: event-backed parentage. Failure means no lines,
  // never a degraded scene.
  try {
    scene.relationships = deriveRelationships(scene.panels);
  } catch {
    scene.relationships = [];
  }
  try {
    applyWallCaptions(scene, snapshot, coordRoot());
  } catch {
    // Captions are optional presentation; the card keeps its task.
  }
  return scene;
}

/** Put each local agent's published line beside its private task, so the person
 * at the dashboard can compare them. Nothing is added when no wall is published. */
export function applyWallCaptions(
  scene: CodecScene,
  snapshot: Pick<AgentsSnapshot, "active" | "stale" | "terminal">,
  root: string,
): void {
  if (!broadcastConfigured(root)) return;
  const rows = new Map(
    [...snapshot.active, ...snapshot.stale, ...snapshot.terminal].map((row) => [
      row.instance_id,
      row,
    ]),
  );
  const local = new Map(
    scene.panels
      .filter((panel) => !panel.machine)
      .map((panel) => {
        const row = rows.get(panel.instance_id);
        const id = row?.v3_instance_id ?? panel.instance_id;
        const stored = readBroadcastTitle(root, id, row?.task ?? panel.identity.task?.value);
        return [
          panel.instance_id,
          {
            panel,
            stored,
            name: panel.identity.display_name,
            title: stored?.title,
            parent: panel.parent_instance_id?.value,
          },
        ];
      }),
  );
  for (const [id, { panel, stored }] of local) {
    const lead = stored ? undefined : leadCaption(id, (key) => local.get(key));
    panel.wall_caption = stored
      ? { text: stored.title, source: stored.earlier ? "earlier" : "own" }
      : lead
        ? { text: lead, source: "lead" }
        : { text: NO_WALL_CAPTION, source: "missing" };
  }
}

/** Merge sparse relay panels without letting remote or duplicate rows replace
 * a closer local observation. Team ambience remains local-only because remote
 * presence blobs do not carry the evidence needed for that inference. */
export function mergeRemotePanels(
  scene: CodecScene,
  remotePanels: ReadonlyArray<CodecScene["panels"][number]>,
): CodecScene {
  const localIds = new Set(scene.panels.map((panel) => liveInstanceIdV3(panel.instance_id)));
  const peers = new Map<string, CodecScene["panels"][number]>();
  for (const panel of remotePanels) {
    const id = liveInstanceIdV3(panel.instance_id);
    if (localIds.has(id)) continue;
    const previous = peers.get(id);
    // A session can still be cached on its previous machine. Prefer an
    // online observation, then the most recent publication, over file order.
    if (previous) {
      const online = panel.presence.value === "online";
      const wasOnline = previous.presence.value === "online";
      if (online !== wasOnline ? wasOnline : previous.updated_at >= panel.updated_at) continue;
    }
    peers.set(id, panel);
  }
  const panels = [...scene.panels, ...peers.values()];
  const counts = new Map<string, number>();
  for (const panel of panels) {
    if (panel.machine) counts.set(panel.machine, (counts.get(panel.machine) ?? 0) + 1);
  }
  return {
    ...scene,
    panels,
    remote_machines: scene.remote_machines.map((machine) => ({
      ...machine,
      visible_agent_count: counts.get(machine.machine) ?? 0,
    })),
  };
}

export function eventsFilePaths(): string[] {
  const root = coordRoot();
  const paths = eventV3Paths(root);
  const watched = [paths.active, paths.catalog];
  // Task, activity, and native identity can change in the disposable
  // generation-bound cache without appending a new ledger row.
  const heartbeatRoot = path.join(root, ".harnery", "active");
  if (fs.existsSync(heartbeatRoot)) watched.push(heartbeatRoot);
  // Relay updates arrive independently of the local ledger and heartbeats.
  const remoteRoot = path.join(root, ".harnery", "presence", "remote");
  if (fs.existsSync(remoteRoot)) watched.push(remoteRoot);
  const liveRoot = path.join(root, EVENT_V3_LIVE_RELATIVE_ROOT);
  if (fs.existsSync(liveRoot)) watched.push(liveRoot);
  const captionRoot = broadcastTitleDirectory(root);
  if (fs.existsSync(captionRoot)) watched.push(captionRoot);
  return watched;
}

// Match the V3 live-display contract so Codec does not pre-truncate valid
// intent text. The UI owns visual overflow with an edge fade.
const MAX_OVERLAY_CHARS = 240;

function clampOverlay(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_OVERLAY_CHARS ? trimmed.slice(0, MAX_OVERLAY_CHARS) : trimmed;
}

/** Attach unexpired live-display intent onto matching evidence event ids. */
export function applyLiveFeedOverlay(
  events: readonly CodecSourceEvidence[],
  overlays: readonly LiveDisplayRowV3[],
): CodecSourceEvidence[] {
  const byEvent = new Map<string, LiveDisplayRowV3>();
  for (const row of overlays) {
    if (!row.intent_display) continue;
    byEvent.set(row.event_id, row);
  }
  if (byEvent.size === 0) return [...events];
  return events.map((event) => {
    const row = byEvent.get(event.event_id);
    if (!row?.intent_display) return event;
    const intent = clampOverlay(row.intent_display);
    if (!intent) return event;
    return { ...event, intent, live_overlay: true };
  });
}

/** Drop local #intent history, the local machine label, artifact ownership,
 * exact context counts, image blob references, and every feed-derived focus
 * value before relay publication. */
export function stripLiveFeedOverlay(scene: CodecScene): CodecScene {
  const {
    semantic_service: _semanticService,
    departures: _localExits,
    local_machine: _localMachine,
    ...relaySafeScene
  } = scene;
  return {
    ...relaySafeScene,
    panels: scene.panels.map((panel) => {
      const {
        intent_history: _localIntents,
        last_failure: _localFailure,
        last_recovery: _localRecovery,
        has_artifact_workspace: _localArtifactOwnership,
        ...withoutLocalPresentation
      } = panel;
      let sanitized: CodecScene["panels"][number] = stripCodecSemantic(withoutLocalPresentation);
      if (sanitized.context_usage) {
        const {
          used_tokens: _usedTokens,
          limit_tokens: _limitTokens,
          remaining_tokens: _remainingTokens,
          ...percentages
        } = sanitized.context_usage.value;
        sanitized = {
          ...sanitized,
          context_usage: { ...sanitized.context_usage, value: percentages },
        };
      }
      if (sanitized.artifact_cue?.value.image_hash) {
        const {
          image_hash: _imageHash,
          image_media_type: _imageMediaType,
          image_bytes: _imageBytes,
          ...artifactLabel
        } = sanitized.artifact_cue.value;
        sanitized = {
          ...sanitized,
          artifact_cue: { ...sanitized.artifact_cue, value: artifactLabel },
        };
      }
      if (!sanitized.focus_bubble?.value.live_overlay) return sanitized;
      const { focus_bubble: _overlay, ...withoutOverlay } = sanitized;
      return withoutOverlay;
    }),
  };
}
