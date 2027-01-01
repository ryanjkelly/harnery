/**
 * Golden snapshots of every Harnery agent-CLI launch site: the exact argv and
 * the child environment's variable names each one produces today.
 *
 * Purpose: the launcher plan moves these sites onto one shared launcher. These snapshots pin the
 * current behaviour so that refactor proves it changed nothing by accident;
 * an intended change updates the snapshot in the same commit, with a reason.
 *
 * Seam: each site is run for real against fake CLI binaries placed first on a
 * controlled PATH. A fake binary records its argv and environment and prints a
 * minimal valid reply. No source was changed to expose a builder: workflow
 * spawners and scheduled jobs also go through their real spawn path, so the
 * environment shown is what the child really received.
 *
 * Golden means today's behaviour, defects included. Lines marked
 * `// KNOWN:` record a defect the plan names and says where it is fixed.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { plantFakeCli } from "../../../tests/helpers/fake-cli.ts";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import type { ScheduleLaunchRequest } from "../schedule/job-types.ts";
import { launchScheduledJob } from "../schedule/launch.ts";
import { createSemanticAdapters } from "../semantic/adapters.ts";
import type { SemanticHarness } from "../semantic/contract.ts";
import { antigravitySpawner } from "./spawn-antigravity.ts";
import { claudeCodeSpawner } from "./spawn-claude.ts";
import { codexSpawner } from "./spawn-codex.ts";
import { cursorSpawner } from "./spawn-cursor.ts";
import { openCodeSpawner } from "./spawn-opencode.ts";
import type { Spawner, SpawnRequest } from "./types.ts";

// ---------------------------------------------------------------------------
// Controlled environment and fake binaries
// ---------------------------------------------------------------------------

const PROMPT = "GOLDEN-PROMPT-SENTINEL: answer briefly.";
const FAKE_BINS = ["claude", "codex", "cursor-agent", "agy", "opencode"] as const;

let root: string;
let binDir: string;
let captureDir: string;
let workDir: string;
let savedEnv: Record<string, string | undefined>;

/** The parent environment every test launches from (values are fake). */
function fakeEnv(): Record<string, string> {
  return {
    HOME: "/home/tester",
    PATH: binDir,
    // Windows tmpdir() falls back to %SystemRoot% when TMP and TEMP are absent.
    // The fixture deliberately clears all three, so give it its own scratch space.
    ...(process.platform === "win32" ? { TMP: root } : {}),
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDECODE: "1",
    CLAUDE_CONFIG_DIR: "/home/tester/.claude-second",
    CURSOR_CONFIG_DIR: "/home/tester/.cursor-second",
    CURSOR_API_KEY: "fake-cursor-key",
    CODEX_HOME: "/home/tester/.codex-second",
    CODEX_THREAD_ID: "thread-1",
    ANTIGRAVITY_CONVERSATION_ID: "conv-1",
    ANTHROPIC_API_KEY: "fake-anthropic-key",
    OPENAI_API_KEY: "fake-openai-key",
    GEMINI_API_KEY: "fake-gemini-key",
    HARNERY_AGENT_NAME: "agent-Parent",
    HARNERY_WORKFLOW_CHILD: "0",
    BP_OPERATOR: "tester", // portability-allow: a host-prefixed variable the launch sites must scrub or keep
    GITHUB_TOKEN: "fake-github-token",
    SOME_SECRET: "fake-secret",
    PLAIN_VAR: "plain",
  };
}

function installEnv(extra: Record<string, string> = {}): void {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, fakeEnv(), extra);
}

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) delete process.env[key];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}

/** Record the actual child argv and environment before replying as the selected CLI. */
function fakeBinScript(name: (typeof FAKE_BINS)[number]): string {
  return `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const name = ${JSON.stringify(name)};
const args = process.argv.slice(2);
// A version probe is not a launch, so it is answered without being recorded.
if (name === "opencode" && args[0] === "--version") {
  console.log("opencode v999.0.0");
  process.exit(0);
}
const file = join(${JSON.stringify(captureDir)}, process.pid + "." + name + ".json");
writeFileSync(file, JSON.stringify({ argv: [name, ...args], env: process.env }));
switch (name) {
  case "claude": console.log('{"type":"result","is_error":false,"result":"[]"}'); break;
  case "codex": {
    const index = args.indexOf("--output-last-message");
    if (index >= 0) writeFileSync(args[index + 1], "[]");
    break;
  }
  case "cursor-agent": console.log("[]"); break;
  case "agy": console.log('{"status":"SUCCESS","response":"[]"}'); break;
  case "opencode": console.log('{"type":"text","part":{"text":"[]"}}'); break;
}
`;
}

beforeAll(() => {
  savedEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "harnery-golden-"));
  binDir = join(root, "bin");
  captureDir = join(root, "capture");
  workDir = join(root, "work");
  for (const d of [binDir, captureDir, workDir]) mkdirSync(d, { recursive: true });
  for (const name of FAKE_BINS) plantFakeCli(binDir, name, fakeBinScript(name));
});

afterAll(() => {
  removeDir(root);
});

beforeEach(() => {
  removeDir(captureDir);
  mkdirSync(captureDir, { recursive: true });
  installEnv();
});

afterEach(() => restoreEnv());

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/** Variables whose values are shown; every other variable shows only its name. */
const MARKER = (k: string) =>
  k.startsWith("HARNERY_") ||
  ["ENABLE_CLAUDEAI_MCP_SERVERS", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].includes(k);
const SECRET = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIALS?)(?:_|$)/i;
/** Added by /bin/sh running the fake binary, not by the launch site. */
const SHELL_ADDED = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);

function normalizeText(s: string): string {
  const tempPrefix = escapeRe(tmpdir() + sep);
  return s
    .split(binDir)
    .join("<bin>")
    .split(workDir)
    .join("<work>")
    .replace(new RegExp(`${tempPrefix}(harnery-codex)-\\d+-[0-9a-f]{8}\\.txt`, "g"), "<tmp:$1>.txt")
    .replace(new RegExp(`${tempPrefix}([a-z]+(?:-[a-z]+)*)-[A-Za-z0-9]{6}`, "g"), "<tmp:$1>")
    .replace(/^<tmp:([^>]+)>\\/, "<tmp:$1>/");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeArgv(argv: readonly string[]): string[] {
  return argv.map((a) => (a.includes("GOLDEN-PROMPT-SENTINEL") ? "<prompt>" : normalizeText(a)));
}

interface EnvShape {
  keys: string[];
  markers: Record<string, string>;
}

function envShape(env: Record<string, string | undefined>): EnvShape {
  const keys = Object.keys(env)
    .filter((k) => env[k] !== undefined)
    .sort();
  const markers: Record<string, string> = {};
  for (const k of keys) {
    if (!MARKER(k)) continue;
    markers[k] = SECRET.test(k) ? "<secret>" : normalizeText(env[k] as string);
  }
  return { keys, markers };
}

interface Launch {
  argv: string[];
  env: EnvShape;
}

/** Read every launch the fake binaries recorded since the last reset. */
function captured(): Launch[] {
  return readdirSync(captureDir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const { argv, env }: { argv: string[]; env: Record<string, string> } = JSON.parse(
        readFileSync(join(captureDir, file), "utf8"),
      );
      for (const key of SHELL_ADDED) delete env[key];
      // Only the Windows harness's injected scratch path is outside the shared snapshot.
      if (process.platform === "win32" && env.TMP === root) delete env.TMP;
      return { argv: normalizeArgv(argv), env: envShape(env) };
    });
}

function onlyLaunch(): Launch {
  const launches = captured();
  expect(launches.length).toBe(1);
  return launches[0] as Launch;
}

// ---------------------------------------------------------------------------
// Workflow spawners (core/run/spawn-*.ts + child-env.ts)
// ---------------------------------------------------------------------------

const SPAWNERS: Record<string, Spawner> = {
  claude: claudeCodeSpawner,
  codex: codexSpawner,
  cursor: cursorSpawner,
  antigravity: antigravitySpawner,
  opencode: openCodeSpawner,
};

function baseRequest(extra: Partial<SpawnRequest> = {}): SpawnRequest {
  return {
    prompt: PROMPT,
    timeoutMs: 20_000,
    maxTurns: 7,
    cwd: workDir,
    runId: "run-1",
    agentId: "a1",
    ...extra,
  };
}

/** Run a spawner; snapshot the launch, or the refusal when it refused before launching. */
async function spawnShape(
  spawner: Spawner,
  req: SpawnRequest,
): Promise<Launch | { refused: string }> {
  const result = await spawner(req);
  const launches = captured();
  if (launches.length === 0) return { refused: normalizeText(result.error ?? "(no error)") };
  expect(launches.length).toBe(1);
  return launches[0] as Launch;
}

const SPAWN_MODES: Record<string, Partial<SpawnRequest>> = {
  default: {},
  "model-effort": { model: "model-x", effort: "high" },
  "model-only": { model: "model-x" },
  "subscription-only": { subscriptionOnly: true },
  "full-access": { access: "full-access" },
  "read-only-policy": { filesystemPolicy: { mode: "read-only" } },
  "mcp-inherit": { mcp: "inherit" },
};

describe("workflow spawners", () => {
  // KNOWN: the antigravity spawner passes `--effort` to agy while consult puts
  // the effort in the model name; at most one is right; changes in plan Track C.
  // NOTE: the parent's HARNERY_AGENT_NAME and every secret-named variable pass
  // through to the worker today (only API-key variables go, and only with
  // subscriptionOnly).
  for (const [cli, spawner] of Object.entries(SPAWNERS)) {
    for (const [mode, extra] of Object.entries(SPAWN_MODES)) {
      test(`spawn ${cli} ${mode}`, async () => {
        expect(await spawnShape(spawner, baseRequest(extra))).toMatchSnapshot();
      });
    }
  }

  test("spawn codex closed-allowlist", async () => {
    const shape = await spawnShape(
      codexSpawner,
      baseRequest({
        childEnv: {
          names: ["HOME", "PATH", "PLAIN_VAR", "OPENAI_API_KEY"],
          set: { HARNERY_X: "1" },
        },
      }),
    );
    expect(shape).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------------------
// Semantic layer (core/semantic/adapters.ts)
// ---------------------------------------------------------------------------

describe("semantic adapters", () => {
  // The semantic layer launches through lib/agent-launch with the `isolated`
  // environment: no API key, secret, HARNERY_* identity or adapter session
  // variable reaches the child; only HARNERY_WORKFLOW_CHILD=1 is set.
  // Claude Code, Codex and Antigravity use their CLI profile's lean argv;
  // Cursor Agent keeps its own (stream-json).
  const harnesses: SemanticHarness[] = ["claude-code", "codex", "cursor", "antigravity"];
  for (const harness of harnesses) {
    test(`semantic ${harness} default`, async () => {
      await createSemanticAdapters()[harness].invoke(PROMPT, 20_000);
      expect(onlyLaunch()).toMatchSnapshot();
    });
  }
});

// ---------------------------------------------------------------------------
// Scheduled jobs (core/schedule/launch.ts)
// ---------------------------------------------------------------------------

function scheduleRequest(adapter: string, coordRoot: string): ScheduleLaunchRequest {
  const now = "2026-12-05T12:00:00.000Z";
  return {
    job: {
      id: "golden-job",
      title: "Golden job",
      host: "test-host",
      trigger: { type: "every", minutes: 60 },
      timeout_minutes: 5,
      max_launches_per_day: 1,
      agent: { adapter, model: "model-x", effort: "high", prompt: PROMPT },
    },
    enrollment: {
      schema_version: 1,
      job_id: "golden-job",
      job_hash: "hash",
      machine: "test-host",
      checkout: coordRoot,
      enrolled_at: now,
    } as ScheduleLaunchRequest["enrollment"],
    claim: {
      schema_version: 1,
      job_id: "golden-job",
      scheduled_for: now,
      kind: "scheduled",
      state: "started",
      claimed_at: now,
      run_id: "run-1",
    } as ScheduleLaunchRequest["claim"],
    coordRoot,
    deadline_at: new Date(Date.now() + 60_000).toISOString(),
  };
}

describe("scheduled jobs", () => {
  for (const adapter of ["codex", "claude-code", "cursor", "antigravity", "opencode"]) {
    test(`schedule ${adapter} agent`, async () => {
      const coordRoot = mkdtempSync(join(root, "coord-"));
      const { record } = await launchScheduledJob(scheduleRequest(adapter, coordRoot), {
        // The real probe reads a sign-in under the fake HOME; stand in a present subscription login.
        probeBilling: (a) => ({
          adapter: a as never,
          apiKeySource: null,
          apiKeyPresent: false,
          login: "present",
          mode: "subscription" as never,
        }),
      });
      const launches = captured();
      expect(launches.length).toBeLessThanOrEqual(1);
      expect(
        launches[0] ?? {
          refused: normalizeText(record.agent?.error ?? "(no error)")
            .split(coordRoot)
            .join("<coord>"),
        },
      ).toMatchSnapshot();
    });
  }
});
