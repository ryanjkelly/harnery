import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { activeLimitHits } from "../../lib/usage/limit-hits.ts";
import { accountIdForStore } from "../../lib/usage/pools.ts";
import { accountRoom, readRouteSnapshot, sessionHome } from "../../lib/usage-route.ts";
import { readLocalConfig } from "../config.ts";
import { semanticReaderEnv } from "./adapters.ts";
import type { SemanticReaderResolution } from "./storage.ts";

const MAX_AGE_MS = 15 * 60_000;

// Match the standalone CLI's store, never a sibling desktop or ACP account.
function readerDirectory(
  coordRoot: string,
  tool: SemanticReaderResolution["harness"],
  env: Record<string, string>,
  home: string,
): string | null {
  if (tool === "claude-code") {
    const dir = readLocalConfig(coordRoot).semantic?.claudeConfigDir;
    if (typeof dir === "string" && isAbsolute(dir)) return dir;
  }
  if (tool === "antigravity") return join(home, ".gemini", "antigravity-cli");
  if (tool === "cursor") {
    if (env.CURSOR_CONFIG_DIR?.trim()) return env.CURSOR_CONFIG_DIR.trim();
    if (process.platform === "darwin") return join(home, ".cursor");
    if (process.platform === "win32") {
      return join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "cursor");
    }
    return join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "cursor");
  }
  return sessionHome(tool, env as NodeJS.ProcessEnv, home);
}

/** Consult local usage records only. Unknown quota leaves the normal call limits in force. */
export function semanticReaderTight(
  coordRoot: string,
  reader: SemanticReaderResolution,
  nowMs: number,
  source: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    const tool = reader.harness;
    const env = semanticReaderEnv(source);
    const home = env.HOME?.trim() || homedir();
    const dir = readerDirectory(coordRoot, tool, env, home);
    if (!dir || !isAbsolute(dir)) return false;
    const store = tool === "cursor" ? join(dir, "auth.json") : resolve(dir);
    const snapshot = readRouteSnapshot({ tool, home, now: nowMs, maxAgeMs: MAX_AGE_MS });
    const matches =
      snapshot && Date.parse(snapshot.at) <= nowMs
        ? snapshot.accounts.filter(
            (a) =>
              a.tool === tool &&
              a.loggedIn &&
              a.stores.some((s) => isAbsolute(s) && resolve(s) === store),
          )
        : [];
    if (matches.length > 1) return false;
    const account = matches[0];
    const asOf = Date.parse(account?.asOf ?? snapshot?.at ?? "");
    const fresh = account && !account.stale && asOf <= nowMs && nowMs - asOf <= MAX_AGE_MS;
    // Before a snapshot identified the account, a launcher may have keyed a
    // limit hit by the sign-in directory. Respect that same store's hit too.
    const directoryId = accountIdForStore(tool, dir, [], home);
    const accountId = account?.id ?? directoryId;
    const limitHits = activeLimitHits({ home, now: nowMs })
      .filter(
        (hit) =>
          hit.tool === tool && (hit.accountId === accountId || hit.accountId === directoryId),
      )
      .map((hit) => ({ ...hit, accountId }));
    return (
      accountRoom(fresh ? account.quota : null, {
        tool,
        model: reader.configured_model,
        now: nowMs,
        accountId,
        limitHits,
        quotaReadAt: fresh ? asOf : null,
      })?.tight === true
    );
  } catch {
    // A malformed local cache cannot establish which subscription is tight.
    return false;
  }
}
