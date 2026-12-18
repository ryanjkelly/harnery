import { describe, expect, test } from "bun:test";

import type { CodecPanelScene, CodecRelationship } from "./contracts";
import { summarizeCodecTeam } from "./team-summary";

function panel(instanceId: string, name: string, machine?: string): CodecPanelScene {
  return {
    instance_id: instanceId,
    identity: { display_name: name },
    presence: { value: "online" },
    activity: { value: "working" },
    lifecycle: { value: "active" },
    ...(machine ? { machine } : {}),
  } as CodecPanelScene;
}

describe("summarizeCodecTeam", () => {
  test("live totals count blocked agents independently of dependency links and ignore stale activity", () => {
    const working = panel("1", "Working");
    const blocked = panel("2", "Blocked", "peer");
    blocked.activity.value = "needs-input";
    blocked.lifecycle.value = "blocked";
    const stale = panel("3", "Stale", "peer");
    stale.presence.value = "unknown";
    const ended = panel("4", "Ended");
    ended.presence.value = "offline";
    ended.activity.value = "needs-input";
    ended.lifecycle.value = "blocked";
    const summary = summarizeCodecTeam({
      panels: [working, blocked, stale, ended],
      relationships: [],
    });
    expect(summary).toMatchObject({
      online: 2,
      working: 1,
      needs_input: 1,
      blocked: 1,
      local_agents: 2,
      remote_agents: 2,
      dependencies: { blocked: 0 },
    });
  });

  test("machine lanes retain the card order across heartbeat changes and duplicate names", () => {
    const panels = [panel("10", "Ada"), panel("2", "Ada"), panel("1", "Ada 2")];
    for (const order of [panels, [...panels].reverse()]) {
      const summary = summarizeCodecTeam({ panels: order, relationships: [] });
      expect(summary.machines[0]?.panels.map((candidate) => candidate.instance_id)).toEqual([
        "2",
        "10",
        "1",
      ]);
    }
  });

  test("groups local and remote panels while preserving evidence-backed relationship states", () => {
    const panels = [
      panel("l-1", "Patty"),
      panel("r-2", "Kelly", "studio-mac"),
      panel("r-1", "Joe", "studio-mac"),
    ];
    const relationships: CodecRelationship[] = [
      {
        relationship_id: "delegation",
        from_instance_id: "l-1",
        to_instance_id: "r-1",
        kind: "shared-coordination",
        status: "active",
        provenance: "event",
      },
      {
        relationship_id: "wait",
        from_instance_id: "r-1",
        to_instance_id: "r-2",
        kind: "dependency",
        status: "waiting",
        provenance: "projection",
      },
    ];

    const summary = summarizeCodecTeam({ panels, relationships });
    expect(summary.local_agents).toBe(1);
    expect(summary.remote_agents).toBe(2);
    expect(summary.machines.map((machine) => machine.label)).toEqual([
      "this machine",
      "studio-mac",
    ]);
    expect(summary.machines[1]?.panels.map((candidate) => candidate.identity.display_name)).toEqual(
      ["Joe", "Kelly"],
    );
    expect(summary.delegated).toBe(1);
    expect(summary.dependencies).toEqual({ active: 0, waiting: 1, blocked: 0 });
    expect(
      summarizeCodecTeam({ panels, relationships, local_machine: "ryan-desktop" }).machines.map(
        (machine) => machine.label,
      ),
    ).toEqual(["ryan-desktop", "studio-mac"]);
  });

  test("drops relationships whose endpoint is not visible", () => {
    const summary = summarizeCodecTeam({
      panels: [panel("visible", "Patty")],
      relationships: [
        {
          relationship_id: "expired",
          from_instance_id: "visible",
          to_instance_id: "gone",
          kind: "dependency",
          status: "blocked",
          provenance: "event",
        },
      ],
    });

    expect(summary.relationships).toEqual([]);
    expect(summary.dependencies.blocked).toBe(0);
  });
});
