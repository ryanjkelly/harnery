/**
 * Cross-machine presence (ADR 0016), phase 1: the git-refs transport.
 *
 * publishPresence(): serialize this machine's live sessions into a presence
 * blob and force-push it to `refs/harnery/presence/<machine>` on origin —
 * change-batched (only when the blob materially changed) with a keepalive
 * (~5 min) so peers can distinguish "no change" from "machine gone".
 *
 * fetchPresence(): throttled fetch of every peer machine's presence ref.
 *
 * readRemoteMachines(): parse the locally-known refs into render-ready rows
 * (self machine excluded, stale blobs dropped).
 *
 * All entry points are fail-silent and gated on `presenceEnabled()` — presence
 * must never break a hook, a render, or a repo with no origin.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { coordEnv } from "../../lib/env.ts";
import { resolveMachineLabel } from "../../lib/machine.ts";
import { replaceFile } from "../../lib/replace-file.ts";
import { presenceEnabled } from "../config.ts";
import { buildPresenceBlob, type PresenceAgent, type PresenceBlob } from "./blob.ts";
import { publishDocket } from "./docket.ts";
import { publishFeed } from "./feed.ts";
import {
  fetchMachineRefs,
  hasOrigin,
  PRESENCE_REF_PREFIX,
  pushMachineRef,
  readMachineRefs,
  sanitizeRefComponent,
  writePresenceCommit,
} from "./git.ts";
import { sharingGate } from "./origin-visibility.ts";
import {
  checkPublishContent,
  type PublishGuardBlock,
  publishBlockKey,
  publishGuardSkipReason,
  recentPublishBlock,
} from "./publish-guard.ts";

export type { PresenceAgent, PresenceBlob } from "./blob.ts";
export { buildPresenceBlob } from "./blob.ts";
export {
  type DocketApproval,
  type DocketBlob,
  type DocketDecision,
  type DocketPublishResult,
  docketContact,
  docketShareEnabled,
  docketSourceLabel,
  findRemoteApproval,
  findRemoteDecision,
  publishDocket,
  type RemoteDocket,
  readRemoteDockets,
  searchRemoteDecisions,
} from "./docket.ts";
export {
  type FeedBlob,
  type FeedPublishResult,
  feedShareEnabled,
  publishFeed,
  type RemoteFeed,
  readRemoteFeeds,
} from "./feed.ts";
export {
  DOCKET_REF_PREFIX,
  FEED_REF_PREFIX,
  MAIL_REF_PREFIX,
  PRESENCE_REF_PREFIX,
  parseForEachRefOutput,
  sanitizeRefComponent,
} from "./git.ts";
export { type SharingGate, sharingGate } from "./origin-visibility.ts";
export {
  checkPublishContent,
  PUBLISH_CHECK_SCHEMA,
  PUBLISH_GUARD_BLOCKED,
  type PublishGuardVerdict,
  type PublishKind,
} from "./publish-guard.ts";
export { ensureRelayDaemon, relayDaemonStatus, runRelayDaemon } from "./relay-client.ts";

/** Re-push at least this often while sessions are live, so peers can treat a
 * blob older than ~3x this as "machine offline" rather than "no change". */
const KEEPALIVE_SECS = 300;
/** Never push more often than this, however chatty the triggers. */
const MIN_PUSH_INTERVAL_SECS = 15;
/** Default fetch throttle (hook cadence fires far more often than this). */
const FETCH_INTERVAL_SECS = 60;
/** A blob whose published_at is older than this is rendered as gone. */
const REMOTE_STALE_SECS = 900;

export type PublishResult =
  | { status: "published"; machine: string; agents: number; sha: string }
  | { status: "skipped"; reason: string }
  | { status: "error"; error: string };

export type FetchResult =
  | { status: "fetched" }
  | { status: "skipped"; reason: string }
  | { status: "error"; error: string };

interface PublishState {
  basis_hash?: string;
  pushed_at?: string;
  agents?: number;
  /** The last payload the publish check refused (ADR 0286). */
  blocked?: PublishGuardBlock;
}

function presenceDir(coordRoot: string): string {
  return join(coordRoot, ".harnery", "presence");
}

function statePath(coordRoot: string): string {
  return join(presenceDir(coordRoot), "publish-state.json");
}

function fetchStampPath(coordRoot: string): string {
  return join(presenceDir(coordRoot), "fetch-stamp");
}

function readState(coordRoot: string): PublishState {
  try {
    return JSON.parse(readFileSync(statePath(coordRoot), "utf8")) as PublishState;
  } catch {
    return {};
  }
}

function writeState(coordRoot: string, state: PublishState): void {
  try {
    const p = statePath(coordRoot);
    mkdirSync(presenceDir(coordRoot), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    replaceFile(tmp, p);
  } catch {
    /* best-effort */
  }
}

/**
 * Publish this machine's presence blob to origin if it changed (or the
 * keepalive elapsed). `sync: true` pushes in-process and reports errors (CLI
 * path); default spawns the push detached (hook path).
 *
 * The shared docket (ADR 0255) rides the same cadence: it publishes on its own
 * change detector and keepalive, only when the project opts in, and its
 * outcome never changes the presence result. The shared agent feed (ADR 0274)
 * follows the same rules.
 */
export function publishPresence(
  coordRoot: string,
  opts: { force?: boolean; sync?: boolean } = {},
): PublishResult {
  try {
    publishDocket(coordRoot, { sync: opts.sync });
  } catch {
    /* fail-silent: the docket never breaks presence */
  }
  try {
    publishFeed(coordRoot, { sync: opts.sync });
  } catch {
    /* fail-silent: the feed never breaks presence */
  }
  return publishPresenceBlob(coordRoot, opts);
}

function publishPresenceBlob(
  coordRoot: string,
  opts: { force?: boolean; sync?: boolean },
): PublishResult {
  try {
    if (!presenceEnabled(coordRoot)) return { status: "skipped", reason: "disabled" };
    if (!hasOrigin(coordRoot)) return { status: "skipped", reason: "no origin remote" };

    const { blob, basisHash, json } = buildPresenceBlob(coordRoot);
    const state = readState(coordRoot);
    const pushedAtMs = Date.parse(state.pushed_at ?? "");
    const sincePush = Number.isFinite(pushedAtMs)
      ? (Date.now() - pushedAtMs) / 1000
      : Number.POSITIVE_INFINITY;

    if (!opts.force) {
      // Nothing live and the last publish already said so → stay quiet.
      if (blob.agents.length === 0 && (state.agents ?? 0) === 0) {
        return { status: "skipped", reason: "no live sessions" };
      }
      const unchanged = state.basis_hash === basisHash;
      if (unchanged && sincePush < KEEPALIVE_SECS) {
        return { status: "skipped", reason: "unchanged (within keepalive)" };
      }
      if (!unchanged && sincePush < MIN_PUSH_INTERVAL_SECS) {
        return { status: "skipped", reason: "min push interval" };
      }
    }

    const gate = sharingGate(coordRoot, { sync: opts.sync });
    if (!gate.allowed) return { status: "skipped", reason: gate.reason };

    // The host's publish check (ADR 0286) sees the blob before anything is
    // written or pushed; a refusal publishes nothing.
    const blockKey = publishBlockKey(coordRoot, basisHash);
    const remembered = opts.force ? null : recentPublishBlock(state.blocked, blockKey, Date.now());
    if (remembered) return { status: "skipped", reason: publishGuardSkipReason(remembered) };
    const verdict = checkPublishContent(coordRoot, "presence", blob);
    if (!verdict.allowed) {
      writeState(coordRoot, {
        ...state,
        blocked: { hash: blockKey, at: new Date().toISOString(), reason: verdict.reason },
      });
      return { status: "skipped", reason: publishGuardSkipReason(verdict.reason) };
    }

    const sha = writePresenceCommit(coordRoot, json);
    if (!sha) return { status: "error", error: "commit-tree failed" };

    const push = pushMachineRef(coordRoot, PRESENCE_REF_PREFIX, blob.machine, sha, {
      sync: opts.sync,
    });
    if (!push.ok) return { status: "error", error: push.error ?? "push failed" };

    // Optimistic on the detached path: a failed background push self-heals at
    // the next keepalive re-push.
    writeState(coordRoot, {
      basis_hash: basisHash,
      pushed_at: new Date().toISOString(),
      agents: blob.agents.length,
    });
    return { status: "published", machine: blob.machine, agents: blob.agents.length, sha };
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Throttled fetch of peer presence and mail refs from origin. */
export function fetchPresence(
  coordRoot: string,
  opts: { force?: boolean; sync?: boolean } = {},
): FetchResult {
  try {
    if (!presenceEnabled(coordRoot)) return { status: "skipped", reason: "disabled" };
    if (!hasOrigin(coordRoot)) return { status: "skipped", reason: "no origin remote" };

    const stamp = fetchStampPath(coordRoot);
    if (!opts.force) {
      const interval = Number.parseInt(
        coordEnv("PRESENCE_FETCH_INTERVAL") ?? String(FETCH_INTERVAL_SECS),
        10,
      );
      try {
        const age = (Date.now() - statSync(stamp).mtimeMs) / 1000;
        if (age < interval) return { status: "skipped", reason: "within fetch interval" };
      } catch {
        /* no stamp yet → fetch */
      }
    }

    // Touch the stamp BEFORE spawning so concurrent hooks don't stampede.
    try {
      mkdirSync(presenceDir(coordRoot), { recursive: true });
      if (existsSync(stamp)) {
        const now = new Date();
        utimesSync(stamp, now, now);
      } else {
        writeFileSync(stamp, "", "utf8");
      }
    } catch {
      /* best-effort */
    }

    const r = fetchMachineRefs(coordRoot, { sync: opts.sync });
    if (!r.ok) return { status: "error", error: r.error ?? "fetch failed" };
    return { status: "fetched" };
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

export interface RemoteMachine {
  machine: string;
  published_at: string;
  age_secs: number;
  agents: PresenceAgent[];
}

/**
 * Render-ready view of every OTHER machine's presence, merged from BOTH
 * transports: the locally-fetched git refs (the floor) and the relay
 * daemon's cache files at `.harnery/presence/remote/` (the live upgrade).
 * Freshest source per machine wins. Self machine excluded; blobs older than
 * the stale window or with zero agents dropped.
 */
export function readRemoteMachines(
  coordRoot: string,
  opts: { includeSelf?: boolean; includeStale?: boolean } = {},
): RemoteMachine[] {
  try {
    if (!presenceEnabled(coordRoot)) return [];
    const selfMachine = sanitizeRefComponent(resolveMachineLabel());

    // Collect candidate blobs from both transports, freshest per machine.
    const byMachine = new Map<string, PresenceBlob>();
    const consider = (machine: string, blob: PresenceBlob | null): void => {
      if (blob?.v !== 1 || !Array.isArray(blob.agents)) return;
      const publishedMs = Date.parse(blob.published_at ?? "");
      if (!Number.isFinite(publishedMs)) return;
      const prev = byMachine.get(machine);
      if (prev && Date.parse(prev.published_at) >= publishedMs) return;
      byMachine.set(machine, blob);
    };
    for (const { machine, message } of readMachineRefs(coordRoot, PRESENCE_REF_PREFIX)) {
      try {
        consider(machine, JSON.parse(message) as PresenceBlob);
      } catch {
        /* skip malformed */
      }
    }
    const relayDir = join(coordRoot, ".harnery", "presence", "remote");
    if (existsSync(relayDir)) {
      for (const f of readdirSync(relayDir)) {
        if (!f.endsWith(".json")) continue;
        try {
          consider(
            f.replace(/\.json$/, ""),
            JSON.parse(readFileSync(join(relayDir, f), "utf8")) as PresenceBlob,
          );
        } catch {
          /* skip malformed */
        }
      }
    }

    const out: RemoteMachine[] = [];
    for (const [machine, blob] of byMachine) {
      if (!opts.includeSelf && machine === selfMachine) continue;
      const ageSecs = Math.max(0, Math.floor((Date.now() - Date.parse(blob.published_at)) / 1000));
      if (!opts.includeStale && ageSecs > REMOTE_STALE_SECS) continue;
      if (blob.agents.length === 0) continue;
      out.push({
        machine,
        published_at: blob.published_at,
        age_secs: ageSecs,
        agents: blob.agents.map(normalizePresenceAgent),
      });
    }
    out.sort((a, b) => a.machine.localeCompare(b.machine));
    return out;
  } catch {
    return [];
  }
}

function normalizePresenceAgent(agent: PresenceAgent): PresenceAgent {
  const legacy = agent as Partial<PresenceAgent>;
  return {
    ...agent,
    activity:
      legacy.activity === "working" ||
      legacy.activity === "needs_input" ||
      legacy.activity === "idle"
        ? legacy.activity
        : "unknown",
    task_state:
      legacy.task_state === "blocked" || legacy.task_state === "done"
        ? legacy.task_state
        : "active",
  };
}
