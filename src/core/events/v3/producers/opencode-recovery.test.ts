import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3, rotateOversizedEventLedgerV3 } from "../bootstrap.ts";
import { sha256V3 } from "../canonical.ts";
import type { EventV3 } from "../contract.ts";
import {
  liveInstanceIdV3,
  recordLiveDelegatedChildSessionV3,
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../live-routing.ts";
import { readLedgerV3 } from "../reader.ts";
import {
  PROMPT_DELIVERED_HOOK_V3,
  readHookProducerStateV3,
  recordApprovedSessionEndV3,
} from "./recorder.ts";

const SESSION = "ses_parent";
const CHILD = "ses_child";
const roots: string[] = [];
setDefaultTimeout(30_000);

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

/** One OpenCode session in a real active ledger, driven through the live route. */
function openCode() {
  const root = mkdtempSync(join(tmpdir(), "harnery-opencode-recovery-"));
  roots.push(root);
  const epoch = {
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
  };
  initializeEventLedgerV3(epoch);
  const route = () => {
    const resolved = resolveLiveEventLedgerRouteV3(root);
    if (resolved.state !== "v3") throw new Error("expected V3 route");
    return resolved;
  };
  const send = (
    eventName: string,
    payload: Record<string, unknown> = {},
    options: { owner?: string; hook_name?: string } = {},
  ) => {
    const full = { session_id: SESSION, ...payload };
    return recordLiveHookSignalV3({
      coordRoot: root,
      route: route(),
      eventName,
      payload: { ...full, raw: full },
      adapter: "opencode",
      instanceId: options.owner ?? SESSION,
      ...(options.hook_name ? { hook_name: options.hook_name } : {}),
    });
  };
  const prompt = (id: string) => send("user-prompt-submit", { turn_id: id, prompt: id });
  const delivered = (id: string) =>
    send("user-prompt-submit", { turn_id: id }, { hook_name: PROMPT_DELIVERED_HOOK_V3 });
  /** OpenCode's tool hooks name the assistant message, never the prompt. */
  const tool = (id: string) => {
    const call = { tool_use_id: id, tool_name: "Shell", turn_id: `assistant-${id}` };
    return [send("pre-tool-use", call), send("post-tool-use", call)];
  };
  const events = (): EventV3[] => {
    const ledger = readLedgerV3(root);
    expect(ledger).toMatchObject({ complete: true, diagnostics: [] });
    return ledger.events.map(({ event }) => event);
  };
  return {
    root,
    route,
    send,
    prompt,
    delivered,
    tool,
    events,
    types: () =>
      events()
        .map((event) => event.event_type)
        .filter((type) => /^(session|turn|tool)\./.test(type)),
    turns: (type: "turn.started" | "turn.completed" | "tool.requested" | "tool.completed") =>
      events().flatMap((event) =>
        event.event_type === type ? [(event.scope as { turn_id: string }).turn_id] : [],
      ),
    starts: () => events().filter((event) => event.event_type === "session.started"),
    /** A size rotation: carries the running turns over, and leaves idle sessions archived. */
    rotate: () =>
      expect(
        rotateOversizedEventLedgerV3(root, { thresholdBytes: 1, reanchor: "open_turns" }).state,
      ).toBe("rotated"),
    /** A replacement that carries nothing over, which is what a runtime refresh does. */
    replace: () =>
      expect(
        initializeEventLedgerV3({
          ...epoch,
          approvalRecordId: "fixture-replacement",
          replacement: { kind: "approved", command: "initialize_force_new_epoch" },
        }).archived_epoch,
      ).toBeDefined(),
    state: (session = SESSION) => readHookProducerStateV3(root, "opencode", session),
    diagnostics: () => {
      const dir = join(root, ".harnery/ledgers/v3/diagnostics");
      return existsSync(dir)
        ? readdirSync(dir)
            .map((name) => readFileSync(join(dir, name), "utf8"))
            .join("\n")
        : "";
    },
  };
}

describe("OpenCode turn attribution", () => {
  test("tool events join the prompt's turn, not the assistant message they name", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.tool("t1");
    s.send("stop");
    const [turn] = s.turns("turn.started");
    expect(s.turns("turn.started")).toHaveLength(1);
    expect(s.turns("tool.requested")).toEqual([turn!]);
    expect(s.turns("tool.completed")).toEqual([turn!]);
    expect(s.turns("turn.completed")).toEqual([turn!]);
    const done = s.events().find((event) => event.event_type === "turn.completed");
    expect(done?.payload.tool_call_count).toMatchObject({ state: "observed", value: 1 });
  });

  test("a prompt that joins the running turn neither closes nor replaces it", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    const open = s.state()?.current_turn_id;
    s.tool("t1");
    expect(s.prompt("msg-2").state).toBe("ignored");
    expect(s.delivered("msg-2").state).toBe("ignored");
    expect(s.state()?.current_turn_id).toBe(open);
    s.tool("t2");
    s.send("stop");
    expect(s.types().filter((type) => type.startsWith("turn."))).toEqual([
      "turn.started",
      "turn.completed",
    ]);
    expect(new Set(s.turns("tool.requested"))).toEqual(new Set([open!]));
  });

  test("a queued prompt opens its own turn when it is delivered", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    expect(s.prompt("msg-2").state).toBe("ignored");
    s.send("stop");
    expect(s.delivered("msg-2").state).toBe("recorded");
    s.tool("t2");
    s.send("stop");
    const started = s.turns("turn.started");
    expect(started).toHaveLength(2);
    expect(s.turns("turn.completed")).toEqual(started);
    expect(s.turns("tool.requested")).toEqual([started[1]!]);
  });

  test("a late delivery report does not reopen a turn that ended", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.send("stop");
    expect(s.delivered("msg-1").state).toBe("ignored");
    expect(s.state()?.current_turn_id).toBeUndefined();
    expect(s.turns("turn.started")).toHaveLength(1);
  });
});

describe("OpenCode session authority after an epoch rotation", () => {
  function idleThenRotated() {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.send("stop");
    s.rotate();
    return s;
  }

  test("the next prompt opens one derived generation and its own turn", () => {
    const s = idleThenRotated();
    expect(s.starts()).toHaveLength(0);
    expect(s.prompt("msg-2").state).toBe("recorded");
    expect(s.types()).toEqual(["session.started", "turn.started"]);
    expect(s.starts()[0]?.provenance.attestation).toBe("derived");
    s.tool("t1");
    s.send("stop");
    expect(s.starts()).toHaveLength(1);
    expect(s.turns("turn.completed")).toEqual(s.turns("turn.started"));
    expect(s.diagnostics()).not.toContain("missing_session_start");
  });

  test.each([
    "pre-tool-use",
    "post-tool-use",
    "stop",
  ] as const)("a first %s signal restores the session inside one turn", (signal) => {
    const s = idleThenRotated();
    s.send(signal, { tool_use_id: "t1", tool_name: "Shell", turn_id: "assistant-1" });
    expect(s.starts()).toHaveLength(1);
    expect(s.turns("turn.started")).toHaveLength(1);
    expect(s.diagnostics()).not.toContain("missing_session_start");
    if (signal !== "stop") s.send("stop");
    expect(s.turns("turn.completed")).toEqual(s.turns("turn.started"));
  });

  test.each(["rotate", "replace"] as const)("a %s between tool calls keeps the turn", (how) => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.tool("t1");
    const before = s.turns("turn.started");
    s[how]();
    s.tool("t2");
    s.delivered("msg-1");
    s.send("stop");
    expect(s.starts()).toHaveLength(1);
    const started = s.turns("turn.started");
    expect(started).toEqual(before);
    expect(s.turns("tool.requested")).toEqual(started);
    expect(s.turns("turn.completed")).toEqual(started);
  });

  test("a start that failed is recovered by the prompt, and its retry adds nothing", () => {
    const s = openCode();
    expect(s.prompt("msg-1").state).toBe("recorded");
    expect(s.send("session-start", { source: "resume" }).state).toBe("already_started");
    expect(s.starts()).toHaveLength(1);
    expect(s.turns("turn.started")).toHaveLength(1);
  });

  test("an ended session stays ended, in its own epoch and after a rotation", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.send("stop");
    const state = s.state()!;
    const route = s.route();
    expect(
      recordApprovedSessionEndV3({
        coordRoot: s.root,
        mode: route.mode,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        build_id: route.build_id,
        platform: "linux",
        reason: "approved_explicit_end",
        outcome: "succeeded",
        coordination_finalized: true,
      }).state,
    ).toBe("recorded");
    expect(s.prompt("msg-2").state).toBe("missing_session_start");
    s.rotate();
    for (const signal of ["user-prompt-submit", "pre-tool-use", "stop"]) {
      expect(s.send(signal, { tool_use_id: "t", tool_name: "Shell" }).state).toBe(
        "missing_session_start",
      );
    }
    expect(s.starts()).toHaveLength(0);
    // Only the adapter's own start can open it again.
    expect(s.send("session-start", { source: "resume" }).state).toBe("recorded");
  });

  test("an unreadable archived state does not strand a live session", () => {
    const s = idleThenRotated();
    const archives = join(s.root, ".harnery/ledgers/v3-archives");
    const dir = join(archives, readdirSync(archives)[0]!, "private-producers/opencode");
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")))
      writeFileSync(join(dir, name), "{}");
    expect(s.prompt("msg-2").state).toBe("recorded");
    expect(s.diagnostics()).toContain("archived_producer_state_unreadable");
  });
});

describe("OpenCode child sessions after an epoch rotation", () => {
  const childTool = { session_id: CHILD, tool_use_id: "c1", tool_name: "Shell" };
  const childOf = { agent_id: CHILD, parent_session_id: SESSION };

  function withChild() {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    const payload = { session_id: SESSION, parent_session_id: SESSION, subagent_id: CHILD };
    const started = s.send("sub-agent-start", payload);
    if (started.state !== "recorded" || started.event.event_type !== "agent.started") {
      throw new Error("child start was not recorded");
    }
    recordLiveDelegatedChildSessionV3({
      coordRoot: s.root,
      route: s.route(),
      parentEvent: started.event,
      payload: { ...payload, raw: payload },
      adapter: "opencode",
    });
    expect(s.state(CHILD)?.parent_session_id).toBe(s.state()?.session_id);
    return s;
  }

  test("a child tool with no parent in its payload keeps the archived parent", () => {
    const s = withChild();
    // Its own turn had ended, so the rotation leaves it in the archive.
    s.send("stop", { session_id: CHILD }, { owner: CHILD });
    s.rotate();
    expect(s.starts()).toHaveLength(1);
    expect(s.send("pre-tool-use", childTool, { owner: CHILD }).state).toBe("recorded");
    expect(s.state(CHILD)?.parent_session_id).toBe(s.state()!.session_id);
  });

  test("a child that names its parent is linked to it, without an archive", () => {
    const s = openCode();
    s.send("session-start");
    s.prompt("msg-1");
    s.send("pre-tool-use", { ...childTool, ...childOf }, { owner: CHILD });
    expect(s.state(CHILD)?.parent_session_id).toBe(s.state()!.session_id);
    expect(s.state(CHILD)?.instance_id).toBe(liveInstanceIdV3(CHILD));
  });

  test("a child whose parent is unknown is refused, not recorded as a top-level session", () => {
    const s = openCode();
    const result = s.send("pre-tool-use", { ...childTool, agent_id: CHILD }, { owner: CHILD });
    expect(result.state).toBe("missing_session_start");
    expect(s.starts()).toHaveLength(0);
  });

  test("a child stop that names no child opens nothing", () => {
    const s = openCode();
    const result = s.send("sub-agent-stop", { session_id: CHILD }, { owner: CHILD });
    expect(result.state).toBe("missing_session_start");
    expect(s.starts()).toHaveLength(0);
  });
});
