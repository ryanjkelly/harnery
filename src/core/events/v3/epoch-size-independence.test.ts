import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventV3Fixture } from "../../../../tests/helpers/event-v3.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3 } from "./bootstrap.ts";
import { canonicalJsonV3, sha256V3 } from "./canonical.ts";
import {
  EVENT_V3_ACTIVATION_MANIFEST,
  EVENT_V3_GENESIS_MANIFEST,
  type EventV3ControlState,
  readEventV3ControlState,
} from "./control.ts";
import { resolveLiveEventLedgerRouteV3 } from "./live-routing.ts";
import { eventV3Paths } from "./writer.ts";

/**
 * A hook is a cold one-shot process, so what it costs is what one process pays
 * to resolve the control state before it records anything. That cost used to
 * scale with the whole epoch: a 100 MB segment made every hook read and
 * validate 100 MB. This suite counts the work in separate processes at 1 MiB and
 * at 40 MiB, in both control states, and requires it to be the same.
 *
 * Work, not time, is the gate. The whole operation takes about four
 * milliseconds, so scheduling noise alone moved the duration ratio between 0.72
 * and 1.38 while the work was identical. Processor time that grows with the
 * epoch still shows here, because the rows have to be read before they can be
 * parsed or hashed.
 */
const SMALL_BYTES = 1024 * 1024;
const LARGE_BYTES = 40 * 1024 * 1024;
const PROBE_RUNS = 3;
// The witness records the epoch's size, which is one digit longer at 40 MiB, and
// a receipt reads the witness more than once. Nothing else may differ.
const SIZE_DIGIT_ALLOWANCE = 16;
// Loading the 40 MiB epoch adds at least 40 MiB. Identical work varies by about
// 2 MiB between processes.
const MAX_EXTRA_RSS = 16 * 1024 * 1024;
// Includes fixture generation and cold subprocess probes, even in focused runs.
const FIXTURE_TIMEOUT_MS = 15_000;

type ControlStateName = EventV3ControlState["state"];

interface ProbeReceipt {
  state: ControlStateName;
  /** Every synchronous filesystem call in order, with its root-relative path. */
  calls: string[];
  /** Bytes returned by those calls. */
  bytesRead: number;
  /** Characters given to JSON.parse. */
  charactersParsed: number;
  rss: number;
  /** Linux only: bytes the kernel returned to the process by any route. */
  rchar?: number;
  /** Printed for context, never asserted. */
  ms: number;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("event ledger V3 hook receipts are epoch-size independent", () => {
  test(
    "an active epoch costs the same at 1 MiB and at 40 MiB",
    () => {
      const small = probe(activeRootOfSize(SMALL_BYTES), "active");
      const large = probe(activeRootOfSize(LARGE_BYTES), "active");
      expectSizeIndependent("active", small, large);
    },
    FIXTURE_TIMEOUT_MS,
  );

  test(
    "a candidate epoch costs the same at 1 MiB and at 40 MiB",
    () => {
      const small = probe(candidateRootOfSize(SMALL_BYTES), "candidate");
      const large = probe(candidateRootOfSize(LARGE_BYTES), "candidate");
      expectSizeIndependent("candidate", small, large);
    },
    FIXTURE_TIMEOUT_MS,
  );

  test(
    "a stranded 40 MiB candidate is repaired and rotated at the next route resolution",
    () => {
      const root = candidateRootOfSize(LARGE_BYTES);
      const strandedBytes = statSync(eventV3Paths(root).active).size;
      expect(strandedBytes).toBeGreaterThanOrEqual(LARGE_BYTES);
      expect(readEventV3ControlState(root).state).toBe("candidate");

      // No pinned threshold: the shipped 32 MiB default has to fire on its own.
      expect(resolveLiveEventLedgerRouteV3(root)).toMatchObject({ state: "v3", mode: "active" });

      const archived = archives(root);
      expect(archived).toHaveLength(1);
      const archivedActive = join(
        root,
        ".harnery",
        "ledgers",
        "v3-archives",
        archived[0]!,
        "active.ndjson",
      );
      // The epoch was repaired first, so the archive carries its activation.
      expect(statSync(archivedActive).size).toBeGreaterThanOrEqual(strandedBytes);
      expect(
        existsSync(
          join(root, ".harnery", "ledgers", "v3-archives", archived[0]!, "activation.json"),
        ),
      ).toBeTrue();
      expect(statSync(eventV3Paths(root).active).size).toBeLessThan(SMALL_BYTES);

      const receipt = probe(root, "active");
      expect(receipt.state).toBe("active");
    },
    FIXTURE_TIMEOUT_MS,
  );
});

function expectSizeIndependent(label: string, small: ProbeReceipt, large: ProbeReceipt): void {
  console.log(
    `${label} receipt: 1 MiB ${describeReceipt(small)}; 40 MiB ${describeReceipt(large)}`,
  );
  expect(small.state).toBe(large.state);
  // Proves the counters were attached; an empty record would match itself.
  expect(small.calls).toContain(`readFileSync ${EVENT_V3_GENESIS_MANIFEST}`);
  expect(small.charactersParsed).toBeGreaterThan(0);

  expect(large.calls).toEqual(small.calls);
  expect(Math.abs(large.bytesRead - small.bytesRead)).toBeLessThanOrEqual(SIZE_DIGIT_ALLOWANCE);
  expect(Math.abs(large.charactersParsed - small.charactersParsed)).toBeLessThanOrEqual(
    SIZE_DIGIT_ALLOWANCE,
  );
  expect(large.rss - small.rss).toBeLessThan(MAX_EXTRA_RSS);
  if (large.rchar !== undefined) {
    // The point of the witness: the 40 MiB epoch is never read.
    expect(large.rchar).toBeLessThan(SMALL_BYTES);
  }
}

/**
 * Measure cold processes, the way a hook runs. Each must do the same work, so a
 * read that happens only sometimes fails here instead of being discarded.
 */
function probe(root: string, expectedState: ControlStateName): ProbeReceipt {
  // Publish the state witness first: this is the steady state every hook after
  // the first one meets.
  expect(readEventV3ControlState(root).state).toBe(expectedState);
  const probePath = join(root, "receipt-probe.ts");
  writeFileSync(probePath, probeSource(root), { mode: 0o600 });
  const receipts: ProbeReceipt[] = [];
  for (let run = 0; run < PROBE_RUNS; run += 1) {
    const result = Bun.spawnSync({
      cmd: [process.execPath, "run", probePath],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = result.stdout.toString().trim();
    if (!result.success) {
      throw new Error(`receipt probe failed: ${result.stderr.toString().trim() || stdout}`);
    }
    const receipt = JSON.parse(stdout) as ProbeReceipt;
    expect(receipt.state).toBe(expectedState);
    receipts.push(receipt);
  }
  const first = receipts[0]!;
  for (const receipt of receipts) {
    expect(receipt.calls).toEqual(first.calls);
    expect(receipt.bytesRead).toBe(first.bytesRead);
    expect(receipt.charactersParsed).toBe(first.charactersParsed);
  }
  return {
    ...first,
    rss: Math.min(...receipts.map(({ rss }) => rss)),
    ms: Math.min(...receipts.map(({ ms }) => ms)),
  };
}

function probeSource(root: string): string {
  const controlModule = join(import.meta.dir, "control.ts");
  return `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { relative, sep } from "node:path";
import { readEventV3ControlState } from ${JSON.stringify(controlModule)};

const root = ${JSON.stringify(root)};
const readFile = fs.readFileSync;
const calls: string[] = [];
let bytesRead = 0;
let charactersParsed = 0;

function charactersRead(): number | undefined {
  try {
    const match = /^rchar:\\s*(\\d+)$/m.exec(readFile("/proc/self/io", "utf8"));
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

const functions = fs as unknown as Record<string, unknown>;
for (const [name, original] of Object.entries(functions)) {
  if (typeof original !== "function" || !name.endsWith("Sync")) continue;
  functions[name] = (...args: unknown[]) => {
    const target = typeof args[0] === "string" ? relative(root, args[0]).split(sep).join("/") : "";
    // Temporary names are random; a fallback that publishes files still compares.
    calls.push(name + " " + target.replace(/\\.tmp-.*$/, ".tmp"));
    const result = original(...args);
    if (name === "readFileSync") bytesRead += Buffer.byteLength(result);
    else if (name === "readSync" || name === "readvSync") bytesRead += result;
    return result;
  };
}
// Named imports of node:fs in the modules under test follow the patched object.
syncBuiltinESMExports();
const parse = JSON.parse;
JSON.parse = (text, reviver) => {
  charactersParsed += String(text).length;
  return parse(text, reviver);
};

const readBefore = charactersRead();
const startedAt = process.hrtime.bigint();
const control = readEventV3ControlState(root);
const elapsed = process.hrtime.bigint() - startedAt;
const readAfter = charactersRead();
console.log(
  JSON.stringify({
    state: control.state,
    calls,
    bytesRead,
    charactersParsed,
    ms: Number(elapsed) / 1e6,
    rss: process.memoryUsage().rss,
    ...(readBefore !== undefined && readAfter !== undefined
      ? { rchar: readAfter - readBefore }
      : {}),
  }),
);
`;
}

function activeRootOfSize(targetBytes: number): string {
  const root = freshRoot();
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-size-independence",
    now: () => new Date("2026-09-02T09:57:40.996Z"),
  });
  padEpoch(root, targetBytes);
  return root;
}

/** A stranded candidate that kept growing, which is how one reached 100 MB. */
function candidateRootOfSize(targetBytes: number): string {
  const root = activeRootOfSize(0);
  const active = eventV3Paths(root).active;
  const genesisRow = readFileSync(active, "utf8").split("\n")[0];
  writeFileSync(active, `${genesisRow}\n`, "utf8");
  unlinkSync(join(root, EVENT_V3_ACTIVATION_MANIFEST));
  // Read the stranded epoch before it grows. A real hook meets it in a fresh
  // process; in one long-lived process the reader would otherwise resume from
  // its cached view of the pre-crash bytes.
  if (readEventV3ControlState(root).state !== "candidate") {
    throw new Error("expected a stranded candidate epoch");
  }
  padEpoch(root, targetBytes);
  return root;
}

/**
 * Append valid history in bulk.
 *
 * Every row is canonical and carries its own event id, producer sequence, and
 * clock reading, so the epoch validates completely; going through the writer
 * for tens of thousands of rows would cost an append lease and a full
 * revalidation each time.
 */
function padEpoch(root: string, targetBytes: number): void {
  const active = eventV3Paths(root).active;
  let size = statSync(active).size;
  if (size >= targetBytes) return;
  let sequence = 0;
  let pending: string[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    appendFileSync(active, `${pending.join("\n")}\n`, "utf8");
    pending = [];
  };
  while (size < targetBytes) {
    sequence += 1;
    const event = eventV3Fixture("ledger.comparability_advanced", sequence) as Record<
      string,
      Record<string, unknown> & Record<string, never>
    > as unknown as {
      event_id: string;
      payload: { reason: string };
      producer: { producer_id: string; boot_id: string; sequence: number };
      time: { clock_id: string; observed_at: string; recorded_at: string };
    };
    event.event_id = `evt_00000000-0000-7000-8000-${String(sequence).padStart(12, "0")}`;
    event.producer.producer_id = "prd_padding";
    event.producer.boot_id = "boot_padding";
    event.producer.sequence = sequence;
    event.payload.reason = "padding".padEnd(64, "-");
    event.time.clock_id = "clk_00000000-0000-7000-8000-0000000000ff";
    const at = new Date(Date.parse("2026-09-02T10:00:00.000Z") + sequence).toISOString();
    event.time.observed_at = at;
    event.time.recorded_at = at;
    const row = canonicalJsonV3(event);
    pending.push(row);
    size += Buffer.byteLength(row) + 1;
    if (pending.length >= 2000) flush();
  }
  flush();
}

function archives(root: string): string[] {
  const directory = join(root, ".harnery", "ledgers", "v3-archives");
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

function describeReceipt(receipt: ProbeReceipt): string {
  return (
    `${receipt.calls.length} file calls / ${receipt.bytesRead} bytes read / ` +
    `${receipt.charactersParsed} characters parsed / ` +
    `${(receipt.rss / (1024 * 1024)).toFixed(1)} MiB RSS / ` +
    `${receipt.rchar ?? "n/a"} kernel bytes / ${receipt.ms.toFixed(1)} ms`
  );
}

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-v3-size-"));
  roots.push(root);
  return root;
}
