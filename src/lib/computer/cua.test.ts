import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { buildTarGz } from "../../../tests/helpers/tar-fixture.ts";
import { buildZip } from "../zip/index.ts";
import {
  CUA_DRIVER_VERSION,
  CUA_PINS,
  type CuaDeps,
  createCuaDriver,
  cuaAttachesPersonBrowser,
  cuaTakesForeground,
  DAEMON_PROBE_TIMEOUT_MS,
  INSTALL_MARKER,
  quoteWindowsArgument,
  type SpawnResult,
  START_DEADLINE_MS,
} from "./cua.ts";
import type { HostInfo } from "./types.ts";

const { join } = posix;

const TOP = `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64`;
const FILES = [
  "cua-driver.exe",
  "cua-driver-uia.exe",
  "cua-cursor-theme.exe",
  "cua_driver_sdk.dll",
  "cua_driver_node_runtime.node",
  "cua_driver_abi.h",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
];

let root: string;
beforeEach(() => {
  // These tests simulate POSIX hosts, whose plans join paths with posix syntax.
  // Forward slashes keep a Windows temp dir valid for both that and the file system.
  root = mkdtempSync(join(tmpdir(), "cua-test-")).replace(/\\/g, "/");
});
afterEach(() => {
  removeDir(root);
});

function wslHost(): HostInfo {
  return { kind: "wsl", desktopStateDir: join(root, "state") };
}

function buildArchive(): { bytes: Uint8Array<ArrayBuffer>; sha256: string } {
  const src = join(root, "src");
  mkdirSync(join(src, TOP), { recursive: true });
  for (const name of FILES) writeFileSync(join(src, TOP, name), `content of ${name}`);
  const { bytes } = buildZip([TOP], { base: src });
  return {
    bytes: new Uint8Array(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function pinsWith(sha256: string): typeof CUA_PINS {
  return { ...CUA_PINS, "windows-x86_64": { ...CUA_PINS["windows-x86_64"], sha256 } };
}

interface Call {
  command: string;
  args: string[];
  timeout: number;
  env: NodeJS.ProcessEnv;
}

function recorder(respond: (c: Call) => Partial<SpawnResult> = () => ({})) {
  const calls: Call[] = [];
  const spawnSync: CuaDeps["spawnSync"] = (command, args, options) => {
    const call = { command, args, ...options };
    calls.push(call);
    return { status: 0, stdout: "", stderr: "", ...respond(call) };
  };
  return { calls, spawnSync };
}

function profileDir(): string {
  return join(root, "profile");
}

function baseDeps(extra: Partial<CuaDeps> = {}): CuaDeps {
  return {
    arch: "x64",
    env: { PATH: "/usr/bin" },
    // The WSL default converts a drive path; tests point at a temp dir instead.
    windowsUserProfile: () => "C:\\Users\\me",
    ...extra,
  };
}

/** A WSL driver whose preference file lands in the temp root. */
function tempDriver(extra: Partial<CuaDeps> = {}) {
  const driver = createCuaDriver(baseDeps(extra));
  const host = wslHost();
  const plan = { ...driver.planInstall(host), preferenceFile: join(profileDir(), "config.json") };
  return { driver, host, plan };
}

describe("planInstall", () => {
  test("WSL plan uses /mnt paths, the pinned artifact and telemetry off", () => {
    const driver = createCuaDriver(baseDeps());
    const plan = driver.planInstall({
      kind: "wsl",
      desktopStateDir: "/mnt/c/Users/me/AppData/Local/harnery",
    });
    expect(plan.installDir).toBe(
      `/mnt/c/Users/me/AppData/Local/harnery/tools/cua-driver/${CUA_DRIVER_VERSION}`,
    );
    expect(plan.executable).toBe(`${plan.installDir}/cua-driver.exe`);
    expect(plan.preferenceFile).toBe("/mnt/c/Users/me/.cua-driver/config.json");
    expect(plan.preferences).toEqual({ telemetry_enabled: false });
    expect(plan.artifact).toEqual(CUA_PINS["windows-x86_64"]);
    expect(plan.artifact.url).toBe(
      `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${TOP}.zip`,
    );
    expect(plan.alreadyInstalled).toBe(false);
    expect(plan.driver).toBe("cua");
    expect(plan.host).toBe("wsl");
  });

  test("Windows plan uses Windows path syntax", () => {
    const driver = createCuaDriver(baseDeps({ arch: "arm64" }));
    const plan = driver.planInstall({
      kind: "windows",
      desktopStateDir: "C:\\Users\\me\\AppData\\Local\\harnery",
    });
    expect(plan.executable).toBe(
      `C:\\Users\\me\\AppData\\Local\\harnery\\tools\\cua-driver\\${CUA_DRIVER_VERSION}\\cua-driver.exe`,
    );
    expect(plan.preferenceFile).toBe("C:\\Users\\me\\.cua-driver\\config.json");
    expect(plan.artifact).toEqual(CUA_PINS["windows-arm64"]);
  });

  test("unsupported hosts and architectures refuse", () => {
    const driver = createCuaDriver(baseDeps());
    expect(() => driver.planInstall({ kind: "unsupported", reason: "macOS later" })).toThrow(
      /macOS later/,
    );
    const odd = createCuaDriver(baseDeps({ arch: "ia32" }));
    expect(() => odd.planInstall(wslHost())).toThrow(/architecture ia32/);
  });
});

describe("install", () => {
  test("refuses an archive whose SHA-256 does not match", async () => {
    const { bytes } = buildArchive();
    const { driver, host, plan } = tempDriver({
      fetch: async () => new Response(bytes),
    });
    await expect(driver.install(plan)).rejects.toThrow(/does not match the pinned/);
    expect(existsSync(plan.installDir)).toBe(false);
    expect(driver.installedExecutable(host)).toBeUndefined();
  });

  test("extracts a matching archive flat, writes the marker and is idempotent", async () => {
    const { bytes, sha256 } = buildArchive();
    let downloads = 0;
    const { driver, host, plan } = tempDriver({
      pins: pinsWith(sha256),
      fetch: async (_url, init) => {
        downloads++;
        expect(init?.redirect).toBe("follow");
        return new Response(bytes);
      },
    });
    const result = await driver.install(plan);
    expect(result.installed).toBe(true);
    for (const name of FILES) expect(existsSync(join(plan.installDir, name))).toBe(true);
    expect(existsSync(join(plan.installDir, TOP))).toBe(false);
    const marker = JSON.parse(readFileSync(join(plan.installDir, INSTALL_MARKER), "utf8"));
    expect(marker.version).toBe(CUA_DRIVER_VERSION);
    expect(marker.sha256).toBe(sha256);
    expect(typeof marker.installed_at).toBe("string");
    expect(driver.installedExecutable(host)).toBe(plan.executable);

    const again = await driver.install(plan);
    expect(again.installed).toBe(false);
    expect(again.alreadyInstalled).toBe(true);
    expect(downloads).toBe(1);
  });

  test("a marker for another hash is not an install", async () => {
    const { bytes, sha256 } = buildArchive();
    const { driver, host, plan } = tempDriver({
      pins: pinsWith(sha256),
      fetch: async () => new Response(bytes),
    });
    await driver.install(plan);
    const other = createCuaDriver(baseDeps());
    expect(other.installedExecutable(host)).toBeUndefined();
  });

  test("merges preferences without dropping existing keys", async () => {
    const { bytes, sha256 } = buildArchive();
    const { driver, plan } = tempDriver({
      pins: pinsWith(sha256),
      fetch: async () => new Response(bytes),
    });
    mkdirSync(profileDir(), { recursive: true });
    writeFileSync(plan.preferenceFile, JSON.stringify({ telemetry_enabled: true, theme: "dark" }));
    await driver.install(plan);
    expect(JSON.parse(readFileSync(plan.preferenceFile, "utf8"))).toEqual({
      telemetry_enabled: false,
      theme: "dark",
    });
  });

  test("refuses to clobber an unreadable preference file", async () => {
    const { driver, plan } = tempDriver({ fetch: async () => new Response("x") });
    mkdirSync(profileDir(), { recursive: true });
    writeFileSync(plan.preferenceFile, "{ not json");
    await expect(driver.install(plan)).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(plan.preferenceFile, "utf8")).toBe("{ not json");
  });
});

/** Install a fake driver into the temp root and return a driver using `spawnSync`. */
async function installed(extra: Partial<CuaDeps> = {}) {
  const { bytes, sha256 } = buildArchive();
  const setup = tempDriver({ pins: pinsWith(sha256), fetch: async () => new Response(bytes) });
  await setup.driver.install(setup.plan);
  const driver = createCuaDriver(baseDeps({ pins: pinsWith(sha256), ...extra }));
  return { driver, host: setup.host, exe: setup.plan.executable };
}

describe("running the driver", () => {
  test("call passes tool + JSON args, normalizes CRLF, parses JSON, sets telemetry env", async () => {
    const rec = recorder(() => ({ stdout: '{\r\n  "ok": true\r\n}\r\n', stderr: "warn\r\n" }));
    const { driver, host, exe } = await installed({
      spawnSync: rec.spawnSync,
      env: { PATH: "/usr/bin", WSLENV: "FOO/u" },
    });
    const result = driver.call(host, "list_windows", { pid: 7 });
    expect(rec.calls[0]?.command).toBe(exe);
    expect(rec.calls[0]?.args).toEqual(["call", "list_windows", '{"pid":7}']);
    expect(rec.calls[0]?.timeout).toBe(120_000);
    expect(rec.calls[0]?.env.CUA_DRIVER_RS_TELEMETRY_ENABLED).toBe("0");
    expect(rec.calls[0]?.env.WSLENV).toBe("FOO/u:CUA_DRIVER_RS_TELEMETRY_ENABLED");
    expect(result.stdout).toBe('{\n  "ok": true\n}\n');
    expect(result.stderr).toBe("warn\n");
    expect(result.json).toEqual({ ok: true });
    expect(result.exitCode).toBe(0);
  });

  test("launch_app quotes additional_arguments, which the Windows driver joins with spaces", async () => {
    const rec = recorder(() => ({ stdout: '{"pid":12}' }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const args = {
      path: "C:\\Program Files\\Browser\\browser.exe",
      additional_arguments: ["--profile-directory=Profile 4", "--new-window"],
    };
    driver.call(host, "launch_app", args);
    expect(JSON.parse(rec.calls[0]?.args[2] ?? "")).toEqual({
      path: "C:\\Program Files\\Browser\\browser.exe",
      additional_arguments: ['"--profile-directory=Profile 4"', "--new-window"],
    });
    // The caller's object is left alone, and no other tool is touched.
    expect(args.additional_arguments[0]).toBe("--profile-directory=Profile 4");
    driver.call(host, "other_tool", { additional_arguments: ["a b"] });
    expect(JSON.parse(rec.calls[1]?.args[2] ?? "")).toEqual({ additional_arguments: ["a b"] });
  });

  test("quoteWindowsArgument follows the Windows argument rules", () => {
    const cases: [string, string][] = [
      ["--new-window", "--new-window"],
      ["C:\\dir\\", "C:\\dir\\"],
      ["", '""'],
      ["a b", '"a b"'],
      ["a\tb", '"a\tb"'],
      ['a"b', '"a\\"b"'],
      ['a\\"b', '"a\\\\\\"b"'],
      ["C:\\my dir\\", '"C:\\my dir\\\\"'],
    ];
    for (const [value, quoted] of cases) expect(quoteWindowsArgument(value)).toBe(quoted);
  });

  test("non-JSON output leaves json undefined; other subcommands use their vectors", async () => {
    const rec = recorder(() => ({ stdout: "click: Click an element\r\n" }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(driver.listTools(host).json).toBeUndefined();
    driver.describe(host, "click");
    driver.health(host);
    expect(rec.calls.map((c) => c.args)).toEqual([
      ["list-tools"],
      ["describe", "click"],
      ["call", "health_report", "{}"],
    ]);
    expect(rec.calls[0]?.env.WSLENV).toBe("CUA_DRIVER_RS_TELEMETRY_ENABLED");
  });

  test("a missing install fails with a plain message", () => {
    const driver = createCuaDriver(baseDeps());
    expect(() => driver.call(wslHost(), "x", {})).toThrow(/not installed/);
  });

  test("daemonStatus parses running, pid and not running", async () => {
    let out = "running\npid: 4242\nsocket: x\nextra\n";
    const rec = recorder((c) => (c.args[1] === "get_config" ? { status: 1 } : { stdout: out }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(driver.daemonStatus(host)).toEqual({
      running: true,
      pid: 4242,
      detail: "running\npid: 4242\nsocket: x",
    });
    expect(rec.calls[0]?.args).toEqual(["status"]);
    expect(rec.calls[0]?.timeout).toBe(DAEMON_PROBE_TIMEOUT_MS);
    // A failed version query leaves the version unknown.
    expect(rec.calls[1]?.args).toEqual(["call", "get_config", "{}"]);
    expect(rec.calls[1]?.timeout).toBe(DAEMON_PROBE_TIMEOUT_MS);
    out = "cua-driver daemon is not running\n";
    rec.calls.length = 0;
    expect(driver.daemonStatus(host).running).toBe(false);
    expect(rec.calls.map((c) => c.args[0])).toEqual(["status"]);
  });

  test("daemonStatus asks a daemon of unknown origin for its version once, then reads the record", async () => {
    const rec = recorder((c) =>
      c.args[1] === "get_config"
        ? { stdout: '{"schema_version":1,"version":"0.49.9","platform":"windows"}\n' }
        : { stdout: "running\npid: 4242\n" },
    );
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const first = driver.daemonStatus(host);
    expect(first.version).toBe("0.49.9");
    expect(first.browserAttach).toBeUndefined();
    expect(rec.calls.map((c) => c.args.slice(0, 2))).toEqual([["status"], ["call", "get_config"]]);
    rec.calls.length = 0;
    const second = driver.daemonStatus(host);
    expect(second.version).toBe("0.49.9");
    expect(second.browserAttach).toBeUndefined();
    expect(rec.calls.map((c) => c.args[0])).toEqual(["status"]);
    const record = JSON.parse(
      readFileSync(
        join(host.desktopStateDir as string, "tools/cua-driver/daemon-start.json"),
        "utf8",
      ),
    );
    expect(record).toEqual({ pid: 4242, version: "0.49.9" });
  });

  test("a daemon Harnery started reports the pinned version without a query", async () => {
    let started = false;
    let clock = 0;
    const rec = recorder((c) => {
      if (c.command.endsWith("powershell.exe")) {
        started = true;
        return {};
      }
      if (c.args[1] === "get_config") return { stdout: '{"version":"9.9.9"}' };
      return { stdout: started ? "running\npid: 31\n" : "not running\n" };
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\cua-driver.exe",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const status = await driver.startDaemon(host, { browserAttach: true });
    expect(status.version).toBe(CUA_DRIVER_VERSION);
    rec.calls.length = 0;
    const later = driver.daemonStatus(host);
    expect(later).toMatchObject({ pid: 31, version: CUA_DRIVER_VERSION, browserAttach: true });
    expect(rec.calls.map((c) => c.args[0])).toEqual(["status"]);
  });

  test("a version cached for another pid is not reused, and its grant is dropped", async () => {
    let pid = 50;
    const rec = recorder((c) =>
      c.args[1] === "get_config"
        ? { stdout: `{"version":"0.4${pid}"}` }
        : { stdout: `running\npid: ${pid}\n` },
    );
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(driver.daemonStatus(host).version).toBe("0.450");
    pid = 51;
    rec.calls.length = 0;
    expect(driver.daemonStatus(host).version).toBe("0.451");
    expect(rec.calls).toHaveLength(2);
  });

  test("startDaemon under WSL starts via powershell and polls until running", async () => {
    let started = false;
    let clock = 0;
    const rec = recorder((c) => {
      if (c.command.endsWith("powershell.exe")) {
        started = true;
        return {};
      }
      return { stdout: started && clock >= 500 ? "running\npid: 9\n" : "not running\n" };
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\Users\\o'neil\\cua-driver.exe",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const status = await driver.startDaemon(host);
    expect(status.running).toBe(true);
    expect(status.pid).toBe(9);
    const ps = rec.calls.find((c) => c.command.endsWith("powershell.exe"));
    expect(ps?.args.slice(0, 2)).toEqual(["-NoProfile", "-Command"]);
    expect(ps?.args[2]).toContain("Start-Process -FilePath 'C:\\Users\\o''neil\\cua-driver.exe'");
    expect(ps?.args[2]).toContain("-ArgumentList 'serve' -WindowStyle Hidden");
    expect(ps?.args[2]).not.toContain("RunAs");
  });

  test("startDaemon with browser attach passes the grant and records it for status", async () => {
    let started = false;
    let clock = 0;
    const rec = recorder((c) => {
      if (c.command.endsWith("powershell.exe")) {
        started = true;
        return {};
      }
      return { stdout: started ? "running\npid: 77\n" : "not running\n" };
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\cua-driver.exe",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const status = await driver.startDaemon(host, { browserAttach: true });
    expect(status.browserAttach).toBe(true);
    const ps = rec.calls.find((c) => c.command.endsWith("powershell.exe"));
    expect(ps?.args[2]).toContain(
      "-ArgumentList 'serve','--grant','existing-profile' -WindowStyle Hidden",
    );
    // A later status read finds the record for the same pid.
    expect(driver.daemonStatus(host).browserAttach).toBe(true);
  });

  test("daemonStatus ignores a start record for another pid", async () => {
    let pid = 5;
    let clock = 0;
    let started = false;
    const rec = recorder((c) => {
      if (c.command.endsWith("powershell.exe")) {
        started = true;
        return {};
      }
      return { stdout: started ? `running\npid: ${pid}\n` : "not running\n" };
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\cua-driver.exe",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const plain = await driver.startDaemon(host);
    expect(plain.browserAttach).toBe(false);
    const ps = rec.calls.find((c) => c.command.endsWith("powershell.exe"));
    expect(ps?.args[2]).toContain("-ArgumentList 'serve' -WindowStyle Hidden");
    pid = 6;
    expect(driver.daemonStatus(host).browserAttach).toBeUndefined();
  });

  test("startDaemon gives up after its deadline with backoff", async () => {
    let clock = 0;
    let polls = 0;
    const delays: number[] = [];
    const rec = recorder((c) => {
      if (c.args[0] === "status") polls++;
      return { stdout: "not running\n" };
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      now: () => clock,
      sleep: async (ms) => {
        delays.push(ms);
        clock += ms;
      },
    });
    const status = await driver.startDaemon(host);
    expect(status.running).toBe(false);
    expect(START_DEADLINE_MS).toBeGreaterThan(DAEMON_PROBE_TIMEOUT_MS);
    expect(clock).toBeGreaterThanOrEqual(START_DEADLINE_MS);
    expect(delays.slice(0, 5)).toEqual([250, 500, 1000, 2000, 2000]);
    expect(polls).toBe(1 + delays.length);
  });

  test("daemonStatus treats a timed-out probe with a live recorded pid as slow-but-running and skips get_config", async () => {
    const timedOut: Partial<SpawnResult> = {
      status: null,
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    };
    const rec = recorder((c) => {
      if (c.command.endsWith("tasklist.exe")) {
        return { stdout: '"cua-driver.exe","7332","Console","1","40,000 K"\r\n' };
      }
      return timedOut;
    });
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const recordFile = join(host.desktopStateDir as string, "tools/cua-driver/daemon-start.json");
    mkdirSync(join(host.desktopStateDir as string, "tools/cua-driver"), { recursive: true });
    writeFileSync(
      recordFile,
      JSON.stringify({ pid: 7332, browser_attach: true, version: CUA_DRIVER_VERSION }),
    );
    const status = driver.daemonStatus(host);
    expect(status).toEqual({
      running: true,
      unanswered: "timeout",
      pid: 7332,
      browserAttach: true,
      version: CUA_DRIVER_VERSION,
      detail: `cua-driver status timed out after ${DAEMON_PROBE_TIMEOUT_MS / 1000}s`,
    });
    expect(rec.calls.some((c) => c.args[1] === "get_config")).toBe(false);
    const tasklist = rec.calls.find((c) => c.command.endsWith("tasklist.exe"));
    expect(tasklist?.args).toEqual(["/FI", "PID eq 7332", "/FO", "CSV", "/NH"]);
  });

  test("daemonStatus treats a timed-out probe with no record or a dead pid as unknown", async () => {
    const timedOut: Partial<SpawnResult> = {
      status: null,
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    };
    const rec = recorder((c) => {
      if (c.command.endsWith("tasklist.exe")) {
        return { stdout: "INFO: No tasks are running which match the specified criteria.\r\n" };
      }
      return timedOut;
    });
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    // No record at all.
    expect(driver.daemonStatus(host)).toEqual({
      running: false,
      unanswered: "timeout",
      detail: `cua-driver status timed out after ${DAEMON_PROBE_TIMEOUT_MS / 1000}s`,
    });
    // Record points to a dead pid (or reused by another process).
    const recordFile = join(host.desktopStateDir as string, "tools/cua-driver/daemon-start.json");
    mkdirSync(join(host.desktopStateDir as string, "tools/cua-driver"), { recursive: true });
    writeFileSync(recordFile, JSON.stringify({ pid: 7332, version: CUA_DRIVER_VERSION }));
    expect(driver.daemonStatus(host)).toEqual({
      running: false,
      unanswered: "timeout",
      detail: `cua-driver status timed out after ${DAEMON_PROBE_TIMEOUT_MS / 1000}s`,
    });
  });

  test("daemonStatus marks a spawn error as unanswered error", async () => {
    const rec = recorder(() => ({
      status: null,
      error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const status = driver.daemonStatus(host);
    expect(status.running).toBe(false);
    expect(status.unanswered).toBe("error");
    expect(status.detail).toContain("failed to run");
  });

  test("startDaemon skips probing when current is supplied and never spawns serve when unanswered", async () => {
    const rec = recorder(() => ({ stdout: "running\npid: 99\n" }));
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\cua-driver.exe",
      sleep: async () => {},
    });
    // Unanswered current: returns as-is without starting serve or probing.
    const unanswered = { running: false, unanswered: "timeout" as const, detail: "timed out" };
    expect(await driver.startDaemon(host, { current: unanswered })).toEqual(unanswered);
    expect(rec.calls).toHaveLength(0);

    // Stopped current: spawns serve directly with no pre-spawn status call.
    const started = await driver.startDaemon(host, {
      current: { running: false, detail: "not running" },
    });
    expect(started.running).toBe(true);
    expect(started.pid).toBe(99);
    expect(rec.calls[0]?.command.endsWith("powershell.exe")).toBe(true);
    expect(rec.calls[1]?.args).toEqual(["status"]);
  });

  test("startDaemon keeps polling past a timed-out status probe until the daemon answers", async () => {
    let clock = 0;
    let statusCalls = 0;
    const rec = recorder((c) => {
      if (c.command.endsWith("powershell.exe")) return {};
      if (c.args[0] === "status") {
        statusCalls++;
        if (statusCalls === 1) {
          return {
            status: null,
            error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
          };
        }
        return { stdout: "running\npid: 555\n" };
      }
      return {};
    });
    const { driver, host } = await installed({
      spawnSync: rec.spawnSync,
      wslpath: () => "C:\\cua-driver.exe",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const status = await driver.startDaemon(host, {
      current: { running: false, detail: "not running" },
    });
    expect(status.running).toBe(true);
    expect(status.unanswered).toBeUndefined();
    expect(status.pid).toBe(555);
    expect(statusCalls).toBe(2);
    const record = JSON.parse(
      readFileSync(
        join(host.desktopStateDir as string, "tools/cua-driver/daemon-start.json"),
        "utf8",
      ),
    );
    expect(record.pid).toBe(555);
  });

  test("startDaemon is a no-op when already running", async () => {
    const rec = recorder(() => ({ stdout: "running\npid: 3\n" }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect((await driver.startDaemon(host)).pid).toBe(3);
    expect(rec.calls.every((c) => c.command !== "powershell.exe")).toBe(true);
  });

  test("call starts an ended session again once and retries once", async () => {
    const ended =
      "session has ended; tool call 'health_report' was rejected. Call start_session with session 'agent-x' to start it again, or use a new session label.\n";
    let rejected = 0;
    const rec = recorder((c) => {
      if (c.args[1] === "start_session") return { stdout: '{"ok":true}' };
      if (rejected < 1) {
        rejected++;
        return { status: 1, stdout: ended };
      }
      return { stdout: '{"done":true}' };
    });
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const result = driver.call(host, "list_apps", { session: "agent-x" });
    expect(result.json).toEqual({ done: true });
    expect(rec.calls.map((c) => c.args)).toEqual([
      ["call", "list_apps", '{"session":"agent-x"}'],
      ["call", "start_session", '{"session":"agent-x"}'],
      ["call", "list_apps", '{"session":"agent-x"}'],
    ]);
  });

  test("call does not revive twice, without a session label, or on other errors", async () => {
    const ended = "session has ended; tool call 'click' was rejected. Call start_session ...";
    const rec = recorder((c) =>
      c.args[1] === "start_session" ? {} : { status: 1, stderr: ended },
    );
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const result = driver.call(host, "click", { session: "s1" });
    expect(result.stderr).toContain("session has ended");
    expect(rec.calls.map((c) => c.args[1])).toEqual(["click", "start_session", "click"]);

    rec.calls.length = 0;
    driver.call(host, "click", { pid: 1 });
    driver.call(host, "click", { session: "" });
    expect(rec.calls.map((c) => c.args[1])).toEqual(["click", "click"]);

    const other = recorder(() => ({ status: 1, stdout: "element token is stale" }));
    const second = await installed({ spawnSync: other.spawnSync });
    second.driver.call(second.host, "click", { session: "s1" });
    expect(other.calls).toHaveLength(1);
  });

  test("stopDaemon runs stop then reports status", async () => {
    const rec = recorder(() => ({ stdout: "not running\n" }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(driver.stopDaemon(host).running).toBe(false);
    expect(rec.calls.map((c) => c.args[0])).toEqual(["stop", "status"]);
  });
});

describe("browser windows", () => {
  const win = (pid: number, window_id: number, app_name: string, z_index: number | null) => ({
    pid,
    window_id,
    app_name,
    title: "t",
    z_index,
  });

  async function opener(
    respond: (c: Call, listCount: number) => Partial<SpawnResult> | undefined,
    extra: Partial<CuaDeps> = {},
  ) {
    let lists = 0;
    let clock = 0;
    const rec = recorder((c) => {
      if (c.args[1] === "list_windows") lists++;
      return respond(c, lists) ?? {};
    });
    const setup = await installed({
      spawnSync: rec.spawnSync,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      ...extra,
    });
    return { ...setup, rec, clock: () => clock };
  }

  test("opens a new window in the front-most browser and returns it", async () => {
    const first = {
      windows: [
        win(10, 100, "chrome.exe", 3),
        win(20, 200, "msedge.exe", 9),
        win(30, 300, "notepad.exe", 15),
      ],
    };
    const { driver, host, rec } = await opener((c, lists) => {
      if (c.args[1] === "list_windows")
        return {
          stdout: JSON.stringify(
            lists === 1
              ? first
              : lists < 3
                ? [win(20, 200, "msedge.exe", 9)]
                : [win(20, 200, "msedge.exe", 9), win(20, 201, "msedge.exe", 16)],
          ),
        };
      if (c.command.endsWith("powershell.exe") && c.args[2]?.startsWith("(Get-Process"))
        return { stdout: "C:\\Program Files\\Edge's\\msedge.exe\r\n" };
      return undefined;
    });
    const opened = await driver.openBrowserWindow?.(host, { url: "https://example.com/a?b=1" });
    expect(opened).toEqual({ pid: 20, window_id: 201 });
    const ps = rec.calls.filter((c) => c.command.endsWith("powershell.exe")).map((c) => c.args[2]);
    // The default-browser lookup comes first; it names no supported browser here, so the front-most wins.
    expect(ps[0]).toContain("UrlAssociations");
    expect(ps[1]).toBe("(Get-Process -Id 20).Path");
    expect(ps[2]).toBe(
      "Start-Process -FilePath 'C:\\Program Files\\Edge''s\\msedge.exe' -ArgumentList '--new-window','https://example.com/a?b=1'",
    );
    const lists = rec.calls.filter((c) => c.args[1] === "list_windows").map((c) => c.args[2]);
    expect(lists).toEqual(["{}", '{"pid":20}', '{"pid":20}']);
  });

  test("opens the window in the default browser even when another browser is in front", async () => {
    const { driver, host } = await opener((c, lists) => {
      if (c.args[1] === "list_windows")
        return {
          stdout: JSON.stringify(
            lists === 1
              ? { windows: [win(10, 100, "chrome.exe", 3), win(20, 200, "brave.exe", 9)] }
              : [win(10, 100, "chrome.exe", 3), win(10, 101, "chrome.exe", 12)],
          ),
        };
      if (c.command.endsWith("powershell.exe") && c.args[2]?.includes("UrlAssociations"))
        return { stdout: "ChromeHTML\r\n" };
      if (c.command.endsWith("powershell.exe") && c.args[2]?.startsWith("(Get-Process"))
        return { stdout: "C:\\chrome.exe\r\n" };
      return undefined;
    });
    expect(await driver.openBrowserWindow?.(host, {})).toEqual({ pid: 10, window_id: 101 });
  });

  test("Linux: an explicit pid, about:blank by default, and a detached spawn of the browser", async () => {
    const top = `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64`;
    const bytes = buildTarGz([
      { name: `${top}/`, type: "5" },
      { name: `${top}/cua-driver`, body: "bin", mode: 0o755 },
    ]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const pins = { ...CUA_PINS, "linux-x86_64": { ...CUA_PINS["linux-x86_64"], sha256 } };
    const host: HostInfo = { kind: "linux", desktopStateDir: join(root, "state") };
    const home = () => join(root, "home");
    const setup = createCuaDriver({
      arch: "x64",
      env: {},
      home,
      pins,
      fetch: async () => new Response(bytes),
    });
    await setup.install(setup.planInstall(host));
    let lists = 0;
    let clock = 0;
    const spawned: string[][] = [];
    const rec = recorder((c) => {
      if (c.args[1] === "list_windows") {
        lists++;
        const windows = [win(7, 1, "chrome", null), win(8, 5, "brave", null)];
        if (lists > 1) windows.push(win(7, 2, "chrome", null));
        return { stdout: JSON.stringify({ windows }) };
      }
      if (c.command === "readlink") return { stdout: "/opt/google/chrome/chrome\n" };
      return {};
    });
    const driver = createCuaDriver({
      arch: "x64",
      env: {},
      home,
      pins,
      spawnSync: rec.spawnSync,
      spawnDetached: (command, args) => spawned.push([command, ...args]),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(await driver.openBrowserWindow?.(host, { pid: 7 })).toEqual({ pid: 7, window_id: 2 });
    expect(rec.calls.find((c) => c.command === "readlink")?.args).toEqual(["/proc/7/exe"]);
    expect(spawned).toEqual([["/opt/google/chrome/chrome", "--new-window", "about:blank"]]);
    // Without a pid and without a stacking order, two browser processes are ambiguous.
    lists = 0;
    await expect(driver.openBrowserWindow?.(host, {})).rejects.toThrow(/pass the browser's pid/);
  });

  test("refuses a URL that is not http, https or about", async () => {
    const { driver, host, rec } = await opener(() => undefined);
    await expect(driver.openBrowserWindow?.(host, { url: "file:///etc/passwd" })).rejects.toThrow(
      /only http:, https: and about:/,
    );
    await expect(driver.openBrowserWindow?.(host, { url: "javascript:alert(1)" })).rejects.toThrow(
      /Refusing/,
    );
    await expect(driver.openBrowserWindow?.(host, { url: "not a url" })).rejects.toThrow(
      /Not a valid URL/,
    );
    expect(rec.calls).toHaveLength(0);
  });

  test("no supported browser open is a clear error", async () => {
    const { driver, host } = await opener((c) =>
      c.args[1] === "list_windows"
        ? { stdout: JSON.stringify([win(30, 300, "notepad.exe", 15)]) }
        : undefined,
    );
    await expect(driver.openBrowserWindow?.(host, {})).rejects.toThrow(
      /No window of a supported browser/,
    );
  });

  test("gives up after eight seconds without a new window", async () => {
    const { driver, host, clock } = await opener((c) => {
      if (c.args[1] === "list_windows")
        return { stdout: JSON.stringify([win(10, 100, "chrome.exe", 1)]) };
      if (c.args[2]?.startsWith("(Get-Process")) return { stdout: "C:\\chrome.exe\n" };
      return undefined;
    });
    await expect(driver.openBrowserWindow?.(host, { pid: 10 })).rejects.toThrow(
      /did not open a new window/,
    );
    expect(clock()).toBe(8_000);
  });

  test("close posts WM_CLOSE only to a window the pid still owns", () => {
    const rec = recorder(() => ({ stdout: "True\r\n" }));
    const driver = createCuaDriver(baseDeps({ spawnSync: rec.spawnSync }));
    expect(driver.closeWindow?.(wslHost(), { pid: 30536, window_id: 67656 })).toBe(true);
    const script = rec.calls[0]?.args[2] ?? "";
    expect(rec.calls[0]?.command.endsWith("powershell.exe")).toBe(true);
    expect(script).toContain("[void][H.W]::GetWindowThreadProcessId([IntPtr]67656,[ref]$p);");
    expect(script).toContain(
      "if ($p -eq 30536) { [H.W]::PostMessage([IntPtr]67656,0x0010,[IntPtr]::Zero,[IntPtr]::Zero) }",
    );
    const quiet = recorder(() => ({ stdout: "" }));
    const other = createCuaDriver(baseDeps({ spawnSync: quiet.spawnSync }));
    expect(other.closeWindow?.(wslHost(), { pid: 1, window_id: 2 })).toBe(false);
    expect(() => other.closeWindow?.(wslHost(), { pid: 1.5, window_id: 2 })).toThrow(/integer/);
  });

  test("a window exists only while the pid still owns it, and an unread answer is unknown", () => {
    const answers: Record<string, boolean | undefined> = {
      "True\r\n": true,
      "False\r\n": false,
      "": undefined,
    };
    for (const [stdout, expected] of Object.entries(answers)) {
      const rec = recorder(() => ({ stdout }));
      const driver = createCuaDriver(baseDeps({ spawnSync: rec.spawnSync }));
      expect(driver.windowExists?.(wslHost(), { pid: 7, window_id: 8 })).toBe(expected);
      expect(rec.calls[0]?.args[2]).toContain("([IntPtr]8,[ref]$p); $p -eq 7");
    }
  });

  test("an agent's lost tabs are closed by group name, within the number it opened", () => {
    const rec = recorder(() => ({ stdout: "1\r\n" }));
    const driver = createCuaDriver(baseDeps({ spawnSync: rec.spawnSync }));
    const w = { pid: 7, window_id: 8 };
    expect(driver.closeGroupTabs?.(wslHost(), w, "agent-O'Neil", 2)).toBe(1);
    const script = rec.calls[0]?.args[2] ?? "";
    expect(script).toContain("$g=('Playwright '+[char]0xB7+' '+'agent-O''Neil');");
    expect(script).toContain("if ($k -ge 1 -and $k -le 2 -and ([H.T]::Count($h) - $k) -le 1)");
    const failed = recorder(() => ({ stdout: "", status: 1 }));
    const other = createCuaDriver(baseDeps({ spawnSync: failed.spawnSync }));
    expect(other.closeGroupTabs?.(wslHost(), w, "a", 1)).toBe(0);
    expect(other.closeGroupTabs?.({ kind: "macos", desktopStateDir: root }, w, "a", 1)).toBe(0);
  });

  test("close is a no-op off Windows", () => {
    const rec = recorder();
    const driver = createCuaDriver(baseDeps({ spawnSync: rec.spawnSync }));
    expect(
      driver.closeWindow?.({ kind: "macos", desktopStateDir: root }, { pid: 1, window_id: 2 }),
    ).toBe(false);
    expect(
      driver.closeWindow?.({ kind: "linux", desktopStateDir: root }, { pid: 1, window_id: 2 }),
    ).toBe(false);
    expect(rec.calls).toHaveLength(0);
  });
});

describe("path translation", () => {
  const fakeWslpath = (flag: "-w" | "-u", path: string): string | undefined => {
    if (flag === "-w") {
      if (path.startsWith("/mnt/c/")) return `C:\\${path.slice(7).replace(/\//g, "\\")}`;
      if (path === "/home/me/new.png") return undefined;
      return `\\\\wsl.localhost\\Distro${path.replace(/\//g, "\\")}`;
    }
    if (/^C:\\/.test(path)) return `/mnt/c/${path.slice(3).replace(/\\/g, "/")}`;
    if (path.startsWith("\\\\wsl.localhost\\Distro"))
      return path.slice("\\\\wsl.localhost\\Distro".length).replace(/\\/g, "/");
    return undefined;
  };
  const driver = createCuaDriver(baseDeps({ wslpath: fakeWslpath }));
  const wsl: HostInfo = { kind: "wsl", desktopStateDir: "/mnt/c/x/harnery" };
  const win: HostInfo = { kind: "windows", desktopStateDir: "C:\\x\\harnery" };

  test("translateArgsPaths converts known path keys under WSL only", () => {
    const args = {
      screenshot_out_file: "/home/me/new.png",
      output_dir: "/mnt/c/out",
      paths: ["/home/me/a.txt", "relative.txt"],
      image_path: "C:\\already\\windows.png",
      text: "/not/a/path/key",
      pid: 5,
    };
    expect(driver.translateArgsPaths(wsl, "screenshot", args)).toEqual({
      screenshot_out_file: "\\\\wsl.localhost\\Distro\\home\\me\\new.png",
      output_dir: "C:\\out",
      paths: ["\\\\wsl.localhost\\Distro\\home\\me\\a.txt", "relative.txt"],
      image_path: "C:\\already\\windows.png",
      text: "/not/a/path/key",
      pid: 5,
    });
    expect(driver.translateArgsPaths(win, "screenshot", args)).toBe(args);
  });

  test("translateResultPaths converts Windows paths back in path-like keys", () => {
    const stdout = `${JSON.stringify({
      screenshot_file_path: "C:\\Users\\me\\shot.png",
      nested: { path: "\\\\wsl.localhost\\Distro\\home\\me\\a.png", title: "C:\\keep" },
      list: [{ output_file: "C:\\o.txt" }],
    })}\n`;
    expect(JSON.parse(driver.translateResultPaths(wsl, stdout))).toEqual({
      screenshot_file_path: "/mnt/c/Users/me/shot.png",
      nested: { path: "/home/me/a.png", title: "C:\\keep" },
      list: [{ output_file: "/mnt/c/o.txt" }],
    });
    expect(driver.translateResultPaths(wsl, "plain text C:\\x")).toBe("plain text C:\\x");
    expect(driver.translateResultPaths(win, stdout)).toBe(stdout);
    const extended = JSON.stringify({
      screenshot_file_path: "\\\\?\\UNC\\wsl.localhost\\Distro\\home\\me\\b.png",
      out_file: "\\\\?\\C:\\Users\\me\\c.png",
    });
    expect(JSON.parse(driver.translateResultPaths(wsl, extended))).toEqual({
      screenshot_file_path: "/home/me/b.png",
      out_file: "/mnt/c/Users/me/c.png",
    });
    const untouched = '{"ok": true}';
    expect(driver.translateResultPaths(wsl, untouched)).toBe(untouched);
  });
});

describe("Cua Driver on macOS and Linux", () => {
  const plist = (id: string, version: string) =>
    `<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;

  function darwinArchive(id = "com.trycua.driver") {
    const top = `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal`;
    const bytes = buildTarGz([
      { name: `${top}/`, type: "5" },
      { name: `${top}/cua-driver`, body: "bare", mode: 0o755 },
      { name: `${top}/CuaDriver.app/Contents/Info.plist`, body: plist(id, CUA_DRIVER_VERSION) },
      { name: `${top}/CuaDriver.app/Contents/MacOS/cua-driver`, body: "app-bin", mode: 0o755 },
    ]);
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  function macDriver(bytes: Uint8Array<ArrayBuffer>, sha256: string, extra: Partial<CuaDeps> = {}) {
    const rec = recorder((c) => {
      if (c.command === "ditto")
        cpSync(c.args[0] as string, c.args[1] as string, { recursive: true });
      return {};
    });
    const driver = createCuaDriver({
      arch: "arm64",
      env: {},
      home: () => join(root, "home"),
      macApplicationsDir: join(root, "Applications"),
      pins: { ...CUA_PINS, "darwin-universal": { ...CUA_PINS["darwin-universal"], sha256 } },
      fetch: async () => new Response(bytes),
      spawnSync: rec.spawnSync,
      ...extra,
    });
    return { driver, rec };
  }

  const mac = (): HostInfo => ({ kind: "macos", desktopStateDir: join(root, "state") });

  test("the macOS plan runs the driver from /Applications and lists the bundle steps", () => {
    const { bytes, sha256 } = darwinArchive();
    const { driver } = macDriver(bytes, sha256);
    const plan = driver.planInstall(mac());
    expect(plan.artifact.fileName).toBe(
      `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal.tar.gz`,
    );
    expect(plan.executable).toBe(
      join(root, "Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
    );
    expect(plan.preferenceFile).toBe(join(root, "home", ".cua-driver", "config.json"));
    expect(plan.steps?.join("\n")).toContain("codesign --verify --deep --strict");
    expect(plan.setup?.[0]).toContain("Screen Recording");
  });

  test("install verifies the signature, places the app, and is then installed", async () => {
    const { bytes, sha256 } = darwinArchive();
    const { driver, rec } = macDriver(bytes, sha256);
    const result = await driver.install(driver.planInstall(mac()));
    expect(result.installed).toBe(true);
    expect(rec.calls.map((c) => c.command)).toEqual(["codesign", "ditto"]);
    expect(readFileSync(result.executable, "utf8")).toBe("app-bin");
    expect(driver.installedExecutable(mac())).toBe(result.executable);
    expect(
      JSON.parse(readFileSync(join(root, "home", ".cua-driver", "config.json"), "utf8")),
    ).toEqual({
      telemetry_enabled: false,
    });
    const again = await driver.install(driver.planInstall(mac()));
    expect(again.installed).toBe(false);
  });

  test("install refuses a failed signature check or a foreign app at the target", async () => {
    const { bytes, sha256 } = darwinArchive();
    const bad = macDriver(bytes, sha256, {
      spawnSync: (command) => ({
        status: command === "codesign" ? 1 : 0,
        stdout: "",
        stderr: "invalid signature",
      }),
    });
    await expect(bad.driver.install(bad.driver.planInstall(mac()))).rejects.toThrow(
      "signature verification",
    );
    expect(existsSync(join(root, "Applications", "CuaDriver.app"))).toBe(false);

    mkdirSync(join(root, "Applications", "CuaDriver.app", "Contents"), { recursive: true });
    writeFileSync(
      join(root, "Applications", "CuaDriver.app", "Contents", "Info.plist"),
      plist("com.example.other", "1"),
    );
    const { driver } = macDriver(bytes, sha256);
    await expect(driver.install(driver.planInstall(mac()))).rejects.toThrow("is not Cua Driver");
  });

  test("doctor and call explain a pending permission grant and a stopped daemon", async () => {
    const { bytes, sha256 } = darwinArchive();
    let reply =
      "permissions_pending: macOS Accessibility or Screen Recording permission is still pending\n";
    const { driver } = macDriver(bytes, sha256, {
      spawnSync: (command, args) => {
        if (command === "ditto") cpSync(args[0] as string, args[1] as string, { recursive: true });
        return {
          status: command === "codesign" || command === "ditto" ? 0 : 1,
          stdout: reply,
          stderr: "",
        };
      },
    });
    await driver.install(driver.planInstall(mac()));

    const pending = driver.health(mac());
    expect(pending.exitCode).toBe(1);
    const check = (pending.json as { checks: Record<string, string>[] }).checks[0];
    expect(check?.name).toBe("tcc_permissions");
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain("CuaDriver");
    expect(check?.message).toContain("computer down, then computer up");
    expect(driver.call(mac(), "list_apps", {}).stderr).toContain("Turn on CuaDriver");

    reply = "Cua Driver daemon is not running on /tmp/cua.sock.\n";
    const stopped = (driver.health(mac()).json as { checks: Record<string, string>[] }).checks[0];
    expect(stopped).toMatchObject({ name: "daemon", status: "fail" });
  });

  test("Linux uses the linux build, a home preference file, and no app bundle", () => {
    const driver = createCuaDriver({ arch: "arm64", home: () => "/home/me" });
    const plan = driver.planInstall({ kind: "linux", desktopStateDir: join(root, "state") });
    expect(plan.artifact.fileName).toBe(`cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64.tar.gz`);
    expect(plan.executable).toBe(
      join(root, "state", "tools", "cua-driver", CUA_DRIVER_VERSION, "cua-driver"),
    );
    expect(plan.preferenceFile).toBe("/home/me/.cua-driver/config.json");
    expect(plan.steps).toBeUndefined();
  });

  test("every pin carries a 64-hex hash and the right format", () => {
    for (const [key, pin] of Object.entries(CUA_PINS)) {
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.format).toBe(key.startsWith("windows-") ? "zip" : "tar.gz");
    }
  });
});

describe("cuaAttachesPersonBrowser", () => {
  const existing = { kind: "existing_profile" };
  test("an existing-profile attach, directly or nested, counts", () => {
    expect(
      cuaAttachesPersonBrowser("browser_prepare", { pid: 1, window_id: 2, strategy: existing }),
    ).toBe(true);
    expect(
      cuaAttachesPersonBrowser("run_steps", {
        steps: [{ tool: "browser_prepare", args: { strategy: existing } }],
      }),
    ).toBe(true);
    expect(
      cuaAttachesPersonBrowser("run_script", {
        script: 'await browser_prepare({strategy:{kind:"existing_profile"}})',
      }),
    ).toBe(true);
  });
  test("an isolated browser, a read, or a string value does not", () => {
    expect(
      cuaAttachesPersonBrowser("browser_prepare", {
        allow_launch: true,
        profile: { mode: "isolated_new" },
      }),
    ).toBe(false);
    expect(cuaAttachesPersonBrowser("get_browser_state", { pid: 1, window_id: 2 })).toBe(false);
    expect(cuaAttachesPersonBrowser("type_text", { text: "existing_profile" })).toBe(false);
  });
  test("the attach also waits for a quiet desktop", () => {
    expect(
      cuaTakesForeground("browser_prepare", { pid: 1, window_id: 2, strategy: existing }),
    ).toBe(true);
    expect(cuaTakesForeground("run_script", { script: "existing_profile" })).toBe(true);
  });
});

describe("cuaTakesForeground", () => {
  test("background delivery, the default, never takes the foreground", () => {
    expect(cuaTakesForeground("click", { pid: 1, element_token: "s0000002a:11" })).toBe(false);
    expect(cuaTakesForeground("click", { pid: 1, delivery_mode: "background" })).toBe(false);
    expect(cuaTakesForeground("set_value", { value: "foreground" })).toBe(false);
    expect(cuaTakesForeground("run_script", { script: "await click({ pid: 1 })" })).toBe(false);
  });

  test("an explicit foreground delivery mode does", () => {
    expect(cuaTakesForeground("click", { pid: 1, delivery_mode: "foreground" })).toBe(true);
    expect(cuaTakesForeground("browser_prepare", { delivery_mode: "foreground" })).toBe(true);
  });

  test("run_steps counts its default, its fallback and each step", () => {
    const step = { tool: "click", args: { pid: 1 } };
    expect(cuaTakesForeground("run_steps", { steps: [step] })).toBe(false);
    expect(cuaTakesForeground("run_steps", { steps: [step], foreground_fallback: true })).toBe(
      true,
    );
    expect(cuaTakesForeground("run_steps", { steps: [step], delivery_mode: "foreground" })).toBe(
      true,
    );
    expect(
      cuaTakesForeground("run_steps", {
        steps: [step, { tool: "press_key", args: { key: "return", delivery_mode: "foreground" } }],
      }),
    ).toBe(true);
    expect(cuaTakesForeground("run_steps", { steps: [{ tool: "bring_to_front" }] })).toBe(true);
  });

  test("bring_to_front and a script that names foreground delivery do", () => {
    expect(cuaTakesForeground("bring_to_front", { pid: 1 })).toBe(true);
    expect(
      cuaTakesForeground("run_script", {
        script: 'await click({ pid: 1, delivery_mode: "foreground" })',
      }),
    ).toBe(true);
  });

  test("the driver exposes the check", () => {
    expect(createCuaDriver().takesForeground?.("bring_to_front", {})).toBe(true);
  });
});

describe("window frames", () => {
  const live = (frame: { x: number; y: number; width: number; height: number }, id = 6951354) => ({
    app_name: "chrome.exe",
    bounds: frame,
    is_on_screen: true,
    minimized: false,
    pid: 30536,
    title: "t",
    window_id: id,
    z_index: 27,
  });

  test("windowsOf reads the three list shapes and keeps only that pid", async () => {
    const legacy = {
      pid: 30536,
      window_id: 9,
      app_name: "chrome.exe",
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    };
    const other = { ...legacy, pid: 1, window_id: 10 };
    const outputs = [
      { windows: [live({ x: 9700, y: 1500, width: 627, height: 180 }), other] },
      { _legacy_windows: [legacy], windows: [legacy, { pid: 30536, window_id: 11 }] },
      [legacy],
    ];
    let i = 0;
    const rec = recorder(() => ({ stdout: JSON.stringify(outputs[i++]) }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(driver.windowsOf?.(host, 30536)).toEqual([
      { pid: 30536, window_id: 6951354, frame: { x: 9700, y: 1500, width: 627, height: 180 } },
    ]);
    expect(driver.windowsOf?.(host, 30536)).toEqual([
      { pid: 30536, window_id: 9, frame: { x: 1, y: 2, width: 3, height: 4 } },
      { pid: 30536, window_id: 11 },
    ]);
    expect(driver.windowsOf?.(host, 30536)).toHaveLength(1);
    expect(rec.calls[0]?.args).toEqual(["call", "list_windows", '{"pid":30536}']);
    expect(() => driver.windowsOf?.(host, 0)).toThrow(/positive integer/);
  });

  test("setWindowFrame fills omitted fields, sends integers and returns the clamped readback", async () => {
    let lists = 0;
    const rec = recorder((c) => {
      if (c.args[1] === "list_windows") {
        lists++;
        const frame =
          lists === 1
            ? { x: 10, y: 20, width: 800, height: 600 }
            : { x: 101, y: 20, width: 627, height: 180 };
        return { stdout: JSON.stringify({ windows: [live(frame)] }) };
      }
      return {
        stdout: JSON.stringify({
          delivery: { mode: "not_applicable" },
          effect: "unverifiable",
          evidence: [{ detail: "DWM visible-frame bounds did not match", kind: "value_readback" }],
        }),
      };
    });
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    const result = driver.setWindowFrame?.(
      host,
      { pid: 30536, window_id: 6951354 },
      { x: 100.6, width: 100, height: 100 },
    );
    expect(result).toEqual({ x: 101, y: 20, width: 627, height: 180 });
    const set = rec.calls.find((c) => c.args[1] === "set_window_frame");
    expect(JSON.parse(set?.args[2] ?? "")).toEqual({
      pid: 30536,
      window_id: 6951354,
      x: 101,
      y: 20,
      width: 100,
      height: 100,
    });
    expect(rec.calls.map((c) => c.args[1])).toEqual([
      "list_windows",
      "set_window_frame",
      "list_windows",
    ]);
  });

  test("setWindowFrame returns undefined for a missing window, a refusal or a failed call", async () => {
    const frame = { x: 0, y: 0, width: 500, height: 400 };
    const run = async (setResult: Partial<SpawnResult>, windows: unknown[] = [live(frame)]) => {
      const rec = recorder((c) =>
        c.args[1] === "list_windows" ? { stdout: JSON.stringify({ windows }) } : setResult,
      );
      const { driver, host } = await installed({ spawnSync: rec.spawnSync });
      return {
        result: driver.setWindowFrame?.(host, { pid: 30536, window_id: 6951354 }, { x: 5 }),
        tools: rec.calls.map((c) => c.args[1]),
      };
    };
    const missing = await run({ stdout: "{}" }, [live(frame, 1)]);
    expect(missing.result).toBeUndefined();
    expect(missing.tools).toEqual(["list_windows"]);
    expect((await run({ stdout: '{"status":"refused"}' })).result).toBeUndefined();
    expect((await run({ stdout: '{"refusal":{"reason":"x"}}' })).result).toBeUndefined();
    expect((await run({ stdout: '{"code":"window_not_found"}' })).result).toBeUndefined();
    expect((await run({ status: 1, stdout: "boom" })).result).toBeUndefined();
    expect((await run({ stdout: '{"effect":"verified"}' })).result).toEqual({ ...frame });
  });

  test("setWindowFrame validates the window and the frame numbers", async () => {
    const rec = recorder(() => ({ stdout: "[]" }));
    const { driver, host } = await installed({ spawnSync: rec.spawnSync });
    expect(() =>
      driver.setWindowFrame?.(host, { pid: 1, window_id: 2 }, { x: Number.NaN }),
    ).toThrow(/finite/);
    expect(() => driver.setWindowFrame?.(host, { pid: -1, window_id: 2 }, {})).toThrow(/integer/);
  });

  test("launchedProcess reads launch_app's pid", () => {
    const driver = createCuaDriver(baseDeps());
    expect(driver.launchedProcess?.("launch_app", '{"pid":4242,"name":"x","windows":[]}')).toEqual({
      pid: 4242,
    });
  });
});
