/**
 * Active-agent attribution for the dashboard Usage page.
 *
 * Maps live coordination heartbeats onto the specific tool account each session
 * is running against, using local store/transcript/brain evidence where
 * available and falling back to single-account inference only when unambiguous.
 * Multi-account sessions that cannot be pinned to a store are surfaced in
 * `unattributedByTool` rather than guessed.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type AgentsSnapshot, coordRoot, type Heartbeat, readAgents } from "./coord-reader";
import type { AccountUsage, ToolStatus } from "./devtools-reader";

export interface ActiveAccountAgent {
  name: string;
  instance_id: string;
  activity: Heartbeat["activity"];
  task: string | null;
  model: string | null;
  last_heartbeat: string;
  kind: string | null;
  /** "store" = matched via local store/transcript/brain path; "single-account" = tool has one account. */
  matchKind: "store" | "single-account";
}

export interface UsageActiveAgents {
  /** Keyed by `${tool}:${account.id}` — matches UsageBoard row keys. */
  byAccount: Record<string, ActiveAccountAgent[]>;
  /** Active agents on a multi-account tool whose session could not be pinned to a specific store. */
  unattributedByTool: Partial<Record<ToolStatus["tool"], ActiveAccountAgent[]>>;
  /** Deduplicated names of all referenced active agents, for feeding buildAgentSummaryMap(). */
  agentNames: string[];
}

export type SessionStoreMatcher = (
  tool: ToolStatus["tool"],
  nativeSessionId: string,
  account: AccountUsage,
  /** When true, only run O(1) direct path/index checks (no directory scans). */
  fastOnly?: boolean,
) => boolean;

const SUPPORTED_TOOLS: ReadonlySet<ToolStatus["tool"]> = new Set([
  "claude-code",
  "codex",
  "cursor",
  "antigravity",
]);

const DAY_MS = 24 * 60 * 60 * 1000;

function toSupportedTool(platform: string | null | undefined): ToolStatus["tool"] | null {
  if (!platform) return null;
  return SUPPORTED_TOOLS.has(platform as ToolStatus["tool"])
    ? (platform as ToolStatus["tool"])
    : null;
}

/** Return the native session ID for a heartbeat, stripping a leading `inst_` when falling back to `instance_id`. */
export function normalizeNativeSessionId(
  hb: Pick<Heartbeat, "instance_id" | "native_session_id">,
): string {
  const native = hb.native_session_id?.trim();
  if (native) return native;
  const id = hb.instance_id.trim();
  return id.startsWith("inst_") ? id.slice("inst_".length) : id;
}

/** Encode a project root the way Claude Code names `<configDir>/projects/<encoded-cwd>/`. */
export function encodeClaudeProjectDir(projectRoot: string): string {
  return projectRoot.replace(/[^A-Za-z0-9-]/g, "-");
}

function compareAgents(a: ActiveAccountAgent, b: ActiveAccountAgent): number {
  const aWorking = a.activity === "working" ? 0 : 1;
  const bWorking = b.activity === "working" ? 0 : 1;
  if (aWorking !== bWorking) return aWorking - bWorking;
  const tsDiff = b.last_heartbeat.localeCompare(a.last_heartbeat);
  if (tsDiff !== 0) return tsDiff;
  return a.name.localeCompare(b.name);
}

function preferHeartbeat(candidate: Heartbeat, existing: Heartbeat): Heartbeat {
  const candidateWorking = candidate.activity === "working" ? 1 : 0;
  const existingWorking = existing.activity === "working" ? 1 : 0;
  if (candidateWorking !== existingWorking) {
    return candidateWorking > existingWorking ? candidate : existing;
  }
  return candidate.last_heartbeat.localeCompare(existing.last_heartbeat) > 0 ? candidate : existing;
}

function toAccountAgent(
  hb: Heartbeat,
  matchKind: ActiveAccountAgent["matchKind"],
): ActiveAccountAgent {
  return {
    name: hb.name.trim(),
    instance_id: hb.instance_id,
    activity: hb.activity,
    task: hb.task ?? null,
    model: hb.model ?? null,
    last_heartbeat: hb.last_heartbeat,
    kind: hb.kind ?? null,
    matchKind,
  };
}

/**
 * Pure attribution logic mapping active heartbeats onto `ToolStatus` accounts.
 * Never touches the filesystem; callers inject a `SessionStoreMatcher`.
 */
export function attributeActiveAgents(
  tools: readonly ToolStatus[],
  activeHeartbeats: readonly Heartbeat[],
  matchSessionStore: SessionStoreMatcher,
): UsageActiveAgents {
  const toolMap = new Map<ToolStatus["tool"], ToolStatus>();
  for (const t of tools) {
    toolMap.set(t.tool, t);
  }

  // Dedupe by instance_id and drop nameless or unsupported-platform rows.
  const deduped = new Map<string, Heartbeat>();
  for (const hb of activeHeartbeats) {
    const name = hb.name?.trim();
    if (!name) continue;
    const tool = toSupportedTool(hb.platform);
    if (!tool || !toolMap.has(tool)) continue;
    const prev = deduped.get(hb.instance_id);
    deduped.set(hb.instance_id, prev ? preferHeartbeat(hb, prev) : hb);
  }

  const byAccount: Record<string, ActiveAccountAgent[]> = {};
  const unattributedByTool: Partial<Record<ToolStatus["tool"], ActiveAccountAgent[]>> = {};
  const nameSet = new Set<string>();

  for (const hb of deduped.values()) {
    const tool = toSupportedTool(hb.platform);
    if (!tool) continue;
    const toolStatus = toolMap.get(tool);
    if (!toolStatus) continue;

    const nativeId = normalizeNativeSessionId(hb);
    let matchedAccount: AccountUsage | null = null;
    let matchKind: ActiveAccountAgent["matchKind"] = "single-account";

    if (nativeId) {
      // Pass 1: fast O(1) direct checks across every account so an exact match on
      // a later account never pays for slow fallback directory scans on an earlier one.
      for (const account of toolStatus.accounts) {
        if (matchSessionStore(tool, nativeId, account, true)) {
          matchedAccount = account;
          matchKind = "store";
          break;
        }
      }
      // Pass 2: fallback directory scans only when Pass 1 missed every account.
      if (!matchedAccount) {
        for (const account of toolStatus.accounts) {
          if (matchSessionStore(tool, nativeId, account, false)) {
            matchedAccount = account;
            matchKind = "store";
            break;
          }
        }
      }
    }

    if (!matchedAccount) {
      if (toolStatus.accounts.length === 1) {
        matchedAccount = toolStatus.accounts[0] ?? null;
        matchKind = "single-account";
      } else {
        const loggedInAccounts = toolStatus.accounts.filter((a) => a.loggedIn);
        if (loggedInAccounts.length === 1) {
          matchedAccount = loggedInAccounts[0] ?? null;
          matchKind = "single-account";
        }
      }
    }

    const entry = toAccountAgent(hb, matchKind);
    nameSet.add(entry.name);

    if (matchedAccount) {
      const key = `${tool}:${matchedAccount.id}`;
      const list = byAccount[key];
      if (list) list.push(entry);
      else byAccount[key] = [entry];
    } else {
      const list = unattributedByTool[tool];
      if (list) list.push(entry);
      else unattributedByTool[tool] = [entry];
    }
  }

  for (const list of Object.values(byAccount)) {
    list.sort(compareAgents);
  }
  for (const list of Object.values(unattributedByTool)) {
    if (list) list.sort(compareAgents);
  }

  return {
    byAccount,
    unattributedByTool,
    agentNames: [...nameSet],
  };
}

function isSafeSessionSegment(id: string): boolean {
  return (
    id.length > 0 &&
    !id.includes("/") &&
    !id.includes("\\") &&
    !id.includes("..") &&
    !id.includes("\0")
  );
}

function pathWithinStore(filePath: string, storePath: string): boolean {
  const base = storePath.replace(/[\\/]+$/, "");
  if (!base) return false;
  return filePath.startsWith(`${base}/`) || filePath.startsWith(`${base}\\`);
}

function recentSessionDaySegments(nowMs: number): string[] {
  const days = new Set<string>();
  const pad = (n: number) => String(n).padStart(2, "0");
  for (const ts of [nowMs, nowMs - DAY_MS]) {
    const d = new Date(ts);
    days.add(`${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`);
    days.add(`${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`);
  }
  return [...days];
}

function readCodexProducerTranscripts(root: string): Map<string, string> {
  const map = new Map<string, string>();
  const dir = path.join(root, ".harnery", "ledgers", "v3", "private-producers", "codex");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return map;
  }
  for (const file of entries) {
    if (!file.startsWith("hid_") || !file.endsWith(".json")) continue;
    try {
      const raw = readFileSync(path.join(dir, file), "utf8");
      const parsed = JSON.parse(raw) as {
        instance_id?: unknown;
        runtime_transcript_path?: unknown;
      };
      const transcript =
        typeof parsed.runtime_transcript_path === "string"
          ? parsed.runtime_transcript_path.trim()
          : "";
      const instanceId = typeof parsed.instance_id === "string" ? parsed.instance_id.trim() : "";
      if (!transcript || !instanceId) continue;
      const key = instanceId.startsWith("inst_") ? instanceId.slice("inst_".length) : instanceId;
      if (key) map.set(key, transcript);
    } catch {
      // Ignore unreadable or malformed producer state files.
    }
  }
  return map;
}

/**
 * Create a per-render memoized filesystem matcher that checks whether a native
 * session ID belongs to one of an account's local stores.
 */
export function createLocalSessionStoreMatcher(rootDir?: string): SessionStoreMatcher {
  const root = rootDir ?? coordRoot();
  const encodedRoot = encodeClaudeProjectDir(root);
  const claudeProjectSubdirs = new Map<string, string[]>();
  const codexDayFiles = new Map<string, string[]>();
  let codexTranscripts: Map<string, string> | null = null;
  const nowMs = Date.now();
  const daySegments = recentSessionDaySegments(nowMs);

  const listDirCached = (cache: Map<string, string[]>, dir: string): string[] => {
    const cached = cache.get(dir);
    if (cached) return cached;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      names = [];
    }
    cache.set(dir, names);
    return names;
  };

  const getCodexTranscripts = (): Map<string, string> => {
    if (!codexTranscripts) {
      codexTranscripts = readCodexProducerTranscripts(root);
    }
    return codexTranscripts;
  };

  return (tool, nativeSessionId, account, fastOnly = false) => {
    if (!isSafeSessionSegment(nativeSessionId)) return false;

    if (tool === "claude-code") {
      const filename = `${nativeSessionId}.jsonl`;
      for (const store of account.stores) {
        if (store.kind !== "claude-dir" || !store.path) continue;
        const projectsDir = path.join(store.path, "projects");
        try {
          if (existsSync(path.join(projectsDir, encodedRoot, filename))) {
            return true;
          }
        } catch {
          // Continue to next store or fallback scan.
        }
      }
      if (fastOnly) return false;
      for (const store of account.stores) {
        if (store.kind !== "claude-dir" || !store.path) continue;
        const projectsDir = path.join(store.path, "projects");
        for (const subdir of listDirCached(claudeProjectSubdirs, projectsDir)) {
          if (subdir === encodedRoot) continue;
          try {
            if (existsSync(path.join(projectsDir, subdir, filename))) {
              return true;
            }
          } catch {
            // Ignore unreadable project subdirectories.
          }
        }
      }
      return false;
    }

    if (tool === "antigravity") {
      for (const store of account.stores) {
        const kind = store.kind as string;
        if ((kind !== "antigravity-acp" && kind !== "antigravity-cli") || !store.path) continue;
        try {
          if (existsSync(path.join(store.path, "brain", nativeSessionId))) {
            return true;
          }
        } catch {
          // Ignore unreadable store paths.
        }
      }
      return false;
    }

    if (tool === "codex") {
      const transcript = getCodexTranscripts().get(nativeSessionId);
      if (transcript) {
        for (const store of account.stores) {
          if (!store.path) continue;
          if (pathWithinStore(transcript, store.path)) {
            return true;
          }
        }
      }
      if (fastOnly) return false;

      for (const store of account.stores) {
        if (store.kind !== "codex-home" || !store.path) continue;
        for (const daySeg of daySegments) {
          const dayDir = path.join(store.path, "sessions", ...daySeg.split("/"));
          const files = listDirCached(codexDayFiles, dayDir);
          if (files.some((file) => file.includes(nativeSessionId))) {
            return true;
          }
        }
      }
      return false;
    }

    return false;
  };
}

/** Read current active agents (or use an injected snapshot) and attribute them across tool accounts. */
export function readUsageActiveAgents(
  tools: readonly ToolStatus[],
  opts?: { agents?: AgentsSnapshot; rootDir?: string },
): UsageActiveAgents {
  const snap = opts?.agents ?? readAgents();
  return attributeActiveAgents(tools, snap.active, createLocalSessionStoreMatcher(opts?.rootDir));
}
