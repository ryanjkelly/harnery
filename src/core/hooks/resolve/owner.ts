import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coordEnv } from "../../../lib/env.ts";
import { windowsParentPid } from "../../../lib/windows-process.ts";
import { resolveOwnerBySessionEnvDetailed } from "../../agents/coord-client.ts";
import { readLiveCoordinationRow } from "../../agents/state/live-coordination-view.ts";
import { verifyProcessGeneration } from "../../agents/state/proc-start.ts";

/**
 * Resolve the canonical `instance_id` for the current hook invocation.
 *
 * Precedence:
 *
 *   1. Hook payload fields. Current live V3 authority breaks ties: a live
 *      child wins when it belongs to the payload session, otherwise the live
 *      session/conversation wins over a stale adapter `agent_id`. With no live
 *      evidence, the legacy `agent_id` → `subagent_id` → `session_id` →
 *      `conversation_id` order remains the startup fallback. A subagent's own
 *      start and stop belong to the session that delegated it.
 *   2. `HARNERY_AGENT_COORD_OWNER` outside bridge mode. Bridge-marked children
 *      ignore this unvalidated override.
 *   3. Adapter-exported session identity matched to one live V3 generation.
 *      This is the only payload-free identity accepted in bridge mode.
 *   4. PID-map lookup at `.harnery/pid-map/<pid>` for our own pid, then ppid
 *      chain (up to 20 hops).
 *
 * Bridge-marked children fail closed after tier 3. A connector crosses a
 * process-tree boundary, so pid ancestry and singleton state are not evidence
 * of its logical session.
 *
 * Returns null when nothing resolves. Callers must treat null as "no owner"
 * and skip the event (Phase 2 fail-safe; Phase 3 will mint a temporary owner
 * for orphan events).
 */
export function resolveOwner(opts: {
  payload: Record<string, unknown> | null;
  coordRoot: string;
  /**
   * The signal reports a child's start or stop, which is its parent session's
   * observation. The payload session then owns it, whichever of the two is live.
   */
  delegatorOwns?: boolean;
}): {
  instance_id: string;
  source: "env" | "payload" | "session_env" | "pidmap-self" | "pidmap-ancestor";
} | null {
  if (opts.payload) {
    const value = (key: "agent_id" | "subagent_id" | "session_id" | "conversation_id") => {
      const candidate = opts.payload?.[key];
      return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
    };
    const childId = value("subagent_id") ?? value("agent_id");
    const sessionId = value("session_id") ?? value("conversation_id");
    // A payload with one unambiguous session identity needs no projection
    // lookup. Live-authority tie-breaking matters only when the adapter also
    // supplies a child candidate that could be stale or belong to the parent.
    if (sessionId && !childId) return { instance_id: sessionId, source: "payload" };
    // The producer files these signals under the parent session. Owned by the
    // child, the first one in a new epoch would open the parent's session under
    // the child's identity, and the parent would lose its task and claims.
    if (opts.delegatorOwns && sessionId) return { instance_id: sessionId, source: "payload" };
    const child = childId ? readLiveCoordinationRow(opts.coordRoot, childId) : null;
    const session = sessionId ? readLiveCoordinationRow(opts.coordRoot, sessionId) : null;

    if (child && sessionId && (child.kind === "subagent" || child.session_id === sessionId)) {
      return { instance_id: childId!, source: "payload" };
    }
    if (session) return { instance_id: sessionId!, source: "payload" };
    if (child) return { instance_id: childId!, source: "payload" };

    for (const key of ["agent_id", "subagent_id", "session_id", "conversation_id"] as const) {
      const candidate = value(key);
      if (candidate) return { instance_id: candidate, source: "payload" };
    }
  }

  const bridge = coordEnv("AGENT_COORD_BRIDGE")?.trim();
  const env = coordEnv("AGENT_COORD_OWNER");
  if (env && env.length > 0 && !bridge) {
    return { instance_id: env, source: "env" };
  }

  // A Windows-hosted Codex task can replace its WSL process tree during a
  // repository refresh. The forwarded native thread id survives that boundary
  // and is safe only after joining to exactly one nonterminal V3 producer.
  // Resolve it before the bridge fail-closed branch; never fall through to the
  // old pid map when the join fails.
  const session = resolveOwnerBySessionEnvDetailed(opts.coordRoot);
  if (session) return session.owner ? { instance_id: session.owner, source: "session_env" } : null;

  if (bridge) return null;

  // Pid-map ancestor walk. Start at own pid (the bash wrapper's bun child),
  // walk up through ppids. The pid-map is stamped keyed by the adapter PID, so
  // we'll usually find it 1-3 hops up.
  const pidmap = join(opts.coordRoot, ".harnery", "pid-map");
  if (existsSync(pidmap)) {
    let pid = process.pid;
    let hops = 0;
    while (hops < 20) {
      const file = join(pidmap, String(pid));
      if (existsSync(file)) {
        try {
          const row = readFileSync(file, "utf8").trim();
          // Row shape: "<instance_id>", "<instance_id>\t<platform>", or
          // "<instance_id>\t<platform>\t<start_token>".
          const [owner, , startToken] = row.split("\t");
          // A row whose start token disagrees with the process now holding this
          // pid is about a different, earlier process. Believing it hands this
          // session another agent's identity, so walk past it.
          const recycled = verifyProcessGeneration(pid, startToken) === "different";
          if (owner && owner.length > 0 && !recycled) {
            return {
              instance_id: owner,
              source: hops === 0 ? "pidmap-self" : "pidmap-ancestor",
            };
          }
        } catch {
          /* keep walking */
        }
      }
      const ppid = readPpid(pid);
      if (!ppid || ppid === 0 || ppid === 1) break;
      pid = ppid;
      hops++;
    }
  }

  return null;
}

export function readPpid(pid: number): number | null {
  if (pid === process.pid && Number.isFinite(process.ppid) && process.ppid > 0) {
    return process.ppid;
  }
  if (process.platform === "win32") {
    return windowsParentPid(pid);
  }
  // Linux/WSL fast path: /proc/<pid>/status carries `PPid:`.
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^PPid:\s+(\d+)/m);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    /* no /proc (macOS/BSD) — fall through to ps */
  }
  // Portable fallback: `ps -o ppid= -p <pid>` works on macOS/BSD/Linux.
  try {
    const out = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      windowsHide: true,
      encoding: "utf8",
    });
    if (out.status === 0) {
      const n = Number.parseInt(out.stdout.trim(), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    /* ps unavailable — give up */
  }
  return null;
}

/** Diagnostic: list of pid-map entries (for debugging). */
export function listPidmap(coordRoot: string): Array<{ pid: number; owner: string }> {
  const dir = join(coordRoot, ".harnery", "pid-map");
  if (!existsSync(dir)) return [];
  const out: Array<{ pid: number; owner: string }> = [];
  for (const f of readdirSync(dir)) {
    const pid = Number(f);
    if (!Number.isFinite(pid)) continue;
    try {
      const row = readFileSync(join(dir, f), "utf8").trim();
      const owner = row.split("\t")[0];
      if (owner) out.push({ pid, owner });
    } catch {
      /* skip */
    }
  }
  return out;
}
