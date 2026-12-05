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
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HeadlessBackendName,
  type HeadlessRequest,
  runHeadlessOn,
} from "../../lib/headless/index.ts";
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
    PATH: `${binDir}:/usr/bin:/bin`,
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

/** A shell script that records argv (NUL-separated) and env, then prints a minimal valid reply. */
function fakeBinScript(): string {
  return `#!/bin/sh
f="${captureDir}/$$.\${0##*/}"
: > "$f.argv"
for a in "$@"; do printf '%s\\0' "$a" >> "$f.argv"; done
env -0 > "$f.env"
case "\${0##*/}" in
  claude) printf '%s' '{"type":"result","is_error":false,"result":"[]"}' ;;
  codex) prev=""; for a in "$@"; do if [ "$prev" = "--output-last-message" ]; then printf '[]' > "$a"; fi; prev="$a"; done ;;
  cursor-agent) printf '[]' ;;
  agy) printf '%s' '{"status":"SUCCESS","response":"[]"}' ;;
  opencode) printf '%s\\n' '{"type":"text","part":{"text":"[]"}}' ;;
esac
`;
}

beforeAll(() => {
  savedEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "harnery-golden-"));
  binDir = join(root, "bin");
  captureDir = join(root, "capture");
  workDir = join(root, "work");
  for (const d of [binDir, captureDir, workDir]) mkdirSync(d, { recursive: true });
  const script = fakeBinScript();
  for (const name of FAKE_BINS) {
    writeFileSync(join(binDir, name), script);
    chmodSync(join(binDir, name), 0o755);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(captureDir, { recursive: true, force: true });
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
  return s
    .split(binDir)
    .join("<bin>")
    .split(workDir)
    .join("<work>")
    .replace(
      new RegExp(`${escapeRe(tmpdir())}/(harnery-codex)-\\d+-[0-9a-f]{8}\\.txt`, "g"),
      "<tmp:$1>.txt",
    )
    .replace(
      new RegExp(`${escapeRe(tmpdir())}/([a-z]+(?:-[a-z]+)*)-[A-Za-z0-9]{6}`, "g"),
      "<tmp:$1>",
    );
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
  const argvFiles = readdirSync(captureDir)
    .filter((f) => f.endsWith(".argv"))
    .sort();
  return argvFiles.map((f) => {
    const base = f.slice(0, -".argv".length);
    const bin = base.slice(base.indexOf(".") + 1);
    const args = readFileSync(join(captureDir, f), "utf8").split("\0").slice(0, -1);
    const env: Record<string, string> = {};
    for (const entry of readFileSync(join(captureDir, `${base}.env`), "utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      const k = entry.slice(0, eq);
      if (!SHELL_ADDED.has(k)) env[k] = entry.slice(eq + 1);
    }
    return { argv: normalizeArgv([bin, ...args]), env: envShape(env) };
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
  // KNOWN: child-env.ts deletes every CLAUDE* and CURSOR* variable, so
  // CLAUDE_CONFIG_DIR and CURSOR_CONFIG_DIR never reach a worker and a second
  // Claude or Cursor account falls back to the default one; changes in plan
  // Track B (environment builder, `workflow-child` profile).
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
  // NOTE: the semantic scrub removes only HARNERY_*, CODEX_THREAD_ID, CLAUDECODE
  // and ANTIGRAVITY*; API keys and other secrets reach the child today.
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

// ---------------------------------------------------------------------------
// lib/headless (runHeadlessOn per backend)
// ---------------------------------------------------------------------------

describe("lib/headless", () => {
  // NOTE: lib/headless passes the parent environment through unscrubbed
  // (CLAUDECODE, CODEX_THREAD_ID, HARNERY_*, every secret); only the claude
  // backend adds ENABLE_CLAUDEAI_MCP_SERVERS. Plan Track B deletes this module.
  const backends: HeadlessBackendName[] = ["claude-code", "codex", "cursor", "antigravity"];
  const modes: Record<string, Partial<HeadlessRequest>> = {
    default: {},
    "image-model": { images: [{ data: Buffer.from("png") }], model: "model-x" },
  };
  for (const backend of backends) {
    for (const [mode, extra] of Object.entries(modes)) {
      test(`headless ${backend} ${mode}`, async () => {
        await runHeadlessOn(backend, { prompt: PROMPT, timeoutMs: 20_000, ...extra }).catch(
          () => undefined,
        );
        expect(onlyLaunch()).toMatchSnapshot();
      });
    }
  }
  test("headless claude-code mcp-inherit", async () => {
    await runHeadlessOn("claude-code", { prompt: PROMPT, timeoutMs: 20_000, mcp: "inherit" }).catch(
      () => undefined,
    );
    expect(onlyLaunch()).toMatchSnapshot();
  });
});
