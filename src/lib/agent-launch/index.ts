/**
 * `harnery/lib/agent-launch`: one launcher for the agent CLIs (Claude Code,
 * Codex, Cursor Agent, Antigravity, OpenCode). ADR 0284.
 *
 * Each CLI profile carries the CLI's fixed facts, builds its arguments and
 * parses its reply, with no I/O. Routing (which CLI, which fallback) stays
 * with the caller.
 */

import { antigravityProfile } from "./clis/antigravity.ts";
import { claudeProfile } from "./clis/claude.ts";
import { codexProfile } from "./clis/codex.ts";
import { cursorProfile } from "./clis/cursor.ts";
import { opencodeProfile } from "./clis/opencode.ts";
import type { AgentCli, CliProfile } from "./types.ts";

export { whichBin } from "../which.ts";
export {
  type AccountLaunch,
  type AccountLaunchOptions,
  accountLaunchEnv,
  agentHomeBase,
  sweepStaleAgentHomes,
} from "./accounts.ts";
export {
  type BillingMode,
  type BillingProbe,
  type BillingProber,
  type LoginState,
  type ProbeIo,
  probeBilling,
} from "./billing.ts";
export {
  ANTIGRAVITY_READ_ONLY_SETTINGS,
  antigravityEffortArg,
  antigravityFacts,
  antigravityModelEffort,
  antigravityProfile,
} from "./clis/antigravity.ts";
export {
  CLAUDE_NO_CONNECTORS_ENV,
  CLAUDE_NO_MCP_ARGS,
  type ClaudeMcpMode,
  claudeFacts,
  claudeMcpLaunch,
  claudeProfile,
} from "./clis/claude.ts";
export { codexFacts, codexProfile } from "./clis/codex.ts";
export { cursorFacts, cursorProfile, parseCursorOutput } from "./clis/cursor.ts";
export { isUpstreamFailureText, vendorFailureText } from "./clis/failure.ts";
export { opencodeFacts, opencodeProfile, parseOpenCodeStream } from "./clis/opencode.ts";
export { lastJsonObject, notFoundMessage } from "./clis/shared.ts";
export { API_KEY_VARS, buildAgentEnv } from "./env.ts";
export { type RunAgentOptions, runAgent } from "./run.ts";
export type * from "./types.ts";

/** Every CLI profile, in the catalog's order. */
export const CLI_PROFILES: Readonly<Record<AgentCli, CliProfile>> = Object.freeze({
  "claude-code": claudeProfile,
  codex: codexProfile,
  cursor: cursorProfile,
  opencode: opencodeProfile,
  antigravity: antigravityProfile,
});

/** The profile for one CLI. Throws on an unknown id. */
export function cliProfile(id: string): CliProfile {
  if (!Object.hasOwn(CLI_PROFILES, id)) {
    throw new Error(`unknown agent CLI ${JSON.stringify(id)}`);
  }
  return CLI_PROFILES[id as AgentCli];
}
