import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { runProcess } from "../helpers/run-process.ts";

const at = { cwd: tmpdir(), env: process.env };
const script = (code: string) => [process.execPath, "-e", code];

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the process to be reported");
}

describe("runProcess", () => {
  test("returns an ordinary exit, including a failing one", () => {
    const out = runProcess("exit", script('console.log("out"); process.exit(3)'), at);
    expect(out.status).toBe(3);
    expect(out.stdout.trim()).toBe("out");
  });

  test("names a process that passes its deadline", () => {
    const message = failure(() =>
      runProcess("replay", script('console.error("waiting"); setInterval(() => {}, 1000)'), {
        ...at,
        deadlineMs: 2_000,
      }),
    );
    expect(message).toStartWith("replay: passed its 2000ms deadline\ncommand: ");
    expect(message).toContain("setInterval");
    expect(message).toMatch(/elapsed: \d+ms/);
    expect(message).toContain("signal: SIGKILL");
    expect(message).toContain("stderr: waiting");
  });

  test("names a process that cannot start", () => {
    const message = failure(() => runProcess("start", ["harnery-no-such-program"], at));
    expect(message).toStartWith("start: did not finish\ncommand: harnery-no-such-program");
    expect(message).toContain("ENOENT");
  });
});
