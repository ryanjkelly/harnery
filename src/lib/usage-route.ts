/**
 * Usage-aware routing between sibling accounts of one model family.
 *
 * A person can be signed in to several accounts of the same agent (two Claude
 * Code seats, two Codex plans) and expose each one as a T3 Code provider
 * instance. A session's own subagents always run on the session's account, so
 * a session on a nearly spent account keeps spending it while a sibling sits
 * idle. This module answers one question from data the devtools report already
 * has: should this session start its next batch of helpers on another account,
 * and which provider instance is that?
 *
 * Rules, all deliberately conservative:
 *
 * - Only accounts of the same family are compared. Moving work to another
 *   model family, or to pay-per-use routes, is never suggested here.
 * - An account is tight when a short (under a day) limit is at least 80% used
 *   or a longer one at least 85% used. A switch is suggested only when the
 *   session's account is tight, the best sibling is not, and the sibling has
 *   at least 15 more percentage points left. The gap stops two tight accounts
 *   from trading work back and forth.
 * - Model-scoped limits (`weekly · Fable`) count only when that model is
 *   requested. A limit whose reset time has passed counts as fully available.
 * - Several provider instances can share one account (a wrapper profile that
 *   only adds launch flags). They collapse to one candidate, and the plain
 *   instance is named in preference to the wrapper.
 *
 * Hooks read only the cached snapshot this module writes, never the network,
 * and stay silent when it is missing or old.
 *
 * Headless runs that launch an agent CLI themselves (a host's peer-review or
 * critique command) use `loadRouteAccounts` and `headlessAccounts` to start
 * each run on the signed-in account with the most room, and to move to the
 * next account when one runs out. Passing the active usage-limit hits
 * (`harnery/lib/usage`) makes an account with a hit on a blocking pool count
 * as out of room until the hit resets.
 *
 * Exported as `harnery/lib/usage-route`: depends only on `node:*`, the
 * devtools libs and `lib/usage`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import {
  type AccountUsage,
  type DevtoolName,
  type DevtoolsReport,
  enrichFromApi,
  type QuotaWindow,
  readDevtools,
} from "./devtools.ts";
import { decodeJwtClaims, readJson, strOr } from "./devtools-accounts.ts";
import { blockingLimitHit, limitHitResetMs } from "./usage/limit-hits.ts";
import {
  CURSOR_API_WINDOW,
  CURSOR_AUTO_WINDOW,
  LIMIT_POOL_LABELS,
  poolWindowMatches,
  windowDurationMs,
} from "./usage/pools.ts";
import type { LimitHit } from "./usage/types.ts";

export type RouteFamily = "claude" | "codex" | "gemini";

export const ROUTE_FAMILIES: readonly RouteFamily[] = ["claude", "codex", "gemini"];

const FAMILY_TOOL: Record<RouteFamily, DevtoolName> = {
  claude: "claude-code",
  codex: "codex",
  gemini: "antigravity",
};

/** T3 Code provider drivers whose accounts the devtools report can see. */
const DRIVER_TOOL: Record<string, DevtoolName> = {
  claudeAgent: "claude-code",
  codex: "codex",
  antigravity: "antigravity",
};

export interface RouteThresholds {
  /** Percent used at which a limit shorter than a day makes an account tight. */
  shortTightUsed: number;
  /** Percent used at which a day-or-longer limit makes an account tight. */
  longTightUsed: number;
  /** Extra percentage points left a sibling needs before a switch is suggested. */
  minGain: number;
}

export const DEFAULT_ROUTE_THRESHOLDS: RouteThresholds = {
  shortTightUsed: 80,
  longTightUsed: 85,
  minGain: 15,
};

const DAY_MS = 24 * 3_600_000;

// ---------------------------------------------------------------------------
// limits
// ---------------------------------------------------------------------------

export {
  CURSOR_API_WINDOW,
  CURSOR_AUTO_WINDOW,
  scopeMatchesModel,
  windowDurationMs,
  windowScope,
} from "./usage/pools.ts";

export interface AccountRoom {
  /** Percent left on the most-used relevant limit, 0-100. */
  left: number;
  /** That limit's label (`weekly`, `5h`, `weekly · Fable`). */
  window: string;
  /** ISO reset time of that limit, when known. */
  resetsAt: string | null;
  /** Any relevant limit is at or past its tight threshold. */
  tight: boolean;
}

/** Options for `accountRoom`. */
export interface AccountRoomOptions {
  model?: string;
  now?: number;
  thresholds?: RouteThresholds;
  /**
   * The account's tool. With it, window matching follows the tool's pools
   * (Cursor's API and Auto windows are kept apart); without it, an unscoped
   * window always applies and a scoped one when it names the model.
   */
  tool?: DevtoolName;
  /** The usage reader's account id, needed to apply `limitHits`. */
  accountId?: string;
  /**
   * Usage-limit hits (the record `harnery/lib/usage` keeps). An active hit on
   * a pool that blocks this launch makes the room zero until it resets, unless
   * the figures were read after the hit (`quotaReadAt`) and still show room.
   */
  limitHits?: readonly LimitHit[];
  /** When the quota figures were read (ISO or epoch ms). */
  quotaReadAt?: string | number | null;
}

/**
 * How much room an account has for `model`: the least left across the limits
 * that apply to it (see `AccountRoomOptions.tool`). Null when no relevant
 * limit reports a percentage and no limit hit applies.
 */
export function accountRoom(
  quota: readonly QuotaWindow[] | null | undefined,
  opts: AccountRoomOptions = {},
): AccountRoom | null {
  const now = opts.now ?? Date.now();
  const t = opts.thresholds ?? DEFAULT_ROUTE_THRESHOLDS;
  let worst: AccountRoom | null = null;
  let tight = false;
  for (const q of quota ?? []) {
    if (q.usedPercent == null || !Number.isFinite(q.usedPercent)) continue;
    if (!poolWindowMatches(opts.tool, q.window, opts.model)) continue;
    const resetMs = q.resetsAt ? Date.parse(q.resetsAt) : Number.NaN;
    // A window whose reset has passed has refilled since the figure was read.
    const used = Number.isFinite(resetMs) && resetMs <= now ? 0 : clamp(q.usedPercent);
    const duration = windowDurationMs(q.window);
    const threshold = duration != null && duration < DAY_MS ? t.shortTightUsed : t.longTightUsed;
    if (used >= threshold) tight = true;
    const left = 100 - used;
    if (!worst || left < worst.left) {
      worst = { left, window: q.window, resetsAt: q.resetsAt, tight: false };
    }
  }
  const room = worst ? { ...worst, tight } : null;
  const hit =
    opts.limitHits?.length && opts.tool && opts.accountId
      ? blockingLimitHit(opts.limitHits, {
          tool: opts.tool,
          accountId: opts.accountId,
          model: opts.model,
          now,
        })
      : null;
  if (!hit) return room;
  // A reading taken after the hit that still shows room supersedes it.
  const readMs =
    typeof opts.quotaReadAt === "number"
      ? opts.quotaReadAt
      : opts.quotaReadAt
        ? Date.parse(opts.quotaReadAt)
        : Number.NaN;
  if (room && room.left > 0 && Number.isFinite(readMs) && readMs > Date.parse(hit.hitAt)) {
    return room;
  }
  return {
    left: 0,
    window: LIMIT_POOL_LABELS[hit.pool],
    resetsAt: new Date(limitHitResetMs(hit)).toISOString(),
    tight: true,
  };
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

// ---------------------------------------------------------------------------
// T3 Code provider instances
// ---------------------------------------------------------------------------

export interface RouteInstance {
  /** T3 provider instance id, the value `delegate_task` takes. */
  id: string;
  displayName: string;
  tool: DevtoolName;
  enabled: boolean;
  /** Directory that holds the instance's credential, when it can be resolved. */
  home: string | null;
  /** Email read from the instance's own credential, when it carries one. */
  email: string | null;
  /** The instance only adds launch flags to another profile. */
  wrapper: boolean;
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** Email in a Codex `auth.json` id token, when present. Never returns a token. */
function codexAuthEmail(dir: string): string | null {
  const auth = readJson<{ tokens?: { id_token?: unknown } }>(join(dir, "auth.json"));
  const idToken = strOr(auth?.tokens?.id_token);
  if (!idToken) return null;
  return strOr(decodeJwtClaims(idToken)?.email);
}

/**
 * Provider instances from T3 Code's `settings.json` under `<home>/.t3/userdata`,
 * limited to drivers whose accounts the devtools report covers. Empty when T3
 * Code is not installed or the file is unreadable.
 */
export function readT3Instances(home = homedir()): RouteInstance[] {
  const settings = readJson<{ providerInstances?: Record<string, unknown> }>(
    join(home, ".t3", "userdata", "settings.json"),
  );
  const out: RouteInstance[] = [];
  for (const [id, raw] of Object.entries(settings?.providerInstances ?? {})) {
    if (typeof raw !== "object" || raw === null) continue;
    const v = raw as Record<string, unknown>;
    const tool = DRIVER_TOOL[String(v.driver ?? "")];
    if (!tool) continue;
    const config = (typeof v.config === "object" && v.config !== null ? v.config : {}) as Record<
      string,
      unknown
    >;
    const homePath = strOr(config.homePath);
    const shadowHome = strOr(config.shadowHomePath);
    let dir: string | null = null;
    if (tool === "claude-code") dir = homePath ? expandHome(homePath, home) : join(home, ".claude");
    else if (tool === "codex") {
      const p = shadowHome ?? homePath;
      dir = p ? expandHome(p, home) : join(home, ".codex");
    } else if (tool === "antigravity") {
      const hash = createHash("sha256").update(id).digest("hex");
      dir = join(home, ".t3", "userdata", "providers", "antigravity", hash);
    }
    out.push({
      id,
      displayName: strOr(v.displayName) ?? id,
      tool,
      enabled: v.enabled !== false,
      home: dir,
      email: tool === "codex" && dir ? codexAuthEmail(dir) : null,
      wrapper: Boolean(strOr(config.launchArgs)?.trim()),
    });
  }
  return out;
}

/** True when `path` is `dir` or inside it. */
function within(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The account an instance signs in as: by credential directory, then by email. */
export function instanceAccount(
  inst: RouteInstance,
  accounts: readonly RouteAccount[],
): RouteAccount | null {
  const candidates = accounts.filter((a) => a.tool === inst.tool);
  if (inst.home) {
    const home = inst.home;
    const byStore = candidates.find((a) => a.stores.some((s) => within(s, home)));
    if (byStore) return byStore;
  }
  if (inst.email) {
    const email = inst.email.toLowerCase();
    return candidates.find((a) => a.email?.toLowerCase() === email) ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// snapshot (what hooks read)
// ---------------------------------------------------------------------------

/** The slice of an account that routing needs. No tokens, no history points. */
export interface RouteAccount {
  tool: DevtoolName;
  id: string;
  email: string | null;
  plan: string | null;
  loggedIn: boolean;
  stores: string[];
  quota: QuotaWindow[] | null;
  /** Account reading time, independent of when a report was assembled. */
  asOf?: string | null;
  /** The figures are older than a live read. */
  stale: boolean;
}

/** Accounts of one tool and when they were read. */
export interface RouteToolSnapshot {
  /** ISO time the report behind these accounts was read. */
  at: string;
  accounts: RouteAccount[];
}

/** One entry per tool, each with its own read time. */
export interface RouteSnapshot {
  tools: Partial<Record<DevtoolName, RouteToolSnapshot>>;
}

export function routeSnapshotPath(home = homedir()): string {
  return join(home, ".cache", "harnery", "devtools", "route-snapshot.json");
}

/** The accounts of a devtools report, trimmed to what routing needs. */
export function routeAccountsOf(report: DevtoolsReport): RouteAccount[] {
  const out: RouteAccount[] = [];
  for (const t of report.tools) {
    for (const a of t.accounts) out.push(routeAccount(t.tool, a));
  }
  return out;
}

function routeAccount(tool: DevtoolName, a: AccountUsage): RouteAccount {
  return {
    tool,
    id: a.id,
    email: a.email,
    plan: a.plan,
    loggedIn: a.loggedIn,
    stores: a.stores.map((s) => s.path),
    quota: routeQuota(a),
    asOf: a.asOf,
    stale: a.stale,
  };
}

/**
 * Cursor reports its limits as billing-cycle usage, not quota windows. They
 * become three windows: `monthly` (all included usage), `CURSOR_API_WINDOW`
 * (named models such as Gemini or Grok) and `CURSOR_AUTO_WINDOW` (Cursor's own
 * models), each resetting at the cycle end.
 */
function routeQuota(a: AccountUsage): QuotaWindow[] | null {
  const out: QuotaWindow[] =
    a.quota?.map((q) => ({ window: q.window, usedPercent: q.usedPercent, resetsAt: q.resetsAt })) ??
    [];
  const u = a.usage;
  if (u) {
    const cycle: [string, number | null][] = [
      ["monthly", u.totalPercentUsed],
      [CURSOR_API_WINDOW, u.apiPercentUsed],
      [CURSOR_AUTO_WINDOW, u.firstPartyPercentUsed],
    ];
    for (const [window, usedPercent] of cycle) {
      if (usedPercent != null) out.push({ window, usedPercent, resetsAt: u.cycleEnd });
    }
  }
  return a.quota === null && out.length === 0 ? null : out;
}

/**
 * Save the routing slice of a report that read live usage. Each tool keeps its
 * own read time, so a report filtered to one tool neither erases nor freshens
 * another tool's entry. Best-effort: failures are ignored.
 */
export function writeRouteSnapshot(report: DevtoolsReport, home = homedir()): void {
  try {
    const path = routeSnapshotPath(home);
    const tools: RouteSnapshot["tools"] = { ...readSnapshotFile(path)?.tools };
    for (const t of report.tools) {
      tools[t.tool] = {
        at: report.generatedAt,
        accounts: t.accounts.map((a) => routeAccount(t.tool, a)),
      };
    }
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ tools } satisfies RouteSnapshot));
    renameSync(tmp, path);
  } catch {
    // Best-effort cache.
  }
}

function readSnapshotFile(path: string): RouteSnapshot | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const tools = (raw as { tools?: unknown }).tools;
    if (typeof tools !== "object" || tools === null || Array.isArray(tools)) return null;
    return { tools: tools as RouteSnapshot["tools"] };
  } catch {
    return null;
  }
}

/** One tool's saved accounts when they were read no more than `maxAgeMs` ago, else null. */
export function readRouteSnapshot(opts: {
  tool: DevtoolName;
  home?: string;
  maxAgeMs?: number;
  now?: number;
}): RouteToolSnapshot | null {
  const entry = readSnapshotFile(routeSnapshotPath(opts.home))?.tools[opts.tool];
  if (!entry || typeof entry.at !== "string" || !Array.isArray(entry.accounts)) return null;
  const at = Date.parse(entry.at);
  if (!Number.isFinite(at)) return null;
  const maxAge = opts.maxAgeMs ?? 15 * 60_000;
  const age = (opts.now ?? Date.now()) - at;
  if (age > maxAge) return null;
  return entry;
}

// ---------------------------------------------------------------------------
// advice
// ---------------------------------------------------------------------------

export interface RouteCandidate {
  /** Provider instance to name, or null for an account no T3 instance uses. */
  instanceId: string | null;
  displayName: string;
  accountId: string;
  email: string | null;
  room: AccountRoom;
}

export type RouteAction =
  /** Start helpers on `best` instead of this session's account. */
  | "switch"
  /** This session's account is fine, or no sibling is clearly better. */
  | "stay"
  /** This session's account could not be identified; `best` is still the roomiest. */
  | "pick";

export interface RouteAdvice {
  family: RouteFamily;
  model: string | null;
  action: RouteAction;
  current: RouteCandidate | null;
  best: RouteCandidate | null;
  /** Every same-family account with a known limit, most room first. */
  candidates: RouteCandidate[];
  reason: string;
}

export interface AdviseRouteInput {
  family: RouteFamily;
  accounts: readonly RouteAccount[];
  instances: readonly RouteInstance[];
  model?: string;
  /** Credential directory of the asking session (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). */
  currentHome?: string | null;
  /** Provider instance of the asking session, when known; wins over `currentHome`. */
  currentInstanceId?: string | null;
  thresholds?: RouteThresholds;
  now?: number;
  /** Active usage-limit hits; an account with one on a blocking pool has no room. */
  limitHits?: readonly LimitHit[];
}

function pctLeft(room: AccountRoom): string {
  return `${Math.round(room.left)}% left on its ${room.window} limit`;
}

/**
 * Which same-family account should take the next batch of helpers. Only
 * accounts a T3 provider instance signs in to can be targets, since the
 * target is handed to `delegate_task`.
 */
export function adviseRoute(input: AdviseRouteInput): RouteAdvice {
  const t = input.thresholds ?? DEFAULT_ROUTE_THRESHOLDS;
  const tool = FAMILY_TOOL[input.family];
  const model = input.model ?? null;
  const roomFor = (acct: RouteAccount) =>
    accountRoom(acct.quota, {
      model: input.model,
      now: input.now,
      thresholds: t,
      tool,
      accountId: acct.id,
      limitHits: input.limitHits,
      quotaReadAt: acct.stale ? null : acct.asOf,
    });
  const accounts = input.accounts.filter((a) => a.tool === tool && a.loggedIn);

  // One candidate per account, named by its plain (non-wrapper) enabled instance.
  const instances = input.instances
    .filter((i) => i.tool === tool && i.enabled)
    .sort((a, b) => Number(a.wrapper) - Number(b.wrapper));
  const byAccount = new Map<string, RouteCandidate>();
  const instanceAccountId = new Map<string, string>();
  for (const inst of instances) {
    const acct = instanceAccount(inst, accounts);
    if (!acct) continue;
    instanceAccountId.set(inst.id, acct.id);
    if (byAccount.has(acct.id)) continue;
    const room = roomFor(acct);
    if (!room) continue;
    byAccount.set(acct.id, {
      instanceId: inst.id,
      displayName: inst.displayName,
      accountId: acct.id,
      email: acct.email,
      room,
    });
  }
  // Accounts that are not tight rank first, then by room.
  const candidates = [...byAccount.values()].sort(
    (a, b) => Number(a.room.tight) - Number(b.room.tight) || b.room.left - a.room.left,
  );
  const best = candidates[0] ?? null;

  // The asking session's account.
  let currentAccountId: string | null = null;
  if (input.currentInstanceId)
    currentAccountId = instanceAccountId.get(input.currentInstanceId) ?? null;
  if (!currentAccountId && input.currentHome) {
    const home = input.currentHome;
    // An instance with this exact home (a T3 shadow home holds no store the
    // report lists), then any account store inside it.
    const inst = instances.find(
      (i) => i.home != null && within(home, i.home) && within(i.home, home),
    );
    currentAccountId =
      (inst ? instanceAccountId.get(inst.id) : undefined) ??
      accounts.find((a) => a.stores.some((s) => within(s, home)))?.id ??
      null;
  }
  let current: RouteCandidate | null = currentAccountId
    ? (byAccount.get(currentAccountId) ?? null)
    : null;
  if (!current && currentAccountId) {
    const acct = accounts.find((a) => a.id === currentAccountId);
    const room = acct ? roomFor(acct) : null;
    if (acct && room) {
      current = {
        instanceId: null,
        displayName: acct.email ?? acct.id,
        accountId: acct.id,
        email: acct.email,
        room,
      };
    }
  }

  const base = { family: input.family, model, current, best, candidates };
  if (!best) {
    return {
      ...base,
      action: current ? "stay" : "pick",
      reason: "No account in this family reports its limits.",
    };
  }
  if (!current) {
    return {
      ...base,
      action: "pick",
      reason: `${best.displayName} has the most room (${pctLeft(best.room)}).`,
    };
  }
  if (!current.room.tight) {
    return {
      ...base,
      action: "stay",
      reason: `This account is not tight (${pctLeft(current.room)}).`,
    };
  }
  if (best.accountId === current.accountId) {
    return {
      ...base,
      action: "stay",
      reason: `This account is tight, but no sibling has more room (${pctLeft(current.room)}).`,
    };
  }
  if (best.room.tight) {
    return {
      ...base,
      action: "stay",
      reason: `Every account in this family is tight; ${best.displayName} has ${pctLeft(best.room)}.`,
    };
  }
  if (best.room.left - current.room.left < t.minGain) {
    return {
      ...base,
      action: "stay",
      reason: `${best.displayName} has only ${Math.round(best.room.left - current.room.left)} more points left, under the ${t.minGain}-point gap needed to switch.`,
    };
  }
  return {
    ...base,
    action: "switch",
    reason: `This account has ${pctLeft(current.room)}; ${best.displayName} has ${pctLeft(best.room)}.`,
  };
}

/** The devtools tool behind a family. */
export function toolForFamily(family: RouteFamily): DevtoolName {
  return FAMILY_TOOL[family];
}

/** Enabled T3 instances of a family's tool. */
export function familyInstances(
  instances: readonly RouteInstance[],
  family: RouteFamily,
): RouteInstance[] {
  return instances.filter((i) => i.tool === FAMILY_TOOL[family] && i.enabled);
}

/** Family for a hook adapter, or null when the adapter has no sibling routing. */
export function familyForAdapter(adapter: string): RouteFamily | null {
  if (adapter === "claude-code") return "claude";
  if (adapter === "codex") return "codex";
  return null;
}

/** The asking session's credential directory for an adapter, from its environment. */
export function sessionHome(
  adapter: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string | null {
  if (adapter === "claude-code") return env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  if (adapter === "codex") return env.CODEX_HOME?.trim() || join(home, ".codex");
  return null;
}

// ---------------------------------------------------------------------------
// headless runs
// ---------------------------------------------------------------------------

/** One signed-in account a headless run can select by its credential directory. */
export interface HeadlessAccount {
  tool: DevtoolName;
  accountId: string;
  email: string | null;
  /**
   * The account's credential directory: `CLAUDE_CONFIG_DIR` for Claude Code,
   * `CODEX_HOME` for Codex, and for Antigravity the T3 profile folder (or
   * the folder above a `.gemini/antigravity-acp` store) or, for a standalone
   * `agy` sign-in, the home holding `.gemini/antigravity-cli`.
   */
  home: string;
  /** Room for the requested model; null when the account reports no limits. */
  room: AccountRoom | null;
}

/**
 * Signed-in accounts of one tool that a headless run can select, one per
 * account, best first: accounts with room that are not tight (most left
 * first), then accounts whose limits are unknown, then tight ones (most left
 * first). An account at 0% left is still listed, so the caller can report
 * why it skipped it. An enabled T3 Code provider instance that signs in to
 * the account supplies its credential directory; without one, the account's
 * own discovered store is used (a Claude config directory, a Codex home, an
 * Antigravity ACP or standalone `agy` store), so routing works without T3
 * Code. Keychain entries, CLI Proxy files, stores on a Windows mount and
 * stores inside a disabled instance's folder are never selected, so an
 * account with only those is left out.
 */
export function headlessAccounts(input: {
  tool: DevtoolName;
  accounts: readonly RouteAccount[];
  instances: readonly RouteInstance[];
  model?: string;
  now?: number;
  thresholds?: RouteThresholds;
  /** Active usage-limit hits; an account with one on a blocking pool ranks as tight with 0% left. */
  limitHits?: readonly LimitHit[];
  /** When `accounts` were read (a route snapshot's `at`); a later reading can supersede a hit. */
  quotaReadAt?: string | number | null;
}): HeadlessAccount[] {
  const accounts = input.accounts.filter((a) => a.tool === input.tool && a.loggedIn);
  const instances = input.instances
    .filter((i) => i.tool === input.tool && i.enabled && i.home)
    .sort((a, b) => Number(a.wrapper) - Number(b.wrapper));
  const byAccount = new Map<string, HeadlessAccount>();
  const add = (acct: RouteAccount, home: string) => {
    byAccount.set(acct.id, {
      tool: input.tool,
      accountId: acct.id,
      email: acct.email,
      home,
      room: accountRoom(acct.quota, {
        model: input.model,
        now: input.now,
        thresholds: input.thresholds,
        tool: input.tool,
        accountId: acct.id,
        limitHits: input.limitHits,
        quotaReadAt: input.quotaReadAt,
      }),
    });
  };
  for (const inst of instances) {
    const acct = instanceAccount(inst, accounts);
    if (!acct || byAccount.has(acct.id)) continue;
    add(acct, inst.home as string);
  }
  // A store inside a disabled instance's folder stays out: the person turned it off.
  const disabled = input.instances
    .filter((i) => i.tool === input.tool && !i.enabled && i.home)
    .map((i) => i.home as string);
  // The selectable directory behind one discovered store path, or null.
  const storeHome = (path: string): string | null => {
    if (path.startsWith("keychain:") || path.endsWith(".json") || /^\/mnt\/[a-z]\//.test(path)) {
      return null;
    }
    if (disabled.some((d) => within(path, d))) return null;
    if (input.tool === "claude-code" || input.tool === "codex") return path;
    if (input.tool !== "antigravity") return null;
    const name = basename(path);
    if (name === "antigravity-acp") return dirname(path);
    if (name === "antigravity-cli" && basename(dirname(path)) === ".gemini") {
      return dirname(dirname(path));
    }
    return null;
  };
  for (const acct of accounts) {
    if (byAccount.has(acct.id)) continue;
    const home = acct.stores.map(storeHome).find((h): h is string => h != null);
    if (home) add(acct, home);
  }
  const rank = (a: HeadlessAccount) => (a.room == null ? 1 : a.room.tight ? 2 : 0);
  return [...byAccount.values()].sort(
    (a, b) => rank(a) - rank(b) || (b.room?.left ?? 0) - (a.room?.left ?? 0),
  );
}

/**
 * Accounts of one tool for routing: the saved snapshot when it is no older
 * than `maxAgeMs` (default 15 minutes), otherwise a live read that refreshes
 * the snapshot. A live read that fails or takes longer than `timeoutMs`
 * (default 20 s) falls back to a snapshot of any age. Null when nothing is
 * known.
 */
export async function loadRouteAccounts(opts: {
  tool: DevtoolName;
  home?: string;
  maxAgeMs?: number;
  timeoutMs?: number;
  now?: number;
  /** Replaces the live devtools read (tests). */
  readLive?: (tool: DevtoolName) => Promise<DevtoolsReport>;
}): Promise<RouteAccount[] | null> {
  const home = opts.home ?? homedir();
  const fresh = readRouteSnapshot({
    tool: opts.tool,
    home,
    maxAgeMs: opts.maxAgeMs,
    now: opts.now,
  });
  if (fresh) return fresh.accounts;
  const readLive =
    opts.readLive ??
    (async (tool: DevtoolName) => enrichFromApi(readDevtools({ only: [tool], home }), { home }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const report = await Promise.race([
      readLive(opts.tool),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), opts.timeoutMs ?? 20_000);
      }),
    ]);
    writeRouteSnapshot(report, home);
    return routeAccountsOf(report).filter((a) => a.tool === opts.tool);
  } catch {
    return (
      readRouteSnapshot({ tool: opts.tool, home, maxAgeMs: Number.POSITIVE_INFINITY })?.accounts ??
      null
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}
