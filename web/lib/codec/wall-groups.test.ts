import { expect, test } from "bun:test";
import type { CodecRelationship } from "./contracts";
import { wallGroups } from "./wall-groups";

function edge(from: string, to: string): CodecRelationship {
  return {
    relationship_id: from + to,
    from_instance_id: from,
    to_instance_id: to,
    kind: "shared-coordination",
    status: "active",
    provenance: "event",
  };
}

const agents = ["A", "B", "C", "D", "E"].map((instance_id) => ({
  instance_id,
  presence: {
    value: "online",
    observed_at: "now",
    provenance: "event",
    confidence: "high",
  } as const,
}));
test("a family follows its lead with stable sibling order and correct numbered seats", () => {
  const groups = wallGroups(agents, [edge("D", "C"), edge("D", "A"), edge("A", "E")]);
  expect(groups.map((g) => [g.panel.instance_id, g.parentSeat, g.children])).toEqual([
    ["B", undefined, 0],
    ["D", undefined, 2],
    ["A", 2, 1],
    ["E", 3, 0],
    ["C", 2, 0],
  ]);
});
test("a stale, missing or circular link cannot swallow or revive a card", () => {
  const groups = wallGroups(
    [
      ...agents,
      {
        ...agents[0]!,
        instance_id: "Z",
        presence: { ...agents[0]!.presence, value: "unknown" as const },
      },
    ],
    [edge("Z", "A"), edge("missing", "B"), edge("A", "B"), edge("B", "A"), edge("D", "D")],
  );
  expect(groups.map((g) => g.panel.instance_id)).toEqual(["A", "B", "C", "D", "E", "Z"]);
  expect(groups.map((g) => g.parentSeat)).toEqual([
    undefined,
    1,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
