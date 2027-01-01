import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { codexWindowsBridgeCheck, hookRunsChecks } from "../../commands/doctor.ts";
import { verifyProcessGeneration } from "../agents/state/proc-start.ts";
import {
  clearHookRunMarker,
  findUnfinishedHookRuns,
  hookRunMarkerDir,
  hookStartToken,
  writeHookRunMarker,
} from "./run-markers.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});
function makeRoot(config?: string): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-hook-runs-"));
  mkdirSync(join(root, ".harnery"), { recursive: true });
  if (config) writeFileSync(join(root, ".harnery", "config.jsonc"), config);
  roots.push(root);
  return root;
}

const T0 = Date.parse("2026-10-05T10:00:00.000Z");
const dead = { isAlive: () => false };
const alive = { isAlive: () => true };
const LATER = T0 + 60_000;
const run = (adapter: string, event: string, pid: number) => ({
  adapter,
  event,
  pid,
  timeout_sec: 20,
});
const counts = (root: string, probe = {}) =>
  findUnfinishedHookRuns(root, LATER, undefined, probe).map((r) => [r.adapter, r.count]);

describe("hook run markers", () => {
  test("a completed run leaves no marker", () => {
    const root = makeRoot();
    const path = writeHookRunMarker(root, {
      event: "pre-tool-use",
      adapter: "codex",
      pid: 4242,
      timeout_sec: 20,
    });
    expect(path && existsSync(path)).toBe(true);
    clearHookRunMarker(path);
    expect(readdirSync(hookRunMarkerDir(root))).toEqual([]);
  });

  test("a killed run is reported once it outlives its timeout plus grace", () => {
    const root = makeRoot();
    writeHookRunMarker(
      root,
      { event: "pre-tool-use", adapter: "codex", pid: 1, timeout_sec: 20 },
      new Date(T0),
    );
    writeHookRunMarker(
      root,
      { event: "pre-tool-use", adapter: "codex", pid: 2, timeout_sec: 20 },
      new Date(T0),
    );
    writeHookRunMarker(
      root,
      { event: "stop", adapter: "codex", pid: 3, timeout_sec: 20 },
      new Date(T0),
    );
    expect(findUnfinishedHookRuns(root, T0 + 40_000, undefined, dead)).toEqual([]);
    expect(findUnfinishedHookRuns(root, LATER, undefined, dead)).toEqual([
      {
        adapter: "codex",
        count: 3,
        events: [
          { event: "pre-tool-use", count: 2 },
          { event: "stop", count: 1 },
        ],
        latest: "2026-10-05T10:00:00.000Z",
      },
    ]);
  });

  test("a live process past its timeout and runs outside the window are not counted", () => {
    const root = makeRoot();
    writeHookRunMarker(
      root,
      { event: "stop", adapter: "codex", pid: 7, timeout_sec: 20 },
      new Date(T0),
    );
    expect(findUnfinishedHookRuns(root, T0 + 60_000, undefined, alive)).toEqual([]);
    expect(findUnfinishedHookRuns(root, T0 + 25 * 3600_000, undefined, dead)).toEqual([]);
  });

  test("runs are grouped by the adapter that started them", () => {
    const root = makeRoot();
    writeHookRunMarker(root, run("codex", "session-end", 1), new Date(T0));
    writeHookRunMarker(root, run("antigravity", "stop", 2), new Date(T0));
    writeHookRunMarker(root, run("antigravity", "pre-tool-use", 3), new Date(T0 + 1));
    expect(counts(root, dead)).toEqual([
      ["antigravity", 2],
      ["codex", 1],
    ]);
  });

  test("a live PID counts only when its start token shows another process", () => {
    const root = makeRoot();
    writeHookRunMarker(root, run("codex", "stop", 7), new Date(T0), () => "l1.100");
    const now = (token: string | null) => ({
      ...alive,
      verify: (pid: number, recorded: string | undefined) =>
        verifyProcessGeneration(pid, recorded, () => token),
    });
    expect(counts(root, now("l1.200"))).toEqual([["codex", 1]]);
    expect(counts(root, now("l1.100"))).toEqual([]);
    expect(counts(root, now(null))).toEqual([]);
  });

  test("a marker without a start token falls back to whether the PID is alive", () => {
    const root = makeRoot();
    mkdirSync(hookRunMarkerDir(root), { recursive: true });
    // The name and fields older releases wrote.
    writeFileSync(
      join(hookRunMarkerDir(root), `${process.pid}-stop.json`),
      JSON.stringify({ ...run("codex", "stop", process.pid), started_at: new Date(T0) }),
    );
    expect(counts(root)).toEqual([]);
    expect(counts(root, dead)).toEqual([["codex", 1]]);
  });

  test("a run that reuses a PID leaves the killed run's marker in place", () => {
    const root = makeRoot();
    const killed = writeHookRunMarker(root, run("codex", "stop", 7), new Date(T0));
    const next = writeHookRunMarker(root, run("codex", "stop", 7), new Date(T0));
    expect(next).not.toBe(killed);
    clearHookRunMarker(next);
    expect(counts(root, dead)).toEqual([["codex", 1]]);
  });

  test("the start token is never read through a subprocess", () => {
    const previous = process.env.HARNERY_PID_PROBE;
    process.env.HARNERY_PID_PROBE = "ps";
    try {
      expect(hookStartToken(process.pid)).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.HARNERY_PID_PROBE;
      else process.env.HARNERY_PID_PROBE = previous;
    }
    if (process.platform === "linux") {
      expect(verifyProcessGeneration(process.pid, hookStartToken(process.pid))).toBe("same");
    }
  });

  test("a token that cannot be read does not stop the marker", () => {
    const root = makeRoot();
    writeHookRunMarker(root, run("codex", "stop", 7), new Date(T0), () => null);
    expect(counts(root, dead)).toEqual([["codex", 1]]);
  });

  test("markers older than a week are pruned on the next write", () => {
    const root = makeRoot();
    const old = writeHookRunMarker(root, {
      event: "stop",
      adapter: "codex",
      pid: 8,
      timeout_sec: 20,
    });
    const eightDaysAgo = (Date.now() - 8 * 24 * 3600_000) / 1000;
    utimesSync(old!, eightDaysAgo, eightDaysAgo);
    const kept = writeHookRunMarker(root, run("codex", "stop", 9));
    expect(readdirSync(hookRunMarkerDir(root))).toEqual([basename(kept!)]);
  });

  test("a missing marker directory reads as none", () => {
    expect(findUnfinishedHookRuns(makeRoot())).toEqual([]);
  });
});

describe("doctor checks", () => {
  test("hook runs warn once per adapter, under that adapter's name", () => {
    const root = makeRoot();
    writeHookRunMarker(root, run("codex", "pre-tool-use", 1), new Date(T0));
    writeHookRunMarker(root, run("antigravity", "pre-tool-use", 2), new Date(T0));
    const checks = hookRunsChecks(root, LATER, dead);
    expect(checks.map((c) => [c.name, c.severity])).toEqual([
      ["antigravity:hook runs", "warn"],
      ["codex:hook runs", "warn"],
    ]);
    expect(checks[1]!.detail).toContain("1 hook run started but never finished");
    expect(checks[1]!.detail).toContain("pre-tool-use ×1");
    expect(hookRunsChecks(makeRoot(), T0, dead)).toEqual([]);
    expect(hookRunsChecks(null)).toEqual([]);
  });

  test("only a Codex pre-tool-use run is said to leave a tool unchecked", () => {
    const detail = (adapter: string, event: string) => {
      const root = makeRoot();
      writeHookRunMarker(root, run(adapter, event, 1), new Date(T0));
      return hookRunsChecks(root, LATER, dead)[0]!.detail;
    };
    expect(detail("codex", "pre-tool-use")).toContain("may have skipped Harnery's checks");
    expect(detail("codex", "session-end")).not.toContain("checks");
    expect(detail("antigravity", "pre-tool-use")).not.toContain("checks");
  });

  test("codex:Windows hook route reports the opt-in and an invalid value", () => {
    expect(codexWindowsBridgeCheck(makeRoot())).toBeNull();
    const on = codexWindowsBridgeCheck(
      makeRoot('{ "hooks": { "codexWindowsBridge": { "entryPoint": "codex-wsl-hook" } } }'),
    );
    expect(on?.severity).toBe("ok");
    expect(on?.detail).toContain("codex-wsl-hook");
    const bad = codexWindowsBridgeCheck(
      makeRoot('{ "hooks": { "codexWindowsBridge": { "entryPoint": "a;b" } } }'),
    );
    expect(bad?.severity).toBe("warn");
  });
});
