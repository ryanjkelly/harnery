/**
 * Devtools read-side helper for the dashboard. Shells out to the host CLI's
 * `devtools` command (`harnery/bin/harn devtools --format json`) rather than
 * importing `src/lib/devtools.ts` directly, for one concrete reason: the Cursor
 * reader needs `bun:sqlite` to read `state.vscdb`, and the web app runs under
 * Node (`next dev`), where that engine is absent. Running the CLI executes it
 * under Bun, so the dashboard gets the same full-fidelity data as the terminal.
 */

import { spawn } from "node:child_process";
import { coordRoot } from "./coord-reader";
import { harnChildEnv, harnCommand } from "./harn-command";

/** Recent burn rate of one limit, from the CLI's local usage history. */
export interface RecentRate {
  /** Percentage points used per hour recently, or null with too little history. */
  ratePerHour: number | null;
  lookbackMs: number;
  sinceMs: number;
  /** Up to 24 `[t, used]` points in the current window, oldest first. */
  points: Array<[number, number]>;
}

export interface QuotaWindow {
  window: string;
  usedPercent: number | null;
  resetsAt: string | null;
  recent?: RecentRate;
}

export interface ApiEnrichment {
  ok: boolean;
  keyName: string | null;
  cloudAgents: { total: number; active: number } | null;
  error: string | null;
}

export interface CursorUsage {
  cycleStart: string | null;
  cycleEnd: string | null;
  totalPercentUsed: number | null;
  apiPercentUsed: number | null;
  firstPartyPercentUsed: number | null;
  includedLimitCents: number | null;
  recent?: Partial<Record<"total" | "api" | "auto", RecentRate>>;
}

export interface SpendStatus {
  label: string;
  usedCents: number | null;
  limitCents: number | null;
}

export interface CodexCredits {
  hasCredits: boolean | null;
  unlimited: boolean | null;
  balance: number | null;
}

/** A limit reset the account can still apply. */
export interface ResetGrant {
  /** `full` clears the 5-hour and weekly windows; `fable` refills the 5-hour window and gives back that model's weekly use. */
  kind: "full" | "fable";
  label: string;
  left: number;
  total: number;
  expiresAt: string | null;
  usableNow: boolean | null;
  unavailableReason: string | null;
}

export type UsageSource = "direct" | "oauth-refresh" | "codex-app-server" | "cliproxy" | "snapshot";

export interface AccountStore {
  kind:
    | "claude-dir"
    | "claude-keychain"
    | "codex-home"
    | "cursor-cli"
    | "cursor-ide"
    | "antigravity-acp"
    | "cliproxy-file";
  path: string;
  loggedIn: boolean;
  authExpiresAt: string | null;
}

/** One account found for a tool, with the source that answered for its usage. */
export interface AccountUsage {
  id: string;
  email: string | null;
  org: string | null;
  plan: string | null;
  rateLimitTier: string | null;
  loggedIn: boolean;
  authExpiresAt: string | null;
  stores: AccountStore[];
  source: UsageSource | null;
  sourceDetail: string | null;
  stale: boolean;
  asOf: string | null;
  quota: QuotaWindow[] | null;
  usage: CursorUsage | null;
  spend: SpendStatus | null;
  credits: CodexCredits | null;
  /** null when unknown, [] when none. */
  resets: ResetGrant[] | null;
  notes: string[];
}

export interface ToolStatus {
  tool: "claude-code" | "codex" | "cursor" | "antigravity";
  installed: boolean;
  loggedIn: boolean | null;
  account: string | null;
  plan: string | null;
  rateLimitTier: string | null;
  authExpiresAt: string | null;
  sessions: number | null;
  lastActivity: string | null;
  quota: QuotaWindow[] | null;
  tokensUsed: number | null;
  api: ApiEnrichment | null;
  usage: CursorUsage | null;
  spend: SpendStatus | null;
  accounts: AccountUsage[];
  notes: string[];
}

export interface DevtoolsReport {
  ok: boolean;
  generatedAt: string;
  windowDays: number | null;
  tools: ToolStatus[];
  error?: string;
}

/**
 * Run `harn devtools --format json` and return the parsed report. Never throws:
 * on any failure it returns a report with `ok: false` and an `error` string so
 * the page can render a graceful empty state.
 */
export async function readDevtoolsReport(): Promise<DevtoolsReport> {
  const args = ["devtools", "--format", "json"];
  const root = coordRoot();
  const harn = harnCommand(root, args);
  return new Promise((resolve) => {
    const proc = spawn(harn.command, harn.args, {
      cwd: root,
      env: harnChildEnv(root),
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => {
      stdout += c.toString();
    });
    proc.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    proc.on("close", () => {
      try {
        const parsed = JSON.parse(stdout) as DevtoolsReport;
        resolve(parsed);
      } catch {
        resolve({
          ok: false,
          generatedAt: new Date().toISOString(),
          windowDays: null,
          tools: [],
          error: stderr.trim() || "failed to read devtools status",
        });
      }
    });
    proc.on("error", (err) => {
      resolve({
        ok: false,
        generatedAt: new Date().toISOString(),
        windowDays: null,
        tools: [],
        error: err.message,
      });
    });
  });
}
