import { describe, expect, test } from "bun:test";
import { normalize } from "node:path";
import { Command } from "commander";
import type { EmitContext } from "../../src/commander.ts";
import {
  type PickCommandDeps,
  registerPickCommand,
  sessionHomeFor,
} from "../../src/commands/devtools-pick.ts";
import type { DevtoolName, DevtoolsReport } from "../../src/lib/devtools.ts";
import type { RouteInstance } from "../../src/lib/usage-route.ts";

const NOW = Date.parse("2026-12-04T11:00:00Z");
const LATER = "2026-12-05T07:00:00Z";

interface Capture {
  emit: EmitContext;
  text: string[];
  data: unknown[];
  errors: { code: string }[];
}

function capture(): Capture {
  const out: Capture = {
    text: [],
    data: [],
    errors: [],
    emit: {
      config() {},
      data: (v) => out.data.push(v),
      rows() {},
      text: (v) => out.text.push(v),
      file() {},
      error: (e) => out.errors.push(e as { code: string }),
      log() {},
      setExitCode() {},
    },
  };
  return out;
}

function report(tool: DevtoolName): DevtoolsReport {
  const account = (id: string, store: string, weekly: number) => ({
    id,
    email: `${id}@example.com`,
    org: null,
    plan: null,
    rateLimitTier: null,
    loggedIn: true,
    authExpiresAt: null,
    stores: [{ kind: "claude-dir" as const, path: store, loggedIn: true, authExpiresAt: null }],
    source: "direct" as const,
    sourceDetail: null,
    stale: false,
    asOf: null,
    quota: [{ window: "weekly", usedPercent: weekly, resetsAt: LATER }],
    usage: null,
    spend: null,
    credits: null,
    resets: null,
    notes: [],
  });
  return {
    generatedAt: "2026-12-04T10:59:00Z",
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
          account("personal", "/h/.claude_personal", 93),
          account("work", "/h/.claude_work", 0),
        ],
      },
    ],
  };
}

const INSTANCES: RouteInstance[] = [
  {
    id: "claudeAgent",
    displayName: "Claude (Personal)",
    tool: "claude-code",
    enabled: true,
    home: "/h/.claude_personal",
    email: null,
    wrapper: false,
  },
  {
    id: "claudeAgent_work",
    displayName: "Claude (Work)",
    tool: "claude-code",
    enabled: true,
    home: "/h/.claude_work",
    email: null,
    wrapper: false,
  },
];

async function run(args: string[], deps: Partial<PickCommandDeps> = {}) {
  const out = capture();
  const saved: DevtoolsReport[] = [];
  const reads: [DevtoolName, boolean][] = [];
  const program = new Command().exitOverride();
  const parent = program.command("devtools");
  registerPickCommand(parent, out.emit, {
    readReport: async (tool, live) => {
      reads.push([tool, live]);
      return report(tool);
    },
    instances: () => INSTANCES,
    limitHits: () => [],
    saveSnapshot: (r) => saved.push(r),
    env: { CLAUDE_CONFIG_DIR: "/h/.claude_personal" },
    home: "/h",
    now: () => NOW,
    ...deps,
  });
  await program.parseAsync(["node", "harn", "devtools", "pick", ...args]);
  return { out, saved, reads };
}

describe("devtools pick", () => {
  test("does not suggest a sibling that hit a limit after the account reading", async () => {
    const deps: PickCommandDeps = {
      limitHits: () => [
        {
          tool: "claude-code",
          accountId: "work",
          pool: "account",
          hitAt: "2026-12-04T10:57:00Z",
          resetsAt: LATER,
          resetEstimated: false,
          source: "test",
        },
      ],
    };
    const args = ["--family", "claude", "--format", "json"];
    expect((await run(args, deps)).out.data[0]).toMatchObject({ action: "stay" });
    const fresh = report("claude-code");
    fresh.tools[0]!.accounts[1]!.asOf = "2026-12-04T10:58:00Z";
    deps.readReport = async () => fresh;
    expect((await run(args, deps)).out.data[0]).toMatchObject({ action: "switch" });
    fresh.tools[0]!.accounts[1]!.stale = true;
    expect((await run(args, deps)).out.data[0]).toMatchObject({ action: "stay" });
  });

  test("suggests the sibling instance and saves the snapshot", async () => {
    const { out, saved, reads } = await run(["--family", "claude", "--format", "json"]);
    expect(reads).toEqual([["claude-code", true]]);
    expect(saved).toHaveLength(1);
    const data = out.data[0] as {
      action: string;
      best: { instanceId: string };
      current: { instanceId: string };
    };
    expect(data.action).toBe("switch");
    expect(data.best.instanceId).toBe("claudeAgent_work");
    expect(data.current.instanceId).toBe("claudeAgent");
  });

  test("the table marks the session's account", async () => {
    const { out } = await run(["--family", "claude"]);
    const text = out.text.join("\n");
    expect(text).toContain(
      "Switch: start the next helper batch on Claude (Work) (`claudeAgent_work`)",
    );
    expect(text).toMatch(/you → Claude \(Personal\)\s+7% left/);
  });

  test("names the account to use next when a batch should go elsewhere", async () => {
    const expiring = report("claude-code");
    const [personal, work] = expiring.tools[0]!.accounts;
    personal!.quota = [{ window: "weekly", usedPercent: 88, resetsAt: "2026-12-04T14:31:00Z" }];
    work!.quota = [{ window: "weekly", usedPercent: 20, resetsAt: "2026-12-10T09:00:00Z" }];
    const readReport = async () => expiring;
    const nextLine =
      "Other work, including one or two short helpers: use Claude (Personal) (`claudeAgent`) next.";
    for (const env of [{ CLAUDE_CONFIG_DIR: "/h/.claude_personal" }, {}]) {
      const { out } = await run(["--family", "claude"], { readReport, env });
      const text = out.text.join("\n");
      expect(text).toMatch(/start the next helper batch on Claude \(Work\)/i);
      expect(text).toContain(nextLine);
      expect(text).toContain("12% left on its weekly limit, which resets in 3h 31m. A large batch");
    }
    const stay = await run(["--family", "claude"], {
      readReport,
      env: { CLAUDE_CONFIG_DIR: "/h/.claude_work" },
    });
    expect(stay.out.text.join("\n")).toContain(nextLine);
    // One answer for both questions needs no second line.
    expect((await run(["--family", "claude"])).out.text.join("\n")).not.toContain("Other work");
  });

  test("--no-api reads local figures and saves nothing", async () => {
    const { reads, saved } = await run(["--family", "claude", "--no-api", "--format", "json"]);
    expect(reads).toEqual([["claude-code", false]]);
    expect(saved).toHaveLength(0);
  });

  test("--instance wins over the environment", async () => {
    const { out } = await run([
      "--family",
      "claude",
      "--instance",
      "claudeAgent_work",
      "--format",
      "json",
    ]);
    expect((out.data[0] as { action: string }).action).toBe("stay");
  });

  test("rejects an unknown family", async () => {
    const { out } = await run(["--family", "llama"]);
    expect(out.errors[0]?.code).toBe("bad_family");
  });

  test("sessionHomeFor only claims an account inside that family's agent", () => {
    expect(sessionHomeFor("claude", { CLAUDE_CONFIG_DIR: "/x" }, "/h")).toBe("/x");
    expect(sessionHomeFor("claude", { CLAUDECODE: "1" }, "/h")).toBe(normalize("/h/.claude"));
    expect(sessionHomeFor("claude", {}, "/h")).toBeNull();
    expect(sessionHomeFor("codex", { CODEX_HOME: "/c" }, "/h")).toBe("/c");
    expect(sessionHomeFor("gemini", {}, "/h")).toBeNull();
  });
});
