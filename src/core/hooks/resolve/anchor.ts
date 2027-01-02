/**
 * Pure pid-map anchor selection: picks which PID in a process's ppid chain
 * the heartbeat pid-map row should be keyed to, so the agent's later shell
 * tool calls (which ppid-walk up to find it) resolve their own identity.
 *
 * Split out of cli.ts's `findAdapterAnchorPid` so the comm-matching logic is
 * unit-testable against the real Phase 0 Cursor probe chains without needing a
 * live /proc tree.
 *
 * Why the cursor `node` fallback exists: Cursor's WSL/Linux process tree has
 * NO process named `cursor`: the chain is `bash → bash → node → node → sh →
 * Relay → init`. The `node` ancestors are stable across every hook + tool event
 * in one IDE-window session, so anchoring there gives the agent's shell tool
 * calls a reachable, stable pid-map row. This faithfully restores the previous
 * cursor anchor behavior (match `cursor` first, then fall back to `node`) that
 * was dropped in the Phase 4-6 TS refactor, the same regression class as the
 * heartbeat-platform + pidmap-self-heal losses. Scoped to `adapter === "cursor"`
 * so Claude Code / Codex never
 * mis-anchor on an unrelated `node` ancestor (they match their own comm token
 * directly).
 *
 * Known limitation (matches the bash original): two Cursor chats sharing one
 * IDE window share their `node` ancestor, so the pid-map row is last-writer-
 * wins between them. Single-chat-per-window (the common case) is correct;
 * concurrent same-window chats disambiguate via `--session-id`.
 */

/** Adapter-binary comm names. CC's tool calls descend from `claude`, Codex's
 * from `codex`, Antigravity's from `antigravity`/`agy`, OpenCode's from
 * `opencode`; matched directly so none of them needs the `node` fallback.
 * `agents adapter-probe` reports with the same list. */
export const PRIMARY_COMM_TOKENS = new Set([
  "claude",
  "claude-code",
  "cursor",
  "codex",
  "antigravity",
  "agy",
  "opencode",
]);

/**
 * Adapter-exported pid environment variables, in precedence order.
 *
 * A adapter that names its own process spares us the guessing entirely, and the
 * guess is the part that breaks: comm matching only recognises a binary called
 * by its adapter name, and at least one Claude Code build installs its CLI
 * under a version-numbered filename, whose comm is a bare version string. The
 * walk then finds nothing, falls back to the ephemeral hook shell, and writes a
 * row that is dead within seconds.
 *
 * Only Claude Code is known to export one today. Absent variables cost a lookup.
 */
const ADAPTER_PID_ENV_VARS = ["CLAUDE_PID"] as const;

/**
 * The adapter pid as stated by the adapter itself, or undefined.
 *
 * Sanity-checked against our own pid: a variable naming this process would
 * anchor the row to whatever short-lived thing is running the hook, which is
 * the failure it exists to avoid.
 */
export function adapterPidFromEnv(): number | undefined {
  for (const key of ADAPTER_PID_ENV_VARS) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    return pid;
  }
  return undefined;
}

function normalizeComm(comm: string): string {
  const lower = comm.toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

/**
 * Does an executable path belong to a adapter?
 *
 * Read as path segments rather than substrings, so a token has to be a whole
 * directory or file name. The leading dot is optional because adapters install
 * under a dotted home directory, and that directory is what identifies the
 * binary when the binary's own name is a version number.
 */
function pathNamesAAdapter(exePath: string | undefined): boolean {
  if (!exePath) return false;
  for (const raw of exePath.split(/[\\/]/)) {
    const trimmed = raw.startsWith(".") ? raw.slice(1) : raw;
    const segment = normalizeComm(trimmed);
    if (PRIMARY_COMM_TOKENS.has(segment)) return true;
  }
  return false;
}

/**
 * Pick the anchor PID from a ppid chain ordered nearest-first (the resolving
 * process at index 0, walking up toward init). Returns the first ancestor
 * matching a adapter comm token; for cursor, falls back to the first `node`
 * ancestor; otherwise undefined (caller falls back to process.ppid).
 */
export function selectAnchorPid(
  chain: ReadonlyArray<{ pid: number; comm: string; exe?: string }>,
  adapter?: string,
): number | undefined {
  for (const hop of chain) {
    if (PRIMARY_COMM_TOKENS.has(normalizeComm(hop.comm))) return hop.pid;
  }
  // Second pass on the executable path, for a adapter whose binary is not named
  // after itself. Kept behind the comm pass so an exactly-named ancestor still
  // wins, and so this only ever adds matches.
  for (const hop of chain) {
    if (pathNamesAAdapter(hop.exe)) return hop.pid;
  }
  if (adapter === "cursor") {
    for (const hop of chain) {
      if (normalizeComm(hop.comm) === "node") return hop.pid;
    }
  }
  return undefined;
}

/**
 * Parse one `ps -o ppid=,comm= -p <pid>` line into the same `{ ppid, comm }`
 * shape the `/proc` fast path produces, for the macOS/BSD branch of the anchor
 * walk. `ps` prints `comm` as a full executable path (and some Apple helper
 * names contain spaces, e.g. `Code Helper (Plugin)`), so the comm is reduced to
 * its basename to match the adapter comm tokens the way Linux's `/proc/<pid>/comm`
 * basename does. Returns null when the line has no leading numeric ppid.
 *
 * Pure (no I/O) so the parsing — the error-prone part — is unit-testable
 * without a live process tree; the caller owns the `ps` spawn.
 */
export function parsePsChainLine(line: string): { ppid: number; comm: string } | null {
  const m = line.trim().match(/^(\d+)\s+(.*)$/);
  if (!m) return null;
  const ppid = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(ppid)) return null;
  const commPath = m[2]!.trim();
  const comm = commPath.split("/").pop() || commPath;
  return { ppid, comm };
}
