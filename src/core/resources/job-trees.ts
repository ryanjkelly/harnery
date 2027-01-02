/**
 * Which jobs each agent session has running, as process trees.
 *
 * A job is one command an agent started, with everything under it. A build
 * with sixteen compilers is one job, and so is a shell loop that starts one
 * encoder after another. Two sources name a job's owner:
 *
 * - A held admission slot records the session that queued. That is exact on
 *   every platform.
 * - A process tree outside the queue belongs to a session when the session's
 *   own process started it, or when its environment carries that session's id.
 *   Adapters that run every session in one server process cannot be told apart
 *   by parentage, so there only the environment counts.
 *
 * A tree with no proven owner is left out. Nothing here samples the machine:
 * the caller passes the process table it already read.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { holderPidReused } from "../../lib/admission.ts";
import { processMayBeAlive } from "../../lib/process-alive.ts";
import { processDefunct, processRun } from "../../lib/process-identity.ts";
import type { ResourceProcessSample } from "./contract.ts";

/** One slot held in a machine-wide admission queue. Waiting tickets are not jobs. */
export interface HeldSlot {
  resource: string;
  /** The process that holds the slot, or the job's command when only that is left. */
  pid: number;
  instance_id: string | null;
  acquired_at_ms: number;
  /** `pid` is the command, proven by its start. It may be far younger than the slot. */
  command?: true;
}

export interface JobTree {
  /** Stable for the life of the job: the root process generation, or the slot. */
  id: string;
  source: "admission" | "process";
  /** Top-level session that runs the job; a subagent's job counts for its lead. */
  owner_id: string;
  /** The executable using the most processor time, as the agent would know it. */
  name: string;
  resource?: string;
  /** Processor use of the whole tree, 100 per processor. Null when unreadable. */
  cpu_percent: number | null;
  started_at_ms: number;
  /** The tree no longer hangs off an agent process, so it may be a service. */
  detached: boolean;
}

/** A live session, as far as job ownership needs it. */
export interface JobSession {
  instance_id: string;
  native_session_id?: string;
  /** The session whose load this one counts toward; itself when top level. Null if unclear. */
  lead_id: string | null;
  platform: string;
}

export interface CollectJobTreesInput {
  /** Every process on the machine, or null where the platform has no attribution. */
  processes: readonly ResourceProcessSample[] | null;
  slots: readonly HeldSlot[];
  sessions: readonly JobSession[];
  /** Session ids found in one process's environment. */
  sessionIdsOf: (pid: number) => readonly string[];
  now_ms: number;
}

/**
 * Only this adapter runs one process per session. The others serve several
 * sessions from one process, so parentage alone does not name the session.
 */
const DEDICATED_PROCESS_PLATFORMS: ReadonlySet<string> = new Set(["claude-code"]);

/** A tree below this is not worth an environment read, and never a heavy job. */
const ENVIRONMENT_READ_FLOOR_PERCENT = 50;
const MAX_ENVIRONMENT_READS = 24;
const MAX_ANCESTRY_HOPS = 64;
const MAX_SLOT_FILES = 256;

/** What each adapter puts in the environment of the shells it starts. */
const SESSION_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  "HARNERY_AGENT_COORD_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CURSOR_SESSION_ID",
  "CURSOR_CONVERSATION_ID",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
]);

interface TreeDraft {
  id: string;
  source: JobTree["source"];
  owner: string | null;
  resource?: string;
  cpu: number | null;
  started_at_ms: number;
  detached: boolean;
  members: ResourceProcessSample[];
}

export function collectJobTrees(input: CollectJobTreesInput): JobTree[] {
  const sessions = sessionIndex(input.sessions);
  const rows = input.processes;
  if (!rows) {
    return input.slots.flatMap((slot) => slotOnlyTree(slot, sessions));
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const slotByPid = new Map<number, HeldSlot>();
  const trees: JobTree[] = [];
  for (const slot of input.slots) {
    const holder = byPid.get(slot.pid);
    // A process younger than the slot took over a dead holder's pid.
    if (
      holder &&
      !slot.command &&
      input.now_ms - holder.age_seconds * 1_000 > slot.acquired_at_ms + 5_000
    )
      continue;
    if (holder) slotByPid.set(slot.pid, slot);
    else trees.push(...slotOnlyTree(slot, sessions));
  }

  const drafts = new Map<string, TreeDraft>();
  const loose: ResourceProcessSample[] = [];
  for (const row of rows) {
    if (row.owner_kind === "service") continue;
    const place = placeProcess(row, byPid, slotByPid);
    if (place.kind === "agent") continue;
    if (place.kind === "loose") {
      if ((row.cpu_percent ?? 0) >= ENVIRONMENT_READ_FLOOR_PERCENT) loose.push(row);
      continue;
    }
    const root = place.root;
    const id = place.slot ? `slot:${place.slot.resource}:${root.start_id}` : root.start_id;
    const draft = drafts.get(id) ?? {
      id,
      source: place.slot ? "admission" : "process",
      owner: place.slot
        ? sessions.lead(place.slot.instance_id)
        : sessions.dedicatedLead(row.owner_id),
      ...(place.slot ? { resource: place.slot.resource } : {}),
      cpu: null,
      started_at_ms: place.slot?.acquired_at_ms ?? input.now_ms - root.age_seconds * 1_000,
      detached: false,
      members: [],
    };
    draft.members.push(row);
    if (row.cpu_percent !== null) draft.cpu = (draft.cpu ?? 0) + row.cpu_percent;
    drafts.set(id, draft);
  }

  let reads = MAX_ENVIRONMENT_READS;
  const proven = new Map<number, string | null>();
  const provenLead = (pid: number): string | null => {
    const known = proven.get(pid);
    if (known !== undefined) return known;
    if (reads <= 0) return null;
    reads -= 1;
    // Two sessions in one environment means one of them was inherited, and an
    // id that two sessions share names neither.
    const ids = input.sessionIdsOf(pid).filter((id) => sessions.known(id));
    const leads = new Set(ids.map((id) => sessions.lead(id)));
    const lead = leads.size === 1 ? [...leads][0]! : null;
    proven.set(pid, lead);
    return lead;
  };

  for (const draft of drafts.values()) {
    if (!draft.owner && draft.source === "process") {
      if ((draft.cpu ?? 0) < ENVIRONMENT_READ_FLOOR_PERCENT) continue;
      draft.owner = provenLead(hottest(draft.members).pid);
    }
    if (draft.owner) trees.push(finishTree(draft, draft.owner));
  }

  // Processes no agent process is an ancestor of, such as a job left running
  // with nohup. Their environment is the only evidence of an owner.
  const detached = new Map<string, TreeDraft>();
  for (const row of loose.sort((a, b) => (b.cpu_percent ?? 0) - (a.cpu_percent ?? 0))) {
    const owner = provenLead(row.pid);
    if (!owner) continue;
    let root = row;
    for (let hops = 0; hops < MAX_ANCESTRY_HOPS; hops++) {
      const parent = byPid.get(root.ppid);
      if (!parent || parent.pid === root.pid || provenLead(parent.pid) !== owner) break;
      root = parent;
    }
    const draft = detached.get(root.start_id) ?? {
      id: root.start_id,
      source: "process" as const,
      owner,
      cpu: 0,
      started_at_ms: input.now_ms - root.age_seconds * 1_000,
      detached: true,
      members: [],
    };
    draft.members.push(row);
    draft.cpu = (draft.cpu ?? 0) + (row.cpu_percent ?? 0);
    detached.set(root.start_id, draft);
  }
  for (const draft of detached.values()) trees.push(finishTree(draft, draft.owner!));
  return trees.sort((a, b) => a.started_at_ms - b.started_at_ms || a.id.localeCompare(b.id));
}

/**
 * Read the slots held now. A job whose holder died still counts while its
 * command runs. Read-only: a dead entry is skipped, never pruned.
 */
export function readHeldSlots(baseDir: string): HeldSlot[] {
  const slots: HeldSlot[] = [];
  let files = 0;
  for (const resource of listDirectory(baseDir)) {
    const held = join(baseDir, resource, "held");
    for (const name of listDirectory(held)) {
      if (!name.endsWith(".json") || name.startsWith(".") || ++files > MAX_SLOT_FILES) continue;
      try {
        const row = JSON.parse(readFileSync(join(held, name), "utf8")) as Record<string, unknown>;
        const acquired = Date.parse(String(row.acquired_at ?? row.created_at ?? ""));
        if (typeof row.pid !== "number" || !Number.isFinite(acquired)) continue;
        const running = runningProcess(row);
        if (!running) continue;
        slots.push({
          resource,
          ...running,
          instance_id: typeof row.instance_id === "string" ? row.instance_id : null,
          acquired_at_ms: acquired,
        });
      } catch {
        // A slot released or written during the read is picked up next time.
      }
    }
  }
  return slots;
}

/** The live holder of an entry, else its command when that is provably the same process. */
function runningProcess(row: Record<string, unknown>): Pick<HeldSlot, "pid" | "command"> | null {
  const pid = row.pid as number;
  const start = typeof row.start === "string" ? row.start : undefined;
  if (processMayBeAlive(pid) && !processDefunct(pid) && !holderPidReused({ pid, start }))
    return { pid };
  const child = (row.child ?? {}) as Record<string, unknown>;
  return typeof child.pid === "number" &&
    typeof child.start === "string" &&
    processMayBeAlive(child.pid) &&
    !processDefunct(child.pid) &&
    processRun(child.pid, child.start) === "same"
    ? { pid: child.pid, command: true }
    : null;
}

/** Session ids in a Linux process's environment. Empty where it cannot be read. */
export function readProcessSessionIds(pid: number, procRoot = "/proc"): string[] {
  try {
    return readFileSync(join(procRoot, String(pid), "environ"), "utf8")
      .split("\0")
      .flatMap((entry) => {
        const equals = entry.indexOf("=");
        return equals > 0 && SESSION_ENVIRONMENT_KEYS.has(entry.slice(0, equals))
          ? [entry.slice(equals + 1).trim()].filter(Boolean)
          : [];
      });
  } catch {
    return [];
  }
}

type Placement =
  | { kind: "agent" }
  | { kind: "loose" }
  | { kind: "job"; root: ResourceProcessSample; slot?: HeldSlot };

/** Walk up to the nearest slot holder, or to the command an agent process started. */
function placeProcess(
  row: ResourceProcessSample,
  byPid: ReadonlyMap<number, ResourceProcessSample>,
  slotByPid: ReadonlyMap<number, HeldSlot>,
): Placement {
  let cursor: ResourceProcessSample | undefined = row;
  let below: ResourceProcessSample | undefined;
  const seen = new Set<number>();
  while (cursor && !seen.has(cursor.pid) && seen.size < MAX_ANCESTRY_HOPS) {
    seen.add(cursor.pid);
    const slot = slotByPid.get(cursor.pid);
    if (slot) return { kind: "job", root: cursor, slot };
    if (row.owner_kind === "agent" && cursor.pid === row.owner_root_pid) {
      // A session whose own shell command is the anchor has no child above it.
      return below ? { kind: "job", root: below } : { kind: "agent" };
    }
    below = cursor;
    cursor = byPid.get(cursor.ppid);
  }
  return { kind: "loose" };
}

function slotOnlyTree(slot: HeldSlot, sessions: SessionIndex): JobTree[] {
  const owner = sessions.lead(slot.instance_id);
  if (!owner) return [];
  return [
    {
      id: `slot:${slot.resource}:${slot.pid}:${slot.acquired_at_ms}`,
      source: "admission",
      owner_id: owner,
      name: `${slot.resource} job`,
      resource: slot.resource,
      cpu_percent: null,
      started_at_ms: slot.acquired_at_ms,
      detached: false,
    },
  ];
}

function finishTree(draft: TreeDraft, owner: string): JobTree {
  return {
    id: draft.id,
    source: draft.source,
    owner_id: owner,
    name: jobName(draft.members),
    ...(draft.resource ? { resource: draft.resource } : {}),
    cpu_percent: draft.cpu === null ? null : Math.round(draft.cpu * 10) / 10,
    started_at_ms: Math.round(draft.started_at_ms),
    detached: draft.detached,
  };
}

const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|ruby|perl)$/i;
const SCRIPT = /^[\w.-]+\.(?:py|[cm]?[jt]sx?|rb|pl)$/i;

/** The executable with the most processor time; an interpreter also names its script. */
function jobName(members: readonly ResourceProcessSample[]): string {
  const byName = new Map<string, { cpu: number; row: ResourceProcessSample }>();
  for (const row of members) {
    const name = executableName(row.name);
    const entry = byName.get(name);
    const cpu = row.cpu_percent ?? 0;
    if (!entry) byName.set(name, { cpu, row });
    else {
      if (cpu > (entry.row.cpu_percent ?? 0)) entry.row = row;
      entry.cpu += cpu;
    }
  }
  const [name, top] = [...byName.entries()].sort((a, b) => b[1].cpu - a[1].cpu)[0]!;
  if (!INTERPRETER.test(name)) return name;
  const script = top.row.command
    .split(" ")
    .slice(1)
    .map((word) => word.split(/[\\/]/).pop() ?? "")
    .find((word) => SCRIPT.test(word));
  return script ? `${name} ${script}` : name;
}

function executableName(raw: string): string {
  const name = raw
    .replace(/ \(deleted\)$/, "")
    .replace(/\.exe$/i, "")
    .replace(/[^\w.+-]/g, "")
    .slice(0, 40);
  return name || "a process";
}

function hottest(members: readonly ResourceProcessSample[]): ResourceProcessSample {
  return members.reduce((top, row) =>
    (row.cpu_percent ?? 0) > (top.cpu_percent ?? 0) ? row : top,
  );
}

interface SessionIndex {
  known: (id: string) => boolean;
  /** The one session an id leads to. Null when it is unknown or could be several. */
  lead: (id: string | null) => string | null;
  dedicatedLead: (id: string | null) => string | null;
}

function sessionIndex(sessions: readonly JobSession[]): SessionIndex {
  const byId = new Map<string, JobSession[]>();
  for (const session of sessions) {
    for (const id of new Set([session.instance_id, session.native_session_id])) {
      if (id) byId.set(id, [...(byId.get(id) ?? []), session]);
    }
  }
  const lead = (id: string | null): string | null => {
    const leads = new Set((id ? byId.get(id) : undefined)?.map((session) => session.lead_id));
    return leads.size === 1 ? [...leads][0]! : null;
  };
  return {
    known: (id) => byId.has(id),
    lead,
    dedicatedLead: (id) =>
      id && byId.get(id)?.every((session) => DEDICATED_PROCESS_PLATFORMS.has(session.platform))
        ? lead(id)
        : null,
  };
}

function listDirectory(path: string): string[] {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}
