import { type SpawnSyncReturns, spawnSync } from "node:child_process";

/** Far longer than one CLI start takes, and shorter than the tests' own limits. */
export const PROCESS_DEADLINE_MS = 10_000;

/**
 * Run one real process to completion. A process that cannot start, passes the
 * deadline or is killed throws an error naming it, so a hang does not show up
 * only as a test that ran out of time. Any ordinary exit status is returned.
 *
 * Bun kills the child itself when the test's own limit passes first; that
 * arrives here as a signal without an error and is reported the same way.
 */
export function runProcess(
  phase: string,
  argv: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; deadlineMs?: number },
): SpawnSyncReturns<string> {
  const { cwd, env, deadlineMs = PROCESS_DEADLINE_MS } = options;
  const started = performance.now();
  const result = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    env,
    encoding: "utf8",
    timeout: deadlineMs,
    killSignal: "SIGKILL",
  });
  if (!result.error && !result.signal) return result;
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  throw new Error(
    [
      `${phase}: ${code === "ETIMEDOUT" ? `passed its ${deadlineMs}ms deadline` : "did not finish"}`,
      `command: ${argv.join(" ")}`,
      `elapsed: ${Math.round(performance.now() - started)}ms`,
      `signal: ${result.signal ?? "none"}`,
      `error: ${result.error ? `${code ?? "no code"}: ${result.error.message}` : "none"}`,
      `stderr: ${result.stderr?.trim() || "(empty)"}`,
    ].join("\n"),
  );
}
