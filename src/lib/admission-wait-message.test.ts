import { expect, test } from "bun:test";
import type { AdmissionEntry } from "./admission.ts";
import { describeHoldLimit, describeWait, WaitAnnouncer } from "./admission-wait-message.ts";

const ZONE = "America/New_York";
const nova: AdmissionEntry = {
  pid: 11,
  label: "docs build",
  agent: "Nova",
  created_at: "2030-01-02T03:40:00.000Z",
  acquired_at: "2030-01-02T03:45:00.000Z",
};
const queued: AdmissionEntry = { pid: 12, label: "scan", created_at: "2030-01-02T03:46:00.000Z" };
const wait = { position: 1, holders: [nova], ahead: [] as AdmissionEntry[] };

test("names who holds the slot, what they run, and since when", () => {
  expect(describeWait("render", wait, ZONE)).toBe(
    "Waiting for a render slot behind agent-Nova (docs build, started 10:45 PM). Starts automatically.",
  );
  expect(describeWait("render", { ...wait, position: 2, ahead: [queued] }, ZONE)).toContain(
    "started 10:45 PM), with 1 more queued ahead.",
  );
});

test("with the slot free, names the job in front instead", () => {
  expect(describeWait("render", { position: 2, holders: [], ahead: [queued] }, ZONE)).toContain(
    "behind pid 12 (scan, queued 10:46 PM)",
  );
});

test("a hold gives its reason and its limit", () => {
  const hold = { reason: "cpu", value: 2.44, limit: 1.75, remainingMs: 300_000 } as const;
  const message = describeWait("render", { ...wait, holders: [], hold }, ZONE);
  expect(message).toContain("each processor has 2.4 tasks to run (limit 1.75)");
  expect(message).toContain("within 5m");
  expect(describeHoldLimit(hold)).toContain("longest allowed wait");
});

test("says a thing once, again only when it changes, and skips moments between holders", () => {
  const said: string[] = [];
  let at = 0;
  const announcer = new WaitAnnouncer(
    "render",
    ZONE,
    (message) => said.push(message),
    () => at,
  );
  const look = (info: Parameters<WaitAnnouncer["update"]>[0], seconds: number) => {
    for (let i = 0; i < seconds * 2; i++) {
      announcer.update(info);
      at += 500;
    }
  };
  look(wait, 60);
  expect(said).toHaveLength(1);
  // Half a second in which the next job has not taken the slot yet.
  look({ position: 2, holders: [], ahead: [queued] }, 0.5);
  look({ ...wait, holders: [{ ...queued, acquired_at: queued.created_at }] }, 10);
  expect(said).toHaveLength(2);
  expect(said[1]).toContain("pid 12 (scan, started 10:46 PM)");
  for (const value of [2, 3, 4]) {
    look(
      {
        position: 1,
        holders: [],
        ahead: [],
        hold: { reason: "cpu", value, limit: 1.75, remainingMs: 1 },
      },
      5,
    );
  }
  expect(said).toHaveLength(3);
});
