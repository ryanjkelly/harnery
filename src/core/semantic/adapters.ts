import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { TSchema } from "@sinclair/typebox";
import {
  antigravityProfile,
  buildAgentEnv,
  type CliProfile,
  type CliReply,
  claudeProfile,
  codexProfile,
  cursorProfile,
  type LaunchRequest,
  lastJsonObject,
  probeBilling,
  type RawRun,
  runAgent,
  whichBin,
} from "../../lib/agent-launch/index.ts";
import { readLocalConfig } from "../config.ts";
import {
  SEMANTIC_HARNESSES,
  type SemanticHarness,
  SemanticModelReplyV2Schema,
  type SemanticUsageReceiptV1,
} from "./contract.ts";
import { SEMANTIC_READER_ROUTES, type SemanticReaderRoute } from "./routes.ts";
import type { SemanticReaderResolution } from "./storage.ts";
import {
  estimateVisibleSemanticUsage,
  nativeSemanticUsage,
  unreportedSemanticUsage,
} from "./usage.ts";

/** Combined stdout and stderr past this stops the reader's process group. */
const MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 90_000;

/** The CLI profile (lib/agent-launch) that checks each reader's process outcome and reply. */
const READER_PROFILES: Record<SemanticHarness, CliProfile> = {
  "claude-code": claudeProfile,
  codex: codexProfile,
  cursor: cursorProfile,
  antigravity: antigravityProfile,
};

export interface SemanticAdapterSuccess {
  ok: true;
  text: string;
  resolved_model_id: string;
  model_attestation: "verified" | "requested-only";
  duration_ms: number;
  output_bytes: number;
  usage: SemanticUsageReceiptV1;
}

export interface SemanticAdapterFailure {
  rate_limited?: true;
  ok: false;
  reason_code:
    | "harness_unavailable"
    | "authentication_unavailable"
    | "model_unavailable"
    | "model_mismatch";
  resolved_model_id?: string;
  model_attestation?: "verified" | "requested-only";
  duration_ms: number;
  usage: SemanticUsageReceiptV1;
}

export type SemanticAdapterResult = SemanticAdapterSuccess | SemanticAdapterFailure;

export interface SemanticAdapter {
  readonly route: SemanticReaderRoute;
  discover(now?: () => Date): SemanticReaderResolution;
  invoke(
    prompt: string,
    timeoutMs?: number,
    responseSchema?: TSchema,
  ): Promise<SemanticAdapterResult>;
}

export { SEMANTIC_READER_ROUTES, type SemanticReaderRoute } from "./routes.ts";

/** Only a local, explicit list can authorize sending evidence to another provider.
 * A typo disables fallback instead of widening the choice of readers. */
export function semanticFallbackReaders(coordRoot: string): SemanticHarness[] {
  const order = readLocalConfig(coordRoot).semantic?.fallbackReaders;
  if (
    !Array.isArray(order) ||
    !order.every((id): id is SemanticHarness => SEMANTIC_HARNESSES.some((known) => known === id))
  )
    return [];
  return [...new Set(order)];
}

export function createSemanticAdapters(
  coordRoot?: string,
): Record<SemanticHarness, SemanticAdapter> {
  const requireSubscription = !!coordRoot && semanticFallbackReaders(coordRoot).length > 0;
  const profile = coordRoot ? readLocalConfig(coordRoot).semantic?.claudeConfigDir : undefined;
  const claudeDir = typeof profile === "string" && isAbsolute(profile) ? profile : undefined;
  return {
    "claude-code": createAdapter(
      SEMANTIC_READER_ROUTES["claude-code"],
      requireSubscription,
      claudeDir,
    ),
    codex: createAdapter(SEMANTIC_READER_ROUTES.codex, requireSubscription),
    cursor: createAdapter(SEMANTIC_READER_ROUTES.cursor, requireSubscription),
    antigravity: createAdapter(SEMANTIC_READER_ROUTES.antigravity, requireSubscription),
  };
}

export function discoverSemanticReaders(
  adapters: Record<SemanticHarness, SemanticAdapter> = createSemanticAdapters(),
): Record<SemanticHarness, SemanticReaderResolution> {
  return {
    "claude-code": adapters["claude-code"].discover(),
    codex: adapters.codex.discover(),
    cursor: adapters.cursor.discover(),
    antigravity: adapters.antigravity.discover(),
  };
}

// The CLI also supports keychain sign-ins. Only an explicit negative answer
// establishes that the account is signed out. Older CLIs may lack this probe.
let lastAuth:
  | { key: string; until: number; state: "signed-out" | "subscription" | "unknown" }
  | undefined;
function claudeLogin(binary: string, env: Record<string, string>) {
  const key = JSON.stringify([binary, env.HOME, env.CLAUDE_CONFIG_DIR]);
  const now = Date.now();
  if (lastAuth?.key === key && lastAuth.until > now) return lastAuth.state;
  let state: "signed-out" | "subscription" | "unknown" = "unknown";
  try {
    const result = spawnSync(binary, ["--safe-mode", "auth", "status", "--json"], {
      cwd: tmpdir(),
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 32_768,
      windowsHide: true,
    });
    const login = JSON.parse(result.stdout);
    if (login?.loggedIn === false) state = "signed-out";
    else if (login?.loggedIn === true && login.authMethod === "claude.ai") state = "subscription";
  } catch {
    // The actual call still has its own failure classification and retry limit.
  }
  lastAuth = { key, until: now + 60_000, state };
  return state;
}

function createAdapter(
  route: SemanticReaderRoute,
  requireSubscription: boolean,
  claudeDir?: string,
): SemanticAdapter {
  const childEnv = () => ({
    ...semanticReaderEnv(),
    ...(claudeDir ? { CLAUDE_CONFIG_DIR: claudeDir } : {}),
  });
  return {
    route,
    discover(now = () => new Date()) {
      const installed = whichBin(route.binary);
      const env = childEnv();
      const login =
        installed && route.harness === "claude-code" ? claudeLogin(installed, env) : undefined;
      const billing =
        installed && requireSubscription && route.harness !== "claude-code"
          ? probeBilling(route.harness, { env: env as NodeJS.ProcessEnv })
          : undefined;
      const signedOut =
        login === "signed-out" ||
        (requireSubscription &&
          (route.harness === "claude-code"
            ? login !== "subscription"
            : billing?.mode !== "subscription" || billing.login !== "present"));
      return {
        harness: route.harness,
        configured_model: route.configured_model,
        ...(installed
          ? {
              resolved_model_id: route.invocation_model_id,
              model_attestation: "requested-only" as const,
              available: !signedOut,
              ...(signedOut ? { reason_code: "authentication_unavailable" as const } : {}),
            }
          : { available: false, reason_code: "harness_unavailable" as const }),
        discovered_at: now().toISOString(),
      };
    },
    async invoke(
      prompt,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      responseSchema = SemanticModelReplyV2Schema,
    ) {
      if (!whichBin(route.binary)) {
        return {
          ok: false,
          reason_code: "harness_unavailable",
          duration_ms: 0,
          usage: unreportedSemanticUsage(),
        };
      }
      return await invokeRoute(route, prompt, timeoutMs, responseSchema, childEnv());
    },
  };
}

/**
 * The environment a semantic reader starts with: the `isolated` profile, so
 * the child carries no API key, secret, coordination identity or adapter
 * session variable and can bill only its stored subscription sign-in.
 */
export function semanticReaderEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  return buildAgentEnv({ profile: "isolated", source, set: { HARNERY_WORKFLOW_CHILD: "1" } });
}

async function invokeRoute(
  route: SemanticReaderRoute,
  prompt: string,
  timeoutMs: number,
  responseSchema: TSchema,
  env: Record<string, string>,
): Promise<SemanticAdapterResult> {
  const dir = mkdtempSync(join(tmpdir(), "harnery-semantic-"));
  const started = Date.now();
  const requested = {
    resolved_model_id: route.invocation_model_id,
    model_attestation: "requested-only" as const,
  };
  try {
    const invocation = buildSemanticInvocation(route, prompt, dir, responseSchema, timeoutMs);
    const raw = await runAgent(invocation.argv, {
      cwd: dir,
      env,
      timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      ...(invocation.outputFile ? { outputFile: invocation.outputFile } : {}),
    });
    if (raw.spawnErrno === "ENOENT") {
      return {
        ok: false,
        reason_code: "harness_unavailable",
        duration_ms: Date.now() - started,
        usage: unreportedSemanticUsage(),
      };
    }
    const reply = READER_PROFILES[route.harness].parseReply(raw);
    const failure = semanticReplyFailure(route.harness, raw, reply);
    if (failure) {
      return {
        ok: false,
        reason_code: classifySemanticFailure(failure),
        ...(reply.limit ? { rate_limited: true as const } : {}),
        ...requested,
        duration_ms: Date.now() - started,
        usage: unreportedSemanticUsage(),
      };
    }
    const parsed = parseSemanticHarnessOutput(route.harness, raw.stdout, raw.outputFileText);
    if (!parsed.text.trim()) throw new Error("empty semantic response");
    if (
      parsed.executedModelId &&
      !modelIdsMatch(parsed.executedModelId, route.invocation_model_id)
    ) {
      return {
        ok: false,
        reason_code: "model_mismatch",
        resolved_model_id: parsed.executedModelId,
        model_attestation: "verified",
        duration_ms: Date.now() - started,
        usage: parsed.usage ?? unreportedSemanticUsage(),
      };
    }
    return {
      ok: true,
      text: parsed.text,
      resolved_model_id: parsed.executedModelId ?? route.invocation_model_id,
      model_attestation: parsed.executedModelId ? "verified" : "requested-only",
      duration_ms: Date.now() - started,
      output_bytes: Buffer.byteLength(parsed.text),
      usage: parsed.usage ?? estimateVisibleSemanticUsage(prompt, parsed.text),
    };
  } catch (error) {
    return {
      ok: false,
      reason_code: classifySemanticFailure((error as Error).message ?? String(error)),
      ...requested,
      duration_ms: Date.now() - started,
      usage: unreportedSemanticUsage(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The failure text for a reader's run, or undefined when it answered.
 *
 * The CLI profile's reply parser decides, with one exception: Codex and
 * Cursor Agent exit 0 after printing a usage-limit notice, so their parsers
 * treat limit wording in a clean exit as a failure. A semantic reply
 * summarises agent activity and can quote that wording itself, so a clean
 * exit whose reply is a JSON object is an answer, not a notice.
 */
export function semanticReplyFailure(
  harness: SemanticHarness,
  raw: RawRun,
  reply: CliReply,
): string | undefined {
  if (reply.ok) return undefined;
  if (harness === "claude-code" && !raw.timedOut) {
    // A nonzero exit can put the tail of the JSON envelope in reply.error.
    // Metadata keys such as credential_expires_at are not sign-in failures.
    try {
      const envelope = JSON.parse(raw.stdout);
      if (envelope?.is_error === true) {
        return (
          [
            envelope.subtype,
            ...(Array.isArray(envelope.errors) ? envelope.errors : []),
            envelope.result,
          ]
            .filter((value) => typeof value === "string")
            .join(" ") || "Claude error"
        );
      }
    } catch {
      // Plain CLI errors use the profile's diagnostic.
    }
  }
  if (reply.limit && raw.exitCode === 0 && !raw.timedOut) {
    const text = parseSemanticHarnessOutput(harness, raw.stdout, raw.outputFileText).text;
    if (lastJsonObject(text)) return undefined;
  }
  return reply.error ?? "the reader returned no answer";
}

/**
 * The argv for one reader. Claude Code, Codex and Antigravity use their CLI
 * profile's lean launch. Cursor Agent keeps its own argv: the reader needs
 * `stream-json` output, whose init event attests the executed model and whose
 * result event carries token usage.
 */
export function buildSemanticInvocation(
  route: SemanticReaderRoute,
  prompt: string,
  dir: string,
  responseSchema: TSchema,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): { argv: string[]; outputFile?: string } {
  const base: LaunchRequest = {
    cli: route.harness,
    prompt,
    cwd: dir,
    model: route.invocation_model_id,
    timeoutMs,
    lean: true,
  };
  const jsonSchema = responseSchema as unknown as Record<string, unknown>;
  if (route.harness === "claude-code") {
    return {
      argv: claudeProfile.buildArgv({
        ...base,
        effort: "low",
        // StructuredOutput consumes the first turn. Allow the result turn too.
        maxTurns: 2,
        mcp: "none",
        jsonSchema,
        extraArgs: ["--safe-mode"],
      }),
    };
  }
  if (route.harness === "codex") {
    const outputFile = join(dir, "last-message.json");
    return {
      outputFile,
      argv: codexProfile.buildArgv({
        ...base,
        readOnly: true,
        outputFile,
        extraArgs: ["--json", "--cd", dir],
      }),
    };
  }
  if (route.harness === "antigravity") {
    return {
      argv: antigravityProfile.buildArgv({
        ...base,
        effort: "low",
        jsonSchema,
        extraArgs: ["--mode", "plan"],
      }),
    };
  }
  return {
    argv: [
      route.binary,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--mode",
      "ask",
      "--sandbox",
      "enabled",
      "--trust",
      "--model",
      route.invocation_model_id,
    ],
  };
}

export interface ParsedSemanticHarnessOutput {
  text: string;
  executedModelId?: string;
  usage?: SemanticUsageReceiptV1;
}

export function parseSemanticHarnessOutput(
  harness: SemanticHarness,
  stdout: string,
  outputFileText?: string,
): ParsedSemanticHarnessOutput {
  if (harness === "codex") return parseCodexOutput(stdout, outputFileText);
  if (harness === "cursor") return parseCursorOutput(stdout);
  if (harness === "antigravity") return parseAntigravityOutput(stdout);
  try {
    const envelope = JSON.parse(stdout) as {
      is_error?: boolean;
      result?: unknown;
      structured_output?: unknown;
      model?: unknown;
      usage?: unknown;
      modelUsage?: unknown;
      model_usage?: unknown;
    };
    if (envelope.is_error) throw new Error("harness returned an error envelope");
    const structured = envelope.structured_output;
    const modelUsage = objectValue(envelope.modelUsage) ?? objectValue(envelope.model_usage);
    const modelUsageEntries = modelUsage ? Object.entries(modelUsage) : [];
    const executedModelId =
      typeof envelope.model === "string"
        ? envelope.model
        : modelUsageEntries.length === 1
          ? modelUsageEntries[0]![0]
          : undefined;
    const usage = parseClaudeUsage(envelope.usage) ?? aggregateClaudeModelUsage(modelUsageEntries);
    return {
      text:
        structured !== undefined
          ? JSON.stringify(structured)
          : typeof envelope.result === "string"
            ? envelope.result
            : "",
      ...(executedModelId ? { executedModelId } : {}),
      ...(usage ? { usage } : {}),
    };
  } catch (error) {
    if (error instanceof SyntaxError) return { text: stdout };
    throw error;
  }
}

function parseCodexOutput(stdout: string, outputFileText?: string): ParsedSemanticHarnessOutput {
  const events = parseJsonLines(stdout);
  const completed = [...events]
    .reverse()
    .find((event) => event.type === "turn.completed" && objectValue(event.usage));
  const usage = completed ? parseCodexUsage(completed.usage) : undefined;
  const streamedText = [...events]
    .reverse()
    .map((event) => objectValue(event.item))
    .find((item) => item?.type === "agent_message" && typeof item.text === "string")?.text;
  return {
    text: outputFileText ?? (typeof streamedText === "string" ? streamedText : ""),
    ...(usage ? { usage } : {}),
  };
}

function parseCursorOutput(stdout: string): ParsedSemanticHarnessOutput {
  const events = parseJsonLines(stdout);
  const init = events.find(
    (event) =>
      event.type === "system" && event.subtype === "init" && typeof event.model === "string",
  );
  const terminal = [...events]
    .reverse()
    .find((event) => event.type === "result" && typeof event.result === "string");
  if (!terminal) {
    try {
      const envelope = JSON.parse(stdout) as Record<string, unknown>;
      if (envelope.is_error) throw new Error("harness returned an error envelope");
      return {
        text: typeof envelope.result === "string" ? envelope.result : "",
        ...(typeof envelope.model === "string" ? { executedModelId: envelope.model } : {}),
        ...(parseCursorUsage(envelope.usage) ? { usage: parseCursorUsage(envelope.usage) } : {}),
      };
    } catch (error) {
      if (error instanceof SyntaxError) return { text: stdout };
      throw error;
    }
  }
  if (terminal.is_error) throw new Error("harness returned an error envelope");
  const usage = parseCursorUsage(terminal.usage);
  return {
    text: terminal.result as string,
    ...(typeof init?.model === "string" ? { executedModelId: init.model } : {}),
    ...(usage ? { usage } : {}),
  };
}

function parseAntigravityOutput(stdout: string): ParsedSemanticHarnessOutput {
  // agy can print a notice line ahead of its JSON envelope, so read the last
  // JSON object rather than the whole output.
  const envelope = lastJsonObject(stdout) as
    | {
        status?: unknown;
        error?: unknown;
        response?: unknown;
        structured_output?: unknown;
        model?: unknown;
        usage?: unknown;
      }
    | undefined;
  if (!envelope) return { text: stdout };
  const failedStatus =
    typeof envelope.status === "string" &&
    envelope.status.length > 0 &&
    envelope.status !== "SUCCESS";
  if (failedStatus || (typeof envelope.error === "string" && envelope.error.length > 0)) {
    throw new Error(
      typeof envelope.error === "string" && envelope.error.length > 0
        ? envelope.error
        : `harness returned status ${String(envelope.status)}`,
    );
  }
  const structured = envelope.structured_output;
  const usage = parseAntigravityUsage(envelope.usage);
  return {
    text:
      structured !== undefined
        ? JSON.stringify(structured)
        : typeof envelope.response === "string"
          ? envelope.response
          : "",
    ...(typeof envelope.model === "string" ? { executedModelId: envelope.model } : {}),
    ...(usage ? { usage } : {}),
  };
}

function parseAntigravityUsage(value: unknown): SemanticUsageReceiptV1 | undefined {
  const usage = objectValue(value);
  if (!usage) return undefined;
  return nativeSemanticUsage({
    input_tokens: usage.input_tokens,
    cached_input_tokens: usage.cache_read_tokens ?? usage.cached_input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.thinking_tokens ?? usage.reasoning_tokens,
    total_tokens: usage.total_tokens,
  });
}

function parseClaudeUsage(value: unknown): SemanticUsageReceiptV1 | undefined {
  const usage = objectValue(value);
  if (!usage) return undefined;
  return nativeSemanticUsage({
    input_tokens: usage.input_tokens,
    cached_input_tokens: usage.cache_read_input_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_tokens ?? usage.reasoning_output_tokens,
    total_tokens: usage.total_tokens,
  });
}

function aggregateClaudeModelUsage(
  entries: [string, unknown][],
): SemanticUsageReceiptV1 | undefined {
  const values: Record<string, number> = {};
  for (const [, raw] of entries) {
    const usage = objectValue(raw);
    if (!usage) continue;
    addNumber(values, "input_tokens", usage.inputTokens);
    addNumber(values, "cached_input_tokens", usage.cacheReadInputTokens);
    addNumber(values, "cache_creation_input_tokens", usage.cacheCreationInputTokens);
    addNumber(values, "output_tokens", usage.outputTokens);
  }
  return nativeSemanticUsage(values);
}

function parseCodexUsage(value: unknown): SemanticUsageReceiptV1 | undefined {
  const usage = objectValue(value);
  if (!usage) return undefined;
  return nativeSemanticUsage({
    input_tokens: usage.input_tokens,
    cached_input_tokens: usage.cached_input_tokens,
    cache_creation_input_tokens: usage.cache_write_input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_output_tokens,
    total_tokens: usage.total_tokens,
  });
}

function parseCursorUsage(value: unknown): SemanticUsageReceiptV1 | undefined {
  const usage = objectValue(value);
  if (!usage) return undefined;
  return nativeSemanticUsage({
    input_tokens: usage.inputTokens ?? usage.input_tokens,
    cached_input_tokens:
      usage.cacheReadTokens ?? usage.cachedInputTokens ?? usage.cached_input_tokens,
    cache_creation_input_tokens:
      usage.cacheWriteTokens ?? usage.cacheCreationInputTokens ?? usage.cache_write_input_tokens,
    output_tokens: usage.outputTokens ?? usage.output_tokens,
    reasoning_tokens: usage.reasoningTokens ?? usage.reasoning_output_tokens,
    total_tokens: usage.totalTokens ?? usage.total_tokens,
  });
}

function parseJsonLines(raw: string): Record<string, unknown>[] {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        const value = JSON.parse(line) as unknown;
        return objectValue(value) ? [value as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function addNumber(target: Record<string, number>, field: string, value: unknown): void {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    target[field] = (target[field] ?? 0) + value;
  }
}

function modelIdsMatch(attested: string, requested: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return normalize(attested) === normalize(requested);
}

function classifySemanticFailure(message: string): SemanticAdapterFailure["reason_code"] {
  if (
    /\b(?:auth(?:entication)?|login|credentials?|unauthorized|forbidden|not (?:logged|signed) in)\b/i.test(
      message,
    )
  ) {
    return "authentication_unavailable";
  }
  return "model_unavailable";
}
