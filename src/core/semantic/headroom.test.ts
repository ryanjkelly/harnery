import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { recordLimitHit } from "../../lib/usage/limit-hits.ts";
import { type RouteAccount, routeSnapshotPath } from "../../lib/usage-route.ts";
import { localConfigPath } from "../config.ts";
import type { SemanticHarness } from "./contract.ts";
import { semanticReaderTight } from "./headroom.ts";
import { SEMANTIC_READER_ROUTES } from "./routes.ts";

const now = Date.parse("2026-12-01T10:30:00Z");
const iso = (offset = 0) => new Date(now + offset).toISOString();
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "semantic-headroom-"));
  mkdirSync(dirname(routeSnapshotPath(home)), { recursive: true });
});
afterEach(() => removeDir(home));

function account(
  tool: SemanticHarness,
  store: string,
  window: string,
  usedPercent: number,
  extra: Partial<RouteAccount> = {},
): RouteAccount {
  return {
    tool,
    stores: [store],
    id: "reader",
    email: null,
    plan: null,
    loggedIn: true,
    quota: [{ window, usedPercent, resetsAt: null }],
    stale: false,
    ...extra,
  };
}

function snapshot(first: RouteAccount, others: RouteAccount[] = [], at = iso()) {
  writeFileSync(
    routeSnapshotPath(home),
    JSON.stringify({
      tools: { [first.tool]: { at, accounts: [first, ...others] } },
    }),
  );
}

function tight(tool: SemanticHarness, overrides: Record<string, string> = {}) {
  return semanticReaderTight(
    home,
    {
      ...SEMANTIC_READER_ROUTES[tool],
      available: true,
      discovered_at: iso(),
    },
    now,
    { HOME: home, ...overrides },
  );
}

describe("semantic reader subscription headroom", () => {
  test("a local Claude profile wins over the inherited account and ignores Fable's quota", () => {
    const dir = join(home, ".claude-backup");
    const env = { CLAUDE_CONFIG_DIR: join(home, ".claude") };
    const inherited = account("claude-code", env.CLAUDE_CONFIG_DIR, "5h", 99, { id: "other" });
    snapshot(inherited, [account("claude-code", dir, "weekly · Fable", 100)]);
    expect(tight("claude-code", env)).toBe(true);
    mkdirSync(dirname(localConfigPath(home)));
    writeFileSync(localConfigPath(home), JSON.stringify({ semantic: { claudeConfigDir: dir } }));
    expect(tight("claude-code", env)).toBe(false);
    snapshot(account("claude-code", dir, "5h", 80));
    expect(tight("claude-code", env)).toBe(true);
  });

  test("Codex respects the selected profile, reset times, and both thresholds", () => {
    const dir = join(home, ".codex-other");
    const env = { CODEX_HOME: dir };
    for (const [window, percent, expected] of [
      ["5h", 79, false],
      ["5h", 80, true],
      ["weekly", 84, false],
      ["weekly", 85, true],
    ] as const) {
      snapshot(account("codex", dir, window, percent));
      expect(tight("codex", env)).toBe(expected);
      expect(tight("codex")).toBe(false);
    }
    snapshot(
      account("codex", dir, "5h", 100, {
        quota: [{ window: "5h", usedPercent: 100, resetsAt: iso(-1) }],
      }),
    );
    expect(tight("codex", env)).toBe(false);
  });

  test("Cursor Composer uses the Auto and total limits only for the CLI's account", () => {
    const dir = join(home, "cursor-config");
    const cli = join(dir, "auth.json");
    const env = { CURSOR_CONFIG_DIR: dir };
    snapshot(account("cursor", cli, "monthly · API", 100), [
      account("cursor", join(dir, "state.vscdb"), "monthly", 100, { id: "ide" }),
    ]);
    expect(tight("cursor", env)).toBe(false);
    for (const window of ["monthly · Auto", "monthly"]) {
      snapshot(account("cursor", cli, window, 95));
      expect(tight("cursor", env)).toBe(true);
    }
  });

  test("standalone Antigravity checks the Gemini pool and avoids ACP profiles", () => {
    const cli = join(home, ".gemini", "antigravity-cli");
    snapshot(account("antigravity", join(home, ".gemini", "antigravity-acp"), "weekly", 100));
    expect(tight("antigravity")).toBe(false);
    snapshot(account("antigravity", cli, "5h · Claude/GPT", 100));
    expect(tight("antigravity")).toBe(false);
    snapshot(account("antigravity", cli, "5h", 100));
    expect(tight("antigravity")).toBe(true);
  });

  test("missing, malformed, stale, signed-out, or ambiguous snapshots give no advice", () => {
    expect(tight("codex")).toBe(false);
    writeFileSync(routeSnapshotPath(home), "bad data");
    expect(tight("codex")).toBe(false);
    const row = account("codex", join(home, ".codex"), "5h", 99);
    for (const extra of [{ stale: true }, { asOf: iso(-901_000) }, { loggedIn: false }]) {
      snapshot({ ...row, ...extra });
      expect(tight("codex")).toBe(false);
    }
    snapshot(row, [], iso(-901_000));
    expect(tight("codex")).toBe(false);
    snapshot(row, [{ ...row, id: "other" }]);
    expect(tight("codex")).toBe(false);
  });

  test("a known hit survives stale quota but a newer fresh reading can clear it", () => {
    const row = account("codex", join(home, ".codex"), "5h", 20);
    const hit = {
      tool: "codex",
      accountId: row.id,
      pool: "account",
      hitAt: iso(-60_000),
      resetsAt: iso(1000),
      resetEstimated: false,
      source: "test",
    } as const;
    expect(recordLimitHit(hit, { home, now })).toBe(true);
    snapshot({ ...row, stale: true });
    expect(tight("codex")).toBe(true);
    snapshot({ ...row, id: "another", stale: true });
    expect(tight("codex")).toBe(false);
    snapshot({ ...row, asOf: iso(-61_000) });
    expect(tight("codex")).toBe(true);
    snapshot(row);
    expect(tight("codex")).toBe(false);
    expect(
      recordLimitHit(
        { ...hit, accountId: `codex:dir:${join(home, ".codex")}`, hitAt: iso() },
        { home, now },
      ),
    ).toBe(true);
    expect(tight("codex")).toBe(true);
  });
});
