import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plantFakeCli } from "../../tests/helpers/fake-cli.ts";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { exec } from "./exec.ts";
import { npmShimScript, npmShimTarget, windowsLaunch } from "./windows-launch.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-windows-launch-"));
  roots.push(root);
  return root;
}

/** The launcher npm writes for a script bin on Windows (cmd-shim). */
function npmShim(dir: string, name: string, script: string, prog = "node"): string {
  const launcher = join(dir, `${name}.cmd`);
  writeFileSync(
    launcher,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      `IF EXIST "%dp0%\\${prog}.exe" (`,
      `  SET "_prog=%dp0%\\${prog}.exe"`,
      ") ELSE (",
      `  SET "_prog=${prog}"`,
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`,
      "",
    ].join("\r\n"),
  );
  return launcher;
}

/** The launcher npm writes for a native executable bin on Windows (cmd-shim). */
function npmNativeShim(dir: string, name: string, binary: string): string {
  const launcher = join(dir, `${name}.cmd`);
  writeFileSync(
    launcher,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      `"%dp0%\\${binary}"   %*`,
      "",
    ].join("\r\n"),
  );
  return launcher;
}

describe("windowsLaunch", () => {
  test("leaves commands unchanged off Windows", () => {
    expect(windowsLaunch("codex", ["exec"], {}, "linux")).toEqual({
      file: "codex",
      args: ["exec"],
    });
  });

  // The launcher names its script with Windows separators, which only Windows
  // path resolution reads as directories.
  test.skipIf(process.platform !== "win32")(
    "runs an npm .cmd launcher's script directly, keeping every argument",
    () => {
      const root = fixture();
      const bin = join(root, "bin");
      mkdirSync(join(bin, "node_modules", "pkg"), { recursive: true });
      const script = join(bin, "node_modules", "pkg", "cli.js");
      writeFileSync(script, "");
      npmShim(bin, "fakecli", "node_modules\\pkg\\cli.js");
      const env = { PATH: bin, PATHEXT: ".EXE;.CMD" };
      const launch = windowsLaunch("fakecli", ["-p", 'a "quoted" & prompt'], env, "win32");
      expect(launch).toMatchObject({ args: [script, "-p", 'a "quoted" & prompt'] });
    },
  );

  test.skipIf(process.platform !== "win32")(
    "runs an npm .cmd launcher's native .exe directly instead of passing it to node",
    () => {
      const root = fixture();
      const bin = join(root, "bin");
      mkdirSync(join(bin, "node_modules", "bun", "bin"), { recursive: true });
      const exe = join(bin, "node_modules", "bun", "bin", "bun.exe");
      writeFileSync(exe, "");
      const launcher = npmNativeShim(bin, "fakebun", "node_modules\\bun\\bin\\bun.exe");
      const env = { PATH: bin, PATHEXT: ".EXE;.CMD" };
      expect(npmShimTarget(launcher)).toEqual({ kind: "native", file: exe });
      expect(npmShimScript(launcher)).toBeNull();
      expect(windowsLaunch("fakebun", ["scripts/check.ts", "--flag"], env, "win32")).toEqual({
        file: exe,
        args: ["scripts/check.ts", "--flag"],
      });
    },
  );

  test.skipIf(process.platform !== "win32")(
    "resolves a non-node runtime shim through another npm .cmd launcher",
    () => {
      const root = fixture();
      const bin = join(root, "bin");
      mkdirSync(join(bin, "node_modules", "bun", "bin"), { recursive: true });
      mkdirSync(join(bin, "node_modules", "tool"), { recursive: true });
      const exe = join(bin, "node_modules", "bun", "bin", "bun.exe");
      const script = join(bin, "node_modules", "tool", "cli.ts");
      writeFileSync(exe, "");
      writeFileSync(script, "");
      npmNativeShim(bin, "fakebun", "node_modules\\bun\\bin\\bun.exe");
      npmShim(bin, "buntool", "node_modules\\tool\\cli.ts", "fakebun");
      const env = { PATH: bin, PATHEXT: ".EXE;.CMD" };
      expect(windowsLaunch("buntool", ["--check"], env, "win32")).toEqual({
        file: exe,
        args: [script, "--check"],
      });
    },
  );

  test("rejects a direct shim whose target is not a native executable", () => {
    const root = fixture();
    writeFileSync(join(root, "child.cmd"), "@echo off\r\n");
    const launcher = npmNativeShim(root, "nested", "child.cmd");
    expect(npmShimTarget(launcher)).toBeNull();
    const launch = windowsLaunch("nested", [], { PATH: root, PATHEXT: ".CMD" }, "win32");
    expect(launch).toMatchObject({ error: expect.stringContaining("batch launcher") });
  });

  test("stops instead of looping on a self-referencing runtime shim", () => {
    const root = fixture();
    writeFileSync(join(root, "loop.js"), "");
    npmShim(root, "looper", "loop.js", "looper");
    const launch = windowsLaunch("looper", [], { PATH: root, PATHEXT: ".CMD" }, "win32");
    expect(launch).toMatchObject({ error: expect.stringContaining("batch launcher") });
  });

  test("reports a launcher it cannot read instead of spawning it", () => {
    const root = fixture();
    writeFileSync(join(root, "other.cmd"), "@echo off\r\nsomething.exe %*\r\n");
    const launch = windowsLaunch("other", [], { PATH: root, PATHEXT: ".CMD" }, "win32");
    expect(launch).toMatchObject({ error: expect.stringContaining("batch launcher") });
    expect(npmShimScript(join(root, "other.cmd"))).toBeNull();
  });

  test("an unknown or native command is spawned as given", () => {
    expect(windowsLaunch("no-such-cli", [], { PATH: fixture() }, "win32")).toEqual({
      file: "no-such-cli",
      args: [],
    });
    expect(windowsLaunch("C:\\tools\\rg.exe", ["-n"], {}, "win32")).toEqual({
      file: "C:\\tools\\rg.exe",
      args: ["-n"],
    });
  });

  // End to end through exec(): only Windows has the EINVAL this works around.
  test.skipIf(process.platform !== "win32")(
    "exec() starts an npm .cmd CLI on Windows",
    async () => {
      const root = fixture();
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "echoargs.js"),
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));",
      );
      npmShim(bin, "echoargs", "echoargs.js");
      const result = await exec(["echoargs", "-p", 'say "hi" & exit'], {
        env: { ...process.env, PATH: `${bin};${process.env.PATH ?? ""}` },
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(["-p", 'say "hi" & exit']);
    },
  );

  test.skipIf(process.platform !== "win32")(
    "exec() starts an npm native-executable .cmd shim on Windows",
    async () => {
      const root = fixture();
      const bin = join(root, "bin");
      const pkgBin = join(bin, "node_modules", "nativepkg", "bin");
      mkdirSync(pkgBin, { recursive: true });
      plantFakeCli(
        pkgBin,
        "nativecli",
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));",
      );
      npmNativeShim(bin, "nativecli", "node_modules\\nativepkg\\bin\\nativecli.exe");
      const result = await exec(["nativecli", "-p", 'say "hi" & exit'], {
        env: { ...process.env, PATH: `${bin};${process.env.PATH ?? ""}` },
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(["-p", 'say "hi" & exit']);
    },
  );
});
