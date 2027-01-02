/**
 * Start a process that outlives the one that asked for it, whichever way that
 * one is stopped. An agent host ends a shell command in one of four ways:
 *
 * 1. It signals the command or its process group. The process started here
 *    leads a session of its own, so neither reaches it.
 * 2. It walks the parent links and kills every descendant. The process is
 *    started by a short-lived launcher that exits at once, which breaks the
 *    chain.
 * 3. On Linux, it stops the systemd scope the session runs in, which kills
 *    everything in that control group. Where the user's systemd manager
 *    answers, the process gets a scope of its own, in the same slice, so any
 *    memory and processor limits set for the slice still cover it.
 * 4. On Windows, it closes a job object. The launcher cannot leave a job that
 *    forbids breaking away.
 *
 * Without a user systemd manager, case 3 is not covered: the process dies with
 * the control group. Case 4 depends on the host.
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { coordEnv } from "./env.ts";

/**
 * The slice directly around the caller, when it belongs to the user's own
 * systemd manager. A login session's slice belongs to the system manager and
 * cannot be used from here.
 */
export function callerSlice(cgroup: string): string | undefined {
  const path = /^0::(.*)$/m.exec(cgroup)?.[1];
  const manager = path?.match(/\/user@\d+\.service\/(.*)$/)?.[1];
  return manager
    ?.split("/")
    .filter((part) => part.endsWith(".slice"))
    .at(-1);
}

const SCOPE = ["--user", "--scope", "--quiet", "--collect"];
let scopeWorks: boolean | undefined;

/** Wrap a command so it runs in a systemd scope of its own, where that is possible. */
export function ownScope(unit: string, argv: string[]): string[] {
  if (process.platform !== "linux" || coordEnv("JOB_SCOPE") === "off") return argv;
  scopeWorks ??=
    spawnSync("systemd-run", [...SCOPE, "--", "true"], {
      stdio: "ignore",
      timeout: 5_000,
      windowsHide: true,
    }).status === 0;
  if (!scopeWorks) return argv;
  let slice: string | undefined;
  try {
    slice = callerSlice(readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    // no control groups to read: use the manager's default slice
  }
  return [
    "systemd-run",
    ...SCOPE,
    ...(slice ? [`--slice=${slice}`] : []),
    `--unit=${unit}`,
    "--",
    ...argv,
  ];
}

/**
 * How to open a log that child processes write to. Programs built on the
 * Cygwin runtime (everything in Git Bash) lose all output to a Windows handle
 * opened for appending, so there the file is opened for writing, and whoever
 * shares it must share the one handle.
 */
export const LOG_FLAGS = process.platform === "win32" ? "w" : "a";

/** Runs in the launcher: start the command, print its pid, and exit. */
function launcherScript(argv: string[], logPath: string): string {
  return `
const { spawn } = require("node:child_process");
const { openSync } = require("node:fs");
const [file, ...args] = ${JSON.stringify(argv)};
const fd = openSync(${JSON.stringify(logPath)}, ${JSON.stringify(LOG_FLAGS)});
const child = spawn(file, args, { detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
child.on("error", (error) => console.log(JSON.stringify({ error: error.message })));
child.on("spawn", () => { console.log(JSON.stringify({ pid: child.pid })); child.unref(); });
`;
}

/**
 * Start `argv` so that it survives this process, with its output in a new log
 * at `logPath`. Resolves with its pid. It inherits this process's directory,
 * environment and priority.
 */
export function launchSurvivor(argv: string[], logPath: string, unit: string): Promise<number> {
  const script = launcherScript(ownScope(unit, argv), logPath);
  return new Promise((resolvePromise, rejectPromise) => {
    const launcher = spawn(process.execPath, ["-e", script], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errors = "";
    launcher.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    launcher.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString();
    });
    launcher.on("error", rejectPromise);
    launcher.on("close", (code) => {
      try {
        const reply = JSON.parse(out.trim()) as { pid?: number; error?: string };
        if (typeof reply.pid === "number") return resolvePromise(reply.pid);
        rejectPromise(new Error(reply.error ?? "the launcher reported no process"));
      } catch {
        rejectPromise(new Error(errors.trim() || `the launcher exited with code ${code}`));
      }
    });
  });
}
