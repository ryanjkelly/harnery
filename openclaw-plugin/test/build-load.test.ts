import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeDir } from "../../tests/helpers/remove-dir.ts";

const roots: string[] = [];
const harneryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const harneryVersion = (
  JSON.parse(readFileSync(join(harneryRoot, "package.json"), "utf8")) as { version: string }
).version;
const nodeVersion = execFileSync("node", ["--version"], { encoding: "utf8" }).trim();
const node24Test = /^v24\./.test(nodeVersion) ? test : test.skip;

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("OpenClaw plugin distribution", () => {
  node24Test("builds a self-contained artifact that loads on a real Node 24 subprocess", () => {
    const pluginRoot = buildPluginFixture();
    writeFileSync(
      join(pluginRoot, "load.mjs"),
      'import { writeFileSync } from "node:fs"; import plugin from "./index.js"; writeFileSync("load-result.json", JSON.stringify({ id: plugin.id, node: process.version }));\n',
    );
    execFileSync("node", ["load.mjs"], { cwd: pluginRoot, stdio: "pipe" });
    expect(JSON.parse(readFileSync(join(pluginRoot, "load-result.json"), "utf8"))).toEqual({
      id: "harnery",
      node: expect.stringMatching(/^v24\./),
    });
  });

  node24Test("executes record mode on Node 24 without manufacturing unsupported evidence", () => {
    const pluginRoot = buildPluginFixture();
    const ledgerRoot = join(pluginRoot, "runtime-root");
    const logRoot = join(pluginRoot, "runtime-logs");
    writeFileSync(
      join(pluginRoot, "record-mode.mjs"),
      `
import plugin from "./index.js";
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
// Only instrument the parent. The worker still reads and writes a real ledger.
let producerScans = 0;
const list = fs.readdirSync;
fs.readdirSync = (path, ...args) => {
  if (basename(String(path)) === "private-producers") producerScans++;
  return list(path, ...args);
};
syncBuiltinESMExports();
const handlers = new Map();
let service;
plugin.register({
  pluginConfig: {
    mode: "record",
    ledgerRoot: ${JSON.stringify(ledgerRoot)},
    logRoot: ${JSON.stringify(logRoot)},
    agents: ["main"],
    debug: true,
    queueCapacity: 32
  },
  on(hook, handler) { handlers.set(hook, handler); },
  registerService(value) { service = value; }
});
const context = { sessionKey: "native-session-private", runId: "native-run-private", agentId: "main" };
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
handlers.get("session_start")({}, context);
await delay(25);
handlers.get("before_prompt_build")({ prompt: "private prompt body" }, context);
await delay(25);
handlers.get("before_tool_call")({
  toolCallId: "native-tool-private",
  toolName: "exec",
  params: { command: "private shell argument" }
}, context);
await delay(25);
handlers.get("after_tool_call")({
  toolCallId: "native-tool-private",
  toolName: "exec",
  params: { command: "private shell argument" },
  result: "private tool output"
}, context);
await delay(25);
handlers.get("agent_end")({}, context);
await delay(25);
const more = Array.from({length: 4}, (_, i) => ({...context, sessionKey: "session-" + i}));
for (const item of more) handlers.get("session_start")({}, item);
for (const item of [context, ...more]) handlers.get("session_end")({}, item);
if (!service) throw new Error("recorder service was not registered");
await service.stop();
writeFileSync("record-result.json", JSON.stringify({ id: plugin.id, node: process.version, producerScans }));
`,
    );

    execFileSync("node", ["record-mode.mjs"], {
      cwd: pluginRoot,
      stdio: "pipe",
      timeout: 30_000,
    });
    expect(JSON.parse(readFileSync(join(pluginRoot, "record-result.json"), "utf8"))).toEqual({
      id: "harnery",
      producerScans: 0,
      node: expect.stringMatching(/^v24\./),
    });
    const boot = JSON.parse(
      readFileSync(join(logRoot, "boot.jsonl"), "utf8").trim().split("\n").at(-1)!,
    ) as Record<string, unknown>;
    expect(boot).toMatchObject({
      bundle_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      index_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      record_worker_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(boot.bundle_sha256).not.toBe(boot.index_sha256);
    expect(boot.bundle_sha256).not.toBe(boot.record_worker_sha256);

    const active = readFileSync(
      join(ledgerRoot, ".harnery", "ledgers", "v3", "active.ndjson"),
      "utf8",
    );
    const events = active
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            event_type: string;
            payload: Record<string, unknown>;
          },
      );
    expect(events.filter((e) => e.event_type === "session.ended")).toHaveLength(5);
    const session = events.find((event) => event.event_type === "session.started");
    expect(session?.payload.runtime_attestation).toMatchObject({
      model: { state: "unsupported", capability: "model_identity" },
    });
    const tool = events.find((event) => event.event_type === "tool.completed");
    expect(tool?.payload).toMatchObject({
      duration_ms: { state: "unsupported", capability: "tool_duration" },
      span: { duration_ms: { state: "unsupported", capability: "tool_duration" } },
    });
    const turn = events.find((event) => event.event_type === "turn.completed");
    expect(turn?.payload).toMatchObject({
      duration_ms: { state: "unsupported", capability: "turn_duration" },
      span: { duration_ms: { state: "unsupported", capability: "turn_duration" } },
      harness: { state: "unsupported", capability: "harness_timing" },
    });
    expect(events.some((event) => event.event_type === "health.capability_drift")).toBe(false);

    const persisted = `${readTree(ledgerRoot)}\n${readTree(logRoot)}`;
    for (const privateText of [
      "private prompt body",
      "private shell argument",
      "private tool output",
    ]) {
      expect(persisted).not.toContain(privateText);
    }
  });

  // Outside a checkout there is no Git commit or Harnery manifest to read.
  node24Test(
    "the installed artifact rotates its ledger without a Harnery checkout",
    () => {
      const pluginRoot = buildPluginFixture();
      const ledgerRoot = join(pluginRoot, "runtime-root");
      const logRoot = join(pluginRoot, "runtime-logs");
      mkdirSync(join(ledgerRoot, ".harnery"), { recursive: true });
      writeFileSync(
        join(ledgerRoot, ".harnery", "config.jsonc"),
        `${JSON.stringify({ events: { rotate_active_bytes: 1 } })}\n`,
      );
      writeFileSync(
        join(pluginRoot, "rotate.mjs"),
        `
import { readFileSync } from "node:fs";
import plugin from "./index.js";
const handlers = new Map();
let service;
plugin.register({
  pluginConfig: {
    mode: "record",
    ledgerRoot: ${JSON.stringify(ledgerRoot)},
    logRoot: ${JSON.stringify(logRoot)},
    agents: ["main"],
    debug: true,
    queueCapacity: 32
  },
  on(hook, handler) { handlers.set(hook, handler); },
  registerService(value) { service = value; }
});
const rotations = () => {
  try {
    return readFileSync(${JSON.stringify(join(logRoot, "debug.jsonl"))}, "utf8").split('"ledger_rotat').length - 1;
  } catch { return 0; }
};
for (const name of ["first", "second"]) {
  const before = rotations();
  const context = { sessionKey: name, runId: name + "-run", agentId: "main" };
  handlers.get("session_start")({}, context);
  handlers.get("before_prompt_build")({ prompt: "go" }, context);
  handlers.get("agent_end")({}, context);
  // Rotated or failed: either way the worker has reached its size check.
  for (let i = 0; i < 400 && rotations() === before; i++) await new Promise(r => setTimeout(r, 50));
}
await service.stop();
`,
      );
      execFileSync("node", ["rotate.mjs"], {
        cwd: pluginRoot,
        stdio: "pipe",
        timeout: 60_000,
      });

      const log = readFileSync(join(logRoot, "debug.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; reason?: string });
      expect(log.filter((row) => row.event === "ledger_rotation_failed")).toEqual([]);
      expect(log.some((row) => row.event === "ledger_rotated")).toBe(true);
      const ledgers = join(ledgerRoot, ".harnery", "ledgers");
      const genesis = JSON.parse(readFileSync(join(ledgers, "v3", "genesis.json"), "utf8"));
      expect(JSON.stringify(genesis)).toContain(`npm-${harneryVersion}`);
      const epochs = [
        ...readdirSync(join(ledgers, "v3-archives")).map((name) =>
          join(ledgers, "v3-archives", name),
        ),
        join(ledgers, "v3"),
      ];
      const prompts = epochs
        .flatMap((epoch) => readFileSync(join(epoch, "active.ndjson"), "utf8").trim().split("\n"))
        .map(
          (line) => JSON.parse(line) as { event_type: string; provenance: { attestation: string } },
        )
        .filter((e) => e.event_type === "turn.started" && e.provenance.attestation === "native");
      expect(prompts).toHaveLength(2);
    },
    60_000,
  );
});

function buildPluginFixture(): string {
  execFileSync("bun", ["run", "build:openclaw-plugin"], {
    cwd: harneryRoot,
    stdio: "pipe",
  });
  const root = mkdtempSync(join(tmpdir(), "harnery-openclaw-node-load-"));
  roots.push(root);
  const pluginRoot = join(root, "plugin");
  cpSync(join(harneryRoot, "openclaw-plugin", "dist"), pluginRoot, { recursive: true });
  const stubRoot = join(pluginRoot, "node_modules", "openclaw");
  mkdirSync(stubRoot, { recursive: true });
  writeFileSync(
    join(stubRoot, "package.json"),
    `${JSON.stringify({ name: "openclaw", type: "module", exports: { "./plugin-sdk/core": "./core.js" } })}\n`,
  );
  writeFileSync(join(stubRoot, "core.js"), "export const definePluginEntry = value => value;\n");
  return pluginRoot;
}

function readTree(root: string): string {
  return readdirSync(root)
    .flatMap((name) => {
      const path = join(root, name);
      return statSync(path).isDirectory() ? readTree(path) : readFileSync(path, "utf8");
    })
    .join("\n");
}
