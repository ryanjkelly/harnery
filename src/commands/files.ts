import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { resolveCoordRoot } from "../core/agents/coord-client.ts";
import { DEFAULT_WEB_PORT, resolveWebPort } from "../core/config.ts";
import { coordRootId, localCoordRootIdUrl } from "../lib/coord-root-id.ts";
import {
  type DenyVerdict,
  evaluateDeny,
  FilesConfigError,
  loadFilesConfig,
} from "../lib/files-policy.ts";
import { localFilesOriginUrl, localFileViewerUrl } from "../lib/local-file-url.ts";
import { readPresence } from "../lib/presence.ts";
import {
  isHtmlPath,
  type LocalFileUrl,
  type LocalFileUrlMode,
  TunnelLinkError,
  tunnelFileUrl,
} from "../lib/tunnel/file-url.ts";
import { checkPublicAddress, type PublicAddressCheck } from "../lib/tunnel/public-address.ts";
import {
  isTunnelStateLive,
  listStates,
  type ProcessAliveCheck,
  type TunnelState,
  tunnelTargetPort,
} from "../lib/tunnel/state.ts";
import {
  ensureViewerStarted,
  readViewerStartConfig,
  ViewerStartConfigError,
  ViewerStartError,
} from "./files-start.ts";

export { FILES_ORIGIN_HOST } from "../lib/local-file-url.ts";
export type { LocalFileUrl, LocalFileUrlMode } from "../lib/tunnel/file-url.ts";
export { TunnelLinkError, tunnelFileUrl } from "../lib/tunnel/file-url.ts";

export interface LocalFileUrlOptions {
  coordRoot: string;
  port: number;
  mode?: LocalFileUrlMode;
}

export type DashboardRootErrorCode =
  | "dashboard_unreachable"
  | "dashboard_identity_unavailable"
  | "dashboard_root_mismatch";

export class DashboardRootError extends Error {
  constructor(
    readonly code: DashboardRootErrorCode,
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "DashboardRootError";
  }
}

interface DashboardRootPayload {
  root_id?: unknown;
}

export type DashboardRootFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Prove that the dashboard on the selected port serves the same canonical
 * coordination root used to mint the file URL.
 */
export async function verifyDashboardRoot(
  coordRoot: string,
  port: number,
  fetchImpl: DashboardRootFetch = fetch,
): Promise<void> {
  const url = localCoordRootIdUrl(port);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new DashboardRootError(
      "dashboard_unreachable",
      `dashboard is not reachable at http://localhost:${port}`,
      "Start the dashboard for this repository, then retry.",
    );
  }

  if (!response.ok) {
    throw new DashboardRootError(
      "dashboard_identity_unavailable",
      `dashboard at http://localhost:${port} cannot report its repository identity (HTTP ${response.status})`,
      "Update and restart the dashboard, then retry.",
    );
  }

  let payload: DashboardRootPayload;
  try {
    payload = (await response.json()) as DashboardRootPayload;
  } catch {
    throw new DashboardRootError(
      "dashboard_identity_unavailable",
      `dashboard at http://localhost:${port} returned an invalid repository identity`,
      "Update and restart the dashboard, then retry.",
    );
  }

  if (typeof payload.root_id !== "string") {
    throw new DashboardRootError(
      "dashboard_identity_unavailable",
      `dashboard at http://localhost:${port} returned an invalid repository identity`,
      "Update and restart the dashboard, then retry.",
    );
  }

  const expected = coordRootId(coordRoot);
  if (payload.root_id !== expected) {
    throw new DashboardRootError(
      "dashboard_root_mismatch",
      `dashboard at http://localhost:${port} serves a different repository`,
      "Stop that dashboard and start this repository's dashboard, then retry.",
    );
  }
}

function isOutsideRoot(relPath: string): boolean {
  return relPath === "" || relPath === ".." || relPath.startsWith(`..${path.sep}`);
}

function canonicalRepoPath(input: string, coordRoot: string): string {
  if (input.trim() === "") throw new Error("path must not be empty");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL output must stay one clean line
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new Error("path contains control bytes");

  let root: string;
  try {
    root = realpathSync(coordRoot);
  } catch {
    throw new Error(`coord root does not exist: ${coordRoot}`);
  }

  const candidate = path.isAbsolute(input) ? input : path.resolve(root, input);
  let canonical: string;
  try {
    canonical = realpathSync(candidate);
  } catch {
    throw new Error(`file does not exist: ${input}`);
  }

  const relPath = path.relative(root, canonical);
  if (isOutsideRoot(relPath) || path.isAbsolute(relPath)) {
    throw new Error(`file is outside the coord root: ${input}`);
  }
  if (!statSync(canonical).isFile()) throw new Error(`path is not a file: ${input}`);
  return relPath.split(path.sep).join("/");
}

/** The file viewer's deny policy blocks this file, so any link to it would fail. */
export class FileDeniedError extends Error {
  constructor(relPath: string, verdict: Extract<DenyVerdict, { denied: true }>) {
    super(`the file viewer will not serve ${relPath}: blocked by policy (${verdict.pattern})`);
    this.name = "FileDeniedError";
  }
}

/**
 * Mint the local browser URL for a file under the dashboard's coord root.
 * HTML defaults to the isolated files origin so scripts and relative assets
 * work. Other files default to the dashboard viewer. Throws FileDeniedError
 * when the viewer's own policy blocks the file, and FilesConfigError when that
 * policy is unreadable, because the viewer then serves nothing.
 */
export function mintLocalFileUrl(input: string, options: LocalFileUrlOptions): LocalFileUrl {
  const relPath = canonicalRepoPath(input, options.coordRoot);
  const verdict = evaluateDeny(relPath, loadFilesConfig(options.coordRoot));
  if (verdict.denied) throw new FileDeniedError(relPath, verdict);
  const requestedMode = options.mode ?? "auto";
  const mode = requestedMode === "auto" ? (isHtmlPath(relPath) ? "raw" : "viewer") : requestedMode;
  const url =
    mode === "raw"
      ? localFilesOriginUrl(relPath, options.port)
      : localFileViewerUrl(relPath, options.port);
  return { url, relPath, mode };
}

/**
 * The file's URL on a live tunnel whose public address still exists. A tunnel
 * whose address is gone is skipped, since its link could never open. An address
 * that could not be confirmed is still used, with a warning.
 */
export async function reachableTunnelFileUrl(
  local: LocalFileUrl,
  port: number,
  states: TunnelState[],
  options: {
    warn: (message: string) => void;
    checkAddress?: (state: TunnelState) => Promise<PublicAddressCheck>;
    processAlive?: ProcessAliveCheck;
  },
): Promise<string> {
  const checkAddress = options.checkAddress ?? ((state) => checkPublicAddress(state));
  const live = states.filter(
    (state) => tunnelTargetPort(state) === port && isTunnelStateLive(state, options.processAlive),
  );
  const checked = await Promise.all(
    live.map(async (state) => ({ state, check: await checkAddress(state) })),
  );
  const gone = checked.filter(({ check }) => check.state === "gone").map(({ state }) => state);
  const usable = checked.filter(({ check }) => check.state !== "gone");
  let url: string;
  try {
    url = tunnelFileUrl(
      local,
      port,
      usable.map(({ state }) => state),
      options.processAlive,
    );
  } catch (error) {
    if (!(error instanceof TunnelLinkError) || gone.length === 0) throw error;
    const names = gone.map((state) => `[${state.name}] ${state.url}`).join(", ");
    throw new TunnelLinkError(
      `${error.message}; the public address of a running tunnel no longer exists: ${names}`,
      `${error.hint}. Stop a tunnel whose address is gone before reusing its name`,
    );
  }
  const chosen = usable.find(({ state }) => new URL(state.url).origin === new URL(url).origin);
  if (chosen && chosen.check.state !== "answers") {
    options.warn(`this link may not open: tunnel [${chosen.state.name}]: ${chosen.check.detail}`);
  }
  return url;
}

/**
 * Verify the dashboard, starting it first when it does not answer and the
 * project names a start command (`files.start_command`). Only an unreachable
 * dashboard triggers a start; a dashboard for another repository, or one that
 * cannot report its identity, is reported as before.
 */
export async function verifyOrStartDashboard(
  coordRoot: string,
  port: number,
  options: { start: boolean; onProgress?: (message: string) => void },
  fetchImpl: DashboardRootFetch = fetch,
): Promise<void> {
  try {
    await verifyDashboardRoot(coordRoot, port, fetchImpl);
    return;
  } catch (error) {
    if (!(error instanceof DashboardRootError) || error.code !== "dashboard_unreachable")
      throw error;
    if (!options.start) throw error;
    let config: ReturnType<typeof readViewerStartConfig>;
    try {
      config = readViewerStartConfig(coordRoot);
    } catch (configError) {
      if (configError instanceof ViewerStartConfigError) {
        throw new DashboardRootError("dashboard_unreachable", error.message, configError.message);
      }
      throw configError;
    }
    if (!config) throw error;
    try {
      await ensureViewerStarted({
        coordRoot,
        config,
        onProgress: options.onProgress,
        probe: async () => {
          try {
            await verifyDashboardRoot(coordRoot, port, fetchImpl);
            return { kind: "ready" };
          } catch (probeError) {
            if (
              probeError instanceof DashboardRootError &&
              probeError.code !== "dashboard_root_mismatch"
            ) {
              return { kind: "waiting", message: probeError.message };
            }
            return { kind: "fatal", error: probeError as Error };
          }
        },
      });
    } catch (startError) {
      if (startError instanceof ViewerStartError) {
        throw new DashboardRootError(
          "dashboard_unreachable",
          `${error.message}; ${startError.message}`,
          startError.hint,
        );
      }
      throw startError;
    }
  }
}

export function registerFilesCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  const files = program
    .command("files")
    .description("Mint browser links for files served by the local dashboard");

  files
    .command("url")
    .description("Mint the local browser URL for a repo file")
    .argument("<path>", "Repo-relative path, or an absolute path inside the coord root")
    .option("-p, --port <port>", `Dashboard port (default ${DEFAULT_WEB_PORT})`)
    .option("--coord-root <dir>", "Override the coord root")
    .option("--raw", "Use the isolated files origin, regardless of extension")
    .option("--viewer", "Use the dashboard file viewer, regardless of extension")
    .option("--no-verify", "Mint without checking the running dashboard's repository identity")
    .option("--no-start", "Do not run files.start_command when the dashboard is not running")
    .option(
      "--tunnel",
      "Print the file's URL on a live tunnel instead of localhost (HTML uses a files-origin tunnel); automatic when operator presence is mobile",
    )
    .option("--local", "Force a localhost URL even when operator presence is mobile")
    .action(
      async (
        filePath: string,
        opts: {
          port?: string;
          coordRoot?: string;
          raw?: boolean;
          viewer?: boolean;
          verify?: boolean;
          start?: boolean;
          tunnel?: boolean;
          local?: boolean;
        },
      ) => {
        if (opts.raw && opts.viewer) {
          emit.error({
            code: "conflicting_url_modes",
            message: "--raw and --viewer cannot be used together",
          });
          emit.setExitCode(1);
          return;
        }
        if (opts.tunnel && opts.local) {
          emit.error({
            code: "conflicting_url_modes",
            message: "--tunnel and --local cannot be used together",
          });
          emit.setExitCode(1);
          return;
        }
        const coordRoot =
          opts.coordRoot ??
          context?.resolveCoordRoot?.() ??
          context?.repoRoot ??
          resolveCoordRoot(process.cwd()) ??
          process.cwd();
        let port: number;
        try {
          port = resolveWebPort(opts.port, coordRoot);
        } catch (error) {
          emit.error({
            code: "invalid_web_port",
            message: error instanceof Error ? error.message : "invalid web port",
            hint: `Use an integer from 1024 through 65535; the default is ${DEFAULT_WEB_PORT}.`,
          });
          emit.setExitCode(1);
          return;
        }
        try {
          const result = mintLocalFileUrl(filePath, {
            coordRoot,
            port,
            mode: opts.raw ? "raw" : opts.viewer ? "viewer" : "auto",
          });
          if (opts.verify !== false) {
            await verifyOrStartDashboard(coordRoot, port, {
              start: opts.start !== false,
              onProgress: (message) => emit.log(message, "info"),
            });
          }
          const useTunnel =
            opts.tunnel === true || (opts.local !== true && readPresence().state === "mobile");
          const url = useTunnel
            ? await reachableTunnelFileUrl(result, port, listStates(coordRoot), {
                warn: (message) => emit.log(message, "warn"),
              })
            : result.url;
          emit.text(`${url}\n`);
        } catch (error) {
          if (error instanceof FileDeniedError) {
            emit.error({
              code: "file_denied",
              message: error.message,
              hint: "No link to this file would open, so none was printed. Show its contents another way.",
            });
            emit.setExitCode(1);
            return;
          }
          if (error instanceof FilesConfigError) {
            emit.error({
              code: "files_config_error",
              message: error.message,
              hint: "The file viewer serves nothing until the files section of .harnery/config.jsonc is valid.",
            });
            emit.setExitCode(1);
            return;
          }
          if (error instanceof TunnelLinkError) {
            emit.error({ code: "no_tunnel_for_file", message: error.message, hint: error.hint });
            emit.setExitCode(1);
            return;
          }
          if (error instanceof DashboardRootError) {
            emit.error({ code: error.code, message: error.message, hint: error.hint });
            emit.setExitCode(1);
            return;
          }
          emit.error({
            code: "invalid_local_file",
            message: error instanceof Error ? error.message : "invalid local file path",
            hint: "Pass an existing file inside the dashboard coord root.",
          });
          emit.setExitCode(1);
        }
      },
    );
}
