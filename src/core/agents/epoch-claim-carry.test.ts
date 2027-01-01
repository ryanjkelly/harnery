import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  asReleaseWithOpenCodeSignals,
  OPENCODE_0_59_SIGNALS,
} from "../events/v3/__fixtures__/capability-release.ts";
import {
  initializeEventLedgerV3,
  refreshIncompatibleEventLedgerV3,
  rotateOversizedEventLedgerV3,
} from "../events/v3/bootstrap.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import { liveGenesisIdV3 } from "../events/v3/control.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../events/v3/live-routing.ts";
import { readHookProducerStateV3 } from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import {
  carryLiveCoordinationStateAcrossEpochV3,
  recordLiveClaimChangeV3,
  recordLiveTaskChangeV3,
} from "./live-authority-v3.ts";
import { evaluateClaim } from "./rules/claim-conflict.ts";
import { readHeartbeat } from "./state/heartbeat-writer.ts";
import { readLiveCoordinationRow } from "./state/live-coordination-view.ts";

setDefaultTimeout(30_000);

const OWNER = "owner-session";
const PEER = "peer-session";
const FILE = "src/being-edited.ts";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function signal(
  root: string,
  session: string,
  eventName: string,
  adapter: "claude-code" | "opencode" = "claude-code",
) {
  const route = resolveLiveEventLedgerRouteV3(root);
  if (route.state !== "v3") throw new Error(`blocked: ${route.reason}`);
  return recordLiveHookSignalV3({
    coordRoot: root,
    route,
    eventName,
    payload: { session_id: session, raw: {}, prompt: "go" },
    adapter,
    instanceId: session,
  });
}

/** An epoch written by 0.59.0, holding an owner's claim and a second session. */
function olderReleaseRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-epoch-claim-"));
  roots.push(root);
  asReleaseWithOpenCodeSignals(OPENCODE_0_59_SIGNALS, () => {
    initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "older",
      hostBuild: "fixture",
      configDigest: sha256V3("config"),
      approvalRecordId: "fixture-older-release",
    });
    for (const session of [OWNER, PEER]) signal(root, session, "session-start");
    const owner = {
      coordRoot: root,
      owner: OWNER,
      nativeSessionId: OWNER,
      adapter: "claude-code" as const,
    };
    recordLiveTaskChangeV3({ ...owner, task: "Edit one file" });
    recordLiveClaimChangeV3({ ...owner, operation: "acquired", path: FILE });
  });
  return root;
}

const archives = (root: string) => {
  const path = join(root, ".harnery/ledgers/v3-archives");
  return existsSync(path) ? readdirSync(path).filter((name) => name.startsWith("epoch-")) : [];
};
const peerClaim = (root: string) =>
  evaluateClaim(root, { rule: "claim", instance_id: PEER, session_id: PEER, path: FILE });

describe("claims across an automatic epoch replacement", () => {
  test("an upgrade keeps a claim enforced before its owner's next hook", () => {
    const root = olderReleaseRoot();
    const before = liveGenesisIdV3(root);

    // The peer's hook is the first to run on the new release. The owner is silent.
    signal(root, PEER, "user-prompt-submit");

    expect(liveGenesisIdV3(root)).not.toBe(before);
    expect(archives(root)).toHaveLength(1);
    expect(readLiveCoordinationRow(root, OWNER)).toMatchObject({
      files_touched: [FILE],
      task: "Edit one file",
    });
    expect(peerClaim(root)).toMatchObject({ allow: false, rule: "claim.authority_conflict" });
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });

    // The owner's next hook continues the same generation and adds nothing twice.
    const generation = readHeartbeat(root, OWNER)?.v3_generation_id;
    signal(root, OWNER, "user-prompt-submit");
    expect(readLiveCoordinationRow(root, OWNER)?.v3_generation_id).toBe(generation!);
    const claims = readLedgerV3(root).events.filter(
      ({ event }) => event.event_type === "coord.claim_changed",
    );
    expect(claims).toHaveLength(1);
  });

  test("a size rotation on the route boundary keeps it too", () => {
    const root = olderReleaseRoot();
    signal(root, PEER, "user-prompt-submit");
    const previous = process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;
    process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = "1";
    try {
      expect(resolveLiveEventLedgerRouteV3(root).state).toBe("v3");
    } finally {
      if (previous === undefined) delete process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES;
      else process.env.HARNERY_EVENT_V3_ROTATE_ACTIVE_BYTES = previous;
    }
    expect(archives(root).length).toBeGreaterThan(1);
    expect(peerClaim(root)).toMatchObject({ allow: false, rule: "claim.authority_conflict" });
  });

  test("a session silent past the freshness window waits for its own hook", () => {
    const root = olderReleaseRoot();
    const refreshed = refreshIncompatibleEventLedgerV3(root);
    expect(refreshed.reopened_sessions?.map(({ instance_id }) => instance_id).sort()).toEqual([
      "inst_owner-session",
      "inst_peer-session",
    ]);
    const later = Date.now() + 11 * 60_000;
    expect(carryLiveCoordinationStateAcrossEpochV3(root, refreshed.reopened_sessions!, later)).toBe(
      0,
    );
    expect(readLiveCoordinationRow(root, OWNER)?.files_touched).toEqual([]);
    // Its cache still holds the replaced generation, which its next hook restores from.
    expect(readHeartbeat(root, OWNER)?.files_touched).toEqual([FILE]);
    expect(carryLiveCoordinationStateAcrossEpochV3(root, refreshed.reopened_sessions!)).toBe(1);
    expect(readLiveCoordinationRow(root, OWNER)?.files_touched).toEqual([FILE]);
  });

  test("an OpenCode session keeps recording on both releases after an upgrade", () => {
    const root = olderReleaseRoot();
    const send = (event: string) => signal(root, "ses_one", event, "opencode");
    const old = (event: string) =>
      asReleaseWithOpenCodeSignals(OPENCODE_0_59_SIGNALS, () => send(event));
    old("session-start");
    old("user-prompt-submit");
    const profile = () => readHookProducerStateV3(root, "opencode", "ses_one")?.capability_profile;
    const before = profile();

    signal(root, PEER, "user-prompt-submit");
    expect(archives(root)).toHaveLength(1);
    expect(profile()).toBe(before!);

    expect(old("stop").state).toBe("recorded");
    expect(send("user-prompt-submit").state).toBe("recorded");
    expect(old("stop").state).toBe("recorded");
    expect(archives(root)).toHaveLength(1);
    expect(readLedgerV3(root)).toMatchObject({ complete: true, diagnostics: [] });
  });

  test("one unreadable archived session does not keep the others from moving", () => {
    const root = olderReleaseRoot();
    const producers = join(root, ".harnery/ledgers/v3/private-producers/claude-code");
    const broken = `hid_${"0".repeat(64)}.json`;
    writeFileSync(join(producers, broken), "{", { mode: 0o600 });
    const rotated = rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 });
    expect(rotated.state).toBe("rotated");
    expect(rotated.reopened_sessions).toHaveLength(2);
  });
});
