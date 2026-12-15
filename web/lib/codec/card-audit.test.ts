import { describe, expect, test } from "bun:test";

import type { AgentsSnapshot, Heartbeat } from "@/lib/coord-reader";
import { compareCodecCards } from "./card-audit";
import { type CodecCardCapture, captureCodecCards } from "./card-capture";
import type { CodecScene } from "./contracts";

const NOW = "2026-09-25T05:00:00.000Z";

function row(overrides: Partial<Heartbeat> = {}): Heartbeat {
  return {
    instance_id: "native-1",
    v3_instance_id: "inst-1",
    name: "Ada",
    last_heartbeat: NOW,
    files_touched: [],
    activity: "working",
    task_state: "active",
    age_seconds: 0,
    task: "Build Codec",
    task_state_updated_at: NOW,
    ledger_state: "live",
    ...overrides,
  };
}

function authority(active: Heartbeat[], terminal: Heartbeat[] = []): AgentsSnapshot {
  return {
    active,
    stale: [],
    terminal,
    claims: [],
    meta: {
      scanned_dir: "/tmp",
      count: active.length,
      invalid: [],
      stale_threshold_seconds: 300,
      read_state: { ok: true },
    },
  };
}

function capture(): CodecCardCapture {
  return {
    captured_at: NOW,
    scene_generated_at: NOW,
    cards: [
      {
        instance_id: "native-1",
        display_name: "Ada",
        task: "Build Codec",
        presence: "online",
        activity: "working",
        lifecycle: "active",
        ledger_state: "live",
        updated_at: NOW,
      },
    ],
  };
}

describe("Codec card snapshot comparison", () => {
  test("captures the scene fields actually driving the cards", () => {
    const scene = {
      generated_at: NOW,
      panels: [
        {
          instance_id: "native-1",
          identity: { display_name: "Ada", task: { value: "Build Codec" } },
          presence: { value: "online" },
          activity: { value: "working" },
          lifecycle: { value: "active" },
          ledger_state: { value: "live" },
          updated_at: NOW,
        },
      ],
    } as unknown as CodecScene;
    expect(captureCodecCards(scene, NOW)).toEqual(capture());
  });

  test("matches an aliased, fresh authoritative agent", () => {
    const report = compareCodecCards(capture(), authority([row()]), NOW);
    expect(report.findings).toEqual([]);
    expect(report.summary).toEqual({ checked: 1, mismatches: 0, unverified: 0 });
  });

  test("flags a card retained after its ledger generation ended", () => {
    const report = compareCodecCards(
      capture(),
      authority([], [row({ ledger_state: "terminal" })]),
      NOW,
    );
    expect(report.findings).toMatchObject([
      { field: "card", known: "terminal", severity: "mismatch" },
    ]);
  });

  test("reports individual state differences and a missing active card", () => {
    const changed = row({ activity: "idle", task: "Review Codec", task_state: "done" });
    const missing = row({ instance_id: "native-2", v3_instance_id: "inst-2", name: "Bea" });
    const report = compareCodecCards(capture(), authority([changed, missing]), NOW);
    expect(report.findings.map((finding) => finding.field)).toEqual([
      "activity",
      "task",
      "lifecycle",
      "card",
    ]);
  });

  test("marks unsupported comparisons unverified instead of inventing a mismatch", () => {
    const snapshot = authority([]);
    snapshot.meta.read_state = { ok: false, reason: "ledger unavailable" };
    const report = compareCodecCards(capture(), snapshot, NOW);
    expect(report.summary).toEqual({ checked: 0, mismatches: 0, unverified: 1 });
    expect(report.findings[0]?.explanation).toBe("ledger unavailable");
  });

  test("marks remote cards unverified even when local authority is healthy", () => {
    const remoteCapture = capture();
    remoteCapture.cards = remoteCapture.cards.map((card) => ({ ...card, machine: "remote" }));
    const report = compareCodecCards(remoteCapture, authority([]), NOW);
    expect(report.summary).toEqual({ checked: 0, mismatches: 0, unverified: 1 });
    expect(report.findings[0]).toMatchObject({ field: "authority", severity: "unverified" });
  });

  test("keeps remote cards unverified when local authority fails", () => {
    const mixed = capture();
    mixed.cards.push({ ...mixed.cards[0]!, instance_id: "remote-1", machine: "remote" });
    const snapshot = authority([]);
    snapshot.meta.read_state = { ok: false, reason: "ledger unavailable" };
    const report = compareCodecCards(mixed, snapshot, NOW);
    expect(report.summary).toEqual({ checked: 0, mismatches: 0, unverified: 2 });
    expect(report.findings).toHaveLength(2);
  });

  test("a remote card cannot satisfy a missing local card with the same alias", () => {
    const remoteCapture = capture();
    remoteCapture.cards = remoteCapture.cards.map((card) => ({
      ...card,
      instance_id: "inst-1",
      machine: "remote",
    }));
    const report = compareCodecCards(remoteCapture, authority([row()]), NOW);
    expect(report.summary).toEqual({ checked: 0, mismatches: 1, unverified: 1 });
    expect(report.findings).toContainEqual(
      expect.objectContaining({ field: "card", known: "active" }),
    );
  });

  test("detects a task that was authoritatively cleared", () => {
    const report = compareCodecCards(
      capture(),
      authority([row({ task: null, task_updated_at: NOW })]),
      NOW,
    );
    expect(report.findings).toMatchObject([{ field: "task", card: "Build Codec", known: null }]);
  });

  test("detects a V3 task clear after its cache timestamp was removed", () => {
    const cleared = {
      ...row({ task: undefined, task_updated_at: null }),
      v3_task_state: "cleared",
    };
    const report = compareCodecCards(capture(), authority([cleared]), NOW);
    expect(report.findings).toMatchObject([{ field: "task", card: "Build Codec", known: null }]);
  });

  test("compares the trimmed task label the projector displays", () => {
    const report = compareCodecCards(capture(), authority([row({ task: "  Build Codec  " })]), NOW);
    expect(report.findings).toEqual([]);
  });

  test("does not mistake a missing task label for an authoritative clear", () => {
    const report = compareCodecCards(
      capture(),
      authority([row({ task: undefined, task_updated_at: null })]),
      NOW,
    );
    expect(report.findings).toEqual([]);
  });

  test("matches a local card keyed by the canonical alias", () => {
    const canonical = capture();
    canonical.cards[0]!.instance_id = "inst-1";
    expect(compareCodecCards(canonical, authority([row()]), NOW).findings).toEqual([]);
  });
});

test("detects a swapped name without rejecting an agent prefix or ID fallback", () => {
  const changed = compareCodecCards(capture(), authority([row({ name: "Bea" })]), NOW);
  expect(changed.findings).toMatchObject([{ field: "name", card: "Ada", known: "Bea" }]);
  for (const name of ["agent-Ada", "native-1", "inst-1", ""]) {
    expect(compareCodecCards(capture(), authority([row({ name })]), NOW).findings).toEqual([]);
  }
});

test("a duplicate under a different alias cannot mask a missing agent with the same name", () => {
  const cards = capture();
  cards.cards.push({ ...cards.cards[0]!, instance_id: "inst-1" });
  const absent = row({ instance_id: "native-2", v3_instance_id: "inst-2" });
  const result = compareCodecCards(cards, authority([row(), absent]), NOW);
  expect(result.summary).toEqual({ checked: 1, mismatches: 2, unverified: 0 });
  expect(result.findings).toMatchObject([
    { instance_id: "inst-1", field: "card", card: "duplicate" },
    { instance_id: "native-2", field: "card", known: "active" },
  ]);
});

test("joins a native card to a canonical-only terminal ledger record", () => {
  const ended = row({
    instance_id: "inst_native-1",
    v3_instance_id: undefined,
    ledger_state: "terminal",
  });
  const result = compareCodecCards(capture(), authority([], [ended]), NOW);
  expect(result.findings).toMatchObject([{ field: "card", known: "terminal" }]);
});

test("separates remote machines and local IDs before checking duplicates", () => {
  const mixed = capture();
  for (const machine of ["desktop", "laptop", "laptop"]) {
    mixed.cards.push({ ...mixed.cards[0]!, machine });
  }
  const result = compareCodecCards(mixed, authority([row()]), NOW);
  expect(result.summary).toEqual({ checked: 1, mismatches: 1, unverified: 3 });
  expect(result.findings.filter((item) => item.severity === "mismatch")).toMatchObject([
    { machine: "laptop", card: "duplicate" },
  ]);
});

test("an event-only card does not count as checked", () => {
  const result = compareCodecCards(capture(), authority([]), NOW);
  expect(result.summary).toEqual({ checked: 0, mismatches: 0, unverified: 1 });
  expect(result.findings[0]?.field).toBe("agent");
});

test("an old heartbeat cannot confirm that a card is still online", () => {
  const old = authority([]);
  old.stale.push(row({ age_seconds: old.meta.stale_threshold_seconds, activity: "idle" }));
  expect(compareCodecCards(capture(), old, NOW).findings).toMatchObject([
    { field: "presence", severity: "unverified" },
  ]);
});

test("failed reads cannot invent missing sessions or hide duplicates", () => {
  const cards = capture();
  cards.cards.push(cards.cards[0]!);
  const unavailable = authority([row({ instance_id: "other" })]);
  unavailable.meta.read_state = { ok: false, reason: "ledger unavailable" };
  const result = compareCodecCards(cards, unavailable, NOW);
  expect(result.summary).toEqual({ checked: 0, mismatches: 1, unverified: 2 });
  expect(result.findings.filter((item) => item.severity === "mismatch")).toMatchObject([
    { card: "duplicate" },
  ]);
});

test("activity comparisons explain a newer reading without suppressing the difference", () => {
  const checked = "2026-09-25T05:00:03.000Z";
  const report = compareCodecCards(
    capture(),
    authority([row({ activity: "needs_input", activity_updated_at: checked })]),
    checked,
  );
  expect(report.summary.mismatches).toBe(1);
  expect(report.findings[0]?.explanation).toContain("newer activity reading");
  expect(report.findings[0]?.known).toBe("needs-input");
});
