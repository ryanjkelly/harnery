import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarneryOpenCodePlugin,
  type OpenCodeBusEvent,
  type OpenCodePluginContext,
} from "../../../opencode-plugin/src/index.ts";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { opencodeTurnEndsCheck } from "../../commands/doctor.ts";
import { findUnconfirmedTurnEnds } from "./opencode-turn-ends.ts";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const HOUR = 60 * 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const iso = (at: number) => new Date(at).toISOString();

let root: string;
let pending: string;
let log: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harnery-opencode-turn-ends-"));
  pending = join(root, ".harnery", "debug", "opencode-pending");
  log = join(root, ".harnery", "debug", "opencode-plugin.ndjson");
});
afterEach(() => removeDir(root));

const mark = (n: number, at: number, body: string) => {
  mkdirSync(pending, { recursive: true });
  writeFileSync(join(pending, `${at}-${id(n)}.json`), body);
};
const logged = (...rows: Array<Record<string, unknown> | string>) => {
  mkdirSync(join(root, ".harnery", "debug"), { recursive: true });
  const lines = rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row)));
  writeFileSync(log, `${lines.join("\n")}\n`);
};
const unconfirmed = (at: number, subcommand?: string) => ({
  ts: iso(NOW),
  event: "turn_end_unconfirmed",
  subcommand,
  started_ms: at,
});

describe("unconfirmed OpenCode turn ends", () => {
  test("nothing is reported without evidence", () => {
    expect(findUnconfirmedTurnEnds(root, NOW)).toBeNull();
    logged({ ts: iso(NOW), event: "plugin_ready" });
    expect(findUnconfirmedTurnEnds(root, NOW)).toBeNull();
    expect(opencodeTurnEndsCheck(root, NOW)).toBeNull();
    expect(opencodeTurnEndsCheck(null, NOW)).toBeNull();
  });

  test("counts logged ones and markers no later start has logged", () => {
    logged(
      unconfirmed(NOW - 3 * HOUR, "stop"),
      unconfirmed(NOW - 2 * HOUR, "stop-failure"),
      unconfirmed(NOW - 25 * HOUR, "stop"),
      unconfirmed(NOW + HOUR, "stop"),
      { ts: iso(NOW), event: "bridge_failure", error: "turn_end_unconfirmed" },
      '{"event":"turn_end_unconfirmed","started_ms":17',
    );
    mark(1, NOW - HOUR, JSON.stringify({ subcommand: "stop" }));
    mark(2, NOW - 4 * HOUR, '{"subcommand":"st');
    mark(3, NOW - 5_000, JSON.stringify({ subcommand: "stop" }));
    writeFileSync(join(pending, "notes.json"), "{}");

    expect(findUnconfirmedTurnEnds(root, NOW)).toEqual({
      count: 4,
      subcommands: [
        { subcommand: "stop", count: 2 },
        { subcommand: "stop-failure", count: 1 },
        { subcommand: "unknown", count: 1 },
      ],
      latest: iso(NOW - HOUR),
    });
    expect(readdirSync(pending)).toHaveLength(4);
    const check = opencodeTurnEndsCheck(root, NOW);
    expect(check).toMatchObject({
      name: "opencode:turn ends",
      scope: "runtime",
      severity: "warn",
    });
    expect(check?.detail).toContain("4 turn ends");
    expect(check?.detail).toContain(
      `stop ×2, stop-failure ×1, unknown ×1; latest ${iso(NOW - HOUR)}`,
    );
  });

  test("reads only the end of a long log", () => {
    const filler = JSON.stringify({ event: "plugin_ready", pad: "x".repeat(200_000) });
    logged(
      unconfirmed(NOW - 2 * HOUR, "stop"),
      ...Array(6).fill(filler),
      unconfirmed(NOW - HOUR, "stop-failure"),
    );
    expect(findUnconfirmedTurnEnds(root, NOW)).toMatchObject({
      count: 1,
      latest: iso(NOW - HOUR),
    });
  });

  test("reads what the real plugin leaves, before and after a later start logs it", async () => {
    const start = async (at: number, events: OpenCodeBusEvent[]) => {
      const registration = async () => ({ dispose: async () => undefined });
      const ctx: OpenCodePluginContext = {
        location: { directory: root },
        session: { hook: registration, synthetic: async () => undefined },
        tool: { hook: registration },
        permission: { hook: registration },
        shell: { hook: registration },
        event: {
          async *subscribe() {
            yield* events;
          },
        },
      };
      await createHarneryOpenCodePlugin({
        config: { schema: "s", agentHook: "agent-hook", projectRoot: root, timeoutMs: 20_000 },
        // The hook of a turn end never returns, as when OpenCode is stopped under it.
        bridge: (subcommand) =>
          subcommand === "stop"
            ? new Promise(() => undefined)
            : Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        now: () => at,
      }).setup(ctx);
    };
    const markers = () => (existsSync(pending) ? readdirSync(pending) : []);

    await start(NOW - HOUR, [
      { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
    ]);
    for (let i = 0; i < 400 && markers().length === 0; i++) await Bun.sleep(5);
    const found = {
      count: 1,
      subcommands: [{ subcommand: "stop", count: 1 }],
      latest: iso(NOW - HOUR),
    };
    expect(markers()).toHaveLength(1);
    expect(findUnconfirmedTurnEnds(root, NOW)).toEqual(found);

    await start(NOW, []);
    expect(markers()).toEqual([]);
    expect(findUnconfirmedTurnEnds(root, NOW)).toEqual(found);
  });
});
