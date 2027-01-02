import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { type AdmissionEntry, acquireAdmission, admissionStatus } from "./admission.ts";
import { processDefunct, processRun, startToken, startTokenReader } from "./process-identity.ts";

describe("process run identity", () => {
  test("a recorded start that no longer matches the live pid is another process", () => {
    expect(processRun(42, "Mon", () => "Tue", 0)).toBe("different");
  });

  test("a matching start is the same; a missing or unreadable one proves nothing", () => {
    expect(processRun(43, "Mon", () => "Mon", 0)).toBe("same");
    expect(processRun(44, "Mon", () => null, 0)).toBe("unknown");
    expect(processRun(45, undefined, () => "Tue", 0)).toBe("unknown");
  });

  test("a confirmed process is not probed again within the confirmation window", () => {
    let reads = 0;
    const read = () => {
      reads += 1;
      return "Mon";
    };
    processRun(47, "Mon", read, 1_000);
    processRun(47, "Mon", read, 2_000);
    expect(reads).toBe(1);
    processRun(47, "Mon", read, 40_000);
    expect(reads).toBe(2);
  });

  test.if(process.platform !== "win32")("the ps reader gives this process a stable start", () => {
    const read = startTokenReader("darwin", false);
    const first = read(process.pid);
    // The date alone, as every Harnery on such a machine writes it.
    expect(first).toMatch(/^\w{3} \w{3} \d+ [\d:]+ \d{4}$/);
    expect(read(process.pid)).toBe(first);
  });

  test.if(process.platform === "linux")(
    "an exited, uncollected process counts as gone",
    async () => {
      // A shell that starts a short child and then becomes `sleep`, which never collects it.
      const parent = spawn("sh", ["-c", "sleep 0.05 & echo $!; exec sleep 5"]);
      const pid = Number(await new Promise((done) => parent.stdout.once("data", done)));
      for (let i = 0; i < 100 && !processDefunct(pid); i++) await Bun.sleep(20);
      expect(processDefunct(pid)).toBe(true);
      parent.kill("SIGKILL");
    },
  );
});

describe("queue entries and process identity", () => {
  function seeded(entry: Partial<AdmissionEntry>): { dir: string; held: string } {
    const dir = mkdtempSync(join(tmpdir(), "harnery-admission-start-"));
    const held = join(dir, "build", "held");
    mkdirSync(held, { recursive: true });
    mkdirSync(join(dir, "build", "tickets"), { recursive: true });
    writeFileSync(
      join(held, `${String(Date.now()).padStart(13, "0")}-${process.pid}-aaaaaaaa.json`),
      JSON.stringify({
        pid: process.pid,
        label: "seeded",
        created_at: new Date().toISOString(),
        ...entry,
      }),
    );
    return { dir, held };
  }

  test("an entry written without a start time, as by an older copy, keeps its slot", async () => {
    const { dir, held } = seeded({});
    try {
      await expect(
        acquireAdmission(
          { dir, resource: "build", capacity: 1, pollMs: 10, historyDir: null },
          { label: "second", timeoutMs: 100 },
        ),
      ).rejects.toThrow();
      expect(readdirSync(held)).toHaveLength(1);
    } finally {
      removeDir(dir);
    }
  });

  test("a holder whose pid now belongs to another process gives up its slot", () => {
    const { dir, held } = seeded({ start: "l00000000.1" });
    try {
      const expected = startToken(process.pid) === undefined ? 1 : 0;
      const status = admissionStatus({ dir, resource: "build", historyDir: null });
      expect(status.holders).toHaveLength(expected);
      expect(readdirSync(held)).toHaveLength(expected);
    } finally {
      removeDir(dir);
    }
  });

  test.if(startToken(process.pid) !== undefined)(
    "a verified job keeps its slot past the age limit; an unverified one does not",
    () => {
      const old = new Date(Date.now() - 7 * 3_600_000).toISOString();
      for (const [start, kept] of [
        [startToken(process.pid), 1],
        [undefined, 0],
      ] as const) {
        const { dir, held } = seeded({ created_at: old, ...(start ? { start } : {}) });
        try {
          const status = admissionStatus({ dir, resource: "build", historyDir: null });
          expect(status.holders).toHaveLength(kept);
          expect(existsSync(held) && readdirSync(held).length).toBe(kept);
        } finally {
          removeDir(dir);
        }
      }
    },
  );
});
