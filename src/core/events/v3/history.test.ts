import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import type { EmitContext } from "../../../commander.ts";
import { createHarneryProgram } from "../../../commander.ts";
import {
  attachToolFailureDetailsV3,
  countEventHistoryV3,
  eventHistoryCoverageV3,
  listEventHistoryEpochsV3,
  parseHistoryInstantV3,
  scanEventHistoryV3,
} from "./history.ts";
import { recordToolFailureDetailV3 } from "./tool-failure-details.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function event(
  id: string,
  type: string,
  at: string,
  instance: string,
  payload: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    event_id: id,
    event_type: type,
    payload,
    producer: { component: "agent-hook" },
    scope: { instance_id: instance },
    time: { recorded_at: at },
  });
}

const failed = (openId: string) => ({
  outcome: "failed",
  duration_ms: { state: "observed", value: 40 },
  span: { open_event_id: openId },
});

/** One closed epoch (Nov 1) and the active epoch (Nov 3). */
function historyRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-history-"));
  roots.push(root);
  const archive = join(root, ".harnery", "ledgers", "v3-archives", "epoch-20261102000000000");
  const active = join(root, ".harnery", "ledgers", "v3");
  mkdirSync(archive, { recursive: true });
  mkdirSync(active, { recursive: true });
  writeFileSync(
    join(archive, "active.ndjson"),
    [
      event("e1", "tool.requested", "2026-11-01T10:00:00.000Z", "inst_aaa", {
        tool: { name: "Bash" },
      }),
      event("e2", "tool.completed", "2026-11-01T10:00:01.000Z", "inst_aaa", failed("e1")),
      "not json",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(active, "active.ndjson"),
    [
      event("e3", "session.started", "2026-11-03T09:00:00.000Z", "inst_bbb"),
      event("e4", "tool.requested", "2026-11-03T09:00:01.000Z", "inst_bbb", {
        tool: { name: "Read" },
        targets: [{ kind: "workspace_path", access: "read", display: "src/missing.ts" }],
      }),
      event("e5", "tool.completed", "2026-11-03T09:00:02.000Z", "inst_bbb", failed("e4")),
    ].join("\n"),
  );
  return root;
}

describe("event history across epochs", () => {
  test("lists archives oldest first and the active epoch last", () => {
    const names = listEventHistoryEpochsV3(historyRoot()).map(({ name }) => name);
    expect(names).toEqual(["epoch-20261102000000000", "active"]);
  });

  test("reads archived and active events as one history", () => {
    const scan = scanEventHistoryV3(historyRoot());
    expect(scan.rows.map(({ event_id }) => event_id)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
    expect(scan.epochs.map(({ events, malformed_lines }) => [events, malformed_lines])).toEqual([
      [2, 1],
      [3, 0],
    ]);
  });

  test("joins completions to their tool and filters by outcome, type and session", () => {
    const root = historyRoot();
    const failures = scanEventHistoryV3(root, { types: ["tool."], outcome: "failed" });
    expect(failures.rows.map(({ subject, duration_ms }) => [subject, duration_ms])).toEqual([
      ["Bash", 40],
      ["Read", 40],
    ]);
    expect(scanEventHistoryV3(root, { session: "bbb", subject: "read" }).rows).toHaveLength(2);
    expect(countEventHistoryV3(failures.rows, "subject")).toEqual([
      { key: "Bash", count: 1 },
      { key: "Read", count: 1 },
    ]);
  });

  test("joins completions to the target their request named", () => {
    const rows = scanEventHistoryV3(historyRoot(), { outcome: "failed" }).rows;
    expect(rows.map(({ subject, target }) => [subject, target])).toEqual([
      ["Bash", null],
      ["Read", "src/missing.ts"],
    ]);
  });

  test("attaches retained private failure details to failed completions only", () => {
    const root = historyRoot();
    recordToolFailureDetailV3(
      root,
      {
        event_id: "e2",
        tool_name: "Bash",
        tool_input: { command: "bun test src/broken.test.ts" },
        raw: { error: "Exit code 1\nerror: expected 2, received 3" },
      },
      new Date("2026-11-03T10:00:00.000Z"),
    );
    const rows = attachToolFailureDetailsV3(root, scanEventHistoryV3(root).rows);
    expect(rows.find((row) => row.event_id === "e2")?.failure).toEqual({
      input: "bun test src/broken.test.ts",
      error: "Exit code 1\nerror: expected 2, received 3",
      error_chars: 41,
    });
    expect(rows.filter((row) => row.failure)).toHaveLength(1);
  });

  test("skips epochs that closed before --since", () => {
    const scan = scanEventHistoryV3(historyRoot(), {
      since: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(scan.skipped_epochs).toBe(1);
    expect(scan.rows.map(({ event_id }) => event_id)).toEqual(["e3", "e4", "e5"]);
  });

  test("says how far back history goes, also when old epochs were skipped", () => {
    const root = historyRoot();
    const reach = (since?: string) => {
      const date = since ? new Date(since) : undefined;
      return eventHistoryCoverageV3(root, scanEventHistoryV3(root, { since: date }), date);
    };
    const history_from = "2026-11-01T10:00:00.000Z";
    expect(reach()).toEqual({ history_from, since: null, covers_since: null });
    expect(reach("2026-10-01T00:00:00.000Z")).toMatchObject({ history_from, covers_since: false });
    // The archive closed before this instant, so the scan never opened it.
    expect(reach("2026-11-03T00:00:00.000Z")).toMatchObject({ history_from, covers_since: true });
  });

  test("reads a compressed epoch exactly as it read the plain one", () => {
    const root = historyRoot();
    const plain = scanEventHistoryV3(root);
    const file = join(root, plain.epochs[0]!.relative_path, "active.ndjson");
    writeFileSync(`${file}.zst`, zstdCompressSync(readFileSync(file)));
    // Both files are present for a moment while an epoch is compressed.
    expect(scanEventHistoryV3(root)).toEqual(plain);
    unlinkSync(file);
    const compressed = scanEventHistoryV3(root);
    expect(compressed.epochs[0]!.files).toEqual(["active.ndjson.zst"]);
    expect(compressed.rows).toEqual(plain.rows);
    expect({ ...compressed.epochs[0], files: [] }).toEqual({ ...plain.epochs[0]!, files: [] });
  });

  test("parses relative and absolute times", () => {
    const now = new Date("2026-11-05T00:00:00.000Z");
    expect(parseHistoryInstantV3("2d", now).toISOString()).toBe("2026-11-03T00:00:00.000Z");
    expect(parseHistoryInstantV3("2026-11-01", now).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(() => parseHistoryInstantV3("soon", now)).toThrow("cannot read");
  });

  test("the query command counts failures across the archive boundary", async () => {
    let out = "";
    const append = (value: unknown) => {
      out += typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
    };
    const emit: EmitContext = {
      config: () => {},
      data: append,
      rows: append,
      text: append,
      file: () => {},
      error: append,
      log: () => {},
      setExitCode: () => {},
    };
    await createHarneryProgram({ emit }).parseAsync(
      [
        "events",
        "query",
        "--root",
        historyRoot(),
        "--outcome",
        "failed",
        "--count-by",
        "subject",
        "--tz",
        "UTC",
      ],
      { from: "user" },
    );
    expect(out).toContain("2 matching events. Searched 2 epochs back to 2026-11-01 10:00:00.");
  });

  test("the query command reports its coverage in JSON", async () => {
    const data: unknown[] = [];
    const emit = {
      config: () => {},
      data: (value: unknown) => data.push(value),
      rows: () => {},
      text: () => {},
      file: () => {},
      error: () => {},
      log: () => {},
      setExitCode: () => {},
    } as unknown as EmitContext;
    const root = historyRoot();
    for (const extra of [[], ["--count-by", "type"]]) {
      await createHarneryProgram({ emit }).parseAsync(
        ["events", "query", "--root", root, "--since", "2026-08-01", "--json", ...extra],
        { from: "user" },
      );
    }
    expect(data).toHaveLength(2);
    for (const answer of data) {
      expect(answer).toMatchObject({
        coverage: { history_from: "2026-11-01T10:00:00.000Z", covers_since: false },
      });
    }
  });

  test("the query command lists which call failed and why", async () => {
    const root = historyRoot();
    recordToolFailureDetailV3(root, {
      event_id: "e5",
      tool_name: "Read",
      tool_input: { file_path: "src/missing.ts" },
      raw: { error: "File does not exist." },
    });
    let out = "";
    const append = (value: unknown) => {
      out += typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
    };
    const emit: EmitContext = {
      config: () => {},
      data: append,
      rows: append,
      text: append,
      file: () => {},
      error: append,
      log: () => {},
      setExitCode: () => {},
    };
    await createHarneryProgram({ emit }).parseAsync(
      ["events", "query", "--root", root, "--outcome", "failed", "--tz", "UTC"],
      { from: "user" },
    );
    expect(out).toContain("TARGET");
    expect(out).toContain("Failure details");
    expect(out).toContain("Read src/missing.ts\n    File does not exist.");
  });

  test("the query command names the failing command and its real error line", async () => {
    const root = historyRoot();
    recordToolFailureDetailV3(root, {
      event_id: "e2",
      tool_name: "Bash",
      tool_input: { command: "# intent: list the folder\nls missing-dir" },
      raw: { error: "Exit code 2\nls: cannot access 'missing-dir': No such file or directory" },
    });
    let out = "";
    const append = (value: unknown) => {
      out += typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
    };
    const emit: EmitContext = {
      config: () => {},
      data: append,
      rows: append,
      text: append,
      file: () => {},
      error: append,
      log: () => {},
      setExitCode: () => {},
    };
    await createHarneryProgram({ emit }).parseAsync(
      ["events", "query", "--root", root, "--outcome", "failed", "--tz", "UTC"],
      { from: "user" },
    );
    expect(out).toContain(
      "Bash ls missing-dir\n    ls: cannot access 'missing-dir': No such file or directory (exit code 2)",
    );
  });
});
