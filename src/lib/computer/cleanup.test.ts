import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserGuard } from "./browser-guard.ts";
import { ABANDONED_AFTER_MS, type CleanupDeps, sweepBrowserWork } from "./cleanup.ts";
import type { DesktopDriver, HostInfo } from "./types.ts";

type Presence = "live" | "done" | "gone" | "unknown";

let dir: string;
let clock: number;
let order: string[];
let front: number | undefined;
let tabCount: number | undefined;
let windowOpen: boolean | undefined;
let presence: Record<string, Presence>;
let mayRemain: number;

const host = (): HostInfo => ({ kind: "wsl", desktopStateDir: dir });
const guard = () => createBrowserGuard({ dir, now: () => clock });
const A = { id: "a", label: "agent-A", project: "/p" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browser-sweep-"));
  clock = Date.parse("2026-01-01T00:00:00Z");
  order = [];
  front = 900;
  tabCount = 1;
  windowOpen = true;
  presence = {};
  mayRemain = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function sweep() {
  const tabs = {
    id: "tabs",
    installedExecutable: () => "/x",
    endAgentWork: (_h: HostInfo, label: string, window?: string) => {
      order.push(`tabs ${label} ${window}`);
      return { lines: ["Closed 1 tab."], may_remain: mayRemain };
    },
  };
  const desk = {
    id: "desk",
    hasDaemon: false,
    installedExecutable: () => "/x",
    browserCalls: () => [],
    frontWindow: () => front,
    windowExists: () => windowOpen,
    closeGroupTabs: (_h: HostInfo, w: { window_id: number }, label: string, max: number) => {
      order.push(`lost ${w.window_id} ${label} ${max}`);
      tabCount = 1;
      return 1;
    },
    tabCount: () => tabCount,
    call: (_h: HostInfo, tool: string) => {
      order.push(tool);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    closeWindow: (_h: HostInfo, w: { window_id: number }) => {
      order.push(`window ${w.window_id}`);
      return true;
    },
  };
  const deps: CleanupDeps = {
    binName: "harn",
    drivers: [tabs, desk] as unknown as DesktopDriver[],
    browserGuard: guard,
    leaseDir: (d) => d,
    lease: { read: () => null },
    now: () => clock,
  };
  return sweepBrowserWork(deps, host(), (_project, id) => presence[id] ?? "unknown");
}

function open(owner = A, window_id = 55) {
  guard().recordWindow(owner, { pid: 7, window_id, session: owner.label, holds_tabs: true });
}

describe("closing the browser work of ended sessions (ADR 0308)", () => {
  test("an agent that declared its work done is closed at once, tabs before the window", () => {
    open();
    presence.a = "done";
    expect(sweep()?.map((o) => o.state)).toEqual(["closed"]);
    expect(order).toEqual(["tabs agent-A open", "end_session", "window 55"]);
    expect(guard().owners()).toEqual([]);
    expect(guard().list()).toEqual([]);
  });

  test("any other ended session keeps its window for the grace period", () => {
    open();
    presence.a = "gone";
    expect(sweep()).toMatchObject([{ state: "waiting", wait_ms: ABANDONED_AFTER_MS }]);
    clock += ABANDONED_AFTER_MS - 1;
    expect(sweep()).toMatchObject([{ state: "waiting", wait_ms: 1 }]);
    expect(order).toEqual([]);
    clock += 1;
    expect(sweep()?.[0]?.state).toBe("closed");
    expect(order).toContain("window 55");
  });

  test("a session that resumes starts the clock again", () => {
    open();
    presence.a = "gone";
    sweep();
    presence.a = "live";
    clock += ABANDONED_AFTER_MS;
    expect(sweep()?.[0]?.state).toBe("live");
    presence.a = "gone";
    expect(sweep()).toMatchObject([{ state: "waiting", wait_ms: ABANDONED_AFTER_MS }]);
    expect(order).toEqual([]);
  });

  test("live and unreadable sessions, and plain shells, are left alone", () => {
    open();
    guard().recordWindow(
      { id: "shell:me@pc", label: "shell-me" },
      { pid: 7, window_id: 60, session: "shell-me", holds_tabs: true },
    );
    for (const state of ["live", "unknown"] as const) {
      presence = { a: state, "shell:me@pc": "gone" };
      expect(sweep()?.map((o) => o.state)).toEqual([state]);
    }
    expect(order).toEqual([]);
    expect(guard().list()).toHaveLength(2);
  });

  test("a window the person has in front waits, and closes once it is behind", () => {
    open();
    presence.a = "done";
    front = 55;
    expect(sweep()?.[0]?.state).toBe("in_use");
    expect(order).toEqual([]);
    front = 900;
    expect(sweep()?.[0]?.state).toBe("closed");
  });

  test("a window with another tab, or one that cannot be read, stays open", () => {
    for (const count of [2, undefined]) {
      order = [];
      tabCount = count;
      open();
      presence.a = "done";
      const swept = sweep();
      expect(swept?.[0]?.lines?.join("\n")).toContain("may hold a tab the person opened");
      expect(order).not.toContain("window 55");
    }
  });

  test("a tab its driver lost is closed by its group name, and then the window (ADR 0309)", () => {
    open();
    presence.a = "done";
    tabCount = 2;
    mayRemain = 1;
    const swept = sweep();
    expect(order).toEqual(["tabs agent-A open", "lost 55 agent-A 1", "end_session", "window 55"]);
    expect(swept?.[0]?.lines).toContain("Closed 1 more tab of yours that the driver had lost.");
  });

  test("the unattended close also counts tabs in a window opened over the debugging port", () => {
    guard().recordWindow(A, { pid: 7, window_id: 55, session: "agent-A" });
    presence.a = "done";
    tabCount = 2;
    sweep();
    expect(order).not.toContain("window 55");
  });

  test("a window the person already closed is reported to the driver as gone", () => {
    open();
    presence.a = "done";
    windowOpen = false;
    tabCount = undefined;
    sweep();
    expect(order[0]).toBe("tabs agent-A gone");
  });

  test("tabs opened without a window of their own are closed too", () => {
    guard().recordOwner(A);
    presence.a = "done";
    expect(sweep()?.[0]?.state).toBe("closed");
    expect(order).toEqual(["tabs agent-A undefined"]);
  });

  test("a name reused by a live agent protects the tabs under that name", () => {
    open();
    open({ ...A, id: "b" }, 56);
    presence = { a: "done", b: "live" };
    expect(sweep()?.map((o) => o.state)).toEqual(["unknown", "live"]);
    expect(order).toEqual([]);
  });

  test("two sweeps never run at once, and a dead sweep's lock is broken", () => {
    open();
    presence.a = "done";
    mkdirSync(join(dir, "sweep.lock"));
    clock = Date.now();
    open();
    expect(sweep()).toBeNull();
    clock += 6 * 60_000;
    expect(sweep()?.[0]?.state).toBe("closed");
    expect(existsSync(join(dir, "sweep.lock"))).toBe(false);
  });
});
