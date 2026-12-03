/**
 * Headless harness calling — run a one-shot prompt (optionally with images)
 * through a locally installed AI coding harness CLI and return its reply.
 *
 * Backends, in default preference order (subscription seats an embedding
 * host already pays for, before any metered API a host might add on top):
 *
 *   1. claude-code   `claude -p`         JSON envelope on stdout
 *   2. codex         `codex exec`        last message written to a file
 *   3. cursor        `cursor-agent -p`   plain text on stdout
 *   4. antigravity   `agy -p`            JSON envelope on stdout
 *
 * Design rules, each learned from a live failure:
 *
 * - Every call runs from a NEUTRAL temp cwd holding only the staged images,
 *   so the nested session loads no repo instructions, hooks, or coordination
 *   rituals from the caller's checkout.
 * - The child's stdin is CLOSED immediately. execFile leaves it open as a
 *   pipe, and codex interprets that as "more prompt coming" and blocks on
 *   it, then exits with no output.
 * - An empty reply THROWS instead of returning "": a one-shot call that
 *   produced nothing was inconclusive, and callers gating on the result must
 *   fail closed rather than read silence as success.
 * - `runHeadless` walks the backend chain PER CALL: a backend that is
 *   installed but errors (rate limit, timeout, transient exec failure) hands
 *   the same request to the next backend instead of failing the call. "On
 *   PATH" is not "working", and under parallel load the first backend can
 *   flake on a fraction of calls while the second runs clean.
 *
 * - A claude-code call loads NO MCP servers and no claude.ai connectors by
 *   default (`claudeMcpLaunch`). Connectors attach about 130 tool schemas to
 *   every turn of a one-shot call that never uses them; a caller that needs
 *   one opts in per request with `mcp: "inherit"` or an explicit server map.
 *
 * Env knobs (read through coordEnv, so the HARNERY_ prefix stays in one
 * place): HARNERY_HEADLESS_BACKEND forces one backend and disables the
 * fallback walk; HARNERY_HEADLESS_MODEL overrides the model passed to
 * whichever backend runs.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { coordEnv } from "../env.ts";
import { whichBin } from "../which.ts";
import { windowsLaunch } from "../windows-launch.ts";

export { whichBin };

const execFileAsync = promisify(execFile);

/** Names accepted by `runHeadlessOn`, `runHeadless({backends})`, and the
 * HARNERY_HEADLESS_BACKEND env knob. */
export type HeadlessBackendName = "claude-code" | "codex" | "cursor" | "antigravity";

/** An image to stage into the call's neutral cwd. `data` is the PNG bytes
 * (Buffer) or their base64 encoding (string). */
export interface HeadlessImage {
  data: Buffer | string;
  /** Staged filename inside the neutral dir (default `image-<n>.png`). */
  name?: string;
}

export interface HeadlessRequest {
  /**
   * The prompt, or a builder receiving the staged image paths. Backends that
   * cannot attach an image natively (claude-code, cursor) rely on the prompt
   * naming the staged paths so the harness reads them with its own tools;
   * codex additionally attaches every image via `-i`.
   */
  prompt: string | ((ctx: { imagePaths: string[] }) => string);
  images?: HeadlessImage[];
  /** Model override for this call; HARNERY_HEADLESS_MODEL wins over it. */
  model?: string;
  /** Kill the child after this long (default 240_000 ms). */
  timeoutMs?: number;
  /** Agentic turn budget where the backend supports one (default 4). */
  maxTurns?: number;
  /** MCP servers the claude-code backend may load (default `"none"`; see
   * `ClaudeMcpMode`). The codex and cursor backends ignore it. */
  mcp?: ClaudeMcpMode;
}

/**
 * Which MCP servers a spawned `claude` child may load.
 *
 * - `"none"` (the default for every spawn Harnery owns): no MCP servers and no
 *   claude.ai connectors. Measured on a headless child, connectors add tens of
 *   thousands of tokens of tool schemas to every turn.
 * - `"inherit"`: whatever Claude Code would load on its own, connectors
 *   included. The explicit opt-in for a workflow that really uses one.
 * - `{ mcpServers }`: exactly these servers (the `--mcp-config` JSON shape),
 *   with claude.ai connectors still off.
 */
export type ClaudeMcpMode = "none" | "inherit" | { mcpServers: Record<string, unknown> };

/** The two guards that keep a `claude` child free of MCP servers: strict MCP
 * config with an empty server map, plus the env switch that stops claude.ai
 * connectors attaching mid-session (the flag alone does not cover them). */
export const CLAUDE_NO_MCP_ARGS: readonly string[] = [
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];
export const CLAUDE_NO_CONNECTORS_ENV: Readonly<Record<string, string>> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

/** Resolve an MCP mode to the argv and env additions for a `claude` child.
 * Throws on a malformed server map rather than launching with a guess. */
export function claudeMcpLaunch(mode: ClaudeMcpMode = "none"): {
  args: string[];
  env: Record<string, string>;
} {
  if (mode === "inherit") return { args: [], env: {} };
  if (mode === "none")
    return { args: [...CLAUDE_NO_MCP_ARGS], env: { ...CLAUDE_NO_CONNECTORS_ENV } };
  const servers = (mode as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error(
      'mcp must be "none", "inherit", or { mcpServers: { <name>: <server config> } }',
    );
  }
  return {
    args: ["--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: servers })],
    env: { ...CLAUDE_NO_CONNECTORS_ENV },
  };
}

export interface HeadlessResult {
  /** The harness's final reply text, never empty (empty replies throw). */
  text: string;
  /** Which backend produced it. */
  backend: HeadlessBackendName;
}

export interface RunHeadlessOptions {
  /** Preference order (default: HEADLESS_BACKENDS order). */
  backends?: HeadlessBackendName[];
  /** Walk the chain past a failing backend (default true). Forcing a backend
   * via HARNERY_HEADLESS_BACKEND implies false. */
  fallback?: boolean;
}

const MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_MAX_TURNS = 4;

interface StagedCall {
  dir: string;
  imagePaths: string[];
  prompt: string;
  model?: string;
  timeoutMs: number;
  maxTurns: number;
  mcp?: ClaudeMcpMode;
}

/** Write the request's images into a fresh neutral dir and resolve the
 * prompt against their staged paths. Caller must clean the dir up. */
function stageCall(req: HeadlessRequest): StagedCall {
  const dir = mkdtempSync(join(tmpdir(), "harnery-headless-"));
  const imagePaths = (req.images ?? []).map((img, i) => {
    const path = join(dir, img.name ?? `image-${i + 1}.png`);
    writeFileSync(path, typeof img.data === "string" ? Buffer.from(img.data, "base64") : img.data);
    return path;
  });
  const prompt = typeof req.prompt === "function" ? req.prompt({ imagePaths }) : req.prompt;
  return {
    dir,
    imagePaths,
    prompt,
    model: coordEnv("HEADLESS_MODEL") ?? req.model,
    timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxTurns: req.maxTurns ?? DEFAULT_MAX_TURNS,
    ...(req.mcp ? { mcp: req.mcp } : {}),
  };
}

/** Run a harness CLI from the neutral dir with stdin CLOSED (see module
 * comment: an open stdin pipe deadlocks codex). */
function execHarness(
  bin: string,
  args: string[],
  call: StagedCall,
  extraEnv: Record<string, string> = {},
) {
  const env = Object.keys(extraEnv).length ? { ...process.env, ...extraEnv } : undefined;
  // An npm `.cmd` launcher on Windows cannot be spawned without a shell.
  const launch = windowsLaunch(bin, args, env);
  if ("error" in launch) throw new Error(launch.error);
  const pending = execFileAsync(launch.file, launch.args, {
    windowsHide: true,
    cwd: call.dir,
    timeout: call.timeoutMs,
    maxBuffer: MAX_BUFFER,
    ...(env ? { env } : {}),
  });
  pending.child.stdin?.end();
  return pending;
}

function assertReply(text: string, backend: HeadlessBackendName): HeadlessResult {
  if (!text.trim()) throw new Error(`${backend}: empty reply (inconclusive; failing closed)`);
  return { text, backend };
}

async function runClaudeCode(bin: string, call: StagedCall): Promise<HeadlessResult> {
  const args = ["-p", call.prompt, "--output-format", "json", "--max-turns", String(call.maxTurns)];
  if (call.imagePaths.length) args.push("--allowedTools", "Read");
  if (call.model) args.push("--model", call.model);
  const mcp = claudeMcpLaunch(call.mcp);
  args.push(...mcp.args);
  const { stdout } = await execHarness(bin, args, call, mcp.env);
  const envelope = JSON.parse(stdout) as { is_error?: boolean; result?: unknown };
  if (envelope.is_error) {
    throw new Error(
      typeof envelope.result === "string" ? envelope.result : "claude-code: headless error",
    );
  }
  return assertReply(typeof envelope.result === "string" ? envelope.result : "", "claude-code");
}

async function runCodex(bin: string, call: StagedCall): Promise<HeadlessResult> {
  const outPath = join(call.dir, "last-message.txt");
  const args = ["exec", "--skip-git-repo-check"];
  for (const png of call.imagePaths) args.push("-i", png);
  args.push("--output-last-message", outPath);
  if (call.model) args.push("-m", call.model);
  args.push(call.prompt);
  await execHarness(bin, args, call);
  return assertReply(existsSync(outPath) ? readFileSync(outPath, "utf-8") : "", "codex");
}

/** `-f` trusts the neutral dir so cursor's read tool runs without a prompt. */
async function runCursor(bin: string, call: StagedCall): Promise<HeadlessResult> {
  const args = ["-p", call.prompt, "--output-format", "text", "-f"];
  if (call.model) args.push("--model", call.model);
  const { stdout } = await execHarness(bin, args, call);
  return assertReply(stdout, "cursor");
}

async function runAntigravity(bin: string, call: StagedCall): Promise<HeadlessResult> {
  const args = ["-p", call.prompt, "--output-format", "json"];
  if (call.model) args.push("--model", call.model);
  const { stdout } = await execHarness(bin, args, call);
  const envelope = JSON.parse(stdout) as {
    status?: unknown;
    response?: unknown;
    error?: unknown;
  };
  const failedStatus =
    typeof envelope.status === "string" &&
    envelope.status.length > 0 &&
    envelope.status !== "SUCCESS";
  if (failedStatus || (typeof envelope.error === "string" && envelope.error.length > 0)) {
    const errMsg =
      typeof envelope.error === "string" && envelope.error.length > 0
        ? envelope.error
        : typeof envelope.status === "string"
          ? envelope.status
          : "antigravity: headless error";
    throw new Error(errMsg);
  }
  return assertReply(typeof envelope.response === "string" ? envelope.response : "", "antigravity");
}

type BackendRunner = (bin: string, call: StagedCall) => Promise<HeadlessResult>;

/** The backend registry in default preference order. */
export const HEADLESS_BACKENDS: ReadonlyArray<{ name: HeadlessBackendName; bin: string }> = [
  { name: "claude-code", bin: "claude" },
  { name: "codex", bin: "codex" },
  { name: "cursor", bin: "cursor-agent" },
  { name: "antigravity", bin: "agy" },
];

const RUNNERS: Record<HeadlessBackendName, BackendRunner> = {
  "claude-code": runClaudeCode,
  codex: runCodex,
  cursor: runCursor,
  antigravity: runAntigravity,
};

function backendBin(name: HeadlessBackendName): string | undefined {
  const entry = HEADLESS_BACKENDS.find((b) => b.name === name);
  return entry ? whichBin(entry.bin) : undefined;
}

/** Backends whose binary is on PATH right now, in preference order. Being
 * listed means installed, not proven working — that is what the per-call
 * fallback in `runHeadless` is for. */
export function availableHeadlessBackends(): HeadlessBackendName[] {
  return HEADLESS_BACKENDS.filter((b) => whichBin(b.bin)).map((b) => b.name);
}

/** Run the request on exactly one named backend. Throws when the backend is
 * not installed or the call fails. */
export async function runHeadlessOn(
  name: HeadlessBackendName,
  req: HeadlessRequest,
): Promise<HeadlessResult> {
  const bin = backendBin(name);
  if (!bin) throw new Error(`headless backend not installed: ${name}`);
  const call = stageCall(req);
  try {
    return await RUNNERS[name](bin, call);
  } finally {
    rmSync(call.dir, { recursive: true, force: true });
  }
}

/**
 * Run the request on the first backend that succeeds, walking the preference
 * order past installed-but-failing backends (unless fallback is disabled or a
 * backend is forced via HARNERY_HEADLESS_BACKEND). Throws when no backend is
 * installed, or every attempted backend failed — the error message carries
 * each backend's failure so a flaky chain is diagnosable.
 */
export async function runHeadless(
  req: HeadlessRequest,
  opts: RunHeadlessOptions = {},
): Promise<HeadlessResult> {
  const forced = coordEnv("HEADLESS_BACKEND") as HeadlessBackendName | undefined;
  if (forced && !opts.backends) {
    if (!HEADLESS_BACKENDS.some((b) => b.name === forced)) {
      throw new Error(`unknown HARNERY_HEADLESS_BACKEND: ${forced}`);
    }
    return runHeadlessOn(forced, req);
  }
  const order = opts.backends ?? HEADLESS_BACKENDS.map((b) => b.name);
  const installed = order.filter((name) => backendBin(name));
  if (!installed.length) {
    throw new Error(`no headless backend installed (looked for: ${order.join(", ")})`);
  }
  const fallback = opts.fallback ?? true;
  const attempts = fallback ? installed : installed.slice(0, 1);
  const failures: string[] = [];
  for (const name of attempts) {
    try {
      return await runHeadlessOn(name, req);
    } catch (err) {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`every headless backend failed:\n  ${failures.join("\n  ")}`);
}
