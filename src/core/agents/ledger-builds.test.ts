import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { findLedgerBuildOverlap, ledgerBuildNotesDir, noteLedgerBuild } from "./ledger-builds.ts";

const NOW = Date.parse("2030-01-02T12:00:00.000Z");
const minutes = (count: number) => NOW - count * 60_000;
const OLD = `1.0.0@${"a".repeat(40)}`;
const NEW = "1.1.0";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-ledger-builds-"));
  roots.push(root);
  return root;
}

interface Row {
  at: number;
  schema?: string;
  adapter?: string;
  profile?: string;
  type?: string;
  source?: string;
}

function ledger(root: string, rows: Row[]): void {
  const directory = join(root, ".harnery/ledgers/v3");
  mkdirSync(directory, { recursive: true });
  const lines = rows.map((row) =>
    JSON.stringify({
      event_type: row.type ?? (row.profile ? "session.started" : "tool.requested"),
      contract: { schema_digest: row.schema ?? "sha256:s1" },
      time: { recorded_at: new Date(row.at).toISOString() },
      provenance: { source_event: row.source ?? "opencode.session-start" },
      payload: row.profile
        ? {
            runtime_attestation: {
              capability_profile: row.profile,
              adapter: { value: { id: row.adapter ?? "opencode" } },
            },
          }
        : {},
    }),
  );
  writeFileSync(join(directory, "active.ndjson"), `partial"}\n${lines.join("\n")}\n`);
}

describe("builds that note themselves", () => {
  test("two builds taking turns are reported with both names", () => {
    const root = project();
    noteLedgerBuild(root, OLD, minutes(60));
    noteLedgerBuild(root, NEW, minutes(40));
    expect(findLedgerBuildOverlap(root, NOW)).toBeNull();
    noteLedgerBuild(root, OLD, minutes(20));
    expect(findLedgerBuildOverlap(root, NOW)).toEqual({
      evidence: "build",
      values: [OLD, NEW],
      latest: new Date(minutes(20)).toISOString(),
    });
  });

  test("an upgrade is not reported, even when a hook of the old build finishes late", () => {
    const root = project();
    noteLedgerBuild(root, OLD, minutes(60));
    noteLedgerBuild(root, NEW, minutes(40));
    noteLedgerBuild(root, OLD, minutes(39.5));
    noteLedgerBuild(root, NEW, minutes(1));
    expect(findLedgerBuildOverlap(root, NOW)).toBeNull();
  });

  test("the report ends a day after the older build last wrote", () => {
    const root = project();
    noteLedgerBuild(root, OLD, minutes(60));
    noteLedgerBuild(root, NEW, minutes(40));
    noteLedgerBuild(root, OLD, minutes(20));
    expect(findLedgerBuildOverlap(root, NOW + 23 * 3_600_000)).not.toBeNull();
    expect(findLedgerBuildOverlap(root, NOW + 24 * 3_600_000)).toBeNull();
  });

  test("old notes are removed, and an unknown build or unwritable folder is ignored", () => {
    const root = project();
    noteLedgerBuild(root, null, NOW);
    expect(existsSync(ledgerBuildNotesDir(root))).toBe(false);
    noteLedgerBuild(root, OLD, minutes(3 * 24 * 60));
    noteLedgerBuild(root, NEW, NOW);
    expect(readdirSync(ledgerBuildNotesDir(root))).toEqual(["1.1.0.json"]);

    const blocked = project();
    writeFileSync(join(blocked, ".harnery"), "a file");
    expect(() => noteLedgerBuild(blocked, NEW, NOW)).not.toThrow();
  });
});

describe("releases that leave no note", () => {
  test("are found by rows of an older schema after rows of a newer one", () => {
    const root = project();
    const rows = [{ at: minutes(50) }, { at: minutes(40), schema: "sha256:s2" }];
    ledger(root, rows);
    expect(findLedgerBuildOverlap(root, NOW)).toBeNull();
    ledger(root, [...rows, { at: minutes(30) }]);
    expect(findLedgerBuildOverlap(root, NOW)).toMatchObject({
      evidence: "schema",
      values: ["sha256:s1", "sha256:s2"],
    });
  });

  test("are found by the profile new sessions of one adapter start with", () => {
    const root = project();
    const start = (at: number, profile: string, adapter = "opencode") => ({ at, profile, adapter });
    ledger(root, [
      start(minutes(50), "cap_1"),
      start(minutes(45), "cap_codex", "codex"),
      start(minutes(40), "cap_2"),
      // A running session keeps the profile it started with.
      { ...start(minutes(35), "cap_1"), type: "session.attestation_changed" },
      { ...start(minutes(33), "cap_1"), source: "opencode.epoch-rotation-reanchor" },
      start(minutes(30), "cap_codex", "codex"),
    ]);
    expect(findLedgerBuildOverlap(root, NOW)).toBeNull();
    ledger(root, [
      start(minutes(50), "cap_1"),
      start(minutes(40), "cap_2"),
      start(minutes(30), "cap_1"),
    ]);
    expect(findLedgerBuildOverlap(root, NOW)).toMatchObject({
      evidence: "capability_profile",
      values: ["cap_1", "cap_2"],
    });
  });

  test("a project without a ledger reports nothing", () => {
    expect(findLedgerBuildOverlap(project(), NOW)).toBeNull();
  });
});
