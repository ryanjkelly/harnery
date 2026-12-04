import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DevtoolsReport, QuotaWindow } from "./devtools.ts";
import {
  accountRoom,
  adviseRoute,
  instanceAccount,
  type RouteAccount,
  type RouteInstance,
  readRouteSnapshot,
  readT3Instances,
  routeSnapshotPath,
  scopeMatchesModel,
  windowDurationMs,
  writeRouteSnapshot,
} from "./usage-route.ts";

const NOW = Date.parse("2026-12-04T11:00:00Z");
const LATER = "2026-12-05T07:00:00Z";
const SOON = "2026-12-04T14:00:00Z";

function q(
  window: string,
  usedPercent: number | null,
  resetsAt: string | null = LATER,
): QuotaWindow {
  return { window, usedPercent, resetsAt };
}

function acct(
  id: string,
  stores: string[],
  quota: QuotaWindow[],
  extra: Partial<RouteAccount> = {},
): RouteAccount {
  return {
    tool: "claude-code",
    id,
    email: `${id}@example.com`,
    plan: null,
    loggedIn: true,
    stores,
    quota,
    stale: false,
    ...extra,
  };
}

function inst(id: string, home: string | null, extra: Partial<RouteInstance> = {}): RouteInstance {
  return {
    id,
    displayName: id,
    tool: "claude-code",
    enabled: true,
    home,
    email: null,
    wrapper: false,
    ...extra,
  };
}

describe("windows", () => {
  test("windowDurationMs reads labels", () => {
    expect(windowDurationMs("5h")).toBe(5 * 3_600_000);
    expect(windowDurationMs("5h · Claude/GPT")).toBe(5 * 3_600_000);
    expect(windowDurationMs("weekly · Fable")).toBe(7 * 24 * 3_600_000);
    expect(windowDurationMs("odd")).toBeNull();
  });

  test("scopeMatchesModel matches scope words in the model id", () => {
    expect(scopeMatchesModel("Fable", "claude-fable-5-2")).toBe(true);
    expect(scopeMatchesModel("Fable", "claude-opus-5-5")).toBe(false);
    expect(scopeMatchesModel("Claude/GPT", "claude-opus-5-5")).toBe(true);
    expect(scopeMatchesModel("Fable", undefined)).toBe(false);
  });
});

describe("accountRoom", () => {
  test("least left across unscoped limits; tight by the long threshold", () => {
    const room = accountRoom([q("5h", 8, SOON), q("weekly", 93), q("weekly · Fable", 53)], {
      now: NOW,
    });
    expect(room).toEqual({ left: 7, window: "weekly", resetsAt: LATER, tight: true });
  });

  test("a scoped limit counts only for its model", () => {
    const quota = [q("weekly", 20), q("weekly · Fable", 90)];
    expect(accountRoom(quota, { now: NOW })?.tight).toBe(false);
    const fable = accountRoom(quota, { now: NOW, model: "claude-fable-5-2" });
    expect(fable).toMatchObject({ left: 10, window: "weekly · Fable", tight: true });
  });

  test("short limits are tight at 80% used, long ones at 85%", () => {
    expect(accountRoom([q("5h", 80, SOON)], { now: NOW })?.tight).toBe(true);
    expect(accountRoom([q("5h", 79, SOON)], { now: NOW })?.tight).toBe(false);
    expect(accountRoom([q("weekly", 84)], { now: NOW })?.tight).toBe(false);
    expect(accountRoom([q("weekly", 85)], { now: NOW })?.tight).toBe(true);
  });

  test("a limit past its reset counts as refilled", () => {
    const room = accountRoom([q("5h", 99, "2026-12-04T10:00:00Z"), q("weekly", 30)], { now: NOW });
    expect(room).toMatchObject({ left: 70, window: "weekly", tight: false });
  });

  test("null without a reported percentage", () => {
    expect(accountRoom([q("weekly", null)], { now: NOW })).toBeNull();
    expect(accountRoom(null)).toBeNull();
  });
});

describe("adviseRoute", () => {
  const admin = acct("admin", ["/h/.claude_admin"], [q("5h", 8, SOON), q("weekly", 93)]);
  const ryan = acct("ryan", ["/h/.claude", "/h/.claude_ryan"], [q("5h", 0, SOON), q("weekly", 0)]);
  const instances = [
    inst("claudeAgent_sandboxlog", "/h/.claude_admin", { wrapper: true }),
    inst("claudeAgent", "/h/.claude_admin"),
    inst("claudeAgent_ryan", "/h/.claude_ryan"),
  ];

  test("switches a tight session to the sibling with room, naming the plain instance", () => {
    const a = adviseRoute({
      family: "claude",
      accounts: [admin, ryan],
      instances,
      currentHome: "/h/.claude_admin",
      now: NOW,
    });
    expect(a.action).toBe("switch");
    expect(a.current?.instanceId).toBe("claudeAgent");
    expect(a.best?.instanceId).toBe("claudeAgent_ryan");
    expect(a.candidates.map((c) => c.instanceId)).toEqual(["claudeAgent_ryan", "claudeAgent"]);
  });

  test("stays when the session's account is not tight", () => {
    const a = adviseRoute({
      family: "claude",
      accounts: [admin, ryan],
      instances,
      currentHome: "/h/.claude_ryan",
      now: NOW,
    });
    expect(a.action).toBe("stay");
  });

  test("stays when the sibling is not clearly better", () => {
    const close = acct("ryan", ["/h/.claude_ryan"], [q("weekly", 84)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [admin, close],
      instances,
      currentHome: "/h/.claude_admin",
      now: NOW,
    });
    expect(a.action).toBe("stay");
    expect(a.reason).toContain("gap");
  });

  test("stays when every account is tight", () => {
    const tight = acct("ryan", ["/h/.claude_ryan"], [q("5h", 90, SOON), q("weekly", 10)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [admin, tight],
      instances,
      currentHome: "/h/.claude_admin",
      now: NOW,
    });
    expect(a.action).toBe("stay");
    expect(a.reason).toContain("tight");
  });

  test("picks the roomiest without a known session account", () => {
    const a = adviseRoute({ family: "claude", accounts: [admin, ryan], instances, now: NOW });
    expect(a.action).toBe("pick");
    expect(a.best?.instanceId).toBe("claudeAgent_ryan");
  });

  test("ignores other families, signed-out accounts and disabled instances", () => {
    const codex = acct("cx", ["/h/.codex"], [q("weekly", 0)], { tool: "codex" });
    const out = acct("gone", ["/h/.claude_gone"], [q("weekly", 0)], { loggedIn: false });
    const a = adviseRoute({
      family: "claude",
      accounts: [admin, codex, out],
      instances: [
        ...instances,
        inst("gone", "/h/.claude_gone"),
        inst("claudeAgent_ryan2", "/h/.claude_ryan", { enabled: false }),
      ],
      currentHome: "/h/.claude_admin",
      now: NOW,
    });
    expect(a.candidates.map((c) => c.accountId)).toEqual(["admin"]);
    expect(a.action).toBe("stay");
  });

  test("resolves a session in a shadow home through its instance", () => {
    const agents = acct(
      "agents",
      ["/win/proxy/agents.json"],
      [q("5h", 95, SOON), q("weekly", 12)],
      {
        tool: "codex",
        email: "agents@example.com",
      },
    );
    const pro = acct("pro", ["/h/.codex"], [q("weekly", 17)], {
      tool: "codex",
      email: "pro@example.com",
    });
    const a = adviseRoute({
      family: "codex",
      accounts: [agents, pro],
      instances: [
        inst("codex", "/h/.codex", { tool: "codex" }),
        inst("codex_agents", "/h/.codex-t3/agents", { tool: "codex", email: "agents@example.com" }),
      ],
      currentHome: "/h/.codex-t3/agents",
      now: NOW,
    });
    expect(a.current?.instanceId).toBe("codex_agents");
    expect(a.action).toBe("switch");
    expect(a.best?.instanceId).toBe("codex");
  });
});

describe("T3 instances and snapshot", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "usage-route-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function jwt(claims: Record<string, unknown>): string {
    const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    return `${b({ alg: "none" })}.${b(claims)}.sig`;
  }

  test("readT3Instances resolves homes, emails and wrappers", () => {
    mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
    mkdirSync(join(home, ".codex-t3", "agents"), { recursive: true });
    writeFileSync(
      join(home, ".codex-t3", "agents", "auth.json"),
      JSON.stringify({ tokens: { id_token: jwt({ email: "agents@example.com" }) } }),
    );
    writeFileSync(
      join(home, ".t3", "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          claudeAgent: {
            driver: "claudeAgent",
            displayName: "Claude (Admin)",
            config: { homePath: "~/.claude_admin" },
          },
          claudeAgent_log: {
            driver: "claudeAgent",
            config: { homePath: "~/.claude_admin", launchArgs: "--settings x.json" },
          },
          claudeDefault: { driver: "claudeAgent", enabled: false },
          codex_agents: { driver: "codex", config: { shadowHomePath: "~/.codex-t3/agents" } },
          antigravity_work: { driver: "antigravity" },
          opencode: { driver: "opencode" },
        },
      }),
    );
    const list = readT3Instances(home);
    const byId = Object.fromEntries(list.map((i) => [i.id, i]));
    expect(Object.keys(byId).sort()).toEqual([
      "antigravity_work",
      "claudeAgent",
      "claudeAgent_log",
      "claudeDefault",
      "codex_agents",
    ]);
    expect(byId.claudeAgent).toMatchObject({
      home: join(home, ".claude_admin"),
      wrapper: false,
      displayName: "Claude (Admin)",
    });
    expect(byId.claudeAgent_log?.wrapper).toBe(true);
    expect(byId.claudeDefault).toMatchObject({ home: join(home, ".claude"), enabled: false });
    expect(byId.codex_agents).toMatchObject({
      home: join(home, ".codex-t3", "agents"),
      email: "agents@example.com",
    });
    const hash = createHash("sha256").update("antigravity_work").digest("hex");
    expect(byId.antigravity_work?.home).toBe(
      join(home, ".t3", "userdata", "providers", "antigravity", hash),
    );
  });

  test("readT3Instances is empty without T3 Code", () => {
    expect(readT3Instances(home)).toEqual([]);
  });

  test("instanceAccount matches an Antigravity store inside the instance folder", () => {
    const store = "/h/.t3/userdata/providers/antigravity/abc/antigravity-acp";
    const a = acct("g", [store], [], { tool: "antigravity" });
    expect(
      instanceAccount(
        inst("ag", "/h/.t3/userdata/providers/antigravity/abc", { tool: "antigravity" }),
        [a],
      ),
    ).toBe(a);
    expect(
      instanceAccount(
        inst("ag", "/h/.t3/userdata/providers/antigravity/abcd", { tool: "antigravity" }),
        [a],
      ),
    ).toBeNull();
  });

  function report(tool: "claude-code" | "codex", at: string, used: number): DevtoolsReport {
    return {
      generatedAt: at,
      windowDays: null,
      tools: [
        {
          tool,
          installed: true,
          loggedIn: true,
          account: null,
          plan: null,
          rateLimitTier: null,
          authExpiresAt: null,
          sessions: null,
          lastActivity: null,
          quota: null,
          tokensUsed: null,
          api: null,
          usage: null,
          spend: null,
          notes: [],
          accounts: [
            {
              id: `${tool}:a`,
              email: "a@example.com",
              org: null,
              plan: "team",
              rateLimitTier: null,
              loggedIn: true,
              authExpiresAt: null,
              stores: [{ kind: "claude-dir", path: "/h/.a", loggedIn: true, authExpiresAt: null }],
              source: "direct",
              sourceDetail: null,
              stale: false,
              asOf: at,
              quota: [
                {
                  window: "weekly",
                  usedPercent: used,
                  resetsAt: LATER,
                  recent: { ratePerHour: 1, lookbackMs: 1, sinceMs: 1, points: [[1, 2]] },
                },
              ],
              usage: null,
              spend: null,
              credits: null,
              resets: null,
              notes: [],
            },
          ],
        },
      ],
    };
  }

  test("writeRouteSnapshot trims history and keeps tools the report did not cover", () => {
    writeRouteSnapshot(report("codex", "2026-12-04T10:50:00Z", 10), home);
    writeRouteSnapshot(report("claude-code", "2026-12-04T10:55:00Z", 40), home);
    const snap = readRouteSnapshot({ home, now: NOW });
    expect(snap?.at).toBe("2026-12-04T10:55:00Z");
    expect(snap?.accounts.map((a) => a.tool).sort()).toEqual(["claude-code", "codex"]);
    const claude = snap?.accounts.find((a) => a.tool === "claude-code");
    expect(claude?.quota).toEqual([{ window: "weekly", usedPercent: 40, resetsAt: LATER }]);
    expect(claude?.stores).toEqual(["/h/.a"]);
  });

  test("readRouteSnapshot refuses an old or malformed snapshot", () => {
    writeRouteSnapshot(report("claude-code", "2026-12-04T10:30:00Z", 40), home);
    expect(readRouteSnapshot({ home, now: NOW })).toBeNull();
    expect(readRouteSnapshot({ home, now: NOW, maxAgeMs: 60 * 60_000 })).not.toBeNull();
    writeFileSync(routeSnapshotPath(home), "{not json");
    expect(readRouteSnapshot({ home, now: NOW })).toBeNull();
  });
});
