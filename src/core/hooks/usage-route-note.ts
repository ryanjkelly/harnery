/**
 * The usage line that tells a session to start helper batches on a sibling
 * account. Runs inside the session hooks, so it never reads the network: it
 * reads the routing snapshot `devtools` saves, starts one throttled
 * background refresh when that snapshot is missing or old, and stays silent
 * whenever anything is unknown. Only sessions running under T3 Code get a
 * line, because the account it names is a T3 provider instance for
 * `delegate_task`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { activeLimitHits } from "../../lib/usage/limit-hits.ts";
import { resetsIn } from "../../lib/usage/rank.ts";
import {
  adviseRoute,
  familyForAdapter,
  familyInstances,
  type RouteAdvice,
  type RouteFamily,
  readRouteSnapshot,
  readT3Instances,
  routeSnapshotPath,
  sessionHome,
  toolForFamily,
} from "../../lib/usage-route.ts";
import { harnCliEntry } from "../cli-entry.ts";
import { isDelegatedTool } from "./subagent-tool.ts";

/** Snapshot age past which the hooks stay silent and ask for a refresh. */
export const ROUTE_SNAPSHOT_MAX_AGE_MS = 15 * 60_000;
/** Minimum gap between background refreshes started by hooks. */
const REFRESH_GAP_MS = 5 * 60_000;
/** Minimum gap between repeats of an unchanged line, per hook event. */
const REPEAT_GAP_MS: Record<RouteNoteEvent, number> = {
  SessionStart: 0,
  UserPromptSubmit: 60 * 60_000,
  PreToolUse: 10 * 60_000,
};

export type RouteNoteEvent = "SessionStart" | "UserPromptSubmit" | "PreToolUse";

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** True when the session's own account is the one to use next (ADR 0318). */
function currentIsNext(advice: RouteAdvice): boolean {
  return advice.next != null && advice.next.accountId === advice.current?.accountId;
}

/**
 * Wording for a `switch` advice; "" for anything else. Pure. An account that
 * is low because its limit is about to reset is still the one to use next, so
 * the line then sends only large batches away and says why.
 */
export function buildRouteNote(
  advice: RouteAdvice,
  event: RouteNoteEvent,
  bin: string,
  now = Date.now(),
): string {
  if (advice.action !== "switch" || !advice.current || !advice.best?.instanceId) return "";
  const cur = advice.current;
  const best = advice.best;
  const curName = cur.instanceId ? cur.displayName : "This session's account";
  const where = `\`delegate_task\` with provider instance \`${best.instanceId}\``;
  const pick = `\`${bin} devtools pick --family ${advice.family}\` shows the current pick.`;
  const curLeft = `${Math.round(cur.room.left)}% left on its ${cur.room.window} limit`;
  const bestLeft = `${best.displayName} has ${Math.round(best.room.left)}% left`;
  if (currentIsNext(advice)) {
    const reset = resetsIn(cur.room.resetsAt, now);
    const facts = `${curLeft}${reset ? `, which ${reset}` : ""}`;
    if (event === "PreToolUse") {
      return (
        `Usage: ${curName}, where this subagent will run, has ${facts}. ` +
        "One or two short helpers are a good use of it. A batch of three or more, or a long one, " +
        `could empty it mid-job; for those, consider ${where} if the chosen model and account are allowed. ${bestLeft}.`
      );
    }
    return (
      `Usage: ${curName} has ${facts}. Use it first: keep this session's own work and one or two short helpers on it. ` +
      "A large batch could empty it mid-job, so start helper batches (three or more subagents, or long ones) " +
      `on ${best.displayName} through ${where}; ${bestLeft}. ${pick}`
    );
  }
  const facts = `${curName} has ${curLeft}; ${bestLeft}.`;
  if (event === "PreToolUse") {
    return (
      `Usage: this subagent will run on ${curName}, which is nearly spent. ${facts} ` +
      `For later launches, consider ${where} if the chosen model and account are allowed.`
    );
  }
  return (
    `Usage: this session's account is nearly spent. ${facts} ` +
    `Start helper batches (three or more subagents, or long ones) on ${best.displayName} through ${where}; ` +
    `one or two short helpers can stay on your own subagent tool. ${pick}`
  );
}

export interface RouteNoteInput {
  adapter: string;
  toolName?: string;
  toolInput?: unknown;
  event: RouteNoteEvent;
  /** The session's instance id, for repeat throttling. */
  instanceId: string;
  bin: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: number;
  /** Starts a background refresh; replaceable for tests. */
  refresh?: (family: RouteFamily) => void;
}

/** The line to add for this hook event, or "". Never throws. */
export function sessionRouteNote(input: RouteNoteInput): string {
  try {
    const env = input.env ?? process.env;
    if (env.HARNERY_ROUTE_SKIP === "1") return "";
    // Only T3 Code can start a helper on another account.
    if (!env.T3CODE_THREAD_ID?.trim()) return "";
    let family = familyForAdapter(input.adapter);
    if (!family) return "";
    const args = fields(
      typeof input.toolInput === "string" ? JSON.parse(input.toolInput) : input.toolInput,
    );
    const delegated = isDelegatedTool(input.toolName);
    const target = delegated ? fields(args.target) : args;
    const model = typeof target.model === "string" ? target.model : undefined;
    const requested =
      delegated && typeof target.providerInstanceId === "string"
        ? target.providerInstanceId
        : undefined;
    // A remote target or a driver without a resolved instance cannot be
    // attributed to a local account. Never fall back to the parent's quota.
    if (
      delegated &&
      (target.environmentId || target.projectId || (target.driverKind && !requested))
    )
      return "";
    const home = input.home ?? homedir();
    const now = input.now ?? Date.now();
    // Nothing to route between with fewer than two instances of this family.
    const instances = readT3Instances(home);
    if (requested) {
      const instance = instances.find((i) => i.id === requested && i.enabled);
      if (!instance) return "";
      family = familyForAdapter(instance.tool);
      if (!family) return "";
    }
    if (familyInstances(instances, family).length < 2) return "";
    const snapshot = readRouteSnapshot({
      tool: toolForFamily(family),
      home,
      maxAgeMs: ROUTE_SNAPSHOT_MAX_AGE_MS,
      now,
    });
    if (!snapshot) {
      maybeRefresh(home, family, now, input.refresh);
      return "";
    }
    const advice = adviseRoute({
      family,
      accounts: snapshot.accounts,
      instances,
      currentHome: requested ? null : sessionHome(input.adapter, env, home),
      currentInstanceId: requested,
      model,
      limitHits: activeLimitHits({ home, now }),
      now,
    });
    const text = buildRouteNote(advice, input.event, input.bin, now);
    if (!text) return "";
    const key = `${advice.current?.accountId}>${advice.best?.instanceId}${currentIsNext(advice) ? ":next" : ""}`;
    if (!dueAgain(home, input.instanceId, input.event, key, now)) return "";
    return text;
  } catch {
    return "";
  }
}

function refreshStampPath(home: string, family: RouteFamily): string {
  return join(dirname(routeSnapshotPath(home)), `route-refresh-${family}.at`);
}

function maybeRefresh(
  home: string,
  family: RouteFamily,
  now: number,
  refresh: ((family: RouteFamily) => void) | undefined,
): void {
  const stamp = refreshStampPath(home, family);
  try {
    const last = Number(readFileSync(stamp, "utf8"));
    if (Number.isFinite(last) && now - last >= 0 && now - last < REFRESH_GAP_MS) return;
  } catch {
    // No stamp yet.
  }
  try {
    mkdirSync(dirname(stamp), { recursive: true });
    writeFileSync(stamp, String(now));
  } catch {
    return;
  }
  (refresh ?? spawnRefresh)(family);
}

function spawnRefresh(family: RouteFamily): void {
  try {
    const child = spawn(
      process.execPath,
      [harnCliEntry(), "devtools", "pick", "--family", family, "--format", "json"],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.once("error", () => {});
    child.unref();
  } catch {
    // Best-effort.
  }
}

interface NoteMemo {
  [event: string]: { key: string; at: number } | undefined;
}

/** True when the line was not shown for this event recently with the same advice; records it. */
function dueAgain(
  home: string,
  instanceId: string,
  event: RouteNoteEvent,
  key: string,
  now: number,
): boolean {
  const gap = REPEAT_GAP_MS[event];
  const safeId = instanceId.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  const path = join(dirname(routeSnapshotPath(home)), "route-notes", `${safeId}.json`);
  let memo: NoteMemo = {};
  try {
    memo = JSON.parse(readFileSync(path, "utf8")) as NoteMemo;
  } catch {
    // First note for this session.
  }
  const last = memo[event];
  if (gap > 0 && last && last.key === key && now - last.at < gap) return false;
  memo[event] = { key, at: now };
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(memo));
  } catch {
    // Throttling is best-effort; showing the line again is harmless.
  }
  return true;
}
