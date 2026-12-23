/**
 * Whether an agent's session is still there, for cleanup that must wait until
 * it is not (ADR 0308).
 *
 * `live`     its session has not ended
 * `done`     its session ended after it declared its work done
 * `gone`     its session ended, or its process died, without that
 * `unknown`  the project's records cannot say; callers must leave its work alone
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type CoordinationViewV3,
  readCoordinationViewV3,
  requireAuthoritySafeCoordinationViewV3,
} from "../../events/v3/coordination-view.ts";
import { liveInstanceIdV3 } from "../../events/v3/live-route-observer.ts";
import { instanceHasLivePid } from "./pidmap.ts";

export type AgentPresence = "live" | "done" | "gone" | "unknown";

/** A session that never recorded its end counts as gone after this long without a process. */
export const CRASHED_AFTER_MS = 2 * 60 * 60 * 1000;

export function agentPresence(
  coordRoot: string,
  instanceId: string,
  nowMs: number = Date.now(),
): AgentPresence {
  if (!existsSync(join(coordRoot, ".harnery"))) return "unknown";
  try {
    const view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
    return presenceInView(view, liveInstanceIdV3(instanceId), nowMs, () =>
      instanceHasLivePid(coordRoot, instanceId),
    );
  } catch {
    return "unknown";
  }
}

export function presenceInView(
  view: Pick<CoordinationViewV3, "instances" | "terminal_generations">,
  instanceId: string,
  nowMs: number,
  hasProcess: () => boolean,
): AgentPresence {
  const current = view.instances[instanceId];
  if (current && current.phase === "live") {
    const quietMs = nowMs - Date.parse(current.last_observed_at);
    return quietMs > CRASHED_AFTER_MS && !hasProcess() ? "gone" : "live";
  }
  const last = [current, ...Object.values(view.terminal_generations)]
    .filter((g) => g !== undefined && g.instance_id === instanceId)
    .sort((a, b) => Date.parse(b?.started_at ?? "") - Date.parse(a?.started_at ?? ""))[0];
  return last?.lifecycle_state === "done" ? "done" : "gone";
}
