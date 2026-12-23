import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventV3Fixture } from "../../../../tests/helpers/event-v3.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  type EventV3EpochReplacementStepV3,
  ensureEventLedgerV3,
  initializeEventLedgerV3,
  rotateOversizedEventLedgerV3,
} from "./bootstrap.ts";
import { sha256V3 } from "./canonical.ts";
import type { EventV3 } from "./contract.ts";
import { readEventV3ControlState } from "./control.ts";
import { resolveLiveEventLedgerRouteV3 } from "./live-routing.ts";
import { readLedgerV3 } from "./reader.ts";
import {
  drainReadyEventsV3,
  eventV3Paths,
  type WriteEventV3Result,
  writeEventV3,
} from "./writer.ts";

// Between the archive of the old epoch and the first row of the new one there
// is no ledger to judge a row against, so nothing but the genesis event may be
// appended there.
const WINDOW: EventV3EpochReplacementStepV3[] = ["epoch_archived", "genesis_published"];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("event ledger V3 epoch replacement window", () => {
  for (const window of WINDOW) {
    test(`a write at ${window} never precedes the new genesis and is not lost`, () => {
      const root = activeRoot();
      const event = concurrentEvent();
      let during: WriteEventV3Result["state"] | "refused" | undefined;

      const rotated = rotateOversizedEventLedgerV3(root, {
        thresholdBytes: 1,
        onStep: (step) => {
          if (step === window) during = attempt(root, event);
        },
      });

      expect(rotated.state).toBe("rotated");
      // The writer cannot publish while the replacement holds its leases. A
      // live writer waits for them; this one shares the stack, so it retries.
      expect(during).toBe("refused");
      expect(writeEventV3(root, event).state).toBe("committed");
      expectEventAfterGenesis(root, event);
    });
  }

  test("a crash after the genesis manifest holds other rows until the genesis event lands", () => {
    const root = activeRoot();
    const event = concurrentEvent();
    crashAt(root, "genesis_published");
    expect(readEventV3ControlState(root)).toMatchObject({
      state: "repairable",
      reason: "genesis_event_missing",
    });

    const held = writeEventV3(root, event);

    expect(held).toMatchObject({ state: "waiting", reason: "append_checkpoint_unavailable" });
    expect(readFileSync(eventV3Paths(root).active, "utf8")).toBe("");
    expect(resolveLiveEventLedgerRouteV3(root)).toMatchObject({ state: "v3", mode: "active" });
    drainReadyEventsV3(root);
    expect(existsSync(held.ready_path!)).toBeFalse();
    expectEventAfterGenesis(root, event);
  });

  test("a crash after the archive leaves a root the next initialization completes", () => {
    const root = activeRoot();
    crashAt(root, "epoch_archived");
    expect(readEventV3ControlState(root).state).toBe("closed");

    expect(ensureEventLedgerV3(root).state).toBe("active");

    const event = concurrentEvent();
    expect(writeEventV3(root, event).state).toBe("committed");
    expectEventAfterGenesis(root, event);
  });
});

function crashAt(root: string, window: EventV3EpochReplacementStepV3): void {
  expect(() =>
    rotateOversizedEventLedgerV3(root, {
      thresholdBytes: 1,
      onStep: (step) => {
        if (step === window) throw new Error("simulated crash");
      },
    }),
  ).toThrow("simulated crash");
}

function attempt(root: string, event: EventV3): WriteEventV3Result["state"] | "refused" {
  try {
    return writeEventV3(root, event).state;
  } catch (error) {
    expect((error as Error).message).toContain("event-v3-publication");
    return "refused";
  }
}

function expectEventAfterGenesis(root: string, event: EventV3): void {
  const ledger = readLedgerV3(root);
  expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
  const ids = ledger.events.map((entry) => entry.event.event_id);
  expect(ledger.events[0]?.event.event_type).toBe("ledger.genesis");
  expect(ids.filter((id) => id === event.event_id)).toHaveLength(1);
  expect(readEventV3ControlState(root).state).toBe("active");
}

/** A row with no parents and no epoch fence: only the ledger's order can hold it back. */
function concurrentEvent(): EventV3 {
  return eventV3Fixture("ledger.comparability_advanced", 1) as unknown as EventV3;
}

function activeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-v3-window-"));
  roots.push(root);
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
    now: () => new Date("2026-08-29T12:00:00.000Z"),
  });
  return root;
}
