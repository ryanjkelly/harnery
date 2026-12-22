import { encodedRepoPath, encodeLinkSafeComponent, FILES_ORIGIN_HOST } from "../local-file-url.ts";
import { isPathAllowed } from "./path-scope.ts";
import {
  isTunnelStateLive,
  type ProcessAliveCheck,
  type TunnelState,
  tunnelTargetPort,
} from "./state.ts";

export type LocalFileUrlMode = "auto" | "raw" | "viewer";

export interface LocalFileUrl {
  url: string;
  relPath: string;
  mode: Exclude<LocalFileUrlMode, "auto">;
}

/** HTML renders only on the isolated files origin; the viewer shows its source. */
export function isHtmlPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

export class TunnelLinkError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "TunnelLinkError";
  }
}

function vhostName(vhost: string): string {
  return vhost.replace(/:\d+$/, "").toLowerCase();
}

function newestFirst(states: TunnelState[]): TunnelState[] {
  return [...states].sort((a, b) => b.started_at.localeCompare(a.started_at));
}

/**
 * Turn a minted local URL into the same file's URL on a live tunnel.
 *
 * HTML needs a tunnel in front of the isolated files origin (its vhost is
 * FILES_ORIGIN_HOST), because only that origin renders the page and serves its
 * relative assets; a dashboard tunnel can only show the viewer, which displays
 * HTML as source. Other files need a dashboard tunnel that serves the viewer.
 * In both cases the tunnel's path scope must forward the request, or its gate
 * would refuse the link, so a tunnel that does not cover the file is skipped.
 */
export function tunnelFileUrl(
  local: LocalFileUrl,
  port: number,
  states: TunnelState[],
  processAlive?: ProcessAliveCheck,
): string {
  const live = states.filter(
    (state) => tunnelTargetPort(state) === port && isTunnelStateLive(state, processAlive),
  );
  if (local.mode === "raw") {
    const path = `/${encodedRepoPath(local.relPath)}`;
    const tunnel = newestFirst(live).find(
      (state) =>
        vhostName(state.vhost) === FILES_ORIGIN_HOST && isPathAllowed(path, state.allow_paths),
    );
    if (tunnel) return `${tunnel.url.replace(/\/+$/, "")}${path}`;
    const folder = local.relPath.includes("/")
      ? `/${local.relPath.slice(0, local.relPath.lastIndexOf("/"))}`
      : "/";
    throw new TunnelLinkError(
      `no live tunnel serves the files origin for /${local.relPath}`,
      `Start one scoped to the page's folder, for example: tunnel up --name pages --target 127.0.0.1:${port} --vhost ${FILES_ORIGIN_HOST} --allow-path ${folder}`,
    );
  }
  const tunnel = newestFirst(live).find(
    (state) =>
      vhostName(state.vhost) !== FILES_ORIGIN_HOST &&
      ["/files", "/api/file", "/_next"].every((path) => isPathAllowed(path, state.allow_paths)),
  );
  if (tunnel) {
    return `${tunnel.url.replace(/\/+$/, "")}/files?path=${encodeLinkSafeComponent(local.relPath)}`;
  }
  throw new TunnelLinkError(
    `no live tunnel serves the dashboard file viewer on port ${port}`,
    `Start one, for example: tunnel up --name files --target 127.0.0.1:${port} --allow-path /files --allow-path /api/file --allow-path /_next`,
  );
}
