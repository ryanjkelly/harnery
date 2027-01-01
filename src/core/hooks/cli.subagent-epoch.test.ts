import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { recordLiveClaimChangeV3, recordLiveTaskChangeV3 } from "../agents/live-authority-v3.ts";
import { evaluateClaim } from "../agents/rules/claim-conflict.ts";
import { readHeartbeat } from "../agents/state/heartbeat-writer.ts";
import { readLiveCoordinationRow } from "../agents/state/live-coordination-view.ts";
import { initializeEventLedgerV3, rotateOversizedEventLedgerV3 } from "../events/v3/bootstrap.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import { readHookProducerStateV3 } from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";

const ENTRY = resolve(import.meta.dir, "cli.ts");
const PARENT = "parent-session";
const PEER = "peer-session";
const CHILD = "child-agent";
const FILE = "src/being-edited.ts";
const TASK = "Edit one file";
const roots: string[] = [];

// Each scenario starts several processes against a durable ledger.
setDefaultTimeout(120_000);

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root, 30_000);
});

/** A Claude Code parent with a task, a claim and a running subagent. */
function claudeCode() {
  const root = mkdtempSync(join(tmpdir(), "harn-hook-subagent-epoch-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery", "active"), { recursive: true });
  mkdirSync(join(root, ".harnery", "pid-map"), { recursive: true });
  writeFileSync(join(root, ".harnery", ".lock"), "");
  const epoch = {
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
  };
  initializeEventLedgerV3(epoch);

  const env: NodeJS.ProcessEnv = { ...process.env, HARNERY_COORD_ROOT_OVERRIDE: root };
  for (const key of Object.keys(env)) {
    if (
      /^(CLAUDE|CURSOR|CODEX|ANTIGRAVITY|OPENCODE|T3CODE)_/.test(key) ||
      (/^HARNERY_/.test(key) && key !== "HARNERY_COORD_ROOT_OVERRIDE")
    ) {
      delete env[key];
    }
  }
  const hook = (event: string, payload: Record<string, unknown> = {}) => {
    const result = spawnSync(process.execPath, [ENTRY, event, "--adapter", "claude-code"], {
      input: JSON.stringify({ session_id: PARENT, cwd: root, ...payload }),
      cwd: root,
      encoding: "utf8",
      env,
    });
    expect({ event, status: result.status }).toEqual({ event, status: 0 });
  };
  const child = { agent_id: CHILD, agent_type: "general-purpose" };

  hook("session-start", { source: "startup" });
  hook("session-start", { session_id: PEER, source: "startup" });
  hook("user-prompt-submit", { prompt: "go" });
  const owner = {
    coordRoot: root,
    owner: PARENT,
    nativeSessionId: PARENT,
    adapter: "claude-code" as const,
  };
  recordLiveTaskChangeV3({ ...owner, task: TASK });
  recordLiveClaimChangeV3({ ...owner, operation: "acquired", path: FILE });
  hook("sub-agent-start", child);

  return {
    root,
    hook,
    child,
    name: readHeartbeat(root, PARENT)?.name,
    replaceEpoch: (how: "left behind" | "reopened") => {
      // An approved replacement leaves every session for its own next signal.
      if (how === "left behind") {
        initializeEventLedgerV3({
          ...epoch,
          approvalRecordId: "fixture-replacement",
          replacement: { kind: "approved", command: "initialize_force_new_epoch" },
        });
        return;
      }
      // Called directly, a rotation reopens sessions without carrying their
      // work. So does an automatic one for a parent silent past ten minutes.
      expect(rotateOversizedEventLedgerV3(root, { thresholdBytes: 1 }).state).toBe("rotated");
      expect(readLiveCoordinationRow(root, PARENT)?.files_touched).toEqual([]);
    },
    peerClaim: () =>
      evaluateClaim(root, { rule: "claim", instance_id: PEER, session_id: PEER, path: FILE }),
  };
}

describe("a Claude Code parent whose first signal in a new epoch is its subagent's", () => {
  test.each([
    ["sub-agent-stop", "left behind"],
    ["sub-agent-stop", "reopened"],
    ["sub-agent-start", "left behind"],
    ["sub-agent-start", "reopened"],
  ] as const)("%s keeps the work of a parent that was %s", (first, how) => {
    const s = claudeCode();
    expect(s.name).toBeTruthy();
    const before = readHeartbeat(s.root, PARENT)?.v3_generation_id;
    s.replaceEpoch(how);

    s.hook(first, s.child);

    const held = {
      name: s.name,
      task: TASK,
      files_touched: [FILE],
      native_session_id: PARENT,
    };
    expect(readHookProducerStateV3(s.root, "claude-code", PARENT)?.instance_id).toBe(
      `inst_${PARENT}`,
    );
    expect(readLiveCoordinationRow(s.root, PARENT)).toMatchObject(held);
    expect(readLiveCoordinationRow(s.root, PARENT)?.v3_generation_id).not.toBe(before!);
    s.hook("session-start", { session_id: PEER, source: "resume" });
    expect(s.peerClaim()).toMatchObject({ allow: false, rule: "claim.authority_conflict" });

    // The parent's own next signal continues that session.
    s.hook("user-prompt-submit", { prompt: "continue" });
    expect(readLiveCoordinationRow(s.root, PARENT)).toMatchObject(held);
    const events = readLedgerV3(s.root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "coord.claim_changed")).toHaveLength(1);
    expect(readLedgerV3(s.root)).toMatchObject({ complete: true, diagnostics: [] });
  });
});
