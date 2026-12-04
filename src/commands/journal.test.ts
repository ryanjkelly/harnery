import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createHarneryProgram, type EmitContext } from "../commander.ts";

const roots: string[] = [];
const priorRoot = process.env.HARNERY_COORD_ROOT_OVERRIDE;

afterEach(() => {
  if (priorRoot === undefined) delete process.env.HARNERY_COORD_ROOT_OVERRIDE;
  else process.env.HARNERY_COORD_ROOT_OVERRIDE = priorRoot;
  for (const root of roots.splice(0)) removeDir(root);
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-journal-cli-"));
  roots.push(root);
  process.env.HARNERY_COORD_ROOT_OVERRIDE = root;
  mkdirSync(join(root, ".harnery", "journal", "archived"), { recursive: true });
  return root;
}

async function runJournal(argv: string[]): Promise<{
  data: unknown;
  error: unknown;
  stdout: string;
}> {
  let data: unknown;
  let error: unknown;
  let stdout = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  const emit: EmitContext = {
    config() {},
    data: (value: unknown) => {
      data = value;
    },
    rows() {},
    text(s: string) {
      stdout += s;
    },
    file() {},
    log() {},
    error: (value: unknown) => {
      error = value;
    },
    setExitCode() {},
  };
  const program = createHarneryProgram({ emit });
  try {
    await program.parseAsync(["node", "harn", "journal", ...argv]);
  } finally {
    process.stdout.write = origWrite;
  }
  return { data, error, stdout };
}

describe("journal CLI ergonomics", () => {
  test("list --archives supports --limit and --name (stripping agent- prefix)", async () => {
    const root = fixture();
    const archDir = join(root, ".harnery", "journal", "archived");
    const makeArchive = (file: string, name: string, body: string, mtimeSec: number) => {
      const fp = join(archDir, file);
      writeFileSync(
        fp,
        [
          `# Journal: agent-${name}`,
          `session_id: ${file.slice(0, 8)}`,
          "machine: local",
          "started: 2026-12-03 10:00 AM -06:00",
          "last_updated: 2026-12-03 10:05 AM -06:00",
          "",
          "---",
          "",
          "## 2026-12-03 10:05 AM -06:00 · note",
          body,
          "",
        ].join("\n"),
      );
      utimesSync(fp, mtimeSec, mtimeSec);
    };
    makeArchive("aaaa1111-2026-12-03T16-00-00Z.md", "Silas", "older silas note", 1_700_000_100);
    makeArchive("bbbb2222-2026-12-03T16-10-00Z.md", "Hazel", "hazel note", 1_700_000_200);
    makeArchive("aaaa1111-2026-12-03T16-20-00Z.md", "Silas", "newer silas handoff", 1_700_000_300);

    const limited = await runJournal(["list", "--archives", "--limit", "2"]);
    expect(limited.error).toBeUndefined();
    const limitedData = limited.data as {
      rows: Array<{ name: string }>;
      meta: { total: number; shown: number; limit: number | null; truncated: boolean };
    };
    expect(limitedData.rows).toHaveLength(2);
    expect(limitedData.meta).toMatchObject({ total: 3, shown: 2, limit: 2, truncated: true });

    const byName = await runJournal(["list", "--archives", "--name", "agent-silas"]);
    const byNameData = byName.data as {
      rows: Array<{ name: string; basename: string }>;
      meta: { total: number; shown: number };
    };
    expect(byNameData.rows).toHaveLength(2);
    expect(byNameData.rows[0]?.basename).toBe("aaaa1111-2026-12-03T16-20-00Z.md");
  });

  test("read --name falls back to latest archive and accepts agent- prefix", async () => {
    const root = fixture();
    const archDir = join(root, ".harnery", "journal", "archived");
    writeFileSync(
      join(archDir, "cccc3333-2026-12-03T17-00-00Z.md"),
      [
        "# Journal: agent-Silas",
        "session_id: cccc3333",
        "machine: local",
        "started: 2026-12-03 11:00 AM -06:00",
        "last_updated: 2026-12-03 11:05 AM -06:00",
        "",
        "---",
        "",
        "## 2026-12-03 11:05 AM -06:00 · handoff",
        "Finished the webhook migration cleanly.",
        "",
      ].join("\n"),
    );

    const res = await runJournal(["read", "--name", "agent-Silas"]);
    expect(res.error).toBeUndefined();
    expect(res.stdout).toContain("[ARCHIVED: cccc3333-2026-12-03T17-00-00Z.md");
    expect(res.stdout).toContain("Finished the webhook migration cleanly.");
  });

  test("search finds matching entries across active and archived journals with filters", async () => {
    const root = fixture();
    const jDir = join(root, ".harnery", "journal");
    writeFileSync(
      join(jDir, "active-owner.md"),
      [
        "# Journal: agent-Anna",
        "session_id: active-owner",
        "machine: local",
        "started: 2026-12-03 12:00 PM -06:00",
        "last_updated: 2026-12-03 12:05 PM -06:00",
        "",
        "---",
        "",
        "## 2026-12-03 12:05 PM -06:00 · decision",
        "Selected Cloudflare Tunnel for mobile preview.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(jDir, "archived", "old-owner-2026-12-03T16-00-00Z.md"),
      [
        "# Journal: agent-Silas",
        "session_id: old-owner",
        "machine: local",
        "started: 2026-12-03 10:00 AM -06:00",
        "last_updated: 2026-12-03 10:05 AM -06:00",
        "",
        "---",
        "",
        "## 2026-12-03 10:05 AM -06:00 · blocker",
        "Cloudflare Tunnel port 4276 needed restart.",
        "",
      ].join("\n"),
    );

    const both = await runJournal(["search", "cloudflare", "tunnel"]);
    expect(both.error).toBeUndefined();
    const bothData = both.data as {
      rows: Array<{ source: string; name: string; category: string }>;
      meta: { total: number; shown: number };
    };
    expect(bothData.rows.map((r) => `${r.source}:${r.name}`)).toEqual([
      "active:Anna",
      "archived:Silas",
    ]);

    const onlyBlocker = await runJournal([
      "search",
      "cloudflare",
      "--category",
      "blocker",
      "--name",
      "agent-Silas",
    ]);
    const blockerData = onlyBlocker.data as { rows: Array<{ name: string; category: string }> };
    expect(blockerData.rows).toHaveLength(1);
    expect(blockerData.rows[0]?.name).toBe("Silas");
  });
});
