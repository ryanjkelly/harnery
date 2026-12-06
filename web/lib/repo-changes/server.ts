/**
 * Process-wide repo-changes watcher for the dashboard. Stored on globalThis
 * so every route bundle in the Next server shares one watcher and one
 * history buffer.
 */
import { readEventV3ActiveTailV3 } from "../../../src/core/events/v3/reader";
import { coordRoot, historyNameForInstance, readAgents } from "../coord-reader";
import { RepoChangeWatcher } from "./watcher";

const GLOBAL_KEY = Symbol.for("harnery.web.repoChangeWatcher");
const LEDGER_TAIL_BYTES = 4 * 1024 * 1024;
const NAME_TTL_MS = 10_000;

let names: { at: number; map: Map<string, string> } | null = null;

function resolveName(instanceId: string): string | undefined {
  const now = Date.now();
  if (!names || now - names.at > NAME_TTL_MS) {
    const map = new Map<string, string>();
    try {
      const snapshot = readAgents();
      for (const heartbeat of [...snapshot.active, ...snapshot.stale]) {
        map.set(heartbeat.instance_id, heartbeat.name);
      }
    } catch {
      // Names are presentation only.
    }
    names = { at: now, map };
  }
  return names.map.get(instanceId) ?? historyNameForInstance(instanceId);
}

function readLedgerTail(root: string): string {
  const tail = readEventV3ActiveTailV3(root, LEDGER_TAIL_BYTES);
  if (tail.status !== "read") return "";
  const text = tail.bytes.toString("utf8");
  if (tail.start === 0) return text;
  const firstNewline = text.indexOf("\n");
  return firstNewline < 0 ? "" : text.slice(firstNewline + 1);
}

/** The shared watcher, started on first use. */
export function repoChangeWatcher(): RepoChangeWatcher {
  const store = globalThis as typeof globalThis & { [GLOBAL_KEY]?: RepoChangeWatcher };
  let watcher = store[GLOBAL_KEY];
  if (!watcher) {
    const root = coordRoot();
    watcher = new RepoChangeWatcher(root, {
      resolveName,
      readLedgerTail: () => readLedgerTail(root),
    });
    store[GLOBAL_KEY] = watcher;
  }
  void watcher.start();
  return watcher;
}
