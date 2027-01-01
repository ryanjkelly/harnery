import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { compactEventV3Archives } from "./archive-compaction.ts";
import {
  autoCleanEventV3Archives,
  eventV3ArchivesRoot,
  inventoryEventV3Archives,
} from "./archive-retention.ts";
import { canonicalJsonV3 } from "./canonical.ts";
import {
  ARCHIVED_EPOCH_LEASE_V3,
  eventFileV3,
  expandEventFileV3,
  readEventFileV3,
  withArchivedEpochLeaseV3,
} from "./event-file.ts";
import { digestEventV3AuthorityDirectoryV3 } from "./reader.ts";

const now = new Date("2026-09-10T06:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
const policy = { maxBytes: 1024 * 1024 * 1024, maxAgeDays: 90, keepMin: 1, autoClean: true };
const rows = `${'{"event_type":"tool.requested","note":"é"}\n'.repeat(500)}`;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-compaction-"));
  roots.push(root);
  return root;
}

function epoch(repo: string, stamp: string, closed: Date): string {
  const path = join(eventV3ArchivesRoot(repo), `epoch-${stamp}`);
  const queue = join(path, "intake", "hook", "claude-code", "hid_a");
  mkdirSync(queue, { recursive: true });
  const files = [join(path, "active.ndjson"), join(queue, "1.json"), join(path, "genesis.json")];
  writeFileSync(files[0]!, rows, { mode: 0o600 });
  writeFileSync(files[1]!, "raw tool output");
  writeFileSync(files[2]!, "{}");
  const directories = [queue, join(queue, ".."), join(queue, "../.."), join(path, "intake"), path];
  for (const entry of [...files, ...directories]) utimesSync(entry, closed, closed);
  return path;
}

function compact(repo: string, yes: boolean) {
  return compactEventV3Archives(repo, inventoryEventV3Archives(repo, { now, policy }), {
    yes,
    now,
  });
}

describe("closed epoch compaction", () => {
  test("compresses settled epochs without changing their rows or their age", () => {
    const repo = repository();
    const old = epoch(repo, "20260901000000000", daysAgo(9));
    const recent = epoch(repo, "20260909180000000", daysAgo(0.5));
    const newest = epoch(repo, "20260910050000000", daysAgo(0));

    const preview = compact(repo, false);
    expect(preview.entries).toMatchObject([
      { name: "epoch-20260901000000000", action: "would-compact", stranded_intake_files: 1 },
    ]);
    expect(existsSync(join(old, "active.ndjson"))).toBeTrue();

    expect(compact(repo, true).entries).toMatchObject([{ action: "compacted" }]);
    const contents = () => readdirSync(old).filter((name) => name !== ARCHIVED_EPOCH_LEASE_V3);
    expect(contents().sort()).toEqual(["active.ndjson.zst", "genesis.json"]);
    expect(readEventFileV3(eventFileV3(old)!).toString()).toBe(rows);
    expect(lstatSync(eventFileV3(old)!).size).toBeLessThan(rows.length / 10);
    if (process.platform !== "win32") {
      expect(lstatSync(eventFileV3(old)!).mode & 0o777).toBe(0o600);
    }
    const entry = inventoryEventV3Archives(repo, { now, policy }).find((row) => row.path === old);
    expect(entry?.last_modified_at).toBe(daysAgo(9).toISOString());
    for (const kept of [recent, newest]) {
      expect(existsSync(join(kept, "active.ndjson"))).toBeTrue();
      expect(existsSync(join(kept, "intake"))).toBeTrue();
    }
    expect(compact(repo, true).entries).toEqual([]);

    expandEventFileV3(old);
    expect(contents().sort()).toEqual(["active.ndjson", "genesis.json"]);
    expect(readEventFileV3(eventFileV3(old)!).toString()).toBe(rows);
  });

  test("finishes an epoch whose compression was interrupted before the source was removed", () => {
    const repo = repository();
    const old = epoch(repo, "20260901000000000", daysAgo(9));
    epoch(repo, "20260910050000000", daysAgo(0));
    writeFileSync(join(old, "active.ndjson.zst"), "interrupted");
    utimesSync(join(old, "active.ndjson.zst"), daysAgo(9), daysAgo(9));
    utimesSync(old, daysAgo(9), daysAgo(9));
    expect(compact(repo, true).entries).toMatchObject([{ action: "compacted" }]);
    expect(readEventFileV3(eventFileV3(old)!).toString()).toBe(rows);
  });

  test("leaves every archive alone while a recovery is unfinished", () => {
    const repo = repository();
    const old = epoch(repo, "20260901000000000", daysAgo(9));
    epoch(repo, "20260910050000000", daysAgo(0));
    const records = join(repo, ".harnery", "ledgers", "v3-recoveries");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, "rcv_1.ready.json"), "{}");
    expect(compact(repo, true)).toEqual({ blocked: "recovery_pending", entries: [] });
    expect(existsSync(join(old, "active.ndjson"))).toBeTrue();
  });

  test("keeps a recovered epoch byte for byte, because its receipt binds every file", () => {
    const repo = repository();
    const recovered = epoch(repo, "20260901000000000", daysAgo(9));
    epoch(repo, "20260910050000000", daysAgo(0));
    const digest = digestEventV3AuthorityDirectoryV3(recovered);
    const hash = `sha256:${"a".repeat(64)}`;
    const records = join(repo, ".harnery", "ledgers", "v3-recoveries");
    mkdirSync(records, { recursive: true });
    writeFileSync(
      join(records, `rcv_${"b".repeat(32)}.committed.json`),
      `${canonicalJsonV3({
        format: "harnery-event-v3-recovery-receipt",
        format_version: 1,
        recovery_id: `rcv_${"b".repeat(32)}`,
        created_at: daysAgo(9).toISOString(),
        completed_at: daysAgo(9).toISOString(),
        approval_record_id: "approval-1",
        failure: {
          control_reason: "ledger_integrity_failure",
          authority_digest: digest,
          active_digest: hash,
          active_bytes: rows.length,
          validated_prefix_digest: hash,
          validated_prefix_bytes: 0,
          diagnostic: { code: "missing_genesis", segment_ordinal: 1, byte_offset: 0 },
        },
        archive_directory: "epoch-20260901000000000",
        new_authority: { genesis_id: "gex_1", activation_id: "act_1" },
      })}\n`,
    );
    expect(compact(repo, true).entries).toEqual([]);
    expect(digestEventV3AuthorityDirectoryV3(recovered)).toBe(digest);

    writeFileSync(join(records, `rcv_${"c".repeat(32)}.committed.json`), "{}");
    expect(compact(repo, true)).toEqual({ blocked: "recovery_unreadable", entries: [] });
  });

  test("leaves an epoch alone while a ready-history import holds it", () => {
    const repo = repository();
    const old = epoch(repo, "20260901000000000", daysAgo(9));
    epoch(repo, "20260910050000000", daysAgo(0));
    const archives = inventoryEventV3Archives(repo, { now, policy });
    const [entry] = withArchivedEpochLeaseV3(old, () =>
      compactEventV3Archives(repo, archives, { yes: true, now }),
    ).entries;
    expect(entry).toMatchObject({ action: "failed" });
    expect(existsSync(join(old, "active.ndjson"))).toBeTrue();
    expect(existsSync(join(old, "intake"))).toBeTrue();
  });

  test("reports an event file it will not follow and keeps the epoch", () => {
    const repo = repository();
    const old = epoch(repo, "20260901000000000", daysAgo(9));
    epoch(repo, "20260910050000000", daysAgo(0));
    const elsewhere = join(repo, "elsewhere.ndjson");
    writeFileSync(elsewhere, rows);
    removeDir(join(old, "active.ndjson"));
    symlinkSync(elsewhere, join(old, "active.ndjson"));
    utimesSync(old, daysAgo(9), daysAgo(9));
    const [entry] = compactEventV3Archives(
      repo,
      inventoryEventV3Archives(repo, { now, policy }).map((row) => ({
        ...row,
        last_modified_at: daysAgo(9).toISOString(),
      })),
      { yes: true, now },
    ).entries;
    expect(entry).toMatchObject({ action: "failed", error: "event file is not regular" });
    expect(existsSync(join(old, "intake"))).toBeTrue();
  });

  test("the daily run compacts before it applies the byte budget", () => {
    const repo = repository();
    mkdirSync(join(repo, ".harnery"), { recursive: true });
    const old = epoch(repo, "20260901000000000", daysAgo(3));
    epoch(repo, "20260910040000000", daysAgo(0));
    epoch(repo, "20260910050000000", daysAgo(0));
    const result = autoCleanEventV3Archives(repo, { now });
    expect(result).toMatchObject({ ran: true, compacted: 1, compaction_failures: [], deleted: 0 });
    expect(existsSync(join(old, "active.ndjson.zst"))).toBeTrue();
  });
});
