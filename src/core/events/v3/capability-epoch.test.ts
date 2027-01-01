import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { LiveCoordinationAuthorityV3Error } from "../../agents/live-authority-v3.ts";
import {
  asReleaseWithOpenCodeSignals,
  OPENCODE_0_59_SIGNALS,
  OPENCODE_FUTURE_SIGNALS,
} from "./__fixtures__/capability-release.ts";
import {
  ensureEventLedgerV3,
  initializeEventLedgerV3,
  refreshIncompatibleEventLedgerV3,
  rotateOversizedEventLedgerV3,
} from "./bootstrap.ts";
import { canonicalJsonV3, sha256V3 } from "./canonical.ts";
import {
  ADAPTER_CAPABILITY_PROFILES_V3,
  approvedCapabilityProfileDigestsV3,
  epochCapabilityVerdictV3,
  RETIRED_CAPABILITY_PROFILE_DIGESTS_V3,
  SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3,
} from "./capabilities.ts";
import {
  eventV3EpochNewerThanRuntimeV3,
  liveGenesisIdV3,
  readEventV3ControlState,
} from "./control.ts";
import { observeLiveEventLedgerRouteV3 } from "./live-route-observer.ts";
import { resolveLiveEventLedgerRouteV3 } from "./live-routing.ts";
import { recoverInvalidEventLedgerV3 } from "./recovery.ts";

setDefaultTimeout(30_000);

const UNKNOWN = `sha256:${"e".repeat(64)}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

const input = (root: string) => ({
  coordRoot: root,
  harneryBuild: "fixture",
  hostBuild: "fixture-host",
  configDigest: sha256V3("config"),
  approvalRecordId: "fixture",
});

function epochOf(signals: Parameters<typeof asReleaseWithOpenCodeSignals>[0]): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-capability-epoch-"));
  roots.push(root);
  asReleaseWithOpenCodeSignals(signals, () => initializeEventLedgerV3(input(root)));
  return root;
}

const archives = (root: string) => {
  const path = join(root, ".harnery/ledgers/v3-archives");
  return existsSync(path) ? readdirSync(path).length : 0;
};
const active = (root: string) =>
  readFileSync(join(root, ".harnery/ledgers/v3/active.ndjson"), "utf8");

describe("what an epoch's approved profiles say about its age", () => {
  const current = approvedCapabilityProfileDigestsV3().filter(
    (digest) => !(SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3 as readonly string[]).includes(digest),
  );

  test("current, stale and unknown", () => {
    expect(epochCapabilityVerdictV3(current)).toBe("current");
    expect(epochCapabilityVerdictV3([...current, UNKNOWN])).toBe("current");
    expect(epochCapabilityVerdictV3(current.slice(1))).toBe("stale");
    expect(epochCapabilityVerdictV3([...current.slice(1), UNKNOWN])).toBe("unknown");
    expect(epochCapabilityVerdictV3(RETIRED_CAPABILITY_PROFILE_DIGESTS_V3)).toBe("stale");
  });

  test("no digest is in two lists", () => {
    const declared = Object.values(ADAPTER_CAPABILITY_PROFILES_V3).map((profile) =>
      sha256V3(canonicalJsonV3(profile)),
    );
    const all = [
      ...declared,
      ...SUPERSEDED_CAPABILITY_PROFILE_DIGESTS_V3,
      ...RETIRED_CAPABILITY_PROFILE_DIGESTS_V3,
    ];
    expect(new Set<string>(all).size).toBe(all.length);
  });
});

describe("an epoch from a newer release", () => {
  test("blocks this runtime, and no automatic path replaces or writes to it", () => {
    const root = epochOf(OPENCODE_FUTURE_SIGNALS);
    const genesis = liveGenesisIdV3(root);
    const bytes = active(root);
    const blocked = { state: "blocked", reason: "epoch_capability_unknown" } as const;

    const control = readEventV3ControlState(root);
    expect(control).toEqual({ state: "invalid", reason: "epoch_capability_unknown" });
    expect(eventV3EpochNewerThanRuntimeV3(control)).toBe(true);
    expect(observeLiveEventLedgerRouteV3(root)).toEqual(blocked);
    expect(resolveLiveEventLedgerRouteV3(root)).toEqual(blocked);
    expect(() => refreshIncompatibleEventLedgerV3(root)).toThrow(
      "event_v3_runtime_refresh_refused:invalid:epoch_capability_unknown",
    );
    expect(rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 }).state).not.toBe("rotated");
    expect(() => ensureEventLedgerV3(root)).toThrow("event_v3_control_unavailable:invalid");
    expect(() => initializeEventLedgerV3(input(root))).toThrow(
      "event_v3_epoch_not_replaced:epoch_capability_unknown",
    );
    expect(() => recoverInvalidEventLedgerV3(input(root))).toThrow();

    expect(archives(root)).toBe(0);
    expect(liveGenesisIdV3(root)).toBe(genesis!);
    expect(active(root)).toBe(bytes);

    // The release that wrote it keeps working.
    asReleaseWithOpenCodeSignals(OPENCODE_FUTURE_SIGNALS, () => {
      expect(resolveLiveEventLedgerRouteV3(root).state).toBe("v3");
    });
    expect(liveGenesisIdV3(root)).toBe(genesis!);
  });

  test("only the approved command replaces it", () => {
    const root = epochOf(OPENCODE_FUTURE_SIGNALS);
    const replaced = initializeEventLedgerV3({
      ...input(root),
      replacement: { kind: "approved", command: "initialize_force_new_epoch" },
    });
    expect(replaced.archived_epoch).toBeDefined();
    expect(resolveLiveEventLedgerRouteV3(root).state).toBe("v3");
  });

  test("the command error says to update", () => {
    expect(new LiveCoordinationAuthorityV3Error("epoch_capability_unknown").message).toContain(
      "update this installation",
    );
    expect(new LiveCoordinationAuthorityV3Error("v3_not_initialized").message).not.toContain(
      "update",
    );
  });
});

test("an epoch from an older release is still replaced once", () => {
  const root = epochOf(OPENCODE_0_59_SIGNALS);
  expect(resolveLiveEventLedgerRouteV3(root).state).toBe("v3");
  expect(resolveLiveEventLedgerRouteV3(root).state).toBe("v3");
  expect(archives(root)).toBe(1);
});

test("sessions that reach a new release together all get a route", async () => {
  const root = epochOf(OPENCODE_0_59_SIGNALS);
  const script =
    `import { resolveLiveEventLedgerRouteV3 } from ${JSON.stringify(join(import.meta.dir, "live-routing.ts"))};` +
    `console.log(JSON.stringify(resolveLiveEventLedgerRouteV3(${JSON.stringify(root)})));`;
  const routes = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      return JSON.parse(await new Response(child.stdout).text());
    }),
  );
  expect(routes.map(({ state, reason }) => reason ?? state)).toEqual(Array(5).fill("v3"));
  expect(archives(root)).toBe(1);
});
