/**
 * Closing an agent's browser work: its tabs, its driver sessions and the
 * windows it opened for itself. `computer done`, `lease release` and
 * `browser close` do it for the calling agent (ADRs 0250, 0276, 0298).
 * `sweepBrowserWork` does it for agents whose session is over (ADR 0308).
 *
 * Internal module: not exported from package.json.
 */

import { mkdirSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BrowserGuard, GuardOwner } from "./browser-guard.ts";
import type { DesktopDriver, HostInfo, LeaseApi, LeaseOwner, WindowRef } from "./types.ts";

export type SupportedHost = HostInfo & { desktopStateDir: string };

/** What cleanup touches outside itself; the computer command's dependencies satisfy it. */
export interface CleanupDeps {
  binName: string;
  drivers: DesktopDriver[];
  browserGuard: (dir: string) => BrowserGuard;
  leaseDir: (desktopStateDir: string) => string;
  lease: Pick<LeaseApi, "read">;
  now: () => number;
}

export function guardOwner(owner: LeaseOwner): GuardOwner {
  return {
    id: owner.id,
    label: owner.label,
    ...(owner.sessionProject ? { project: owner.sessionProject } : {}),
  };
}

export function browserGuardFor(deps: CleanupDeps, host: SupportedHost): BrowserGuard {
  return deps.browserGuard(deps.leaseDir(host.desktopStateDir));
}

export function browserDriver(deps: CleanupDeps): DesktopDriver | undefined {
  return deps.drivers.find((d) => typeof d.browserCalls === "function");
}

export interface BrowserCleanup {
  /** Driver sessions ended. */
  sessions: string[];
  /** Windows closed. */
  closed: WindowRef[];
  /** Windows that could not be closed; the person should be told. */
  left_open: WindowRef[];
  /** Windows left open because they hold a tab the agent did not open. */
  kept?: WindowRef[];
}

/**
 * End the owner's browser sessions, close the windows it opened for itself,
 * and forget them (ADR 0250). Best effort: never throws. Null when there is
 * nothing to do here (unsupported host, no browser driver installed, or no
 * recorded work).
 */
export function closeBrowserWork(
  deps: CleanupDeps,
  host: HostInfo,
  owner: LeaseOwner,
  options: { unattended?: boolean } = {},
): BrowserCleanup | null {
  try {
    if (host.kind === "unsupported" || !host.desktopStateDir) return null;
    const driver = browserDriver(deps);
    if (!driver?.installedExecutable(host)) return null;
    const guard = browserGuardFor(deps, host as SupportedHost);
    const who = guardOwner(owner);
    const work = guard.work(who);
    if (work.sessions.length === 0 && work.windows.length === 0) return null;
    const cleanup: BrowserCleanup = { sessions: [], closed: [], left_open: [] };
    for (const session of work.sessions) {
      try {
        const result = driver.call(host, "end_session", { session });
        if (result.exitCode === 0) cleanup.sessions.push(session);
      } catch {
        // best effort
      }
    }
    for (const window of work.windows) {
      if (window.holds_tabs || options.unattended) {
        let tabs: number | undefined;
        try {
          tabs = driver.tabCount?.(host, window);
        } catch {
          tabs = undefined;
        }
        // One tab is the blank one the window opened with.
        if (tabs !== 1) {
          cleanup.kept = [
            ...(cleanup.kept ?? []),
            { pid: window.pid, window_id: window.window_id },
          ];
          continue;
        }
      }
      let closed = false;
      try {
        closed = driver.closeWindow?.(host, window) ?? false;
      } catch {
        closed = false;
      }
      (closed ? cleanup.closed : cleanup.left_open).push(window);
    }
    try {
      guard.clear(who);
    } catch {
      // best effort
    }
    return cleanup;
  } catch {
    return null;
  }
}

/**
 * End the caller's work in every installed driver that keeps per-agent work
 * of its own (ADR 0276: the Playwright driver closes the agent's tabs and
 * ends its session). Best effort: never throws. Returns the lines to report.
 */
export function endDriverWork(deps: CleanupDeps, host: HostInfo, owner: LeaseOwner): string[] {
  const lines: string[] = [];
  if (host.kind === "unsupported" || !host.desktopStateDir) return lines;
  let window: "open" | "gone" | undefined;
  for (const driver of deps.drivers) {
    if (!driver.endAgentWork) continue;
    try {
      if (!driver.installedExecutable(host)) continue;
      window ??= tabWindowState(deps, host as SupportedHost, owner);
      const ended = driver.endAgentWork(host, owner.label, window);
      lines.push(...ended.lines);
      if (window === "open" && ended.may_remain > 0)
        lines.push(...closeLostTabs(deps, host as SupportedHost, owner, ended.may_remain));
    } catch {
      // best effort
    }
  }
  return lines;
}

export function describeWindow(w: WindowRef): string {
  return `window ${w.window_id} (pid ${w.pid})`;
}

/** Plain lines for a cleanup, empty when nothing was ended, closed or left open. */
export function describeCleanup(cleanup: BrowserCleanup | null): string[] {
  if (!cleanup) return [];
  const lines: string[] = [];
  const done: string[] = [];
  if (cleanup.sessions.length > 0)
    done.push(
      `ended browser session${cleanup.sessions.length === 1 ? "" : "s"} ${cleanup.sessions.join(", ")}`,
    );
  if (cleanup.closed.length > 0)
    done.push(`closed ${cleanup.closed.map(describeWindow).join(", ")}`);
  if (done.length > 0) {
    const text = done.join(" and ");
    lines.push(`${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
  }
  if (cleanup.kept && cleanup.kept.length > 0)
    lines.push(
      `Left browser ${cleanup.kept.map(describeWindow).join(", ")} open, because it may hold a tab the person opened; tell them it is theirs to close.`,
    );
  if (cleanup.left_open.length > 0)
    lines.push(
      `Could not close browser ${cleanup.left_open.map(describeWindow).join(", ")}; tell the person it is still open.`,
    );
  return lines;
}

/**
 * Disconnect the driver from the person's browser once no agent has browser
 * work left (ADR 0270). The driver keeps its connection after its last
 * session ends and has no call that drops it, so the daemon is stopped; the
 * next call starts it again. Left alone while another agent holds the desktop,
 * since a call of theirs may be using the daemon. `attempted` is a browser an
 * attach just failed on: its request may still be open, and nothing records it.
 * Then the prompts nobody waits for any more are cancelled (ADR 0300). Best
 * effort: never throws. Returns the line to report, or null when nothing was
 * done.
 */
export function disconnectIdleBrowser(
  deps: CleanupDeps,
  host: HostInfo,
  ownerId: string,
  attempted?: number,
): string | null {
  try {
    if (host.kind === "unsupported" || !host.desktopStateDir) return null;
    const driver = browserDriver(deps);
    if (!driver?.hasDaemon || !driver.installedExecutable(host)) return null;
    const supported = host as SupportedHost;
    const guard = browserGuardFor(deps, supported);
    const attached = guard.attachedPids();
    const idle =
      attached.length > 0
        ? guard.idleAttach()
        : attempted !== undefined && guard.list().every((w) => w.holds_tabs);
    if (!idle) return null;
    const holder = deps.lease.read({
      dir: deps.leaseDir(supported.desktopStateDir),
      now: deps.now,
    });
    if (holder && holder.owner_id !== ownerId) return null;
    const daemonStatus = driver.daemonStatus(host);
    if (daemonStatus.unanswered) return null;
    const lines: string[] = [];
    if (daemonStatus.running) {
      const stopped = driver.stopDaemon(host);
      if (stopped.running) {
        return `Could not disconnect ${driver.id} from the browser${stopped.detail ? `: ${stopped.detail}` : "."} The browser may keep showing its automation notice; \`${deps.binName} computer down\` stops the driver.`;
      }
      lines.push(`Disconnected ${driver.id} from the browser.`);
    }
    guard.forgetAttach();
    const pids = new Set([...attached, ...(attempted !== undefined ? [attempted] : [])]);
    for (const pid of pids) lines.push(...settleDebugging(driver, host, pid));
    return lines.length > 0 ? lines.join("\n") : null;
  } catch {
    return null;
  }
}

/** Cancel the prompts a departed driver left in one browser, and say what is still showing. */
export function settleDebugging(driver: DesktopDriver, host: HostInfo, pid: number): string[] {
  const settled = driver.settleDebugging?.(host, pid);
  if (!settled) return [];
  const { cancelled, notice } = settled;
  return [
    ...(cancelled > 0
      ? [
          `Cancelled ${cancelled} "Allow remote debugging?" ${cancelled === 1 ? "prompt" : "prompts"} that nothing was waiting for.`,
        ]
      : []),
    ...(notice
      ? [
          'The browser still says it is controlled by automated test software, but nothing is connected: a prompt was approved after its program had left. To clear it, open chrome://inspect/#remote-debugging in a window of your own and turn "Allow remote debugging for this browser instance" off and on again.',
        ]
      : []),
  ];
}

/**
 * Close the agent's tabs that its driver lost track of and that are still in
 * the window opened for them (ADR 0309).
 */
function closeLostTabs(
  deps: CleanupDeps,
  host: SupportedHost,
  owner: LeaseOwner,
  max: number,
): string[] {
  const driver = browserDriver(deps);
  if (!driver?.closeGroupTabs) return [];
  let closed = 0;
  for (const w of browserGuardFor(deps, host).work(guardOwner(owner)).windows)
    if (w.holds_tabs) closed += driver.closeGroupTabs(host, w, owner.label, max);
  return closed > 0
    ? [`Closed ${closed} more tab${closed === 1 ? "" : "s"} of yours that the driver had lost.`]
    : [];
}

/**
 * Whether the window opened for the owner's tabs is still there. Undefined
 * when it never had one, or when that cannot be read.
 */
function tabWindowState(
  deps: CleanupDeps,
  host: SupportedHost,
  owner: LeaseOwner,
): "open" | "gone" | undefined {
  try {
    const windows = browserGuardFor(deps, host)
      .work(guardOwner(owner))
      .windows.filter((w) => w.holds_tabs);
    const driver = browserDriver(deps);
    if (windows.length === 0 || !driver?.windowExists) return undefined;
    const states = windows.map((w) => driver.windowExists?.(host, w));
    if (states.some((state) => state === true)) return "open";
    return states.every((state) => state === false) ? "gone" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How long an ended session keeps its browser work when its agent had not
 * declared the work done. Some clients end an idle session and resume it when
 * the person writes again, so an end alone does not mean the agent is finished.
 */
export const ABANDONED_AFTER_MS = 30 * 60 * 1000;
/** A sweep lock older than this belongs to a sweep that died. */
const SWEEP_LOCK_STALE_MS = 5 * 60 * 1000;

export interface SweptOwner {
  owner_id: string;
  owner_label: string;
  /**
   * `live` and `unknown` leave the work alone. `waiting` is inside the grace
   * period. `in_use` is a window the person has in front. `closed` ended the work.
   */
  state: "live" | "unknown" | "waiting" | "in_use" | "closed";
  /** For `waiting`: how long until the work may be closed. */
  wait_ms?: number;
  /** For `closed`: what was closed, and what was left open. */
  lines?: string[];
}

/**
 * Close the browser work of agents whose session is over (ADR 0308). Returns
 * one entry per agent with recorded work, or null when another sweep is running.
 */
export function sweepBrowserWork(
  deps: CleanupDeps,
  host: HostInfo,
  presence: (project: string, ownerId: string) => "live" | "done" | "gone" | "unknown",
): SweptOwner[] | null {
  if (host.kind === "unsupported" || !host.desktopStateDir) return [];
  const supported = host as SupportedHost;
  const guard = browserGuardFor(deps, supported);
  if (guard.owners().length === 0) return [];
  const unlock = lockSweep(deps.leaseDir(supported.desktopStateDir), deps.now());
  if (!unlock) return null;
  try {
    const owners = guard.owners();
    const states = new Map(owners.map((o) => [o.owner_id, presence(o.project, o.owner_id)]));
    const swept: SweptOwner[] = [];
    for (const o of owners) {
      const entry = { owner_id: o.owner_id, owner_label: o.owner_label };
      const state = states.get(o.owner_id) ?? "unknown";
      if (state === "live" || state === "unknown") {
        if (o.gone_since) guard.markGone(o.owner_id, false);
        swept.push({ ...entry, state });
        continue;
      }
      // Drivers name an agent's tabs by its label, and a name can be reused.
      const shared = owners.some(
        (other) =>
          other.owner_id !== o.owner_id &&
          other.owner_label === o.owner_label &&
          !["done", "gone"].includes(states.get(other.owner_id) ?? "unknown"),
      );
      if (shared) {
        swept.push({ ...entry, state: "unknown" });
        continue;
      }
      if (!o.gone_since) guard.markGone(o.owner_id, true);
      const goneMs = o.gone_since ? deps.now() - Date.parse(o.gone_since) : 0;
      if (state === "gone" && goneMs < ABANDONED_AFTER_MS) {
        swept.push({ ...entry, state: "waiting", wait_ms: ABANDONED_AFTER_MS - goneMs });
        continue;
      }
      const owner: LeaseOwner = {
        id: o.owner_id,
        label: o.owner_label,
        sessionProject: o.project,
      };
      if (personIsUsing(deps, supported, guard, owner)) {
        swept.push({ ...entry, state: "in_use" });
        continue;
      }
      // Tabs before windows, as in `browser close` (ADR 0298).
      const lines = endDriverWork(deps, host, owner);
      lines.push(...describeCleanup(closeBrowserWork(deps, host, owner, { unattended: true })));
      guard.clear(guardOwner(owner));
      const disconnected = disconnectIdleBrowser(deps, host, owner.id);
      if (disconnected) lines.push(disconnected);
      swept.push({ ...entry, state: "closed", lines });
    }
    return swept;
  } finally {
    unlock();
  }
}

/** True when one of the agent's windows is the one in front. */
function personIsUsing(
  deps: CleanupDeps,
  host: SupportedHost,
  guard: BrowserGuard,
  owner: LeaseOwner,
): boolean {
  const { windows } = guard.work(guardOwner(owner));
  if (windows.length === 0) return false;
  const front = deps.drivers.find((d) => d.frontWindow)?.frontWindow?.(host);
  return front !== undefined && windows.some((w) => w.window_id === front);
}

/** Take the sweep lock, breaking one a dead sweep left. Null when another sweep holds it. */
function lockSweep(dir: string, nowMs: number): (() => void) | null {
  const lock = join(dir, "sweep.lock");
  const take = () => {
    try {
      mkdirSync(lock);
      return true;
    } catch {
      return false;
    }
  };
  if (!take()) {
    try {
      if (nowMs - statSync(lock).mtimeMs < SWEEP_LOCK_STALE_MS) return null;
      rmdirSync(lock);
    } catch {
      return null;
    }
    if (!take()) return null;
  }
  return () => {
    try {
      rmdirSync(lock);
    } catch {
      // a later sweep breaks it
    }
  };
}
