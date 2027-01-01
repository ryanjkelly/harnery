import { antigravityFacts } from "../../lib/agent-launch/clis/antigravity.ts";
import { claudeFacts } from "../../lib/agent-launch/clis/claude.ts";
import { codexFacts } from "../../lib/agent-launch/clis/codex.ts";
import { cursorFacts } from "../../lib/agent-launch/clis/cursor.ts";
import { opencodeFacts } from "../../lib/agent-launch/clis/opencode.ts";
import type { CliFacts } from "../../lib/agent-launch/types.ts";
import type { AdapterCapabilities, AdapterProfile, CapabilityClaim } from "./types.ts";

const supported = (note?: string): CapabilityClaim => ({ support: "supported", note });
const unsupported = (note?: string): CapabilityClaim => ({ support: "unsupported", note });
const partial = (note: string): CapabilityClaim => ({ support: "partial", note });
const unknown = (note: string): CapabilityClaim => ({ support: "unknown", note });

function capabilities(overrides: Partial<AdapterCapabilities>): AdapterCapabilities {
  return {
    invocation: supported("Headless CLI subprocess."),
    modelSelection: supported("Explicit model flag is mapped by the adapter."),
    effortSelection: unsupported(),
    maxTurns: unsupported(),
    finalResult: supported("Normalized to SpawnResult.text."),
    sessionId: unsupported(),
    cost: unsupported(),
    toolEvidence: unsupported("The final-result adapter does not retain tool events."),
    policyMapping: unsupported("No ALLOW/DENY/ASK translation at the workflow boundary."),
    filesystemPolicyProjection: unsupported("The adapter declares no sandbox projection."),
    interruption: partial("Timeout kills the subprocess; no caller-driven interrupt handle."),
    streaming: unsupported("Workflow children return one normalized final result."),
    steering: unsupported("One prompt is fixed at subprocess launch."),
    resume: unsupported("Workflow children always start a new vendor session."),
    images: unsupported("SpawnRequest currently carries text only."),
    contextTelemetry: unknown("The workflow adapter does not expose live context usage."),
    preCompactionSignal: unknown("No compaction lifecycle probe has certified this adapter."),
    postCompactionSignal: unknown("No compaction lifecycle probe has certified this adapter."),
    compaction: unsupported("Harnery does not initiate native adapter compaction."),
    ...overrides,
  };
}

/** The launch facts an adapter profile takes from its CLI profile in
 * `lib/agent-launch` (ADR 0284), so the two never repeat each other. The
 * capability claims below are the core's own. */
function launchFacts(facts: CliFacts) {
  return {
    displayName: facts.displayName,
    binary: facts.binary,
    installHint: facts.installHint,
    loginHint: facts.loginHint,
    apiKeyEnv: facts.apiKeyEnv,
    effortValues: facts.effortValues,
    // Full-access arguments (ADR 0192) are checked per CLI in lib/agent-launch.
    ...(facts.fullAccessArgv ? { fullAccess: { argv: facts.fullAccessArgv } } : {}),
  };
}

/** The one built-in profile catalog. Adding a fourth adapter starts here; CLI
 * choices, doctor metadata, workflow dispatch, and the bench derive from it. */
export const BUILTIN_ADAPTER_PROFILES = {
  "claude-code": {
    id: "claude-code",
    ...launchFacts(claudeFacts),
    integrationMode: "cli-subprocess",
    authModel: "own-auth",
    modelFamily: "claude",
    modelLadder: ["haiku", "sonnet", "opus", "fable"],
    verified: { date: "2026-08-18", version: "2.1.233 (Claude Code)" },
    capabilities: capabilities({
      effortSelection: supported("Mapped to `--effort <level>`."),
      maxTurns: supported("Mapped to `--max-turns <n>`."),
      sessionId: supported("Read from the JSON result envelope."),
      cost: supported("Read from total_cost_usd in the JSON result envelope."),
      contextTelemetry: partial(
        "Normalized when a hook payload reports context_window; no dedicated statusline bridge.",
      ),
      preCompactionSignal: supported("Claude Code PreCompact is wired to a durable checkpoint."),
      postCompactionSignal: supported(
        "SessionStart source=compact completes recovery and injects a verified briefing.",
      ),
    }),
  },
  codex: {
    id: "codex",
    ...launchFacts(codexFacts),
    integrationMode: "cli-subprocess",
    authModel: "own-auth",
    modelFamily: "gpt",
    verified: { date: "2026-08-04", version: "codex-cli 0.144.5" },
    // Verified against codex-cli 0.144.5: `--sandbox <mode>` plus
    // `sandbox_workspace_write.writable_roots`. Without the writable-root entry
    // a workspace-write child still cannot write a repository's .git directory.
    sandboxProjection: {
      modes: {
        "read-only": codexFacts.sandboxModes?.["read-only"] ?? null,
        "workspace-write": codexFacts.sandboxModes?.["workspace-write"] ?? null,
      },
      writableRoots: true,
    },
    capabilities: capabilities({
      effortSelection: supported('Mapped to `-c model_reasoning_effort="<level>"`.'),
      filesystemPolicyProjection: supported(
        "Mode renders to --sandbox; writable roots to sandbox_workspace_write.writable_roots.",
      ),
      maxTurns: unsupported("codex exec exposes no turn-ceiling flag."),
      sessionId: unsupported("--output-last-message carries no session id."),
      cost: unsupported("The final-message path carries no usage or cost."),
      contextTelemetry: partial(
        "Normalized when native hook payloads report context_window; unavailable otherwise.",
      ),
      preCompactionSignal: supported("Codex PreCompact is wired to a durable checkpoint."),
      postCompactionSignal: supported(
        "Codex PostCompact is observed; recovery is injected on the next submitted prompt.",
      ),
    }),
  },
  cursor: {
    id: "cursor",
    ...launchFacts(cursorFacts),
    integrationMode: "cli-subprocess",
    authModel: "own-auth",
    modelFamily: "multi",
    verified: { date: "2026-09-20", version: "2026.09.18-9a7762b" },
    capabilities: capabilities({
      effortSelection: unsupported(
        "Cursor embeds effort in some parameterized model ids; Harnery does not rewrite model ids.",
      ),
      maxTurns: unsupported("cursor-agent exposes no turn-ceiling flag."),
      sessionId: supported("Read from the JSON result envelope."),
      cost: unsupported("The JSON result envelope carries no cost."),
      // Still unknown on 2026-09-20 against cursor-agent 2026.09.18: the live
      // `cursor_composer_context_percent` reader serves IDE hook sessions from
      // the composer `state.vscdb`, and headless `cursor-agent` children (this
      // workflow adapter) leave no composer row and no usage in the JSON result.
      contextTelemetry: unknown("No stable Cursor context-usage payload has been certified."),
      preCompactionSignal: supported("Cursor preCompact is wired to a durable checkpoint."),
      postCompactionSignal: unsupported(
        "Harnery does not wire an unverified Cursor postCompact hook.",
      ),
    }),
  },
  opencode: {
    id: "opencode",
    ...launchFacts(opencodeFacts),
    integrationMode: "cli-subprocess",
    authModel: "own-auth",
    modelFamily: "multi",
    // Model reasoning is selected through the `provider/model#variant` id;
    // OpenCode exposes no separate effort dial for Harnery to map. It also has
    // no vendor sandbox to remove, so it declares no full-access rendering and
    // a worker on it is never granted one (ADR 0192).
    verified: { date: "2027-01-01", version: "opencode v2.3.2" },
    capabilities: capabilities({
      effortSelection: unsupported(
        "OpenCode selects reasoning through the model id variant; there is no separate effort flag.",
      ),
      maxTurns: unsupported("`opencode run` exposes no turn-ceiling flag."),
      sessionId: supported("Read from the `sessionID` on every `--format json` NDJSON line."),
      cost: supported(
        "Sum of the `step_finish` costs; absent when OpenCode knows no price, and without helper sessions, titles and compaction.",
      ),
      // Tool evidence is delivered on the event axis by the Harnery OpenCode
      // plugin, not by the final-result workflow spawn, which retains no tool
      // events (as with Codex and Cursor).
      contextTelemetry: partial(
        "Derived by the Harnery plugin from per-call tokens and the model catalog's limit; the limit is absent when the catalog has none.",
      ),
      preCompactionSignal: supported(
        'OpenCode session.hook("compaction") is bridged to a durable checkpoint.',
      ),
      postCompactionSignal: supported(
        "The plugin reports a finished compaction and puts the recovery briefing in the next model call.",
      ),
    }),
  },
  antigravity: {
    id: "antigravity",
    ...launchFacts(antigravityFacts),
    integrationMode: "cli-subprocess",
    authModel: "own-auth",
    modelFamily: "multi",
    capabilities: capabilities({
      effortSelection: supported(
        "Mapped to `--effort <level>`, omitted when the model id already ends in that effort; a conflicting pair is refused.",
      ),
      maxTurns: unsupported("`agy -p` exposes no turn-ceiling flag."),
      sessionId: supported("Read from `conversation_id` in the `--output-format json` envelope."),
      cost: unsupported(
        "The `--output-format json` envelope reports token usage without a USD cost.",
      ),
      contextTelemetry: partial(
        "Derived from local transcript.jsonl PLANNER_RESPONSE token usage paired with published model context limits.",
      ),
      preCompactionSignal: unsupported("Antigravity exposes no PreCompact hook."),
      postCompactionSignal: unsupported("Antigravity exposes no PostCompact hook."),
    }),
  },
} as const satisfies Record<string, AdapterProfile>;

export type BuiltinAdapterId = keyof typeof BUILTIN_ADAPTER_PROFILES;

export const BUILTIN_ADAPTER_IDS = Object.freeze(
  Object.keys(BUILTIN_ADAPTER_PROFILES) as BuiltinAdapterId[],
);

export function isBuiltinAdapter(id: string): id is BuiltinAdapterId {
  return Object.hasOwn(BUILTIN_ADAPTER_PROFILES, id);
}

export function builtinAdapterProfile(id: string): AdapterProfile | undefined {
  return isBuiltinAdapter(id) ? BUILTIN_ADAPTER_PROFILES[id] : undefined;
}

export function validateAdapterEffort(id: string, effort: string | undefined): void {
  if (!effort) return;
  const profile = builtinAdapterProfile(id);
  if (!profile) throw new Error(`unknown adapter ${JSON.stringify(id)}`);
  if (!profile.effortValues.includes(effort)) {
    const supportedValues = profile.effortValues.length ? profile.effortValues.join(", ") : "none";
    throw new Error(
      `effort ${JSON.stringify(effort)} is not supported by ${id}; supported values: ${supportedValues}`,
    );
  }
}
