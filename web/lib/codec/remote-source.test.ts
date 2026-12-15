import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readRemotePanels, readRemotePresence } from "./remote-source";

const NOW = new Date("2026-08-16T12:00:00.000Z");

let root: string;

function writeBlob(machine: string, blob: unknown): void {
  const dir = path.join(root, "presence", "remote");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${machine}.json`), JSON.stringify(blob));
}

function agent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instance_id: "remote-1",
    name: "Quentin",
    task: "Review round-4 fixes",
    activity: "working",
    task_state: "active",
    last_heartbeat: "2026-08-16T11:59:30.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "codec-remote-"));
});

describe("readRemotePanels", () => {
  test("a fresh blob renders labeled online panels with projection provenance", () => {
    writeBlob("rk-machine", {
      v: 1,
      machine: "rk-machine",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [agent()],
    });
    const panels = readRemotePanels(NOW, root);
    expect(panels).toHaveLength(1);
    const p = panels[0];
    if (!p) throw new Error("panel missing");
    expect(p.machine).toBe("rk-machine");
    expect(p.remote_source?.relay).toMatchObject({
      value: { state: "fresh", age_ms: 20_000 },
      provenance: "projection",
    });
    expect(p.identity.display_name).toBe("Quentin");
    expect(p.presence).toMatchObject({
      value: "online",
      provenance: "projection",
      confidence: "medium",
    });
    expect(p.activity.value).toBe("working");
    expect(p.lifecycle).toMatchObject({ value: "active", confidence: "medium" });
    expect(p.expression.value).toBe("neutral");
    expect(p.character.pack_id).toBe("fallback-neutral");
  });

  test("keeps reported runtime settings separate from relay freshness and rejects invalid fields", () => {
    const runtime = {
      event_id: "evt_runtime",
      observed_at: "2026-08-16T09:00:00.000Z",
      model: "claude-opus-5-5",
      model_provider: "anthropic",
      harness_version: "2.1.0",
      effort: "xhigh",
      speed: "standard",
    };
    const codec = { schema_version: 1, observed_at: "2026-08-16T11:59:35.000Z", runtime };
    writeBlob("peer", {
      v: 1,
      machine: "peer",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [
        agent({ platform: "claude-code", codec }),
        agent({ instance_id: "legacy", platform: "claude-code" }),
        agent({
          instance_id: "bad",
          platform: "claude-code",
          codec: {
            ...codec,
            runtime: {
              ...runtime,
              model: "/private/file",
              model_provider: "private",
              speed: "secret text",
              effort: "a".repeat(129),
              harness_version: {},
              prompt: "private",
            },
          },
        }),
        agent({
          instance_id: "future",
          platform: "claude-code",
          codec: { ...codec, runtime: { ...runtime, observed_at: "2026-08-17T09:00:00.000Z" } },
        }),
        agent({
          instance_id: "cursor",
          platform: "cursor",
          codec: {
            ...codec,
            runtime: { ...runtime, model: "gpt-5-high-fast", effort: undefined, speed: undefined },
          },
        }),
      ],
    });
    const [current, legacy, bad, future, cursor] = readRemotePanels(NOW, root);
    expect(current?.runtime).toEqual({
      value: {
        harness: "claude-code",
        model: runtime.model,
        model_provider: "anthropic",
        harness_version: "2.1.0",
        effort: "xhigh",
        speed: "standard",
      },
      observed_at: runtime.observed_at,
      confidence: "medium",
      provenance: "projection",
      evidence_event_ids: ["evt_runtime"],
    });
    for (const panel of [legacy, bad, future]) {
      expect(panel?.runtime?.value).toEqual({
        harness: "claude-code",
        model: null,
        effort: null,
        speed: null,
      });
      expect(panel?.runtime?.evidence_event_ids).toBeUndefined();
    }
    expect(cursor?.runtime?.value).toMatchObject({ effort: "high", speed: "fast" });
  });

  test("renders only validated remote Codec digest fields", () => {
    writeBlob("rk-machine", {
      v: 1,
      machine: "rk-machine",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [
        agent({
          codec: {
            schema_version: 1,
            observed_at: "2026-08-16T11:59:35.000Z",
            operation: {
              category: "test",
              label: "Testing",
              event_id: "evt_remote_open",
              observed_at: "2026-08-16T11:59:32.000Z",
            },
            context: {
              used_percent: 88,
              confidence: "exact",
              event_id: "evt_remote_context",
              observed_at: "2026-08-16T11:59:31.000Z",
            },
            recent_actions: [
              {
                category: "edit",
                outcome: "ok",
                event_id: "evt_remote_action",
                observed_at: "2026-08-16T11:59:30.000Z",
                secret: "must not cross",
              },
            ],
          },
        }),
      ],
    });
    const panel = readRemotePanels(NOW, root)[0];
    expect(panel?.operation).toMatchObject({
      value: { category: "test", label: "Testing", state: "active" },
      provenance: "projection",
      evidence_event_ids: ["evt_remote_open"],
    });
    expect(panel?.expression).toMatchObject({
      value: "verifying",
      provenance: "projection",
      confidence: "medium",
      evidence_event_ids: ["evt_remote_open"],
    });
    expect(panel?.context_band.value).toBe("low");
    expect(panel?.context_usage?.value).toEqual({ used_percent: 88, remaining_percent: 12 });
    expect(panel?.remote_source?.digest).toMatchObject({
      value: { state: "fresh", age_ms: 25_000 },
      observed_at: "2026-08-16T11:59:35.000Z",
    });
    expect(panel?.recent_actions).toEqual([
      {
        category: "edit",
        outcome: "ok",
        event_id: "evt_remote_action",
        observed_at: "2026-08-16T11:59:30.000Z",
      },
    ]);
  });

  test("remote portraits track the current operation, ignoring text outside the digest", () => {
    const observed_at = "2026-08-16T11:59:55.000Z";
    const cases = [
      ["research", "Researching", "curious"],
      ["edit", "Editing files", "building"],
      ["coordinate", "Coordinating", "coordinating"],
      ["other", "Working", "focused"],
    ] as const;
    writeBlob("peer", {
      v: 1,
      machine: "peer",
      published_at: observed_at,
      agents: cases.map(([category, label]) =>
        agent({
          instance_id: category,
          task: "Plan the build",
          codec: {
            schema_version: 1,
            observed_at,
            operation: {
              category,
              label,
              event_id: `evt_${category}`,
              observed_at,
              intent: "Compare notes",
            },
          },
        }),
      ),
    });
    const panels = readRemotePanels(NOW, root);
    expect(panels.map((p) => p.expression.value)).toEqual(cases.map(([, , cue]) => cue));
    expect(panels.every((p) => !p.focus_bubble && p.attention.value === "none")).toBe(true);
  });

  test("recent successes and errors light only live, working portraits and expire at source time", () => {
    const observed_at = "2026-08-16T11:59:55.000Z";
    const success = { category: "test", outcome: "ok", event_id: "evt_ok", observed_at };
    const error = { ...success, outcome: "error", event_id: "evt_error" };
    const codec = { schema_version: 1, observed_at, recent_actions: [success] };
    writeBlob("peer", {
      v: 1,
      machine: "peer",
      published_at: observed_at,
      agents: [
        agent({ instance_id: "success", codec }),
        agent({ instance_id: "error", codec: { ...codec, recent_actions: [error] } }),
        agent({ instance_id: "blocked", task_state: "blocked", codec }),
        agent({ instance_id: "idle", activity: "idle", task_state: "done", codec }),
        agent({
          instance_id: "stale",
          codec: { ...codec, observed_at: "2026-08-16T11:54:00.000Z" },
        }),
        agent({
          instance_id: "old",
          codec: {
            ...codec,
            recent_actions: [{ ...success, observed_at: "2026-08-16T11:40:00.000Z" }],
          },
        }),
      ],
    });
    const panels = readRemotePanels(NOW, root);
    expect(panels.map((p) => p.expression.value)).toEqual([
      "celebrating",
      "investigating",
      "blocked",
      "neutral",
      "neutral",
      "neutral",
    ]);
    expect(panels[0]?.attention).toMatchObject({
      value: "completion",
      evidence_event_ids: ["evt_ok"],
      expires_at: "2026-08-16T12:00:03.000Z",
    });
    expect(panels[1]?.attention).toMatchObject({
      value: "friction",
      evidence_event_ids: ["evt_error"],
      expires_at: "2026-08-16T12:04:55.000Z",
    });
    expect(panels.slice(2).every((p) => p.attention.value === "none")).toBe(true);
    const later = readRemotePanels(new Date("2026-08-16T12:00:06.000Z"), root);
    expect(later[0]?.attention.value).toBe("none");
    expect(later[1]?.attention.value).toBe("friction");
  });

  test("current operations require live activity and a valid digest while explicit waits survive idle", () => {
    const observed_at = "2026-08-16T11:59:35.000Z";
    const operation = { category: "test", label: "Testing", event_id: "evt_test", observed_at };
    const codec = { schema_version: 1, observed_at, operation };
    writeBlob("peer", {
      v: 1,
      machine: "peer",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [
        agent({ instance_id: "idle", activity: "idle", codec }),
        agent({
          instance_id: "stale",
          codec: { ...codec, observed_at: "2026-08-16T11:54:00.000Z" },
        }),
        agent({ instance_id: "unknown", last_heartbeat: "2026-08-16T11:55:00.000Z", codec }),
        agent({
          instance_id: "wait",
          activity: "needs_input",
          codec: {
            ...codec,
            operation: { ...operation, category: "coordinate", label: "Waiting" },
          },
        }),
        agent({
          instance_id: "long-wait",
          activity: "idle",
          codec: {
            ...codec,
            operation: {
              ...operation,
              category: "coordinate",
              label: "Waiting",
              observed_at: "2026-08-16T11:57:00.000Z",
            },
          },
        }),
      ],
    });
    const panels = readRemotePanels(NOW, root);
    expect(panels.filter((panel) => panel.operation).map((panel) => panel.instance_id)).toEqual([
      "wait",
      "long-wait",
    ]);
    expect(panels[1]?.remote_source?.digest?.value.state).toBe("stale");
    expect(panels[2]?.presence.value).toBe("unknown");
    expect(panels.map((p) => p.expression.value)).toEqual([
      "neutral",
      "neutral",
      "dormant",
      "waiting",
      "dormant",
    ]);
    expect(panels[3]?.attention.value).toBe("input");
    expect(panels[4]?.attention.value).toBe("none");
  });

  test("malformed receipt times, future clocks and arbitrary operation labels cannot create live cues", () => {
    const observed_at = "2026-08-16T11:59:35.000Z";
    const future = "2026-08-17T11:59:35.000Z";
    const operation = { category: "test", label: "Testing", event_id: "evt_test", observed_at };
    const codec = { schema_version: 1, observed_at, operation };
    writeBlob("future", { v: 1, machine: "future", published_at: future, agents: [agent()] });
    writeBlob("peer", {
      v: 1,
      machine: "peer",
      published_at: observed_at,
      agents: [
        agent({ instance_id: "future", last_heartbeat: future, codec }),
        agent({ instance_id: "clock", codec: { ...codec, observed_at: future } }),
        agent({
          instance_id: "malformed",
          codec: {
            ...codec,
            operation: { ...operation, observed_at: "missing" },
            context: { used_percent: 77, confidence: "exact", event_id: "evt_context" },
          },
        }),
        agent({
          instance_id: "untrusted",
          codec: { ...codec, operation: { ...operation, label: "private tool input" } },
        }),
      ],
    });
    const { machines, panels } = readRemotePresence(NOW, root);
    expect(machines.map((row) => row.machine)).toEqual(["peer"]);
    expect(panels[0]?.presence.value).toBe("unknown");
    expect(panels[1]?.remote_source?.digest).toBeUndefined();
    expect(panels[2]?.context_usage).toBeUndefined();
    expect(panels.some((panel) => panel.operation)).toBe(false);
    expect(panels.every((panel) => ["neutral", "dormant"].includes(panel.expression.value))).toBe(
      true,
    );
    expect(JSON.stringify(panels)).not.toContain("private tool input");
  });

  test("an aging blob degrades presence; an old one drops the machine", () => {
    writeBlob("aging", {
      v: 1,
      machine: "aging",
      published_at: "2026-08-16T11:55:00.000Z", // 5 min: past fresh, before drop
      agents: [agent({ instance_id: "remote-2" })],
    });
    writeBlob("gone", {
      v: 1,
      machine: "gone",
      published_at: "2026-08-16T11:45:00.000Z", // 15 min: dropped
      agents: [agent({ instance_id: "remote-3" })],
    });
    const panels = readRemotePanels(NOW, root);
    expect(panels.map((p) => p.instance_id)).toEqual(["remote-2"]);
    expect(panels[0]?.presence.value).toBe("unknown");
    expect(panels[0]?.expression.value).toBe("dormant");
    expect(panels[0]?.remote_source?.relay.value.state).toBe("aging");
    const fleet = readRemotePresence(NOW, root);
    expect(fleet.machines).toEqual([
      {
        machine: "aging",
        state: "aging",
        age_ms: 300_000,
        observed_at: "2026-08-16T11:55:00.000Z",
        visible_agent_count: 1,
      },
      {
        machine: "gone",
        state: "offline",
        age_ms: 900_000,
        observed_at: "2026-08-16T11:45:00.000Z",
        visible_agent_count: 0,
      },
    ]);
  });

  test("a stale per-agent heartbeat inside a fresh blob is not online", () => {
    writeBlob("rk-machine", {
      v: 1,
      machine: "rk-machine",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [agent({ last_heartbeat: "2026-08-16T11:40:00.000Z" })],
    });
    expect(readRemotePanels(NOW, root)[0]?.presence.value).toBe("unknown");
  });

  test("unknown blob versions and malformed files fail closed; empty cache is empty", () => {
    expect(readRemotePanels(NOW, root)).toEqual([]);
    writeBlob("v2", {
      v: 2,
      machine: "v2",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [agent()],
    });
    const dir = path.join(root, "presence", "remote");
    writeFileSync(path.join(dir, "junk.json"), "{not json");
    expect(readRemotePanels(NOW, root)).toEqual([]);
    expect(readRemotePresence(NOW, root).machines).toEqual([]);
  });

  test("skips malformed agent rows without losing valid agents or machine counts", () => {
    writeBlob("rk-machine", {
      v: 1,
      machine: "rk-machine",
      published_at: "2026-08-16T11:59:40.000Z",
      agents: [null, false, 42, "invalid", [], {}, agent(), agent({ instance_id: "remote-2" })],
    });

    const presence = readRemotePresence(NOW, root);
    expect(presence.panels.map((panel) => panel.instance_id)).toEqual(["remote-1", "remote-2"]);
    expect(presence.machines).toMatchObject([
      { machine: "rk-machine", state: "fresh", visible_agent_count: 2 },
    ]);
  });
});
