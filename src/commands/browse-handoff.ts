import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { stateFileMode } from "../core/storage/modes.ts";
import { validateHandoffTarget } from "../lib/browser/handoff-route.ts";
import {
  active,
  type HandoffRequest,
  handoffFiles,
  readHandoff,
} from "../lib/browser/handoff-state.ts";
import { readState, tunnelDir } from "../lib/tunnel/state.ts";

export async function handoffStatus(id: string, root: string, wait = false, stop = false) {
  const files = handoffFiles(id, root);
  let status = readHandoff(id, root);
  if (!status) throw new Error("Unknown handoff ID in this workspace.");
  if (stop && active(status) && !existsSync(files.stop))
    writeFileSync(files.stop, "", { mode: stateFileMode(), flag: "wx" });
  const deadline = Math.min(status.expiresAt + 20000, Date.now() + (stop ? 20000 : 3620000));
  while ((wait || stop) && active(status)) {
    if (Date.now() > deadline)
      throw new Error("The worker has not confirmed cleanup. Check the named tunnel.");
    await sleep(300);
    status = readHandoff(id, root);
    if (!status) throw new Error("The handoff status record disappeared.");
  }
  return status;
}

async function start(request: HandoffRequest, root: string) {
  const files = handoffFiles(request.id, root);
  const ext = extname(fileURLToPath(import.meta.url));
  const entry = fileURLToPath(new URL(`./browse-handoff-worker${ext}`, import.meta.url));
  const child = spawn(process.versions.bun ? process.execPath : "bun", [entry], {
    cwd: root,
    env: { ...process.env, HARNERY_TUNNEL_DIR: tunnelDir(root) },
    detached: true,
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  let exited = false;
  child.once("error", () => {
    exited = true;
  });
  child.once("exit", () => {
    exited = true;
  });
  child.stdin.on("error", () => {
    exited = true;
  });
  // A private pipe keeps both the target and the viewer capability out of
  // the worker command line, environment, tunnel state and status files.
  child.stdin.end(JSON.stringify(request));
  child.unref();
  const deadline = Date.now() + 170000;
  do {
    await sleep(150);
    const status = readHandoff(request.id, root);
    if (status) {
      if (!active(status))
        throw new Error(status.message ?? "The browser handoff stopped during startup.");
      const tunnel = readState(files.name, root);
      if (tunnel) return { ...status, link: `${tunnel.url + files.path}#${request.token}` };
      break;
    }
    if (exited)
      throw new Error("Could not start the handoff worker. Check Bun and Playwright Chromium.");
  } while (Date.now() < deadline);
  child.kill("SIGTERM");
  throw new Error("The handoff worker did not publish a tunnel in time.");
}

export function registerBrowseHandoff(
  browse: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
) {
  const root = () => context?.repoRoot ?? process.cwd();
  const run = async (task: () => Promise<unknown>) => {
    try {
      const incompatible = browse.options.find(
        (o) =>
          o.attributeName() !== "json" && browse.getOptionValueSource(o.attributeName()) === "cli",
      );
      if (incompatible)
        throw new Error(`${incompatible.long} cannot be combined with an isolated handoff.`);
      emit.data(await task());
    } catch (error) {
      emit.error({
        code: "browser_handoff_error",
        message: error instanceof Error ? error.message : "Browser handoff failed.",
      });
      emit.setExitCode(1);
    }
  };
  const command = browse
    .command("handoff <url>")
    .description(
      "Open an isolated HTTPS page and return a single-use phone link through an IP-allowlisted tunnel",
    )
    .option("--minutes <n>", "Lifetime in minutes (1 to 60)", "15")
    .option("--via <name>", "Use a fixed destination approved by the embedding host")
    .action((url: string, opts: { minutes: string; via?: string }) =>
      run(async () => {
        if (!/^([1-9]|[1-5][0-9]|60)$/.test(opts.minutes))
          throw new Error("Use a whole number of minutes from 1 to 60.");
        const routes = context?.browserHandoffRoutes;
        const route =
          opts.via && routes && Object.hasOwn(routes, opts.via) ? routes[opts.via] : undefined;
        if (opts.via !== undefined && !route) throw new Error("Unknown browser handoff route.");
        validateHandoffTarget(url, route);
        return start(
          {
            id: randomBytes(12).toString("hex"),
            url,
            token: randomBytes(32).toString("hex"),
            minutes: Number(opts.minutes),
            route,
          },
          root(),
        );
      }),
    );
  command
    .command("status <id>")
    .description("Read the handoff result without revealing the link")
    .option("--wait", "Wait until the person finishes or the session ends")
    .action((id: string, opts: { wait?: boolean }) =>
      run(() => handoffStatus(id, root(), opts.wait)),
    );
  command
    .command("stop <id>")
    .description("Revoke the link and close the private browser and tunnel")
    .action((id: string) => run(() => handoffStatus(id, root(), true, true)));
}
