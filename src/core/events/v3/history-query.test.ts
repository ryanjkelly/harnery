import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  countEventHistoryV3,
  type EventHistoryFilterV3,
  type EventHistoryGroupV3,
  listEventHistoryEpochsV3,
  localStamp,
  queryEventHistoryV3,
  scanEventHistoryV3,
} from "./history.ts";
import { localStamper } from "./history-epoch.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

/** Deterministic pseudo-random numbers, so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const TOOLS = ["Bash", "Read", "Edit", "Grep"];
const INSTANCES = ["inst_aaa", "inst_bbb", "inst_ccc"];

/**
 * Three closed epochs (one split into segments) and the active epoch, with
 * out-of-order and tied timestamps, non-canonical instants (a lowercase `t`
 * sorts differently by code unit than by `localeCompare`), completions
 * joined to their openers, malformed lines, CRLF endings, invalid UTF-8,
 * multi-byte text, a line longer than the read chunk, and no trailing newline.
 */
function historyRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-history-query-"));
  roots.push(root);
  const next = random(0x5eed);
  let id = 0;
  const epochFile = (dir: string, day: number, count: number): Buffer => {
    const lines: Buffer[] = [];
    const open: string[] = [];
    for (let i = 0; i < count; i++) {
      const second = Math.floor(next() * 600);
      const minute = String(Math.floor(second / 60)).padStart(2, "0");
      const sec = String(second % 60).padStart(2, "0");
      const roll = next();
      const at =
        roll < 0.04
          ? `2026-11-0${day}t10:${minute}:${sec}.000Z`
          : roll < 0.06
            ? `2026-11-0${day}T10:${minute}:${sec}Z`
            : roll < 0.08
              ? `2026-11-0${day}T10:${minute}:${sec}.000+00:00`
              : `2026-11-0${day}T10:${minute}:${sec}.${String(Math.floor(next() * 3)).padStart(3, "0")}Z`;
      const eventId =
        next() < 0.03 && id > 0
          ? `e${String(id).padStart(5, "0")}`
          : `e${String(++id).padStart(5, "0")}`;
      const instance = INSTANCES[Math.floor(next() * INSTANCES.length)] as string;
      let type = "session.note";
      let payload: Record<string, unknown> = {};
      const kind = next();
      if (kind < 0.35) {
        type = next() < 0.5 ? "tool.requested" : "command.started";
        payload =
          type === "tool.requested"
            ? {
                tool: { name: TOOLS[Math.floor(next() * TOOLS.length)] },
                targets: next() < 0.5 ? [{ display: `src/file-${i}.ts` }] : [],
              }
            : { executable: next() < 0.5 ? "git" : "bun" };
        open.push(eventId);
      } else if (kind < 0.7 && open.length > 0) {
        type = next() < 0.5 ? "tool.completed" : "command.completed";
        payload = {
          outcome: next() < 0.3 ? "failed" : "succeeded",
          duration_ms: { state: "observed", value: Math.floor(next() * 1000) },
          exit_code: next() < 0.5 ? 1 : 0,
          span: { open_event_id: open[Math.floor(next() * open.length)] },
        };
      } else if (kind < 0.75) {
        payload = { note: "café — \u{1F600}" };
      }
      const line = JSON.stringify({
        event_id: eventId,
        event_type: type,
        payload,
        producer: { component: "agent-hook" },
        scope: { instance_id: instance },
        time: { recorded_at: at },
      });
      const extra = next();
      if (extra < 0.03) lines.push(Buffer.from("not json"));
      else if (extra < 0.05) lines.push(Buffer.from(JSON.stringify({ event_type: "x" })));
      else if (extra < 0.06) lines.push(Buffer.from(""));
      lines.push(Buffer.from(extra > 0.97 ? `${line}\r` : line));
    }
    // Invalid UTF-8 inside an otherwise valid event, and a line longer than one read chunk.
    lines.push(
      Buffer.concat([
        Buffer.from('{"event_id":"bad","event_type":"x.y","payload":{"note":"'),
        Buffer.from([0xff, 0xc3]),
        Buffer.from(`"},"time":{"recorded_at":"2026-11-0${day}T10:00:00.000Z"}}`),
      ]),
    );
    lines.push(
      Buffer.from(
        JSON.stringify({
          event_id: `big${day}`,
          event_type: "x.big",
          payload: { blob: "z".repeat(200_000) },
          time: { recorded_at: `2026-11-0${day}T10:09:59.999Z` },
        }),
      ),
    );
    // Two events with the same time and id: a stable sort keeps them in file order.
    for (const type of ["x.first", "x.second"]) {
      lines.push(
        Buffer.from(
          JSON.stringify({
            event_id: `tie${day}`,
            event_type: type,
            time: { recorded_at: `2026-11-0${day}T10:10:00.000Z` },
          }),
        ),
      );
    }
    mkdirSync(dir, { recursive: true });
    return Buffer.concat(
      lines.flatMap((line, index) => (index === 0 ? [line] : [Buffer.from("\n"), line])),
    );
  };
  const archives = join(root, ".harnery", "ledgers", "v3-archives");
  const write = (dir: string, name: string, data: Buffer) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), data);
  };
  write(
    join(archives, "epoch-20261102000000000"),
    "active.ndjson",
    Buffer.concat([
      epochFile(join(archives, "epoch-20261102000000000"), 1, 400),
      Buffer.from("\n"),
    ]),
  );
  const segmented = join(archives, "epoch-20261103000000000");
  write(join(segmented, "segments"), "0001.ndjson", epochFile(segmented, 2, 200));
  write(segmented, "active.ndjson", epochFile(segmented, 2, 200));
  write(
    join(archives, "epoch-20261104000000000"),
    "active.ndjson",
    epochFile(join(archives, "epoch-20261104000000000"), 3, 400),
  );
  write(
    join(root, ".harnery", "ledgers", "v3"),
    "active.ndjson",
    epochFile(join(root, ".harnery", "ledgers", "v3"), 4, 400),
  );
  return root;
}

/**
 * The whole-file reader this replaced: list segments then the active file,
 * read, split, parse, then a stable `localeCompare` sort. It lists files on
 * its own, so a regression in the reader's file discovery shows up here.
 */
function referenceOrder(root: string): {
  keys: string[];
  files: string[][];
  bytes: number[];
  events: number[];
  malformed: number[];
} {
  const rows: Array<{ at: string; id: string; type: string }> = [];
  const files: string[][] = [];
  const bytes: number[] = [];
  const events: number[] = [];
  const malformed: number[] = [];
  for (const epoch of listEventHistoryEpochsV3(root)) {
    const segments = join(epoch.dir, "segments");
    const list = [
      ...(existsSync(segments)
        ? readdirSync(segments)
            .filter((name) => name.endsWith(".ndjson"))
            .sort()
            .map((name) => join("segments", name))
        : []),
      ...(existsSync(join(epoch.dir, "active.ndjson")) ? ["active.ndjson"] : []),
    ];
    files.push(list);
    let byteCount = 0;
    let eventCount = 0;
    let malformedCount = 0;
    for (const file of list) {
      const text = readFileSync(join(epoch.dir, file), "utf8");
      byteCount += Buffer.byteLength(text);
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          const at = event?.time?.recorded_at;
          if (typeof at !== "string" || typeof event.event_type !== "string") throw new Error();
          eventCount++;
          const id = typeof event.event_id === "string" ? event.event_id : "";
          rows.push({ at, id, type: event.event_type });
        } catch {
          malformedCount++;
        }
      }
    }
    bytes.push(byteCount);
    events.push(eventCount);
    malformed.push(malformedCount);
  }
  rows.sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id));
  return { keys: rows.map((row) => `${row.id}|${row.type}`), files, bytes, events, malformed };
}

const FILTERS: EventHistoryFilterV3[] = [
  {},
  { since: new Date("2026-11-02T10:03:00Z"), until: new Date("2026-11-04T10:05:00Z") },
  { types: ["tool.", "command.completed"] },
  { subject: "bash" },
  { session: "bbb", outcome: "failed" },
];
const GROUPS: EventHistoryGroupV3[] = [
  "type",
  "session",
  "subject",
  "outcome",
  "day",
  "hour",
  "epoch",
];

describe("queryEventHistoryV3", () => {
  test("streams each epoch exactly as the whole-file reader read it", () => {
    const root = historyRoot();
    const reference = referenceOrder(root);
    const scan = scanEventHistoryV3(root);
    expect(reference.files[1]).toEqual([join("segments", "0001.ndjson"), "active.ndjson"]);
    expect(scan.epochs.map((epoch) => epoch.files)).toEqual(reference.files);
    // Event type tells apart the rows that share a timestamp and id, so file order is checked too.
    expect(scan.rows.map((row) => `${row.event_id}|${row.event_type}`)).toEqual(reference.keys);
    expect(scan.epochs.map((epoch) => epoch.bytes)).toEqual(reference.bytes);
    expect(scan.epochs.map((epoch) => epoch.events)).toEqual(reference.events);
    expect(scan.epochs.map((epoch) => epoch.malformed_lines)).toEqual(reference.malformed);
  });

  test("equals a full scan for listings and counts", () => {
    const root = historyRoot();
    for (const filter of FILTERS) {
      const full = scanEventHistoryV3(root, filter);
      for (const limit of [1, 3, 50, 1024, 1025, 0]) {
        const query = queryEventHistoryV3(root, filter, { limit });
        expect(query.matches).toBe(full.rows.length);
        expect(query.epochs).toEqual(full.epochs);
        expect(query.rows).toEqual(limit === 0 ? full.rows : full.rows.slice(-limit));
      }
      for (const by of GROUPS) {
        const query = queryEventHistoryV3(root, filter, {
          countBy: by,
          timeZone: "America/Chicago",
          limit: 50,
        });
        expect(query.counts).toEqual(countEventHistoryV3(full.rows, by, "America/Chicago"));
      }
    }
  });

  test("breaks count ties between collation-equal keys in history order", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-history-query-"));
    roots.push(root);
    const started = (id: string, at: string, executable: string) =>
      JSON.stringify({
        event_id: id,
        event_type: "command.started",
        payload: { executable },
        time: { recorded_at: at },
      });
    const write = (dir: string, lines: string[]) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "active.ndjson"), lines.join("\n"));
    };
    // "\u00e9" and "e\u0301" are equal to localeCompare. In each epoch the later
    // line holds the earlier row, so file order and history order disagree.
    write(join(root, ".harnery", "ledgers", "v3-archives", "epoch-20261102000000000"), [
      started("a2", "2026-11-01T10:00:02.000Z", "caf\u00e9"),
      started("a1", "2026-11-01T10:00:01.000Z", "cafe\u0301"),
    ]);
    write(join(root, ".harnery", "ledgers", "v3"), [
      started("b2", "2026-11-03T10:00:02.000Z", "caf\u00e9"),
      started("b1", "2026-11-03T10:00:01.000Z", "cafe\u0301"),
    ]);
    const full = countEventHistoryV3(scanEventHistoryV3(root).rows, "subject");
    expect(full.map((group) => group.key)).toEqual(["cafe\u0301", "caf\u00e9"]);
    const query = queryEventHistoryV3(root, {}, { countBy: "subject", limit: 50 });
    expect(query.counts).toEqual(full);
  });

  test("caches local stamps only for instants valid at every millisecond", () => {
    const stamp = localStamper("UTC");
    expect(stamp("2026-11-02T24:00:00.000Z")).toBe("2026-11-03 00:00:00");
    expect(() => stamp("2026-11-02T24:00:00.001Z")).toThrow();
    expect(localStamp("2026-11-02T24:00:00.000Z", "UTC")).toBe("2026-11-03 00:00:00");
  });

  test("keeps stamp caches apart by zone and by scan", () => {
    const at = "2026-11-02T10:00:00.000Z";
    localStamper()(at);
    expect(() => localStamper("")(at)).toThrow(RangeError);
    const saved = process.env.TZ;
    try {
      process.env.TZ = "America/Chicago";
      const before = localStamper();
      expect(before(at)).toBe("2026-11-02 04:00:00");
      process.env.TZ = "UTC";
      expect(localStamper()(at)).toBe("2026-11-02 10:00:00");
      const query = queryEventHistoryV3(historyRoot(), {}, { countBy: "hour", limit: 50 });
      expect(query.counts?.[0]?.key.slice(11)).toBe("10:00");
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  test("fails on an unreadable epoch file instead of returning a partial answer", () => {
    const root = historyRoot();
    const tasks = listEventHistoryEpochsV3(root);
    // A directory where a segment file should be makes the epoch's read fail.
    mkdirSync(join(tasks[0]?.dir as string, "segments", "0002.ndjson"), { recursive: true });
    expect(() => queryEventHistoryV3(root, {}, { limit: 1 })).toThrow();
  });
});
