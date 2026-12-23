import { describe, expect, test } from "bun:test";
import type { CoordinationGenerationViewV3 } from "../../events/v3/coordination-view.ts";
import { agentPresence, CRASHED_AFTER_MS, presenceInView } from "./agent-presence.ts";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const row = (over: Partial<CoordinationGenerationViewV3>) =>
  ({
    instance_id: "inst_a",
    phase: "live",
    started_at: at(9_000_000),
    last_observed_at: at(0),
    ...over,
  }) as CoordinationGenerationViewV3;
const view = (
  live: CoordinationGenerationViewV3[],
  ended: CoordinationGenerationViewV3[] = [],
) => ({
  instances: Object.fromEntries(live.map((g) => [g.instance_id, g])),
  terminal_generations: Object.fromEntries(ended.map((g, i) => [`g${i}`, g])),
});

describe("agent presence", () => {
  test("a session without a recorded end is live until it is quiet and has no process", () => {
    const old = view([row({ last_observed_at: at(CRASHED_AFTER_MS + 1) })]);
    expect(presenceInView(view([row({})]), "inst_a", NOW, () => false)).toBe("live");
    expect(presenceInView(old, "inst_a", NOW, () => true)).toBe("live");
    expect(presenceInView(old, "inst_a", NOW, () => false)).toBe("gone");
  });

  test("an ended session is done only when its last run declared that", () => {
    const first = row({ phase: "terminal", lifecycle_state: "done", started_at: at(5_000) });
    const second = row({ phase: "terminal", lifecycle_state: "active", started_at: at(1_000) });
    expect(presenceInView(view([], [first]), "inst_a", NOW, () => false)).toBe("done");
    expect(presenceInView(view([], [first, second]), "inst_a", NOW, () => false)).toBe("gone");
    expect(presenceInView(view([]), "inst_a", NOW, () => false)).toBe("gone");
  });

  test("a resumed session is live whatever its earlier run declared", () => {
    const ended = row({ phase: "terminal", lifecycle_state: "done" });
    expect(presenceInView(view([row({})], [ended]), "inst_a", NOW, () => false)).toBe("live");
  });

  test("a project without records is unknown", () => {
    expect(agentPresence("/nonexistent-project", "a", NOW)).toBe("unknown");
  });
});
