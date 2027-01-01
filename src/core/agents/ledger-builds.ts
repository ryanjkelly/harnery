/**
 * Which Harnery builds are writing to this project at the same time.
 *
 * A ledger row cannot answer that: its `producer.build_id` is the build that
 * started the epoch, whichever build wrote the row, and a session refuses to
 * continue under another one. So every hook and coordination command leaves a
 * small note naming the code that ran it. Releases without this note are
 * recognized only when their rows differ, by schema digest or by the
 * capability profile a session starts with.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentCodeIdentity } from "../code-identity.ts";
import { readEventV3ActiveTailV3 } from "../events/v3/reader.ts";
import { writePrivateJsonAtomic } from "../storage/atomic-json.ts";

export const LEDGER_BUILD_WINDOW_MS = 24 * 60 * 60_000;
/** An upgrade is one build after another. Hooks already running then may finish late. */
const HANDOVER_MS = 60_000;
const NOTE_INTERVAL_MS = 60_000;
const MAX_TAIL_BYTES = 64 * 1024 * 1024;

interface BuildNote {
  build: string;
  first_at: string;
  last_at: string;
}

interface Span {
  first: number;
  last: number;
}

export interface LedgerBuildOverlap {
  /** `build` names exact builds. The other two only prove that there are two. */
  evidence: "build" | "schema" | "capability_profile";
  values: string[];
  /** When the earlier build was last seen writing. */
  latest: string;
}

export function ledgerBuildNotesDir(coordRoot: string): string {
  return join(resolve(coordRoot), ".harnery", "private", "ledger-builds");
}

/** Note that this process's build writes to the project. Never throws. */
export function noteLedgerBuild(
  coordRoot: string,
  build: string | null = currentCodeIdentity().id,
  nowMs = Date.now(),
): void {
  if (!build) return;
  try {
    const directory = ledgerBuildNotesDir(coordRoot);
    const path = join(directory, `${build.replace(/[^0-9A-Za-z._-]/g, "_")}.json`);
    const prior = readNote(path);
    const priorLast = prior ? Date.parse(prior.last_at) : Number.NaN;
    if (nowMs - priorLast < NOTE_INTERVAL_MS) return;
    if (!prior) pruneNotes(directory, nowMs);
    const continues = nowMs - priorLast <= LEDGER_BUILD_WINDOW_MS;
    const at = new Date(nowMs).toISOString();
    writePrivateJsonAtomic(path, {
      build,
      first_at: continues && prior ? prior.first_at : at,
      last_at: at,
    } satisfies BuildNote);
  } catch {
    // An observation only; it must never change a hook or a command.
  }
}

/** Builds that wrote in turn within the window, or null when one replaced the other for good. */
export function findLedgerBuildOverlap(
  coordRoot: string,
  nowMs = Date.now(),
): LedgerBuildOverlap | null {
  const since = nowMs - LEDGER_BUILD_WINDOW_MS;
  const builds = new Map<string, Span>();
  for (const note of readNotes(ledgerBuildNotesDir(coordRoot))) {
    const last = Date.parse(note.last_at);
    if (last >= since && last <= nowMs) {
      builds.set(note.build, { first: Date.parse(note.first_at), last });
    }
  }
  const named = overlap("build", builds);
  if (named) return named;

  const schemas = new Map<string, Span>();
  const profiles = new Map<string, Map<string, Span>>();
  for (const row of recentRows(coordRoot, since, nowMs)) {
    extend(schemas, row.schema, row.at);
    if (!row.adapter || !row.profile) continue;
    const spans = profiles.get(row.adapter) ?? new Map<string, Span>();
    extend(spans, row.profile, row.at);
    profiles.set(row.adapter, spans);
  }
  const schema = overlap("schema", schemas);
  if (schema) return schema;
  for (const spans of profiles.values()) {
    const profile = overlap("capability_profile", spans);
    if (profile) return profile;
  }
  return null;
}

/** An earlier value still seen after a later one had taken over. */
function overlap(
  evidence: LedgerBuildOverlap["evidence"],
  spans: ReadonlyMap<string, Span>,
): LedgerBuildOverlap | null {
  const ordered = [...spans].sort(([, a], [, b]) => a.first - b.first);
  const values = new Set<string>();
  let latest = 0;
  ordered.forEach(([value, span], index) => {
    for (const [other, later] of ordered.slice(index + 1)) {
      if (span.last <= later.first + HANDOVER_MS) continue;
      values.add(value).add(other);
      latest = Math.max(latest, span.last);
    }
  });
  return values.size > 0
    ? { evidence, values: [...values], latest: new Date(latest).toISOString() }
    : null;
}

function extend(spans: Map<string, Span>, value: string, at: number): void {
  const span = spans.get(value);
  if (!span) spans.set(value, { first: at, last: at });
  else {
    span.first = Math.min(span.first, at);
    span.last = Math.max(span.last, at);
  }
}

interface LedgerRowFacts {
  at: number;
  schema: string;
  adapter?: string;
  profile?: string;
}

function* recentRows(coordRoot: string, since: number, nowMs: number): Generator<LedgerRowFacts> {
  let text: string;
  try {
    const tail = readEventV3ActiveTailV3(coordRoot, MAX_TAIL_BYTES);
    if (tail.status !== "read") return;
    text = tail.bytes.toString("utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    if (!line) continue;
    let event: {
      event_type?: string;
      contract?: { schema_digest?: string };
      time?: { recorded_at?: string };
      provenance?: { source_event?: string };
      payload?: {
        runtime_attestation?: {
          capability_profile?: string;
          adapter?: { value?: { id?: string } };
        };
      };
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue; // The first line of a bounded tail may be partial.
    }
    const at = Date.parse(event.time?.recorded_at ?? "");
    const schema = event.contract?.schema_digest;
    if (!schema || !(at >= since && at <= nowMs)) continue;
    // Later rows of a session keep the profile it started with, so only the
    // start says which build was running. One carried into a new epoch keeps it too.
    const started =
      event.event_type === "session.started" &&
      !event.provenance?.source_event?.endsWith(".epoch-rotation-reanchor");
    const attestation = started ? event.payload?.runtime_attestation : undefined;
    yield {
      at,
      schema,
      adapter: attestation?.adapter?.value?.id,
      profile: attestation?.capability_profile,
    };
  }
}

function readNote(path: string): BuildNote | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<BuildNote>;
    return typeof value.build === "string" &&
      Number.isFinite(Date.parse(value.first_at ?? "")) &&
      Number.isFinite(Date.parse(value.last_at ?? ""))
      ? (value as BuildNote)
      : null;
  } catch {
    return null;
  }
}

function readNotes(directory: string): BuildNote[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => readNote(join(directory, name)) ?? []);
  } catch {
    return [];
  }
}

/** A source checkout has a new build for every commit, so old notes are removed. */
function pruneNotes(directory: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of names) {
    const note = readNote(join(directory, name));
    if (note && nowMs - Date.parse(note.last_at) <= 2 * LEDGER_BUILD_WINDOW_MS) continue;
    try {
      rmSync(join(directory, name), { force: true });
    } catch {
      // Another process removed it first.
    }
  }
}
