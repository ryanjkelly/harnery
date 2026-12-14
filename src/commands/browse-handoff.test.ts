import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreProcessEnv } from "../../tests/helpers/restore-env.ts";
import { createHarneryProgram, defaultEmit } from "../commander.ts";
import { resetStorageSharing } from "../core/storage/modes.ts";
import { handoffFiles, saveHandoff } from "../lib/browser/handoff-state.ts";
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

for (const sharing of ["private", "group"] as const) {
  test(`handoff status and stop respect ${sharing} sharing, including worker failure`, async () => {
    const root = mkdtempSync(join(tmpdir(), "handoff-state-"));
    const id = randomBytes(12).toString("hex");
    const previous = { ...process.env };
    const mask = process.umask();
    try {
      process.env.HARNERY_TUNNEL_DIR = root;
      process.env.HARNERY_STORAGE_SHARING = sharing;
      resetStorageSharing();
      const files = handoffFiles(id, root);
      await expect(handoffStatus("../escape", root)).rejects.toThrow("Invalid");
      await expect(handoffStatus(id, root)).rejects.toThrow("Unknown");
      const expiresAt = Date.now() + 5000;
      saveHandoff({ id, state: "waiting", pid: -1, expiresAt });
      expect((await handoffStatus(id, root)).state).toBe("failed");
      saveHandoff({ id, state: "connected", pid: process.pid, expiresAt });
      const stopping = handoffStatus(id, root, true, true);
      if (process.platform !== "win32") {
        const mode = sharing === "private" ? 0o600 : 0o660;
        expect(statSync(files.status).mode & 0o777).toBe(mode);
        expect(statSync(files.stop).mode & 0o777).toBe(mode);
      }
      saveHandoff({ id, state: "stopped", pid: process.pid, expiresAt });
      expect((await stopping).state).toBe("stopped");
      expect((await handoffStatus(id, root)).state).toBe("stopped");
    } finally {
      process.umask(mask);
      restoreProcessEnv(previous);
      resetStorageSharing();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
