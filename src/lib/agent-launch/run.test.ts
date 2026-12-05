import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { runAgent } from "./run.ts";

const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" });
const node = process.execPath;

describe("runAgent", () => {
  test("returns raw output and a zero exit", async () => {
    const run = await runAgent(
      [node, "-e", "process.stdout.write('  out\\n'); process.stderr.write('err\\n')"],
      {
        cwd: tmpdir(),
        env: env(),
        timeoutMs: 10_000,
      },
    );
    expect(run.stdout).toBe("  out\n");
    expect(run.stderr).toBe("err\n");
    expect(run.exitCode).toBe(0);
    expect(run.timedOut).toBe(false);
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
    expect(run.signal).toBeUndefined();
  });

  test("a non-zero exit is returned, not thrown", async () => {
    const run = await runAgent([node, "-e", "process.exit(3)"], {
      cwd: tmpdir(),
      env: env(),
      timeoutMs: 10_000,
    });
    expect(run.exitCode).toBe(3);
    expect(run.timedOut).toBe(false);
  });

  test("passes exactly the given environment and cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-agent-cwd-"));
    try {
      const run = await runAgent(
        [
          node,
          "-e",
          "process.stdout.write(JSON.stringify({ cwd: process.cwd(), v: process.env.ONLY_VAR, h: process.env.HARNERY_X ?? null }))",
        ],
        { cwd: dir, env: { ...env(), ONLY_VAR: "yes" }, timeoutMs: 10_000 },
      );
      const seen = JSON.parse(run.stdout) as { cwd: string; v: string; h: string | null };
      expect(seen.v).toBe("yes");
      expect(seen.h).toBeNull();
      expect(seen.cwd.endsWith(dir.split("/").pop() as string)).toBe(true);
    } finally {
      removeDir(dir);
    }
  });

  test("stdin is closed, so a child reading it sees end of input", async () => {
    const run = await runAgent(
      [
        node,
        "-e",
        "let n=0; process.stdin.on('data', d => n += d.length); process.stdin.on('end', () => process.stdout.write('eof:' + n))",
      ],
      { cwd: tmpdir(), env: env(), timeoutMs: 5_000 },
    );
    expect(run.stdout).toBe("eof:0");
    expect(run.timedOut).toBe(false);
  });

  test("reads the output file back, and omits it when the CLI wrote none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-agent-outfile-"));
    const file = join(dir, "last.txt");
    try {
      const wrote = await runAgent(
        [node, "-e", `require("node:fs").writeFileSync(${JSON.stringify(file)}, "final")`],
        { cwd: dir, env: env(), timeoutMs: 10_000, outputFile: file },
      );
      expect(wrote.outputFileText).toBe("final");
      const none = await runAgent([node, "-e", ""], {
        cwd: dir,
        env: env(),
        timeoutMs: 10_000,
        outputFile: join(dir, "absent.txt"),
      });
      expect(none.outputFileText).toBeUndefined();
    } finally {
      removeDir(dir);
    }
  });

  test("a missing binary reports ENOENT and a null exit code", async () => {
    const run = await runAgent(["harnery-definitely-not-a-real-binary-xyz"], {
      cwd: tmpdir(),
      env: env(),
      timeoutMs: 5_000,
    });
    expect(run.spawnErrno).toBe("ENOENT");
    expect(run.exitCode).toBeNull();
  });

  test("an empty argv is refused as a result", async () => {
    const run = await runAgent([], { cwd: tmpdir(), env: env(), timeoutMs: 5_000 });
    expect(run.spawnErrno).toBe("EINVAL");
    expect(run.exitCode).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("runAgent process group", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function waitGone(pid: number, ms = 3_000): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!alive(pid)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return !alive(pid);
  }

  test("a timeout kills the whole group, TERM-ignoring grandchild included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-agent-pgroup-"));
    const pidFile = join(dir, "grandchild.pid");
    let grandchild = 0;
    try {
      const started = Date.now();
      const run = await runAgent(
        [
          "sh",
          "-c",
          `trap '' TERM; sh -c "trap '' TERM; echo \\$\\$ > ${pidFile}; exec sleep 60" & wait`,
        ],
        { cwd: dir, env: env(), timeoutMs: 500, graceMs: 500, drainMs: 200 },
      );
      grandchild = Number(readFileSync(pidFile, "utf8").trim());
      expect(run.timedOut).toBe(true);
      expect(run.signal).toBe("SIGKILL");
      expect(run.exitCode).toBeNull();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await waitGone(grandchild)).toBe(true);
    } finally {
      if (grandchild && alive(grandchild)) process.kill(grandchild, "SIGKILL");
      removeDir(dir);
    }
  }, 15_000);

  test("a child that exits on SIGTERM at the deadline reports the signal", async () => {
    const run = await runAgent(["sh", "-c", "exec sleep 30"], {
      cwd: tmpdir(),
      env: env(),
      timeoutMs: 300,
      graceMs: 2_000,
      drainMs: 100,
    });
    expect(run.timedOut).toBe(true);
    expect(run.signal).toBe("SIGTERM");
    expect(run.exitCode).toBeNull();
  }, 10_000);

  test("output past maxOutputBytes kills the group and says so", async () => {
    const run = await runAgent(["sh", "-c", "yes x"], {
      cwd: tmpdir(),
      env: env(),
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    expect(run.outputLimitExceeded).toBe(true);
    expect(run.signal).toBe("SIGKILL");
    expect(run.timedOut).toBe(false);
  }, 15_000);
});
