import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  bunCheck,
  type Check,
  codexAuthorizationCheck,
  codexWslBridgeCheck,
  countRecentCodexMidFlightOnboardings,
  doctorOutcome,
  doctorReport,
  finalizationRootChecks,
  findAlternateSignedInProfile,
  keptIdentity,
  ledgerChecks,
  missingLoginDetail,
  nodeCheck,
  openCodeRuntimeCheck,
  optionalWhenAnotherAdapterIsInstalled,
  runChecks,
} from "../../src/commands/doctor.ts";
import { noteLedgerBuild } from "../../src/core/agents/ledger-builds.ts";
import { doctorEnvironmentFindings } from "../../src/core/config.ts";
import { removeDir } from "../helpers/remove-dir.ts";

let checks: Awaited<ReturnType<typeof runChecks>>;
const sandboxes: string[] = [];

beforeAll(async () => {
  checks = await runChecks();
});

afterEach(() => {
  for (const root of sandboxes.splice(0)) removeDir(root);
});

describe("harn doctor", () => {
  test("warns about unknown finalization root tokens without failing doctor", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-doctor-roots-"));
    sandboxes.push(root);
    mkdirSync(join(root, ".harnery"));
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({
        agents: { finalizationRoots: [{ path: "../{unknown}", disposition: "output" }] },
      }),
    );
    const roots = finalizationRootChecks(root);
    expect(roots).toEqual([
      expect.objectContaining({
        name: "finalization roots",
        scope: "runtime",
        severity: "warn",
        detail: "unknown path tokens left literal: {unknown}",
      }),
    ]);
    expect(doctorReport(roots, { mode: "fail", error: null }).exitCode).toBe(0);
    expect(finalizationRootChecks(null)).toEqual([]);
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({
        agents: { finalizationRoots: [{ path: "~/scratch-{uid}", disposition: "output" }] },
      }),
    );
    expect(finalizationRootChecks(root)).toEqual([]);
  });

  test("runChecks returns Node + git + .harnery checks", () => {
    const names = checks.map((c) => c.name);
    expect(names).toContain("node");
    expect(names).toContain("git");
    expect(names).toContain(".harnery/");
  });

  test("every check has a severity", () => {
    for (const c of checks) {
      expect(["ok", "info", "warn", "fail"]).toContain(c.severity);
    }
  });

  test("every check returned by runChecks has a scope", () => {
    for (const c of checks) {
      expect(["runtime", "environment"]).toContain(c.scope);
    }
  });

  test("node check does not fail on the patched Node on PATH", () => {
    const node = checks.find((c) => c.name === "node");
    expect(node?.severity).not.toBe("fail");
  });

  test("node check reports the node on PATH, not the version Bun emulates", () => {
    const bun = { node: "24.3.0", bun: "1.4.0" };
    expect(nodeCheck({ ok: true, out: "v21.7.3" }, bun)).toMatchObject({
      severity: "fail",
    });
    expect(nodeCheck({ ok: true, out: "v18.20.0" }, bun).severity).toBe("fail");
    expect(nodeCheck({ ok: false, out: "" }, bun).severity).toBe("warn");
    expect(nodeCheck({ ok: false, out: "" }, { node: "22.23.4" })).toMatchObject({
      severity: "ok",
      detail: "22.23.4",
    });
  });

  test("node check rejects vulnerable releases and accepts each fixed boundary", () => {
    for (const node of [
      "20.20.2",
      "22.23.3",
      "23.11.0",
      "24.22.0",
      "25.8.0",
      "26.12.0",
      "24.22.1-rc.1",
      "bad",
    ]) {
      expect(nodeCheck({ ok: true, out: `v${node}` }, { node }).severity).toBe("fail");
    }
    for (const node of ["22.23.4", "22.24.0", "24.22.1", "24.22.2", "26.12.1", "27.0.0"]) {
      expect(nodeCheck({ ok: true, out: `v${node}` }, { node }).severity).toBe("ok");
    }
    expect(nodeCheck({ ok: false, out: "" }, { node: "24.22.0" }).severity).toBe("fail");
  });

  test("bun check rejects vulnerable releases and accepts the fixed boundary", () => {
    for (const version of ["1.3.3", "1.4.0", "1.4.3", "1.4.4-canary", "bad"]) {
      expect(bunCheck(version).severity).toBe("fail");
    }
    for (const version of ["1.4.4", "1.4.5", "1.5.0", "2.0.0"]) {
      expect(bunCheck(version).severity).toBe("ok");
    }
  });

  test("git check is ok or fail (never warn, git is required)", () => {
    const git = checks.find((c) => c.name === "git");
    expect(git).toBeDefined();
    if (git) {
      expect(["ok", "fail"]).toContain(git.severity);
    }
  });

  test("maps Codex trust states without granting authorization", () => {
    expect(
      codexAuthorizationCheck({
        status: "runnable",
        detail: "9 Harnery hooks trusted and enabled",
        hookCount: 9,
        disabledCount: 0,
        trustCounts: { trusted: 9 },
      }).severity,
    ).toBe("ok");
    const review = codexAuthorizationCheck({
      status: "review_required",
      detail: "9 of 9 Harnery hooks require review",
      hookCount: 9,
      disabledCount: 0,
      trustCounts: { untrusted: 9 },
    });
    expect(review.severity).toBe("warn");
    expect(review.hint).toContain("Settings > Hooks");
  });

  test("reports recent Codex mid-flight onboarding after the live bridge heals", () => {
    const root = mkdtempSync(join(tmpdir(), "harn-doctor-mid-flight-"));
    sandboxes.push(root);
    const directory = join(root, ".harnery", "ledgers", "v3", "diagnostics");
    mkdirSync(directory, { recursive: true });
    const now = Date.parse("2026-08-27T18:00:00.000Z");
    const write = (name: string, recordedAt: string, adapter = "codex") =>
      writeFileSync(
        join(directory, name),
        JSON.stringify({
          recorded_at: recordedAt,
          category: "mid_flight_onboarding",
          adapter,
        }),
      );
    write("mid_flight_onboarding-recent.json", "2026-08-27T17:00:00.000Z");
    write("mid_flight_onboarding-old.json", "2026-08-24T17:00:00.000Z");
    write("mid_flight_onboarding-cursor.json", "2026-08-27T17:00:00.000Z", "cursor");
    writeFileSync(join(directory, "mid_flight_onboarding-malformed.json"), "{");

    const count = countRecentCodexMidFlightOnboardings(root, now);
    expect(count).toBe(1);
    expect(
      codexWslBridgeCheck(
        {
          ok: true,
          detail: "thread identity forwarded through WSLENV (Ubuntu)",
          threadIdPresent: true,
          wslenvForwardsThreadId: true,
        },
        count,
      ),
    ).toMatchObject({
      severity: "warn",
      detail:
        "thread identity forwarded through WSLENV (Ubuntu); 1 Codex mid-flight onboarding recorded in the last 48h",
    });
  });

  test("shows the forwarding hint only when forwarding can be at fault", () => {
    const root = mkdtempSync(join(tmpdir(), "harn-doctor-identity-"));
    sandboxes.push(root);
    const directory = join(root, ".harnery", "ledgers", "v3", "diagnostics");
    mkdirSync(directory, { recursive: true });
    const now = Date.parse("2026-08-27T18:00:00.000Z");
    let written = 0;
    const write = (fields: Record<string, unknown>) =>
      writeFileSync(
        join(directory, `mid_flight_onboarding-${written++}.json`),
        JSON.stringify({
          recorded_at: "2026-08-27T17:00:00.000Z",
          category: "mid_flight_onboarding",
          adapter: "codex",
          ...fields,
        }),
      );
    const healthy = {
      ok: true,
      detail: "forwarded",
      threadIdPresent: true,
      wslenvForwardsThreadId: true,
    };
    const check = (status: Parameters<typeof codexWslBridgeCheck>[0] = healthy) =>
      codexWslBridgeCheck(
        status,
        countRecentCodexMidFlightOnboardings(root, now),
        countRecentCodexMidFlightOnboardings(root, now, undefined, keptIdentity),
      );

    write({
      thread_id_present: true,
      wslenv_names: "CODEX_THREAD_ID",
      identity_recovery_source: "native_session_id",
    });
    // WSLENV lists the variable, Codex did not set it for the hook, and the
    // payload carried the identity.
    write({
      thread_id_present: false,
      wslenv_names: "CODEX_THREAD_ID:OTHER",
      identity_recovery_source: "native_session_id",
    });
    write({ reason: "ledger_replaced", thread_id_present: false, wslenv_names: "" });
    for (const status of [healthy, null]) {
      const intact = check(status);
      expect(intact?.severity).toBe("info");
      expect(intact?.hint).toBeUndefined();
      expect(intact?.detail).toContain("3 Codex mid-flight onboardings in the last 48h kept");
    }

    const broken = check({ ...healthy, ok: false, detail: "WSLENV does not forward" });
    expect(broken?.severity).toBe("warn");
    expect(broken?.hint).toContain("WSLENV");

    // Forwarding was missing, and a record from before the fields existed.
    write({
      reason: "start_not_recorded",
      thread_id_present: false,
      wslenv_names: "PATH",
      identity_recovery_source: "native_session_id",
    });
    write({});
    const mixed = check();
    expect(mixed?.severity).toBe("warn");
    expect(mixed?.hint).toContain("WSLENV");
    expect(mixed?.detail).toContain("2 Codex mid-flight onboardings recorded");
    expect(mixed?.detail).toContain("3 Codex mid-flight onboardings in the last 48h kept");
  });

  describe("runtime and environment scope", () => {
    const oldPathNode = { ok: true, out: "v20.19.0" };
    const onNode = { node: "20.19.0" };
    const onBun = { node: "24.3.0", bun: "1.4.4" };
    const report = { mode: "report", error: null } as const;
    const strict = { mode: "fail", error: null } as const;
    const git: Check = { name: "git", scope: "runtime", severity: "ok", detail: "2.43.0" };

    test("running on an old Node.js is a runtime failure, opt-in or not", () => {
      const node = nodeCheck(oldPathNode, onNode);
      expect(node).toMatchObject({ scope: "runtime", severity: "fail" });
      for (const setting of [strict, report]) {
        const r = doctorReport([node, git], setting);
        expect(r.exitCode).toBe(1);
        expect(r.json).toMatchObject({ outcome: "fail", summary: { runtimeFail: 1 } });
      }
    });

    test("running on Bun with an old PATH Node.js is an environment failure that fails by default", () => {
      const node = nodeCheck(oldPathNode, onBun);
      expect(node).toMatchObject({ scope: "environment", severity: "fail" });
      expect(nodeCheck({ ok: false, out: "" }, onBun).scope).toBe("environment");
      const r = doctorReport([node, git], strict);
      expect(r.exitCode).toBe(1);
      expect(r.json).toMatchObject({
        outcome: "fail",
        environmentFindings: "fail",
        summary: { fail: 1, runtimeFail: 0, environmentFail: 1 },
      });
      expect(r.text).toContain("✗ node");
      expect(r.text).toContain("environment finding");
    });

    test("a host that opts in reports the environment failure and exits 0", () => {
      const node = nodeCheck(oldPathNode, onBun);
      const r = doctorReport([node, git], report);
      expect(r.exitCode).toBe(0);
      expect(r.json).toMatchObject({
        outcome: "reported",
        environmentFindings: "report",
        summary: { fail: 1, runtimeFail: 0, environmentFail: 1 },
      });
      expect((r.json.checks as Check[])[0]).toMatchObject({
        name: "node",
        scope: "environment",
        severity: "fail",
        hint: "https://nodejs.org/en/download",
      });
      expect(r.text).toContain("✗ node");
      expect(r.text).toContain("https://nodejs.org/en/download");
      expect(r.text).toContain("1 environment finding reported without failing");
    });

    test("an environment failure beside a runtime failure still exits 1 under the opt-in", () => {
      const node = nodeCheck(oldPathNode, onBun);
      const badGit: Check = { ...git, severity: "fail", detail: "missing" };
      const r = doctorReport([node, badGit], report);
      expect(r.exitCode).toBe(1);
      expect(r.json).toMatchObject({
        outcome: "fail",
        summary: { runtimeFail: 1, environmentFail: 1 },
      });
    });

    test("all clear is distinct from reported findings", () => {
      expect(doctorOutcome([git], "report")).toMatchObject({ outcome: "pass", exitCode: 0 });
      expect(doctorReport([git], report).text).not.toContain("reported without failing");
    });

    test("the setting is read from the project config, and an invalid value fails closed", () => {
      const root = mkdtempSync(join(tmpdir(), "harn-doctor-scope-"));
      sandboxes.push(root);
      mkdirSync(join(root, ".harnery"));
      expect(doctorEnvironmentFindings(root)).toEqual({ mode: "fail", error: null });
      const write = (value: unknown) =>
        writeFileSync(
          join(root, ".harnery", "config.jsonc"),
          JSON.stringify({ doctor: { environmentFindings: value } }),
        );
      write("report");
      expect(doctorEnvironmentFindings(root)).toEqual({ mode: "report", error: null });
      write("warn");
      const invalid = doctorEnvironmentFindings(root);
      expect(invalid.mode).toBe("fail");
      expect(invalid.error).toContain('"warn"');
      const r = doctorReport([nodeCheck(oldPathNode, onBun)], invalid);
      expect(r.exitCode).toBe(1);
      expect((r.json.checks as Check[]).map((c) => c.name)).toContain("doctor settings");
    });
  });
});

describe("missing adapter CLIs", () => {
  const missing = (name: string): { check: Check; installed: boolean } => ({
    installed: false,
    check: {
      name,
      scope: "runtime",
      severity: "warn",
      detail: "tool missing",
      hint: "install it",
    },
  });
  const present = (name: string): { check: Check; installed: boolean } => ({
    installed: true,
    check: { name, scope: "runtime", severity: "ok", detail: "1.0.0" },
  });

  test("a missing adapter is optional information when another is installed", () => {
    const [kept, downgraded] = optionalWhenAnotherAdapterIsInstalled([
      present("workflow:a"),
      missing("workflow:b"),
    ]);
    expect(kept?.check.severity).toBe("ok");
    expect(downgraded?.check.severity).toBe("info");
    expect(downgraded?.check.detail).toBe("tool missing; optional");
    expect(downgraded?.check.hint).toBeUndefined();
  });

  test("with no adapter installed the warning and its install hint stay", () => {
    const result = optionalWhenAnotherAdapterIsInstalled([
      missing("workflow:a"),
      missing("workflow:b"),
    ]);
    expect(result.map((r) => r.check.severity)).toEqual(["warn", "warn"]);
    expect(result.every((r) => r.check.hint === "install it")).toBe(true);
  });
});

describe("missingLoginDetail", () => {
  const home = join(tmpdir(), "doctor-login-home");

  test("names the checked folder relative to home", () => {
    expect(missingLoginDetail("1.0 (Claude Code)", join(home, ".claude"), home)).toBe(
      `1.0 (Claude Code) — installed, but no stored login or API key detected in ${join("~", ".claude")}`,
    );
  });

  test("keeps an outside folder absolute", () => {
    const outside = join(tmpdir(), "elsewhere", ".claude-second");
    expect(missingLoginDetail("1.0", outside, home)).toBe(
      `1.0 — installed, but no stored login or API key detected in ${outside}`,
    );
  });

  test("omits the folder when the adapter has none", () => {
    expect(missingLoginDetail("1.0")).toBe(
      "1.0 — installed, but no stored login or API key detected",
    );
  });
});

describe("findAlternateSignedInProfile", () => {
  const home = join(tmpdir(), "doctor-alt-profile-home");

  test("finds a signed-in alternate profile and skips the already-checked folder", () => {
    const defDir = join(home, ".claude");
    const altDir = join(home, ".claude_work");
    const probed: string[] = [];
    const found = findAlternateSignedInProfile("claude-code", defDir, {
      home,
      instances: [
        {
          id: "default",
          displayName: "Default",
          tool: "claude-code",
          enabled: true,
          home: defDir,
          email: null,
          wrapper: false,
        },
        {
          id: "disabled",
          displayName: "Off",
          tool: "claude-code",
          enabled: false,
          home: join(home, ".claude_off"),
          email: null,
          wrapper: false,
        },
        {
          id: "work",
          displayName: "Work",
          tool: "claude-code",
          enabled: true,
          home: altDir,
          email: null,
          wrapper: false,
        },
      ],
      probe: (_adapter, io) => {
        const dir = io?.env?.CLAUDE_CONFIG_DIR ?? "";
        probed.push(dir);
        return {
          adapter: "claude-code",
          mode: "subscription",
          login: dir === altDir ? "present" : "absent",
          apiKeyPresent: false,
          apiKeySource: null,
          loginLocation: dir,
        };
      },
    });
    expect(probed).toEqual([altDir]);
    expect(found).toBe(join("~", ".claude_work"));
  });

  test("returns null when no alternate profile is signed in", () => {
    const found = findAlternateSignedInProfile("claude-code", join(home, ".claude"), {
      home,
      instances: [
        {
          id: "other",
          displayName: "Other",
          tool: "claude-code",
          enabled: true,
          home: join(home, ".claude_other"),
          email: null,
          wrapper: false,
        },
      ],
      probe: (_adapter, io) => ({
        adapter: "claude-code",
        mode: "subscription",
        login: "absent",
        apiKeyPresent: false,
        apiKeySource: null,
        loginLocation: io?.env?.CLAUDE_CONFIG_DIR,
      }),
    });
    expect(found).toBeNull();
  });
});

describe("opencode runtime", () => {
  const home = join(tmpdir(), "doctor-opencode-home");
  const executable = join(home, "bin", "opencode");
  const plugin = { hash: "abcd1234", current: true };
  const check = (versionLine: string | null, extra = {}) =>
    openCodeRuntimeCheck({ executable, versionLine, plugin, home, ...extra });

  test("below the minimum warns with the executable, version and upgrade", () => {
    const old = check("opencode v2.0.11");
    expect(old).toMatchObject({ severity: "warn", scope: "runtime" });
    expect(old?.detail).toContain(
      `~${sep}bin${sep}opencode (opencode v2.0.11) is older than 2.3.2`,
    );
    expect(old?.hint).toStartWith("opencode upgrade 2.3.2");
  });

  test("at or above the minimum is ok and names the plugin build", () => {
    for (const line of ["opencode v2.3.2", "opencode v2.10.0"]) {
      expect(check(line)).toMatchObject({ severity: "ok" });
      expect(check(line)?.detail).toContain("plugin abcd1234 (current)");
    }
    expect(check("opencode v2.3.2", { plugin: { hash: null, current: false } })?.detail).toContain(
      "plugin not harnery's (not current)",
    );
  });

  test("an unreadable version warns without calling it old", () => {
    expect(check(null)?.severity).toBe("warn");
    expect(check(null)?.detail).toContain("cannot confirm it is 2.3.2 or newer");
  });

  test("a missing binary is informational with a plugin, silent without one", () => {
    expect(check(null, { executable: undefined })).toMatchObject({ severity: "info" });
    expect(check(null, { executable: undefined, plugin: null })).toBeNull();
  });
});

describe("event ledger checks", () => {
  const now = Date.parse("2030-01-02T12:00:00.000Z");
  const closed = { state: "closed", reason: "no_candidate" } as const;

  test("says to update when a newer release wrote the ledger", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-doctor-ledger-"));
    try {
      for (const reason of ["epoch_capability_unknown", "epoch_schema_unknown"]) {
        const [check, ...rest] = ledgerChecks(root, now, { state: "invalid", reason });
        expect(rest).toEqual([]);
        expect(check).toMatchObject({ name: "event ledger", severity: "fail", scope: "runtime" });
        expect(check?.detail).toContain(reason);
        expect(check?.hint).toContain("update this installation");
      }
      const damaged = { state: "invalid", reason: "ledger_integrity_failure" } as const;
      expect(ledgerChecks(root, now, damaged)).toEqual([]);
    } finally {
      removeDir(root);
    }
  });

  test("warns while two builds take turns writing, and not after an upgrade", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-doctor-builds-"));
    try {
      noteLedgerBuild(root, "1.0.0", now - 3_600_000);
      noteLedgerBuild(root, "1.1.0", now - 1_800_000);
      expect(ledgerChecks(root, now, closed)).toEqual([]);
      noteLedgerBuild(root, "1.0.0", now - 600_000);
      const [check] = ledgerChecks(root, now, closed);
      expect(check).toMatchObject({ name: "ledger builds", severity: "warn" });
      expect(check?.detail).toContain("1.0.0, 1.1.0");
      expect(check?.detail).toContain("2030-01-02T11:50:00.000Z");
    } finally {
      removeDir(root);
    }
  });
});
