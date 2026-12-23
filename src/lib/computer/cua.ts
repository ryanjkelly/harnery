/**
 * Cua Driver adapter for `harn computer` (ADRs 0228 and 0231).
 *
 * Everything specific to this driver lives here: the pinned release and its
 * archive hashes, the archive layout per platform, the driver's preference
 * file, the macOS app bundle, and the `call` / `list-tools` / `describe` /
 * `status` / `serve` / `stop` arguments. The command layer and the desktop
 * lease see only `DesktopDriver`.
 *
 * Under WSL the Windows build runs through interop: the `/mnt/<drive>/...`
 * executable is spawned directly, environment variables cross through
 * `WSLENV`, and file paths in tool arguments and results are translated with
 * `wslpath`.
 *
 * On macOS the driver must run from `/Applications/CuaDriver.app`: macOS ties
 * Accessibility and Screen Recording grants to that signed bundle and its
 * location. Install verifies the bundle's signature and identifier before it
 * copies the bundle there. Until both grants apply, the daemon answers every
 * tool, its own permission check included, with `permissions_pending`; health
 * and call turn that into a check that names the app and the steps to take.
 *
 * Internal module: not exported from package.json.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { windowsExecutable } from "../windows-executable.ts";
import { INSTALL_MARKER, installPinnedArchive, markerMatches } from "./archive.ts";
import {
  checkBrowserUrl,
  closeGroupTabsScript,
  closeWindowScript,
  cuaBrowserCalls,
  cuaBrowserObservation,
  cuaLaunchedProcess,
  DEFAULT_BROWSER_SCRIPT,
  defaultBrowserPattern,
  FRONT_WINDOW_SCRIPT,
  isCuaRefusal,
  newWindowScript,
  parseSettled,
  parseWindowList,
  pickBrowser,
  processPathScript,
  settleDebuggingScript,
  showTabScript,
  tabCountScript,
  windowExistsScript,
  windowFrameArgs,
} from "./cua-browser.ts";
import {
  archLabel,
  defaultSpawnDetached,
  defaultSpawnSync,
  defaultWslpath,
  mergePreferences,
  normalize,
  pathApi,
  requireStateDir,
  type SpawnDetachedFn,
  type SpawnResult,
  type SpawnSyncFn,
  toCallResult,
  withWslEnv,
  wslPaths,
} from "./driver-support.ts";
import type {
  DaemonStartOptions,
  DaemonStatus,
  DesktopDriver,
  DriverCallResult,
  HostInfo,
  InstallPlan,
  InstallResult,
  PinnedArtifact,
  Rect,
  WindowRef,
} from "./types.ts";

export {
  cuaBrowserCalls,
  cuaBrowserObservation,
  cuaLaunchedProcess,
  PASSWORD_OFFER_PATTERN,
  SENSITIVE_FIELD_PATTERN,
} from "./cua-browser.ts";
export type { SpawnResult, SpawnSyncFn };
export { INSTALL_MARKER };

export const CUA_DRIVER_ID = "cua";
export const CUA_DRIVER_VERSION = "0.49.9";

const RELEASE_BASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}`;

/** Process architectures with a pinned build. */
export type CuaArch = "x86_64" | "arm64";

/** Pin keys: one archive per platform build. macOS ships one universal build. */
export type CuaPlatform =
  | "windows-x86_64"
  | "windows-arm64"
  | "darwin-universal"
  | "linux-x86_64"
  | "linux-arm64";

export const CUA_APP_NAME = "CuaDriver.app";
export const CUA_BUNDLE_ID = "com.trycua.driver";

function pin(platform: CuaPlatform, sha256: string): PinnedArtifact {
  const stem = `cua-driver-rs-${CUA_DRIVER_VERSION}-${platform}`;
  const windows = platform.startsWith("windows-");
  const darwin = platform.startsWith("darwin-");
  const ext = windows ? "zip" : "tar.gz";
  return {
    version: CUA_DRIVER_VERSION,
    fileName: `${stem}.${ext}`,
    url: `${RELEASE_BASE}/${stem}.${ext}`,
    sha256,
    format: windows ? "zip" : "tar.gz",
    topDir: stem,
    executableEntry: windows
      ? `${stem}/cua-driver.exe`
      : darwin
        ? `${stem}/${CUA_APP_NAME}/Contents/MacOS/cua-driver`
        : `${stem}/cua-driver`,
    ...(darwin ? { requiredEntries: [`${stem}/${CUA_APP_NAME}/Contents/Info.plist`] } : {}),
  };
}

/** Pinned archives. Upgrading is a change here (SHA-256 from the release `checksums.txt`). */
export const CUA_PINS: Readonly<Record<CuaPlatform, PinnedArtifact>> = Object.freeze({
  "windows-x86_64": pin(
    "windows-x86_64",
    "081aaa4b303e8034c2f53481715c27f3a6a89d739c8e60b1f2bd29e24701a19e",
  ),
  "windows-arm64": pin(
    "windows-arm64",
    "149ec17c91855fe1e8c815c8ead5670a7872b2a04faf8999dcbe715d9057524c",
  ),
  "darwin-universal": pin(
    "darwin-universal",
    "329cc342d364c7efa1b5e25a2d9c4795805e9a92550dcab23234479ff7efe8b2",
  ),
  "linux-x86_64": pin(
    "linux-x86_64",
    "8c9310ac6c08fb9d927bda7057bbbacd39a56057dd33fe6907a20f66f5328989",
  ),
  "linux-arm64": pin(
    "linux-arm64",
    "ab61732bd72c5f3b807225cc115b02b5f68c4123b3495efaa0fa4ffb87669b51",
  ),
});

/** Preferences merged into the driver's config before its first run. */
export const CUA_PREFERENCES: Readonly<Record<string, unknown>> = Object.freeze({
  telemetry_enabled: false,
});

export const CUA_TELEMETRY_ENV = "CUA_DRIVER_RS_TELEMETRY_ENABLED";
export const CALL_TIMEOUT_MS = 120_000;
/** Timeout for quick OS helper spawns (cmd.exe, wslpath, tasklist, ps, readlink). */
export const STATUS_TIMEOUT_MS = 15_000;
/** Timeout for driver status, stop and version probes; covers loaded Windows hosts (ADR 0287). */
export const DAEMON_PROBE_TIMEOUT_MS = 45_000;
/** Startup poll window: last poll starts before this, so it always outlasts one probe. */
export const START_DEADLINE_MS = 60_000;
const START_POLL_INITIAL_MS = 250;
const START_POLL_MAX_MS = 2_000;
/** How long `openBrowserWindow` waits for the new window, and how often it looks. */
export const OPEN_WINDOW_DEADLINE_MS = 8_000;
const OPEN_WINDOW_POLL_MS = 250;
/** Driver 0.49 ends a named session after 300 s idle and then rejects calls that name it. */
const SESSION_ENDED = /session has ended; tool call .* was rejected/;

/** Arg keys whose string values are file paths in the caller's syntax. */
const PATH_ARG_KEYS = new Set([
  "screenshot_out_file",
  "output_dir",
  "path",
  "paths",
  "image_path",
  "file_path",
]);

export interface CuaDeps {
  /** HTTP fetch for the archive download. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Synchronous process runner for the driver, cmd.exe, powershell.exe, codesign and ditto. */
  spawnSync?: SpawnSyncFn;
  /** Detached background start (`serve` outside WSL). */
  spawnDetached?: SpawnDetachedFn;
  /** Pin table override (tests). Defaults to `CUA_PINS`. */
  pins?: Readonly<Record<CuaPlatform, PinnedArtifact>>;
  /** Process architecture used to pick the pin. Defaults to `process.arch`. */
  arch?: string;
  /** Base environment for driver runs. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** `%USERPROFILE%` as a Windows path (WSL reads it through cmd.exe). */
  windowsUserProfile?: (host: HostInfo) => string | undefined;
  /** Home directory on macOS and Linux. Defaults to `os.homedir()`. */
  home?: () => string;
  /** Where the macOS app bundle goes. Defaults to `/Applications`. */
  macApplicationsDir?: string;
  /** `wslpath <flag> <path>`; returns undefined when the conversion fails. */
  wslpath?: (flag: "-w" | "-u", path: string) => string | undefined;
  /** Override OS liveness check for a recorded daemon pid (tests). */
  isDaemonProcessAlive?: (host: HostInfo, pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Tools that always bring a window to the front. */
const CUA_FOREGROUND_TOOLS: ReadonlySet<string> = new Set(["bring_to_front"]);
/** A `run_script` program that asks for foreground delivery anywhere in its source. */
const CUA_FOREGROUND_SCRIPT = /\bforeground\b|\bbring_to_front\b|\bexisting_profile\b/;
/** The `browser_prepare` strategy that attaches to the person's running browser profile. */
const EXISTING_PROFILE = "existing_profile";
/** The `serve` flag that lets the daemon attach to the person's running browser. */
export const CUA_BROWSER_ATTACH_GRANT = ["--grant", "existing-profile"] as const;

function isExistingProfileStrategy(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>).kind === EXISTING_PROFILE
  );
}

/** Any object in `value` (the call itself or a nested step) with an existing-profile strategy. */
function asksForExistingProfile(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(asksForExistingProfile);
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (isExistingProfileStrategy(record.strategy)) return true;
  return Object.values(record).some(asksForExistingProfile);
}

function asksForForeground(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(asksForForeground);
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.delivery_mode === "foreground" || record.foreground_fallback === true) return true;
  if (typeof record.tool === "string" && CUA_FOREGROUND_TOOLS.has(record.tool)) return true;
  return Object.values(record).some(asksForForeground);
}

/**
 * Whether one call attaches to the person's running browser profile
 * (`browser_prepare` with `strategy: {"kind": "existing_profile"}`, directly,
 * as a nested step, or named in a `run_script` program). ADR 0249.
 */
export function cuaAttachesPersonBrowser(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "run_script" && typeof args.script === "string")
    return args.script.includes(EXISTING_PROFILE);
  return asksForExistingProfile(args);
}

/**
 * Whether one call may take the foreground: an explicit
 * `delivery_mode: "foreground"` (on the call, or on any step of `run_steps`),
 * `run_steps`' `foreground_fallback`, `bring_to_front`, an attach to the
 * person's running browser (its one-time setup brings the browser forward
 * and sends real input, ADR 0249), or a `run_script` program that names any
 * of them. Background delivery, the default, never does.
 */
export function cuaTakesForeground(tool: string, args: Record<string, unknown>): boolean {
  if (CUA_FOREGROUND_TOOLS.has(tool)) return true;
  if (tool === "run_script" && typeof args.script === "string")
    return CUA_FOREGROUND_SCRIPT.test(args.script);
  return asksForForeground(args) || asksForExistingProfile(args);
}

/**
 * One argument quoted so a Windows program parses it back unchanged
 * (`CommandLineToArgvW` rules). A plain argument is returned as it is.
 */
export function quoteWindowsArgument(value: string): string {
  if (value !== "" && !/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * `launch_app` arguments with each `additional_arguments` entry quoted. On
 * Windows the driver (0.49.9) joins the entries with bare spaces, so an
 * unquoted `--profile-directory=Profile 4` reaches a browser as two arguments
 * and creates a stray profile. Recheck this when the pinned version moves: if
 * the driver starts quoting, remove this.
 */
function quoteLaunchArguments(
  host: HostInfo,
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const extra = args.additional_arguments;
  if (tool !== "launch_app" || !Array.isArray(extra)) return args;
  if (host.kind !== "windows" && host.kind !== "wsl") return args;
  return {
    ...args,
    additional_arguments: extra.map((value: unknown) =>
      typeof value === "string" ? quoteWindowsArgument(value) : value,
    ),
  };
}

/** The pin key for this host, or undefined when no build covers it. */

export function cuaPlatform(host: HostInfo, arch: string): CuaPlatform | undefined {
  if (host.kind === "macos") return "darwin-universal";
  const mapped = archLabel(arch);
  if (!mapped) return undefined;
  if (host.kind === "windows" || host.kind === "wsl") return `windows-${mapped}`;
  if (host.kind === "linux") return `linux-${mapped}`;
  return undefined;
}

/** `CFBundleIdentifier` and `CFBundleShortVersionString` from an XML Info.plist. */
export function readBundleInfo(plistPath: string): { id?: string; version?: string } {
  let text: string;
  try {
    text = readFileSync(plistPath, "utf8");
  } catch {
    return {};
  }
  const value = (key: string): string | undefined =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text)?.[1];
  const out: { id?: string; version?: string } = {};
  const id = value("CFBundleIdentifier");
  const version = value("CFBundleShortVersionString");
  if (id) out.id = id;
  if (version) out.version = version;
  return out;
}

/**
 * Convert Windows paths in path-like keys of a JSON result back to the
 * caller's syntax. Non-JSON or path-free output is returned unchanged.
 */
export function translateWindowsResultPaths(
  stdout: string,
  toCaller: (path: string) => string,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return stdout;
  }
  let changed = false;
  // Strip the Win32 extended-length prefixes a driver may return:
  // `\\?\UNC\host\share` -> `\\host\share`, `\\?\C:\x` -> `C:\x`.
  const unprefix = (value: string): string =>
    value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
  const isWindowsPath = (value: string): boolean =>
    /^[A-Za-z]:\\/.test(unprefix(value)) || /^\\\\wsl/i.test(unprefix(value));
  const isPathKey = (key: string): boolean =>
    key === "path" || key === "paths" || key.endsWith("_path") || key.endsWith("_file");
  const convert = (value: unknown): unknown => {
    if (typeof value !== "string" || !isWindowsPath(value)) return value;
    changed = true;
    return toCaller(unprefix(value));
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (isPathKey(key) && typeof value === "string") out[key] = convert(value);
      else if (isPathKey(key) && Array.isArray(value)) out[key] = value.map(convert);
      else out[key] = walk(value);
    }
    return out;
  };
  const result = walk(parsed);
  if (!changed) return stdout;
  const pretty = stdout.trim().includes("\n");
  const trailing = stdout.endsWith("\n") ? "\n" : "";
  return `${pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result)}${trailing}`;
}

/** Create a Cua Driver adapter. Every side effect is injectable for tests. */
export function createCuaDriver(deps: CuaDeps = {}): DesktopDriver {
  const run = deps.spawnSync ?? defaultSpawnSync;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const baseEnv = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const home = deps.home ?? homedir;
  const applicationsDir = deps.macApplicationsDir ?? "/Applications";
  const appPath = posix.join(applicationsDir, CUA_APP_NAME);
  const appExecutable = posix.join(appPath, "Contents", "MacOS", "cua-driver");
  let userProfileCache: string | undefined;

  const windowsUserProfile =
    deps.windowsUserProfile ??
    ((host: HostInfo): string | undefined => {
      if (host.kind === "windows") return baseEnv().USERPROFILE?.trim() || undefined;
      const result = run(windowsExecutable("cmd.exe"), ["/c", "echo %USERPROFILE%"], {
        timeout: STATUS_TIMEOUT_MS,
        env: baseEnv(),
      });
      const value = normalize(result.stdout).trim();
      return result.status === 0 && /^[A-Za-z]:\\/.test(value) ? value : undefined;
    });

  const paths = wslPaths(deps.wslpath ?? defaultWslpath(run, baseEnv, STATUS_TIMEOUT_MS));

  function artifactFor(host: HostInfo): PinnedArtifact {
    const arch = deps.arch ?? process.arch;
    const platform = cuaPlatform(host, arch);
    if (!platform)
      throw new Error(
        `No pinned Cua Driver build for ${host.kind} on architecture ${arch}; supported: x64 (x86_64), arm64.`,
      );
    return (deps.pins ?? CUA_PINS)[platform];
  }

  function layout(host: HostInfo): { installDir: string; extracted: string; executable: string } {
    const stateDir = requireStateDir(host);
    const p = pathApi(host);
    const installDir = p.join(stateDir, "tools", "cua-driver", CUA_DRIVER_VERSION);
    const artifact = artifactFor(host);
    const extracted = p.join(installDir, ...artifact.executableEntry.split("/").slice(1));
    // On macOS the archive copy is staging; the driver runs from /Applications.
    const executable = host.kind === "macos" ? appExecutable : extracted;
    return { installDir, extracted, executable };
  }

  function preferenceFile(host: HostInfo): string {
    requireStateDir(host);
    if (host.kind === "macos" || host.kind === "linux")
      return posix.join(home(), ".cua-driver", "config.json");
    if (!userProfileCache) {
      const profile = windowsUserProfile(host);
      if (!profile)
        throw new Error(
          "Could not resolve the Windows user profile directory (%USERPROFILE%) for the driver's preference file.",
        );
      userProfileCache = profile;
    }
    if (host.kind === "windows") return win32.join(userProfileCache, ".cua-driver", "config.json");
    return posix.join(paths.toCaller(userProfileCache), ".cua-driver", "config.json");
  }

  /** The /Applications bundle is the pinned version from Cua. */
  function appCurrent(): boolean {
    const info = readBundleInfo(posix.join(appPath, "Contents", "Info.plist"));
    return (
      info.id === CUA_BUNDLE_ID && info.version === CUA_DRIVER_VERSION && existsSync(appExecutable)
    );
  }

  function installedExecutable(host: HostInfo): string | undefined {
    if (host.kind === "unsupported" || !host.desktopStateDir) return undefined;
    let artifact: PinnedArtifact;
    let where: ReturnType<typeof layout>;
    try {
      artifact = artifactFor(host);
      where = layout(host);
    } catch {
      return undefined;
    }
    if (!markerMatches(where.installDir, where.extracted, artifact, pathApi(host)))
      return undefined;
    if (host.kind === "macos" && !appCurrent()) return undefined;
    return existsSync(where.executable) ? where.executable : undefined;
  }

  function driverEnv(host: HostInfo): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv(), [CUA_TELEMETRY_ENV]: "0" };
    return host.kind === "wsl" ? withWslEnv(env, [CUA_TELEMETRY_ENV]) : env;
  }

  function requireExecutable(host: HostInfo): string {
    requireStateDir(host);
    const exe = installedExecutable(host);
    if (!exe)
      throw new Error(
        `Cua Driver ${CUA_DRIVER_VERSION} is not installed for this desktop; install it with the computer install command first.`,
      );
    return exe;
  }

  function exec(host: HostInfo, args: string[], timeout: number): DriverCallResult {
    const exe = requireExecutable(host);
    const result = run(exe, args, { timeout, env: driverEnv(host) });
    return toCallResult(`cua-driver ${args[0]}`, timeout, result);
  }

  /**
   * Where Harnery records how it started the daemon. The driver's own status
   * does not report its launch grants, so the record (keyed by the daemon's
   * pid) is how status and `call` know whether the running daemon can attach
   * to the person's browser.
   */
  function startRecordPath(host: HostInfo): string {
    return pathApi(host).join(requireStateDir(host), "tools", "cua-driver", "daemon-start.json");
  }

  interface StartRecord {
    pid?: number;
    browser_attach?: boolean;
    version?: string;
    started_at?: string;
  }

  function readStartRecord(host: HostInfo): StartRecord {
    try {
      const value = JSON.parse(readFileSync(startRecordPath(host), "utf8")) as unknown;
      return value && typeof value === "object" ? (value as StartRecord) : {};
    } catch {
      return {};
    }
  }

  function writeStartRecord(host: HostInfo, record: StartRecord & { pid: number }) {
    const path = startRecordPath(host);
    try {
      mkdirSync(pathApi(host).dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        `${JSON.stringify({ started_at: new Date(now()).toISOString(), ...record })}\n`,
      );
      renameSync(tmp, path);
    } catch {
      // Best effort: without the record the daemon's grant reads as unknown.
    }
  }

  /** The running daemon's version from `get_config`, or undefined on any failure. */
  function queryDaemonVersion(host: HostInfo): string | undefined {
    try {
      const result = exec(host, ["call", "get_config", "{}"], DAEMON_PROBE_TIMEOUT_MS);
      if (result.exitCode !== 0) return undefined;
      const json = result.json as { version?: unknown } | undefined;
      return json && typeof json.version === "string" && json.version !== ""
        ? json.version
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Check whether a recorded daemon pid is still alive and still a cua-driver
   * process (guards against pid reuse). Used only when `status` went unanswered
   * (ADR 0287). Uses `tasklist.exe` on Windows/WSL to avoid slow PowerShell startup.
   */
  function defaultIsDaemonProcessAlive(host: HostInfo, pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      if (host.kind === "windows" || host.kind === "wsl") {
        const result = run(
          windowsExecutable("tasklist.exe"),
          ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
          { timeout: STATUS_TIMEOUT_MS, env: baseEnv() },
        );
        if (result.status !== 0) return false;
        const pattern = new RegExp(`^"cua-driver\\.exe"\\s*,\\s*"${pid}"`, "i");
        return normalize(result.stdout)
          .split("\n")
          .some((line) => pattern.test(line.trim()));
      }
      const result = run("ps", ["-o", "comm=", "-p", String(pid)], {
        timeout: STATUS_TIMEOUT_MS,
        env: baseEnv(),
      });
      if (result.status !== 0) return false;
      return /\bcua-driver\b/i.test(normalize(result.stdout));
    } catch {
      return false;
    }
  }

  const checkProcessAlive = deps.isDaemonProcessAlive ?? defaultIsDaemonProcessAlive;

  function daemonStatus(host: HostInfo): DaemonStatus {
    const result = exec(host, ["status"], DAEMON_PROBE_TIMEOUT_MS);
    const text = result.stdout.trim() || result.stderr.trim();
    const detail = text.split("\n").slice(0, 3).join("\n");
    if (result.runFailure) {
      const unanswered: DaemonStatus["unanswered"] =
        result.runFailure === "timeout" ? "timeout" : "error";
      const record = readStartRecord(host);
      if (
        typeof record.pid === "number" &&
        Number.isInteger(record.pid) &&
        record.pid > 0 &&
        checkProcessAlive(host, record.pid)
      ) {
        return {
          running: true,
          unanswered,
          detail,
          pid: record.pid,
          ...(typeof record.browser_attach === "boolean"
            ? { browserAttach: record.browser_attach }
            : {}),
          ...(typeof record.version === "string" && record.version !== ""
            ? { version: record.version }
            : {}),
        };
      }
      return { running: false, unanswered, detail };
    }
    const running = result.exitCode === 0 && !/not running/i.test(result.stdout);
    const status: DaemonStatus = { running, detail };
    if (!running) return status;
    const pid = /pid:\s*(\d+)/i.exec(result.stdout);
    const record = pid ? readStartRecord(host) : {};
    const sameDaemon = pid !== null && record.pid === Number(pid[1]);
    if (pid) {
      status.pid = Number(pid[1]);
      if (sameDaemon && typeof record.browser_attach === "boolean")
        status.browserAttach = record.browser_attach;
    }
    if (sameDaemon && typeof record.version === "string" && record.version !== "") {
      status.version = record.version;
      return status;
    }
    const version = queryDaemonVersion(host);
    if (version === undefined) return status;
    status.version = version;
    // Remember it for this pid so later status reads cost no extra process.
    if (status.pid !== undefined)
      writeStartRecord(
        host,
        sameDaemon
          ? { ...record, pid: status.pid, version }
          : { pid: status.pid, version, started_at: undefined },
      );
    return status;
  }

  function planInstall(host: HostInfo): InstallPlan {
    requireStateDir(host);
    const artifact = artifactFor(host);
    const { installDir, executable } = layout(host);
    const plan: InstallPlan = {
      driver: CUA_DRIVER_ID,
      version: CUA_DRIVER_VERSION,
      host: host.kind,
      artifact,
      installDir,
      executable,
      alreadyInstalled: installedExecutable(host) === executable,
      preferenceFile: preferenceFile(host),
      preferences: { ...CUA_PREFERENCES },
    };
    if (host.kind === "macos") {
      const existing = readBundleInfo(posix.join(appPath, "Contents", "Info.plist"));
      plan.steps = [
        `Verify the ${CUA_APP_NAME} signature (codesign --verify --deep --strict) and bundle id ${CUA_BUNDLE_ID}.`,
        existing.id
          ? `Replace ${appPath} (${existing.id} ${existing.version ?? "unknown version"}) with ${CUA_DRIVER_VERSION} unless it already matches.`
          : `Copy ${CUA_APP_NAME} to ${appPath}; macOS ties the driver's permission grants to that location.`,
      ];
      plan.setup = [
        "Starting the daemon opens System Settings: turn on CuaDriver under Privacy & Security > Accessibility " +
          "(Device Control and Data Access on macOS 27 and later) and > Screen Recording, then restart the daemon " +
          "(computer down, then computer up). A new grant can take about a minute to apply.",
      ];
    }
    if (host.kind === "linux")
      plan.setup = ["Run from the signed-in user's graphical session with at-spi2-core installed."];
    return plan;
  }

  function placeMacApp(plan: InstallPlan): void {
    const staged = posix.join(plan.installDir, CUA_APP_NAME);
    const verify = run("codesign", ["--verify", "--deep", "--strict", staged], {
      timeout: 60_000,
      env: baseEnv(),
    });
    if (verify.status !== 0)
      throw new Error(
        `${CUA_APP_NAME} failed signature verification; ${appPath} was not changed. ${normalize(
          verify.stderr || verify.error?.message || "",
        ).trim()}`.trim(),
      );
    const stagedInfo = readBundleInfo(posix.join(staged, "Contents", "Info.plist"));
    if (stagedInfo.id !== CUA_BUNDLE_ID)
      throw new Error(
        `Downloaded app has bundle id ${stagedInfo.id ?? "<missing>"}, not ${CUA_BUNDLE_ID}; ${appPath} was not changed.`,
      );
    if (appCurrent()) return;
    const existing = readBundleInfo(posix.join(appPath, "Contents", "Info.plist"));
    if (existsSync(appPath) && existing.id !== CUA_BUNDLE_ID)
      throw new Error(
        `${appPath} exists but is not Cua Driver (bundle id ${existing.id ?? "<missing>"}); move it aside, then retry.`,
      );
    const temp = posix.join(
      applicationsDir,
      `.${CUA_APP_NAME}.harnery-${randomBytes(4).toString("hex")}`,
    );
    const copy = run("ditto", [staged, temp], { timeout: 120_000, env: baseEnv() });
    if (copy.status !== 0) {
      rmSync(temp, { recursive: true, force: true });
      throw new Error(
        `Copying ${CUA_APP_NAME} to ${applicationsDir} failed: ${normalize(
          copy.stderr || copy.error?.message || "no output",
        ).trim()}`,
      );
    }
    if (existsSync(appPath)) rmSync(appPath, { recursive: true, force: true });
    renameSync(temp, appPath);
  }

  async function install(plan: InstallPlan): Promise<InstallResult> {
    if (plan.host === "unsupported")
      throw new Error("Computer use is not supported on this host; nothing to install.");
    const p = plan.host === "windows" ? win32 : posix;
    // Preferences go down before the binary can ever run, installed or not.
    if (plan.preferenceFile && plan.preferences)
      mergePreferences(plan.preferenceFile, plan.preferences, p);
    const extracted = await installPinnedArchive({
      artifact: plan.artifact,
      installDir: plan.installDir,
      p,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      now,
    });
    let appChanged = false;
    if (plan.host === "macos") {
      appChanged = !appCurrent();
      placeMacApp(plan);
    }
    const installed = extracted || appChanged;
    return { ...plan, alreadyInstalled: !installed, installed };
  }

  async function startDaemon(
    host: HostInfo,
    options: DaemonStartOptions = {},
  ): Promise<DaemonStatus> {
    const exe = requireExecutable(host);
    const current = options.current ?? daemonStatus(host);
    if (current.running || current.unanswered) return current;
    const env = driverEnv(host);
    const browserAttach = options.browserAttach === true;
    const serveArgs = ["serve", ...(browserAttach ? CUA_BROWSER_ATTACH_GRANT : [])];
    if (host.kind === "wsl") {
      const windowsExe = paths.toWindows(exe).replace(/'/g, "''");
      const argumentList = serveArgs.map((arg) => `'${arg}'`).join(",");
      const command = `Start-Process -FilePath '${windowsExe}' -ArgumentList ${argumentList} -WindowStyle Hidden`;
      const result = run(windowsExecutable("powershell.exe"), ["-NoProfile", "-Command", command], {
        timeout: 30_000,
        env,
      });
      if (result.status !== 0)
        throw new Error(
          `Starting the driver daemon failed: ${normalize(
            result.stderr || result.stdout || result.error?.message || "no output",
          )
            .trim()
            .slice(0, 400)}`,
        );
    } else {
      (deps.spawnDetached ?? defaultSpawnDetached)(exe, serveArgs, env);
    }
    const deadline = now() + START_DEADLINE_MS;
    let delay = START_POLL_INITIAL_MS;
    let status = current;
    while (now() < deadline) {
      await sleep(delay);
      delay = Math.min(delay * 2, START_POLL_MAX_MS);
      status = daemonStatus(host);
      if (status.running && !status.unanswered) {
        if (status.pid !== undefined) {
          // Harnery started the pinned executable, so the version is known.
          writeStartRecord(host, {
            pid: status.pid,
            browser_attach: browserAttach,
            version: CUA_DRIVER_VERSION,
          });
          status.browserAttach = browserAttach;
          status.version = CUA_DRIVER_VERSION;
        }
        return status;
      }
    }
    return status;
  }

  /** What to do when the daemon reports `permissions_pending`, for doctor and call. */
  function permissionsPendingHint(): string {
    return (
      `macOS has not yet granted Accessibility and Screen Recording to CuaDriver (${appPath}). ` +
      "Turn on CuaDriver under both in System Settings > Privacy & Security (Accessibility is named " +
      "Device Control and Data Access on macOS 27 and later), then restart the driver daemon (computer down, then computer up). " +
      "A new grant can take about a minute to apply."
    );
  }

  const isPermissionsPending = (result: DriverCallResult): boolean =>
    /permissions_pending/.test(result.stdout) || /permissions_pending/.test(result.stderr);

  function health(host: HostInfo): DriverCallResult {
    const result = exec(host, ["call", "health_report", "{}"], CALL_TIMEOUT_MS);
    if (result.json !== undefined) return result;
    const text = `${result.stdout}\n${result.stderr}`;
    let check: { name: string; status: string; message: string } | undefined;
    if (host.kind === "macos" && isPermissionsPending(result))
      check = { name: "tcc_permissions", status: "fail", message: permissionsPendingHint() };
    else if (/daemon is not running/i.test(text))
      check = {
        name: "daemon",
        status: "fail",
        message: "not running; start it with the computer up command",
      };
    if (!check) return result;
    const json = { checks: [check] };
    return { exitCode: 1, stdout: `${JSON.stringify(json)}\n`, stderr: "", json };
  }

  const sessionEnded = (result: DriverCallResult): boolean =>
    SESSION_ENDED.test(result.stdout) || SESSION_ENDED.test(result.stderr);

  function call(host: HostInfo, tool: string, args: Record<string, unknown>): DriverCallResult {
    const argv = ["call", tool, JSON.stringify(quoteLaunchArguments(host, tool, args))];
    let result = exec(host, argv, CALL_TIMEOUT_MS);
    // The driver ended an idle named session: start it again once, then retry once.
    if (typeof args.session === "string" && args.session !== "" && sessionEnded(result)) {
      exec(
        host,
        ["call", "start_session", JSON.stringify({ session: args.session })],
        CALL_TIMEOUT_MS,
      );
      result = exec(host, argv, CALL_TIMEOUT_MS);
    }
    if (host.kind === "macos" && isPermissionsPending(result))
      result.stderr += `${permissionsPendingHint()}\n`;
    return result;
  }

  function listWindows(host: HostInfo, filter: Record<string, unknown> = {}) {
    return parseWindowList(
      exec(host, ["call", "list_windows", JSON.stringify(filter)], CALL_TIMEOUT_MS).stdout,
    );
  }

  /** The executable path of process `pid`, read from the operating system. */
  function browserExecutable(host: HostInfo, pid: number): string {
    let result: SpawnResult;
    if (host.kind === "windows" || host.kind === "wsl")
      result = run(
        windowsExecutable("powershell.exe"),
        ["-NoProfile", "-Command", processPathScript(pid)],
        { timeout: 30_000, env: baseEnv() },
      );
    else if (host.kind === "macos")
      result = run("ps", ["-o", "comm=", "-p", String(pid)], {
        timeout: STATUS_TIMEOUT_MS,
        env: baseEnv(),
      });
    else
      result = run("readlink", [`/proc/${pid}/exe`], {
        timeout: STATUS_TIMEOUT_MS,
        env: baseEnv(),
      });
    const path = normalize(result.stdout).trim().split("\n")[0]?.trim() ?? "";
    if (result.status !== 0 || path === "")
      throw new Error(`Could not find the executable of browser process ${pid}.`);
    return path;
  }

  /** The person's default browser as an app-name pattern, when the system says and it is supported. */
  function defaultBrowser(host: HostInfo): RegExp | undefined {
    let result: SpawnResult;
    try {
      if (host.kind === "windows" || host.kind === "wsl")
        result = run(
          windowsExecutable("powershell.exe"),
          ["-NoProfile", "-Command", DEFAULT_BROWSER_SCRIPT],
          { timeout: 30_000, env: baseEnv() },
        );
      else if (host.kind === "linux")
        result = run("xdg-settings", ["get", "default-web-browser"], {
          timeout: STATUS_TIMEOUT_MS,
          env: baseEnv(),
        });
      else return undefined;
    } catch {
      return undefined;
    }
    if (result.status !== 0) return undefined;
    return defaultBrowserPattern(normalize(result.stdout).trim().split("\n")[0] ?? "");
  }

  async function openBrowserWindow(
    host: HostInfo,
    options: { url?: string; pid?: number; profile?: string },
  ): Promise<WindowRef> {
    const url = checkBrowserUrl(options.url);
    if (options.pid !== undefined && (!Number.isInteger(options.pid) || options.pid <= 0))
      throw new Error(`pid must be a positive integer, got ${String(options.pid)}.`);
    const before = listWindows(host);
    const pid = options.pid ?? pickBrowser(before, defaultBrowser(host));
    const known = new Set(before.filter((w) => w.pid === pid).map((w) => w.window_id));
    const exe = browserExecutable(host, pid);
    if (host.kind === "windows" || host.kind === "wsl") {
      const result = run(
        windowsExecutable("powershell.exe"),
        ["-NoProfile", "-Command", newWindowScript(exe, url, options.profile)],
        { timeout: 30_000, env: baseEnv() },
      );
      if (result.status !== 0)
        throw new Error(
          `Opening a browser window failed: ${normalize(
            result.stderr || result.stdout || result.error?.message || "no output",
          )
            .trim()
            .slice(0, 400)}`,
        );
    } else {
      (deps.spawnDetached ?? defaultSpawnDetached)(
        exe,
        [
          ...(options.profile ? [`--profile-directory=${options.profile}`] : []),
          "--new-window",
          url,
        ],
        baseEnv(),
      );
    }
    const deadline = now() + OPEN_WINDOW_DEADLINE_MS;
    while (now() < deadline) {
      await sleep(OPEN_WINDOW_POLL_MS);
      const fresh = listWindows(host, { pid }).find(
        (w) => w.pid === pid && !known.has(w.window_id),
      );
      if (fresh) return { pid, window_id: fresh.window_id };
    }
    throw new Error(
      `The browser (pid ${pid}) did not open a new window within ${OPEN_WINDOW_DEADLINE_MS / 1000} s.`,
    );
  }

  function closeWindow(host: HostInfo, window: WindowRef): boolean {
    if (host.kind !== "windows" && host.kind !== "wsl") return false;
    const script = closeWindowScript(window);
    const result = run(windowsExecutable("powershell.exe"), ["-NoProfile", "-Command", script], {
      timeout: 30_000,
      env: baseEnv(),
    });
    return result.status === 0 && normalize(result.stdout).trim() === "True";
  }

  function windowExists(host: HostInfo, window: WindowRef): boolean | undefined {
    if (host.kind !== "windows" && host.kind !== "wsl") return undefined;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", windowExistsScript(window)],
      { timeout: 30_000, env: baseEnv() },
    );
    const text = normalize(result.stdout).trim();
    return result.status === 0 && /^(True|False)$/.test(text) ? text === "True" : undefined;
  }

  function showTab(
    host: HostInfo,
    window: WindowRef,
    session: string,
    index: number,
    options?: { returnTo?: number; opened?: boolean },
  ): boolean {
    if (host.kind !== "windows" && host.kind !== "wsl") return false;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", showTabScript(window, session, index, options)],
      { timeout: 30_000, env: baseEnv() },
    );
    return result.status === 0 && normalize(result.stdout).trim() === "True";
  }

  function closeGroupTabs(host: HostInfo, window: WindowRef, session: string, max: number): number {
    if (host.kind !== "windows" && host.kind !== "wsl") return 0;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", closeGroupTabsScript(window, session, max)],
      { timeout: 60_000, env: baseEnv() },
    );
    const text = normalize(result.stdout).trim();
    return result.status === 0 && /^\d+$/.test(text) ? Number(text) : 0;
  }

  function tabCount(host: HostInfo, window: WindowRef): number | undefined {
    if (host.kind !== "windows" && host.kind !== "wsl") return undefined;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", tabCountScript(window)],
      { timeout: 30_000, env: baseEnv() },
    );
    const text = normalize(result.stdout).trim();
    return result.status === 0 && /^\d+$/.test(text) ? Number(text) : undefined;
  }

  function settleDebugging(
    host: HostInfo,
    pid: number,
  ): { cancelled: number; notice: boolean } | undefined {
    if (host.kind !== "windows" && host.kind !== "wsl") return undefined;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", settleDebuggingScript(pid)],
      { timeout: 60_000, env: baseEnv() },
    );
    return result.status === 0 ? parseSettled(normalize(result.stdout)) : undefined;
  }

  function frontWindow(host: HostInfo): number | undefined {
    if (host.kind !== "windows" && host.kind !== "wsl") return undefined;
    const result = run(
      windowsExecutable("powershell.exe"),
      ["-NoProfile", "-Command", FRONT_WINDOW_SCRIPT],
      { timeout: 30_000, env: baseEnv() },
    );
    const handle = Number(normalize(result.stdout).trim());
    return result.status === 0 && Number.isInteger(handle) && handle > 0 ? handle : undefined;
  }

  function windowsOf(host: HostInfo, pid: number): (WindowRef & { frame?: Rect })[] {
    if (!Number.isInteger(pid) || pid <= 0)
      throw new Error(`pid must be a positive integer, got ${String(pid)}.`);
    return listWindows(host, { pid })
      .filter((w) => w.pid === pid)
      .map((w) =>
        w.frame ? { pid, window_id: w.window_id, frame: w.frame } : { pid, window_id: w.window_id },
      );
  }

  function frameOf(host: HostInfo, window: WindowRef): Rect | undefined {
    return windowsOf(host, window.pid).find((w) => w.window_id === window.window_id)?.frame;
  }

  /**
   * Move and/or resize one window. The driver's own verdict is often
   * "unverifiable" when the program clamps the size to its minimum, so the
   * frame read back afterwards is the answer, not that verdict.
   */
  function setWindowFrame(
    host: HostInfo,
    window: WindowRef,
    frame: Partial<Rect>,
  ): Rect | undefined {
    for (const [key, value] of Object.entries(frame))
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
        throw new Error(`${key} must be a finite number, got ${String(value)}.`);
    const current = frameOf(host, window);
    if (!current) return undefined;
    const args = windowFrameArgs(window, current, frame);
    const result = exec(host, ["call", "set_window_frame", JSON.stringify(args)], CALL_TIMEOUT_MS);
    if (result.exitCode !== 0) return undefined;
    const json = result.json;
    if (
      json &&
      typeof json === "object" &&
      !Array.isArray(json) &&
      isCuaRefusal(json as Record<string, unknown>)
    )
      return undefined;
    return frameOf(host, window);
  }

  function stopDaemon(host: HostInfo): DaemonStatus {
    exec(host, ["stop"], DAEMON_PROBE_TIMEOUT_MS);
    return daemonStatus(host);
  }

  function translateArgsPaths(
    host: HostInfo,
    _tool: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (host.kind !== "wsl") return args;
    const convert = (value: unknown): unknown =>
      typeof value === "string" && value.startsWith("/") ? paths.toWindows(value) : value;
    const out: Record<string, unknown> = { ...args };
    for (const [key, value] of Object.entries(args)) {
      if (!PATH_ARG_KEYS.has(key)) continue;
      out[key] = Array.isArray(value) ? value.map(convert) : convert(value);
    }
    return out;
  }

  return {
    id: CUA_DRIVER_ID,
    version: CUA_DRIVER_VERSION,
    summary:
      "tool calls with JSON arguments; accessibility, keyboard and pixel routes; screenshots; isolated browser control through CDP",
    hasDaemon: true,
    callTimeoutMs: CALL_TIMEOUT_MS,
    takesForeground: cuaTakesForeground,
    attachesPersonBrowser: cuaAttachesPersonBrowser,
    supportsBrowserAttach: true,
    browserCalls: cuaBrowserCalls,
    browserObservation: cuaBrowserObservation,
    openBrowserWindow,
    showTab,
    frontWindow,
    tabCount,
    closeGroupTabs,
    settleDebugging,
    closeWindow,
    windowExists,
    setWindowFrame,
    windowsOf,
    launchedProcess: cuaLaunchedProcess,
    planInstall,
    install,
    installedExecutable,
    daemonStatus,
    startDaemon,
    stopDaemon,
    call,
    listTools: (host) => exec(host, ["list-tools"], CALL_TIMEOUT_MS),
    describe: (host, tool) => exec(host, ["describe", tool], CALL_TIMEOUT_MS),
    health,
    translateArgsPaths,
    translateResultPaths: (host, stdout) =>
      host.kind === "wsl" ? translateWindowsResultPaths(stdout, paths.toCaller) : stdout,
  };
}

export const cuaDriver: DesktopDriver = createCuaDriver();
