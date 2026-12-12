import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import {
  activeLimitHits,
  blockingLimitHit,
  DEFAULT_LIMIT_HIT_MS,
  LIMIT_HITS_COMPACT_BYTES,
  limitHitsPath,
  readLimitHits,
  recordLimitHit,
  selectActiveLimitHits,
} from "./limit-hits.ts";
import type { LimitHit } from "./types.ts";

const homes: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "limit-hits-"));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 5, 12, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function hit(over: Partial<LimitHit> = {}): LimitHit {
  return {
    tool: "claude-code",
    accountId: "claude-code:aaa",
    pool: "account",
    hitAt: iso(T0),
    resetsAt: iso(T0 + 3_600_000),
    resetEstimated: false,
    source: "test",
    ...over,
  };
}

describe("limit-hits record", () => {
  test("path sits under the devtools cache", () => {
    expect(limitHitsPath("/h")).toBe(normalize("/h/.cache/harnery/devtools/limit-hits.jsonl"));
  });

  test("records and reads back, skipping bad lines", () => {
    const home = tempHome();
    expect(recordLimitHit(hit(), { home })).toBe(true);
    appendFileSync(limitHitsPath(home), 'not json\n{"tool":"nope"}\n{"half":');
    appendFileSync(limitHitsPath(home), "\n");
    expect(recordLimitHit(hit({ pool: "fable" }), { home })).toBe(true);
    const all = readLimitHits({ home });
    expect(all.map((h) => h.pool)).toEqual(["account", "fable"]);
  });

  test("rejects an invalid hit without throwing", () => {
    const home = tempHome();
    expect(recordLimitHit({ ...hit(), pool: "bogus" as LimitHit["pool"] }, { home })).toBe(false);
    expect(readLimitHits({ home })).toEqual([]);
  });

  test("never throws when the folder cannot be created", () => {
    const home = tempHome();
    // A file where the .cache folder should be.
    appendFileSync(join(home, ".cache"), "x");
    expect(recordLimitHit(hit(), { home })).toBe(false);
    expect(readLimitHits({ home })).toEqual([]);
  });

  test("parallel writers lose no lines", async () => {
    const home = tempHome();
    const writers = 8;
    const perWriter = 25;
    const modulePath = join(import.meta.dir, "limit-hits.ts");
    const script = `
      const { recordLimitHit } = await import(${JSON.stringify(modulePath)});
      const { LH_HOME: home, LH_W: w, LH_N: n } = process.env;
      for (let i = 0; i < Number(n); i++) {
        recordLimitHit({ tool: "codex", accountId: "codex:w" + w + ":" + i, pool: "account",
          hitAt: new Date().toISOString(), resetsAt: null, resetEstimated: true, source: "test" }, { home });
      }
    `;
    await Promise.all(
      Array.from(
        { length: writers },
        (_, w) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, ["-e", script], {
              stdio: "ignore",
              env: { ...process.env, LH_HOME: home, LH_W: String(w), LH_N: String(perWriter) },
            });
            child.on("error", reject);
            child.on("exit", (code) =>
              code === 0 ? resolve() : reject(new Error(`writer exited ${code}`)),
            );
          }),
      ),
    );
    const lines = readFileSync(limitHitsPath(home), "utf8").trim().split("\n");
    expect(lines).toHaveLength(writers * perWriter);
    expect(readLimitHits({ home })).toHaveLength(writers * perWriter);
  });

  test("compacts a large file to its active lines before appending", () => {
    const home = tempHome();
    const path = limitHitsPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const expired = JSON.stringify(
      hit({ accountId: "claude-code:old", hitAt: iso(T0 - 86_400_000), resetsAt: iso(T0 - 1) }),
    );
    const filler = `${expired}\n`.repeat(Math.ceil(LIMIT_HITS_COMPACT_BYTES / expired.length) + 10);
    appendFileSync(path, filler);
    appendFileSync(path, `${JSON.stringify(hit({ accountId: "claude-code:live" }))}\n`);
    expect(statSync(path).size).toBeGreaterThan(LIMIT_HITS_COMPACT_BYTES);
    expect(recordLimitHit(hit({ accountId: "claude-code:new" }), { home, now: T0 })).toBe(true);
    expect(statSync(path).size).toBeLessThan(4096);
    expect(readLimitHits({ home }).map((h) => h.accountId)).toEqual([
      "claude-code:live",
      "claude-code:new",
    ]);
  });
});

describe("selectActiveLimitHits", () => {
  test("drops hits whose reset has passed", () => {
    const hits = [hit({ resetsAt: iso(T0 + 10) }), hit({ pool: "fable", resetsAt: iso(T0 - 10) })];
    expect(selectActiveLimitHits(hits, T0).map((h) => h.pool)).toEqual(["account"]);
    expect(selectActiveLimitHits(hits, T0 + 10)).toEqual([]);
  });

  test("a hit without a reset counts for the default window from hitAt", () => {
    const h = hit({ resetsAt: null, resetEstimated: true });
    expect(selectActiveLimitHits([h], T0 + DEFAULT_LIMIT_HIT_MS - 1)).toHaveLength(1);
    expect(selectActiveLimitHits([h], T0 + DEFAULT_LIMIT_HIT_MS)).toHaveLength(0);
  });

  test("keeps the latest hit per tool, account and pool", () => {
    const early = hit({ hitAt: iso(T0), resetsAt: iso(T0 + 7_200_000), summary: "early" });
    const late = hit({ hitAt: iso(T0 + 60_000), resetsAt: iso(T0 + 600_000), summary: "late" });
    const other = hit({ accountId: "claude-code:bbb" });
    const active = selectActiveLimitHits([late, early, other], T0 + 120_000);
    expect(active).toHaveLength(2);
    expect(active.find((h) => h.accountId === "claude-code:aaa")?.summary).toBe("late");
    // The latest hit has reset, so the account is free even though the earlier one had not.
    expect(
      selectActiveLimitHits([late, early], T0 + 700_000).filter(
        (h) => h.accountId === "claude-code:aaa",
      ),
    ).toEqual([]);
  });

  test("activeLimitHits reads from disk", () => {
    const home = tempHome();
    recordLimitHit(hit(), { home });
    recordLimitHit(hit({ pool: "fable", resetsAt: iso(T0 - 1) }), { home });
    expect(activeLimitHits({ home, now: T0 }).map((h) => h.pool)).toEqual(["account"]);
  });
});

describe("blockingLimitHit", () => {
  test("applies pool blocking per tool and account", () => {
    const fable = hit({ pool: "fable" });
    expect(
      blockingLimitHit([fable], {
        tool: "claude-code",
        accountId: "claude-code:aaa",
        model: "fable",
        now: T0,
      }),
    ).toEqual(fable);
    expect(
      blockingLimitHit([fable], {
        tool: "claude-code",
        accountId: "claude-code:aaa",
        model: "opus",
        now: T0,
      }),
    ).toBeNull();
    expect(
      blockingLimitHit([fable], {
        tool: "claude-code",
        accountId: "claude-code:bbb",
        model: "fable",
        now: T0,
      }),
    ).toBeNull();
    const monthly = hit({ tool: "cursor", accountId: "cursor:x", pool: "monthly" });
    expect(
      blockingLimitHit([monthly], {
        tool: "cursor",
        accountId: "cursor:x",
        model: "auto",
        now: T0,
      }),
    ).toEqual(monthly);
  });
});
