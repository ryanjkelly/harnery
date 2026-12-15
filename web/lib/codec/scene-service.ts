/**
 * Process-wide Codec scene service.
 *
 * One dashboard process may have several Codec tabs open. They share one
 * scene builder, one set of filesystem watchers, and one refresh timer. The
 * singleton lives on globalThis so Next development route bundles and HMR do
 * not accidentally create a service per route or per module instance.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";

import type { CodecScene } from "./contracts";
import { buildScene, eventsFilePaths } from "./scene-source";

const SCENE_REFRESH_MS = 5_000;
// Source files can stay unchanged while a panel crosses a freshness or
// retention boundary. Reproject periodically even with connected subscribers.
const SCENE_MAX_AGE_MS = 30_000;
const GLOBAL_SERVICE_KEY = "__harneryCodecSceneServiceV1" as const;

interface CodecSceneSubscriber {
  ready: boolean;
  onScene: (scene: CodecScene) => void;
  onStale: () => void;
}

interface CodecSceneServiceState {
  scene?: CodecScene;
  signature: string;
  builtAtMs: number;
  buildStartedAtMs: number;
  building?: Promise<CodecScene>;
  dirty: boolean;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  watchers: fs.FSWatcher[];
  subscribers: Set<CodecSceneSubscriber>;
  sourceSignature?: string;
  checkedAtMs: number;
  build: () => Promise<CodecScene>;
  eventPaths: () => string[];
  fingerprint: (paths: string[]) => string;
  watch: typeof fs.watch;
  refreshMs: number;
  maxAgeMs: number;
}

export interface CodecSceneConnection {
  snapshot: CodecScene;
  close: () => void;
}

export interface CodecSceneService {
  getScene: () => Promise<CodecScene>;
  connect: (
    onScene: (scene: CodecScene) => void,
    onStale: () => void,
  ) => Promise<CodecSceneConnection>;
  refresh: () => Promise<CodecScene>;
  close: () => void;
}

export interface CodecSceneServiceOptions {
  build?: () => Promise<CodecScene>;
  eventPaths?: () => string[];
  fingerprint?: (paths: string[]) => string;
  watch?: typeof fs.watch;
  refreshMs?: number;
  maxAgeMs?: number;
}

function freshState(options: CodecSceneServiceOptions): CodecSceneServiceState {
  return {
    signature: "",
    builtAtMs: 0,
    checkedAtMs: 0,
    buildStartedAtMs: 0,
    dirty: false,
    pendingTimer: null,
    pollTimer: null,
    watchers: [],
    subscribers: new Set(),
    build: options.build ?? buildScene,
    eventPaths: options.eventPaths ?? eventsFilePaths,
    fingerprint: options.fingerprint ?? codecSourceFingerprint,
    watch: options.watch ?? fs.watch,
    refreshMs: options.refreshMs ?? SCENE_REFRESH_MS,
    maxAgeMs: options.maxAgeMs ?? SCENE_MAX_AGE_MS,
  };
}

/**
 * Cheap change token for the files a scene consumes. Directories contribute
 * one metadata row per direct child so an append to an existing live-display
 * file is visible even when the directory's own mtime does not change.
 */
export function codecSourceFingerprint(paths: string[]): string {
  const parts: string[] = [];
  for (const sourcePath of paths) {
    try {
      const sourceStat = fs.statSync(sourcePath);
      if (!sourceStat.isDirectory()) {
        parts.push(
          `${sourcePath}\0${sourceStat.dev}\0${sourceStat.ino}\0${sourceStat.size}\0${sourceStat.mtimeMs}`,
        );
        continue;
      }
      const names = fs.readdirSync(sourcePath).sort();
      parts.push(`${sourcePath}\0directory\0${names.length}\0${sourceStat.mtimeMs}`);
      for (const name of names) {
        try {
          const child = fs.statSync(`${sourcePath}/${name}`);
          parts.push(`${name}\0${child.dev}\0${child.ino}\0${child.size}\0${child.mtimeMs}`);
        } catch {
          parts.push(`${name}\0unreadable`);
        }
      }
    } catch {
      parts.push(`${sourcePath}\0missing`);
    }
  }
  return parts.join("\n");
}

/** The stream and conditional snapshot requests agree on visible changes.
 * Projection time alone is not a change, but a freshness transition is. */
const sceneTags = new WeakMap<CodecScene, string>();
export function codecSceneTag(scene: CodecScene): string {
  const cached = sceneTags.get(scene);
  if (cached) return cached;
  const stable = {
    ...scene,
    generated_at: undefined,
    freshness: { ...scene.freshness, observed_at: undefined },
    team_ambience: { ...scene.team_ambience, observed_at: undefined },
  };
  const digest = createHash("sha256").update(JSON.stringify(stable)).digest("base64url");
  const tag = `W/"${digest}"`;
  sceneTags.set(scene, tag);
  return tag;
}

function notifyStale(state: CodecSceneServiceState): void {
  for (const subscriber of state.subscribers) {
    if (!subscriber.ready) continue;
    try {
      subscriber.onStale();
    } catch {
      // A disconnected client must not interrupt the remaining subscribers.
    }
  }
}

function scheduleBuild(state: CodecSceneServiceState): void {
  if (state.pendingTimer) return;
  const lastRefreshAtMs = Math.max(state.builtAtMs, state.buildStartedAtMs);
  const wait = Math.max(0, state.refreshMs - (Date.now() - lastRefreshAtMs));
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    void currentScene(state).catch(() => {
      // Subscribers received a stale signal. The next watcher or poll retries.
    });
  }, wait);
}

function markDirtyAndSchedule(state: CodecSceneServiceState): void {
  state.dirty = true;
  scheduleBuild(state);
}

async function rebuildScene(
  state: CodecSceneServiceState,
  sourceSignature?: string,
): Promise<CodecScene> {
  if (state.building) return state.building;

  state.buildStartedAtMs = Date.now();
  state.dirty = false;
  const build = async () => {
    state.sourceSignature = sourceSignature ?? state.fingerprint(state.eventPaths());
    state.checkedAtMs = Date.now();
    return state.build();
  };
  const pending = build()
    .then((scene) => {
      const signature = codecSceneTag(scene);
      const changed = signature !== state.signature;
      state.scene = scene;
      state.signature = signature;
      state.builtAtMs = Date.now();
      if (changed) {
        for (const subscriber of state.subscribers) {
          if (!subscriber.ready) continue;
          try {
            subscriber.onScene(scene);
          } catch {
            // Client delivery is independent of whether the scene built.
          }
        }
      }
      return scene;
    })
    .catch((error: unknown) => {
      state.sourceSignature = undefined;
      // A reconnect must retry the failed read instead of blessing the last
      // good snapshot as live. Also re-emit it if recovery is unchanged.
      state.scene = undefined;
      state.signature = "";
      notifyStale(state);
      throw error;
    })
    .finally(() => {
      state.building = undefined;
      if (state.dirty && state.subscribers.size > 0) {
        scheduleBuild(state);
      }
    });
  state.building = pending;
  return pending;
}

async function currentScene(
  state: CodecSceneServiceState,
  firstConnection = false,
): Promise<CodecScene> {
  if (state.building) return state.building;
  const now = Date.now();
  if (state.scene && !state.dirty && now - state.builtAtMs < state.maxAgeMs) {
    // No watchers run between connections. Check the gap before sending a
    // snapshot, and use the same cheap metadata check for poll-only clients.
    if (
      firstConnection ||
      (!state.subscribers.size && now - state.checkedAtMs >= state.refreshMs)
    ) {
      const signature = state.fingerprint(state.eventPaths());
      state.checkedAtMs = now;
      if (signature !== state.sourceSignature) return rebuildScene(state, signature);
    }
    return state.scene;
  }
  return rebuildScene(state);
}

function startService(state: CodecSceneServiceState): void {
  if (state.pollTimer) return;

  for (const filePath of state.eventPaths()) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const watcher = state.watch(filePath, () => markDirtyAndSchedule(state));
      watcher.on("error", () => {
        notifyStale(state);
        watcher.close();
        state.watchers = state.watchers.filter((candidate) => candidate !== watcher);
      });
      state.watchers.push(watcher);
    } catch {
      notifyStale(state);
    }
  }

  state.pollTimer = setInterval(() => {
    const sourceSignature = state.fingerprint(state.eventPaths());
    if (
      sourceSignature !== state.sourceSignature ||
      (!state.building && Date.now() - state.builtAtMs >= state.maxAgeMs)
    ) {
      markDirtyAndSchedule(state);
    }
  }, state.refreshMs);
}

function stopService(state: CodecSceneServiceState): void {
  if (state.subscribers.size > 0) return;
  for (const watcher of state.watchers.splice(0)) watcher.close();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (state.pendingTimer) clearTimeout(state.pendingTimer);
  state.pendingTimer = null;
}

function closeService(state: CodecSceneServiceState): void {
  state.subscribers.clear();
  stopService(state);
}

/** Build an isolated service. Runtime uses one global instance; tests can
 * inject a deterministic builder without touching the filesystem. */
export function createCodecSceneService(options: CodecSceneServiceOptions = {}): CodecSceneService {
  const state = freshState(options);
  return {
    getScene: () => currentScene(state),
    refresh: () => rebuildScene(state),
    close: () => closeService(state),
    async connect(onScene, onStale) {
      const subscriber: CodecSceneSubscriber = { ready: false, onScene, onStale };
      state.subscribers.add(subscriber);
      try {
        startService(state);
        const snapshot = await currentScene(state, state.subscribers.size === 1);
        subscriber.ready = true;
        let closed = false;
        return {
          snapshot,
          close() {
            if (closed) return;
            closed = true;
            state.subscribers.delete(subscriber);
            stopService(state);
          },
        };
      } catch (error) {
        state.subscribers.delete(subscriber);
        stopService(state);
        throw error;
      }
    },
  };
}

function sharedService(): CodecSceneService {
  const processGlobal = globalThis as typeof globalThis & {
    [GLOBAL_SERVICE_KEY]?: CodecSceneService;
  };
  processGlobal[GLOBAL_SERVICE_KEY] ??= createCodecSceneService();
  return processGlobal[GLOBAL_SERVICE_KEY];
}

/** Return one coalesced scene for server-rendered pages and polling fallback. */
export async function getSharedCodecScene(): Promise<CodecScene> {
  return sharedService().getScene();
}

/** Join the singleton live scene service. Every connection gets one snapshot;
 * later changed scenes are multicast from the shared builder. */
export async function connectSharedCodecScene(
  onScene: (scene: CodecScene) => void,
  onStale: () => void,
): Promise<CodecSceneConnection> {
  return sharedService().connect(onScene, onStale);
}
