import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarneryProgram, defaultEmit } from "../commander.ts";
import { handoffFiles } from "../lib/browser/handoff-state.ts";
import { handoffStatus } from "./browse-handoff.ts";

test("browse handoff validates options before launching, including parent flags", async () => {
  for (const [args, expected] of [
    [["--minutes", "0"], "whole number"],
    [["--minutes", "61"], "whole number"],
    [["--minutes", "1.2"], "whole number"],
    [["--via", "constructor"], "Unknown"],
    [["--via", "missing"], "Unknown"],
    [["--via", "review"], "does not allow"],
    [["--login"], "cannot be combined"],
    [["--profile", "other"], "cannot be combined"],
    [["--evaluate", "1"], "cannot be combined"],
  ] as const) {
    let message = "";
    let code = 0;
    const program = createHarneryProgram({
      context: {
        browserHandoffRoutes: { review: { origin: "https://example.org", sshHost: "review" } },
      },
      emit: {
        ...defaultEmit,
        error: (error) => {
          message = JSON.stringify(error);
        },
        setExitCode: (n) => {
          code = n;
        },
      },
    });
    await program.parseAsync(["browse", "handoff", "https://example.com/", ...args], {
      from: "user",
    });
    expect(message).toContain(expected);
    expect(code).toBe(1);
  }
});

test("status returns terminal states and reports a lost worker without guessing completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "handoff-state-"));
  const id = randomBytes(12).toString("hex");
  try {
    const files = handoffFiles(id, root);
    await expect(handoffStatus("../escape", root)).rejects.toThrow("Invalid");
    await expect(handoffStatus(id, root)).rejects.toThrow("Unknown");
    const write = (state: string, pid: number) =>
      Bun.write(files.status, JSON.stringify({ id, state, pid, expiresAt: Date.now() + 5000 }));
    await write("waiting", -1);
    expect((await handoffStatus(id, root)).state).toBe("failed");
    await write("connected", process.pid);
    const stopping = handoffStatus(id, root, true, true);
    expect(await Bun.file(files.stop).exists()).toBe(true);
    writeFileSync(
      files.status,
      JSON.stringify({ id, state: "stopped", pid: process.pid, expiresAt: Date.now() }),
    );
    expect((await stopping).state).toBe("stopped");
    expect((await handoffStatus(id, root)).state).toBe("stopped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
