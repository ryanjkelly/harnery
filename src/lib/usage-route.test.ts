import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DevtoolsReport, QuotaWindow } from "./devtools.ts";
import {
  accountRoom,
  adviseRoute,
  headlessAccounts,
  instanceAccount,
  loadRouteAccounts,
  type RouteAccount,
  type RouteInstance,
  readRouteSnapshot,
  readT3Instances,
  routeAccountsOf,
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
  const personal = acct("personal", ["/h/.claude_personal"], [q("5h", 8, SOON), q("weekly", 93)]);
  const work = acct("work", ["/h/.claude", "/h/.claude_work"], [q("5h", 0, SOON), q("weekly", 0)]);
  const instances = [
    inst("claudeAgent_log", "/h/.claude_personal", { wrapper: true }),
    inst("claudeAgent", "/h/.claude_personal"),
    inst("claudeAgent_work", "/h/.claude_work"),
  ];

  test("switches a tight session to the sibling with room, naming the plain instance", () => {
    const a = adviseRoute({
      family: "claude",
      accounts: [personal, work],
      instances,
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.action).toBe("switch");
    expect(a.current?.instanceId).toBe("claudeAgent");
    expect(a.best?.instanceId).toBe("claudeAgent_work");
    expect(a.candidates.map((c) => c.instanceId)).toEqual(["claudeAgent_work", "claudeAgent"]);
  });

  test("stays when the session's account is not tight", () => {
    const a = adviseRoute({
      family: "claude",
      accounts: [personal, work],
      instances,
      currentHome: "/h/.claude_work",
      now: NOW,
    });
    expect(a.action).toBe("stay");
  });

  test("stays when the sibling is not clearly better", () => {
    const close = acct("work", ["/h/.claude_work"], [q("weekly", 84)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [personal, close],
      instances,
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.action).toBe("stay");
    expect(a.reason).toContain("gap");
  });

  test("stays when every account is tight", () => {
    const tight = acct("work", ["/h/.claude_work"], [q("5h", 90, SOON), q("weekly", 10)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [personal, tight],
      instances,
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.action).toBe("stay");
    expect(a.reason).toContain("tight");
  });

  test("a sibling that is not tight beats a tight one with slightly more left", () => {
    const tightShort = acct("short", ["/h/.claude_short"], [q("5h", 82, SOON), q("weekly", 10)]);
    const easy = acct("easy", ["/h/.claude_easy"], [q("weekly", 83)]);
    const spent = acct("personal", ["/h/.claude_personal"], [q("weekly", 99)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [spent, tightShort, easy],
      instances: [
        ...instances,
        inst("claudeAgent_short", "/h/.claude_short"),
        inst("claudeAgent_easy", "/h/.claude_easy"),
      ],
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.best?.instanceId).toBe("claudeAgent_easy");
    expect(a.action).toBe("switch");
  });

  test("picks an account with room without a known session account", () => {
    const a = adviseRoute({ family: "claude", accounts: [personal, work], instances, now: NOW });
    expect(a.action).toBe("pick");
    expect(a.best?.instanceId).toBe("claudeAgent_work");
  });

  // 12% left that resets in hours, beside 80% that is over pace with days to go.
  const expiring = acct(
    "personal",
    ["/h/.claude_personal"],
    [q("5h", 42, "2026-12-04T12:11:00Z"), q("weekly", 88, "2026-12-04T14:31:00Z")],
  );
  const roomy = acct(
    "work",
    ["/h/.claude_work"],
    [q("5h", 20, "2026-12-04T12:11:00Z"), q("weekly", 20, "2026-12-10T09:00:00Z")],
  );

  test("expiring allowance: next names it, a batch still goes where it fits", () => {
    const from = (currentHome: string | null) =>
      adviseRoute({
        family: "claude",
        accounts: [roomy, expiring],
        instances,
        currentHome,
        now: NOW,
      });
    const onExpiring = from("/h/.claude_personal");
    expect(onExpiring.action).toBe("switch");
    expect(onExpiring.best?.instanceId).toBe("claudeAgent_work");
    expect(onExpiring.next?.instanceId).toBe("claudeAgent");
    expect(onExpiring.next?.limit).toMatchObject({ window: "weekly", left: 12 });
    const onRoomy = from("/h/.claude_work");
    expect(onRoomy.action).toBe("stay");
    expect(onRoomy.next?.instanceId).toBe("claudeAgent");
    const elsewhere = from(null);
    expect(elsewhere.action).toBe("pick");
    expect(elsewhere.best?.instanceId).toBe("claudeAgent_work");
    expect(elsewhere.next?.instanceId).toBe("claudeAgent");
  });

  test("among accounts with room for a batch, the expiring one comes first", () => {
    const soon = acct("soon", ["/h/.claude_soon"], [q("weekly", 60, LATER)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [roomy, soon],
      instances: [...instances, inst("claudeAgent_soon", "/h/.claude_soon")],
      now: NOW,
    });
    expect(a.best?.instanceId).toBe("claudeAgent_soon");
    expect(a.next?.instanceId).toBe("claudeAgent_soon");
  });

  test("a switch skips a sibling inside the gap for one that clears it", () => {
    const current = acct(
      "personal",
      ["/h/.claude_personal"],
      [q("weekly", 88, "2026-12-10T09:00:00Z")],
    );
    const small = acct("small", ["/h/.claude_small"], [q("weekly", 80, SOON)]);
    const a = adviseRoute({
      family: "claude",
      accounts: [current, small, roomy],
      instances: [...instances, inst("claudeAgent_small", "/h/.claude_small")],
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.candidates[0]?.instanceId).toBe("claudeAgent_small");
    expect(a.action).toBe("switch");
    expect(a.best?.instanceId).toBe("claudeAgent_work");
  });

  test("next can be an account no provider instance uses, and is null for one account", () => {
    const a = adviseRoute({
      family: "claude",
      accounts: [roomy, { ...expiring, id: "loose", email: "loose@example.com", stores: ["/h/x"] }],
      instances,
      now: NOW,
    });
    expect(a.next).toMatchObject({ instanceId: null, displayName: "loose@example.com" });
    const alone = adviseRoute({ family: "claude", accounts: [roomy], instances, now: NOW });
    expect(alone.next).toBeNull();
  });

  test("ignores other families, signed-out accounts and disabled instances", () => {
    const codex = acct("cx", ["/h/.codex"], [q("weekly", 0)], { tool: "codex" });
    const out = acct("gone", ["/h/.claude_gone"], [q("weekly", 0)], { loggedIn: false });
    const a = adviseRoute({
      family: "claude",
      accounts: [personal, codex, out],
      instances: [
        ...instances,
        inst("gone", "/h/.claude_gone"),
        inst("claudeAgent_work2", "/h/.claude_work", { enabled: false }),
      ],
      currentHome: "/h/.claude_personal",
      now: NOW,
    });
    expect(a.candidates.map((c) => c.accountId)).toEqual(["personal"]);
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
            displayName: "Claude (Personal)",
            config: { homePath: "~/.claude_personal" },
          },
          claudeAgent_log: {
            driver: "claudeAgent",
            config: { homePath: "~/.claude_personal", launchArgs: "--settings x.json" },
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
      home: join(home, ".claude_personal"),
      wrapper: false,
      displayName: "Claude (Personal)",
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

  test("writeRouteSnapshot keeps a read time per tool and trims history", () => {
    writeRouteSnapshot(report("codex", "2026-12-04T10:20:00Z", 10), home);
    writeRouteSnapshot(report("claude-code", "2026-12-04T10:55:00Z", 40), home);
    // The Claude write must not freshen the older Codex entry.
    expect(readRouteSnapshot({ tool: "codex", home, now: NOW })).toBeNull();
    expect(readRouteSnapshot({ tool: "codex", home, now: NOW, maxAgeMs: 60 * 60_000 })?.at).toBe(
      "2026-12-04T10:20:00Z",
    );
    const claude = readRouteSnapshot({ tool: "claude-code", home, now: NOW });
    expect(claude?.at).toBe("2026-12-04T10:55:00Z");
    expect(claude?.accounts[0]?.quota).toEqual([
      { window: "weekly", usedPercent: 40, resetsAt: LATER },
    ]);
    expect(claude?.accounts[0]?.stores).toEqual(["/h/.a"]);
  });

  test("readRouteSnapshot refuses an old or malformed snapshot", () => {
    writeRouteSnapshot(report("claude-code", "2026-12-04T10:30:00Z", 40), home);
    const tool = "claude-code" as const;
    expect(readRouteSnapshot({ tool, home, now: NOW })).toBeNull();
    expect(readRouteSnapshot({ tool, home, now: NOW, maxAgeMs: 60 * 60_000 })).not.toBeNull();
    expect(readRouteSnapshot({ tool: "codex", home, now: NOW, maxAgeMs: 60 * 60_000 })).toBeNull();
    writeFileSync(routeSnapshotPath(home), "{not json");
    expect(readRouteSnapshot({ tool, home, now: NOW })).toBeNull();
  });
});

describe("headless accounts", () => {
  const instances = [
    inst("claudeAgent", "/h/.claude_admin"),
    inst("claudeAgent_log", "/h/.claude_admin", { wrapper: true }),
    inst("claudeAgent_ryan", "/h/.claude_ryan"),
    inst("claudeAgent_off", "/h/.claude_off", { enabled: false }),
  ];

  test("one entry per account with its credential directory, roomiest untight first", () => {
    const list = headlessAccounts({
      tool: "claude-code",
      accounts: [
        acct("admin", ["/h/.claude_admin"], [q("weekly", 98)]),
        acct("ryan", ["/h/.claude_ryan"], [q("5h", 30), q("weekly", 11)]),
        acct("off", ["/h/.claude_off"], [q("weekly", 0)]),
      ],
      instances,
      now: NOW,
    });
    expect(list.map((a) => [a.accountId, a.home, a.room?.left])).toEqual([
      ["ryan", "/h/.claude_ryan", 70],
      ["admin", "/h/.claude_admin", 2],
    ]);
  });

  test("unknown limits rank after room and before tight accounts; signed-out accounts drop", () => {
    const list = headlessAccounts({
      tool: "claude-code",
      accounts: [
        acct("admin", ["/h/.claude_admin"], [q("weekly", 90)]),
        acct("ryan", ["/h/.claude_ryan"], []),
      ],
      instances,
      now: NOW,
    });
    expect(list.map((a) => a.accountId)).toEqual(["ryan", "admin"]);
    expect(
      headlessAccounts({
        tool: "claude-code",
        accounts: [acct("ryan", ["/h/.claude_ryan"], [], { loggedIn: false })],
        instances,
      }),
    ).toEqual([]);
  });

  test("without a T3 instance an account falls back to its own store; instances stay preferred", () => {
    const list = headlessAccounts({
      tool: "claude-code",
      accounts: [
        acct("admin", ["/h/.claude_admin"], [q("weekly", 50)]),
        acct(
          "solo",
          [
            "keychain:Claude Code-credentials",
            "/h/.claude_solo",
            "/h/.cli-proxy-api/claude-x.json",
          ],
          [q("weekly", 20)],
        ),
        acct("win", ["/mnt/c/Users/x/.claude"], [q("weekly", 10)]),
        acct("proxy", ["/h/.cli-proxy-api/claude-y.json"], [q("weekly", 10)]),
      ],
      instances,
      now: NOW,
    });
    expect(list.map((a) => [a.accountId, a.home])).toEqual([
      ["solo", "/h/.claude_solo"],
      ["admin", "/h/.claude_admin"],
    ]);
  });

  test("a store inside a disabled instance's folder is never a fallback", () => {
    expect(
      headlessAccounts({
        tool: "claude-code",
        accounts: [acct("off", ["/h/.claude_off"], [q("weekly", 0)])],
        instances,
        now: NOW,
      }),
    ).toEqual([]);
  });

  test("Codex falls back to its CODEX_HOME store with no T3 Code at all", () => {
    const list = headlessAccounts({
      tool: "codex",
      accounts: [acct("cx", ["/h/.codex"], [q("weekly", 5)], { tool: "codex" })],
      instances: [],
      now: NOW,
    });
    expect(list.map((a) => [a.accountId, a.home])).toEqual([["cx", "/h/.codex"]]);
  });

  test("Antigravity falls back to the home above an ACP or standalone agy store", () => {
    const agy = { tool: "antigravity" as const };
    const t3Profile = "/h/.t3/userdata/providers/antigravity/abc";
    const list = headlessAccounts({
      tool: "antigravity",
      accounts: [
        acct("t3", [`${t3Profile}/antigravity-acp`], [q("weekly", 40)], agy),
        acct("acp", ["/h/.gemini/antigravity-acp"], [q("weekly", 30)], agy),
        acct("solo", ["/h/.gemini/antigravity-cli"], [q("weekly", 20)], agy),
        acct("odd", ["/h/elsewhere/antigravity-cli"], [q("weekly", 10)], agy),
      ],
      instances: [inst("antigravity_t3", t3Profile, agy)],
      now: NOW,
    });
    expect(list.map((a) => [a.accountId, a.home])).toEqual([
      ["solo", "/h"],
      ["acp", "/h/.gemini"],
      ["t3", t3Profile],
    ]);
  });

  test("a model-scoped limit counts only for that model", () => {
    const accounts = [
      acct("ryan", ["/h/.claude_ryan"], [q("weekly", 10), q("weekly · Fable", 100)]),
    ];
    expect(
      headlessAccounts({ tool: "claude-code", accounts, instances, now: NOW })[0]?.room?.left,
    ).toBe(90);
    expect(
      headlessAccounts({
        tool: "claude-code",
        accounts,
        instances,
        model: "fable-5.2",
        now: NOW,
      })[0]?.room?.left,
    ).toBe(0);
  });
});

describe("loadRouteAccounts", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "usage-route-load-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const report = (at: string): DevtoolsReport =>
    ({
      generatedAt: at,
      tools: [
        {
          tool: "codex",
          accounts: [
            {
              id: "c1",
              email: "c1@example.com",
              plan: null,
              loggedIn: true,
              stores: [{ path: "/h/.codex" }],
              quota: [q("weekly", 20)],
              stale: false,
            },
          ],
        },
      ],
    }) as unknown as DevtoolsReport;

  test("reads live when no snapshot exists, then reuses the fresh snapshot", async () => {
    let reads = 0;
    const readLive = async () => {
      reads++;
      return report(new Date(NOW).toISOString());
    };
    const first = await loadRouteAccounts({ tool: "codex", home, now: NOW, readLive });
    expect(first?.map((a) => a.id)).toEqual(["c1"]);
    const second = await loadRouteAccounts({ tool: "codex", home, now: NOW + 60_000, readLive });
    expect(second?.map((a) => a.id)).toEqual(["c1"]);
    expect(reads).toBe(1);
  });

  test("a failed live read falls back to an old snapshot, else null", async () => {
    const fail = async (): Promise<DevtoolsReport> => {
      throw new Error("offline");
    };
    expect(await loadRouteAccounts({ tool: "codex", home, readLive: fail })).toBeNull();
    writeRouteSnapshot(report("2026-01-01T00:00:00Z"), home);
    const old = await loadRouteAccounts({ tool: "codex", home, now: NOW, readLive: fail });
    expect(old?.map((a) => a.id)).toEqual(["c1"]);
  });
});

describe("Cursor limits", () => {
  test("billing-cycle usage becomes monthly, API and Auto windows", () => {
    const report = {
      generatedAt: "2026-12-05T06:00:00Z",
      tools: [
        {
          tool: "cursor",
          accounts: [
            {
              id: "cursor:u1",
              email: "u1@example.com",
              plan: "pro",
              loggedIn: true,
              stores: [{ path: "/h/.config/cursor/auth.json" }],
              quota: null,
              usage: {
                cycleStart: null,
                cycleEnd: "2026-12-09T13:00:00Z",
                totalPercentUsed: 21,
                apiPercentUsed: 100,
                firstPartyPercentUsed: 13,
                includedLimitCents: 7000,
              },
              stale: false,
            },
          ],
        },
      ],
    } as unknown as DevtoolsReport;
    expect(routeAccountsOf(report)[0]?.quota).toEqual([
      { window: "monthly", usedPercent: 21, resetsAt: "2026-12-09T13:00:00Z" },
      { window: "monthly · API", usedPercent: 100, resetsAt: "2026-12-09T13:00:00Z" },
      { window: "monthly · Auto", usedPercent: 13, resetsAt: "2026-12-09T13:00:00Z" },
    ]);
  });
});

describe("accountRoom with pools and limit hits", () => {
  const cursorQuota = [q("monthly", 40), q("monthly · API", 95), q("monthly · Auto", 10)];

  test("Cursor's API and Auto pools are not merged when the tool is known", () => {
    const api = accountRoom(cursorQuota, { tool: "cursor", model: "gemini-4", now: NOW });
    expect(api?.window).toBe("monthly · API");
    expect(api?.left).toBe(5);
    expect(api?.tight).toBe(true);
    const auto = accountRoom(cursorQuota, { tool: "cursor", model: "auto", now: NOW });
    expect(auto?.window).toBe("monthly");
    expect(auto?.left).toBe(60);
    expect(auto?.tight).toBe(false);
  });

  const hit = {
    tool: "claude-code" as const,
    accountId: "claude-code:a",
    pool: "fable" as const,
    hitAt: new Date(NOW - 60_000).toISOString(),
    resetsAt: SOON,
    resetEstimated: false,
    source: "test",
  };

  test("an active hit on a blocking pool is zero room until it resets", () => {
    const quota = [q("5h", 10), q("weekly · Fable", 20)];
    const base = { tool: "claude-code" as const, accountId: "claude-code:a", limitHits: [hit] };
    expect(accountRoom(quota, { ...base, model: "claude-fable", now: NOW })).toEqual({
      left: 0,
      window: "Fable",
      resetsAt: new Date(SOON).toISOString(),
      tight: true,
    });
    // The Fable hit leaves the rest of the account free.
    expect(accountRoom(quota, { ...base, model: "opus", now: NOW })?.left).toBe(90);
    // After the reset the figures apply again.
    expect(
      accountRoom(quota, { ...base, model: "claude-fable", now: Date.parse(SOON) })?.left,
    ).toBe(80);
    // Another account is unaffected.
    expect(
      accountRoom(quota, { ...base, accountId: "claude-code:b", model: "claude-fable", now: NOW })
        ?.left,
    ).toBe(80);
  });

  test("a hit applies even when the account reports no figures", () => {
    const room = accountRoom(null, {
      tool: "claude-code",
      accountId: "claude-code:a",
      model: "fable",
      limitHits: [{ ...hit, pool: "account" }],
      now: NOW,
    });
    expect(room?.left).toBe(0);
    expect(room?.window).toBe("account");
  });

  test("a reading taken after the hit that still shows room supersedes it", () => {
    const quota = [q("weekly · Fable", 20)];
    const opts = {
      tool: "claude-code" as const,
      accountId: "claude-code:a",
      model: "fable",
      limitHits: [hit],
      now: NOW,
    };
    expect(accountRoom(quota, { ...opts, quotaReadAt: NOW })?.left).toBe(80);
    expect(accountRoom(quota, { ...opts, quotaReadAt: NOW - 3_600_000 })?.left).toBe(0);
  });

  test("headlessAccounts ranks an account with a hit as tight", () => {
    const accounts = [
      acct("claude-code:a", ["/h/a/.credentials.json"], [q("weekly", 10)]),
      acct("claude-code:b", ["/h/b/.credentials.json"], [q("weekly", 50)]),
    ];
    const instances = [inst("a", "/h/a"), inst("b", "/h/b")];
    const without = headlessAccounts({ tool: "claude-code", accounts, instances, now: NOW });
    expect(without.map((a) => a.accountId)).toEqual(["claude-code:a", "claude-code:b"]);
    const withHit = headlessAccounts({
      tool: "claude-code",
      accounts,
      instances,
      now: NOW,
      limitHits: [{ ...hit, pool: "account" }],
    });
    expect(withHit.map((a) => a.accountId)).toEqual(["claude-code:b", "claude-code:a"]);
    expect(withHit[1]?.room).toMatchObject({ left: 0, tight: true });
  });
});
