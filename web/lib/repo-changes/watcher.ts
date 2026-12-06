/**
 * Live repo-changes watcher behind the `/changes` page.
 *
 * Watches every directory that holds a non-ignored file in the project's Git
 * repository and its initialized submodules (one non-recursive `fs.watch`
 * per directory, so ignored trees such as `node_modules/` cost nothing).
 * Each save produces one change record: a unified diff against the content
 * this watcher last saw for that file. A file the watcher has not seen since
 * it started is compared with the commit that was checked out when the
 * watcher started; files already modified at that moment are read at start,
 * so their first diff shows only the new save.
 *
 * History is in memory only and starts over when the dashboard restarts.
 * Contents of secret-looking paths are never read (see `rules.ts`).
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type FSWatcher, existsSync, lstatSync, readdirSync, readFileSync, watch } from "node:fs";
import path from "node:path";

import { matchWriteIntent, parseWriteIntents, type WriteIntent } from "./attribution";
import { buildFilePatch, FULL_LINE_LIMIT, type FilePatch } from "./patch";
import {
  isExcludedPath,
  isSkippedDirName,
  looksBinary,
  MAX_FILE_BYTES,
  normalizeRelPath,
} from "./rules";

export type ChangeKind = "added" | "modified" | "deleted";

export interface ChangeAgent {
  name: string;
  instanceId: string;
  tool: string | null;
}

export interface RepoChange {
  /** Monotonic per watcher boot; clients use it to dedupe and resume. */
  seq: number;
  id: string;
  /** ISO time the save was processed. */
  at: string;
  /** Project-relative path. */
  path: string;
  /** Project-relative repository root that owns the file ("" = project root). */
  repo: string;
  kind: ChangeKind;
  patch: FilePatch;
  agent: ChangeAgent | null;
}

export interface WatcherStatus {
  state: "idle" | "starting" | "watching" | "failed";
  boot: string;
  startedAt: string | null;
  repos: string[];
  dirs: number;
  /** True when the directory cap stopped the watcher from covering every directory. */
  capped: boolean;
  error?: string;
}

export interface FullDiffResult {
  path: string;
  kind: ChangeKind | "unchanged";
  patch: FilePatch;
}

export interface RepoChangeWatcherOptions {
  bufferSize?: number;
  debounceMs?: number;
  maxDirs?: number;
  /** Byte budget for remembered file contents (oldest dropped first). */
  baselineBytes?: number;
  /** Resolve an agent instance id to its display name. */
  resolveName?: (instanceId: string) => string | undefined;
  /** Read raw NDJSON text of recent ledger events, for attribution. */
  readLedgerTail?: () => string;
}

interface RepoInfo {
  /** Project-relative root ("" = project root). */
  rel: string;
  abs: string;
  /** Commit checked out when the watcher started, or null for an empty repo. */
  baseRev: string | null;
}

const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function git(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { encoding: "buffer", maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function splitZ(buffer: Buffer): string[] {
  return buffer
    .toString("utf8")
    .split("\0")
    .filter((part) => part.length > 0);
}

function joinRel(base: string, child: string): string {
  return base ? `${base}/${child}` : child;
}

/** Decode file bytes as text, or null when binary or too large. */
function decodeText(bytes: Buffer): string | null {
  if (bytes.length > MAX_FILE_BYTES || looksBinary(bytes)) return null;
  return bytes.toString("utf8");
}

/** A Map with byte accounting that drops its oldest entries past a budget. */
class BaselineCache {
  private readonly map = new Map<string, string | null>();
  private bytes = 0;
  constructor(private readonly budget: number) {}

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): string | null | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) ?? null;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: string | null): void {
    this.delete(key);
    this.map.set(key, value);
    this.bytes += value?.length ?? 0;
    for (const [oldest, content] of this.map) {
      if (this.bytes <= this.budget || oldest === key) break;
      this.map.delete(oldest);
      this.bytes -= content?.length ?? 0;
    }
  }

  delete(key: string): void {
    if (!this.map.has(key)) return;
    this.bytes -= this.map.get(key)?.length ?? 0;
    this.map.delete(key);
  }
}

export class RepoChangeWatcher {
  readonly root: string;
  private readonly bufferSize: number;
  private readonly debounceMs: number;
  private readonly maxDirs: number;
  private readonly resolveName: (instanceId: string) => string | undefined;
  private readonly readLedgerTail: () => string;

  private status: WatcherStatus;
  private ready: Promise<void> | null = null;
  private repos: RepoInfo[] = [];
  private readonly known = new Set<string>();
  private readonly ignoreCache = new Map<string, boolean>();
  private readonly baseline: BaselineCache;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private queue: Promise<void> = Promise.resolve();
  private readonly buffer: RepoChange[] = [];
  private seq = 0;
  private readonly listeners = new Set<(change: RepoChange) => void>();
  private intentCache: { at: number; intents: WriteIntent[] } | null = null;

  constructor(root: string, opts: RepoChangeWatcherOptions = {}) {
    this.root = path.resolve(root);
    this.bufferSize = opts.bufferSize ?? 200;
    this.debounceMs = opts.debounceMs ?? 250;
    this.maxDirs = opts.maxDirs ?? 50_000;
    this.baseline = new BaselineCache(opts.baselineBytes ?? 128 * 1024 * 1024);
    this.resolveName = opts.resolveName ?? (() => undefined);
    this.readLedgerTail = opts.readLedgerTail ?? (() => "");
    this.status = {
      state: "idle",
      boot: randomUUID(),
      startedAt: null,
      repos: [],
      dirs: 0,
      capped: false,
    };
  }

  /** Start watching once; later calls return the same promise. */
  start(): Promise<void> {
    if (!this.ready) {
      this.status = { ...this.status, state: "starting", startedAt: new Date().toISOString() };
      this.ready = this.initialize().catch((error: unknown) => {
        this.status = {
          ...this.status,
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      });
    }
    return this.ready;
  }

  /** Stop every directory watch and pending timer. */
  close(): void {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.listeners.clear();
  }

  getStatus(): WatcherStatus {
    return { ...this.status, dirs: this.watchers.size };
  }

  /** Changes newer than `afterSeq`, oldest first. */
  snapshot(afterSeq = 0): RepoChange[] {
    return this.buffer.filter((change) => change.seq > afterSeq);
  }

  latestSeq(): number {
    return this.seq;
  }

  subscribe(listener: (change: RepoChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves when every queued save has been processed (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.debounceMs + 10));
    }
    await this.queue;
  }

  /** The file's whole diff against the currently checked-out commit. */
  async fullDiff(rawPath: string): Promise<FullDiffResult | { error: string; status: number }> {
    const rel = normalizeRelPath(rawPath);
    if (!rel) return { error: "invalid path", status: 400 };
    if (isExcludedPath(rel)) return { error: "path is not shown in the changes feed", status: 403 };
    await this.start();
    const repo = this.ownerRepo(rel);
    if (!repo) return { error: "path is outside the watched repositories", status: 404 };
    if (!this.known.has(rel) && (await this.isIgnored(rel))) {
      return { error: "path is ignored by Git", status: 403 };
    }
    const current = this.readCurrent(rel);
    if (current === "skip") return { error: "binary or oversized file", status: 415 };
    let head: string | null = null;
    try {
      const bytes = await git(repo.abs, ["show", `HEAD:./${this.repoRelative(rel, repo)}`]);
      head = decodeText(bytes);
    } catch {
      head = null;
    }
    const patch = buildFilePatch(head, current, { lineLimit: FULL_LINE_LIMIT });
    const kind: FullDiffResult["kind"] =
      head === current
        ? "unchanged"
        : head === null
          ? "added"
          : current === null
            ? "deleted"
            : "modified";
    return { path: rel, kind, patch };
  }

  // ── startup ──────────────────────────────────────────────────────────

  private async initialize(): Promise<void> {
    this.repos = await this.discoverRepos();
    const dirs = new Set<string>([""]);
    for (const repo of this.repos) {
      const files = splitZ(
        await git(repo.abs, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
      );
      for (const file of files) {
        const rel = joinRel(repo.rel, file);
        if (this.repos.some((other) => other.rel === rel)) continue; // submodule gitlink
        if (isExcludedPath(rel)) continue;
        this.known.add(rel);
        let dir = path.posix.dirname(rel);
        while (dir !== "." && !dirs.has(dir)) {
          dirs.add(dir);
          dir = path.posix.dirname(dir);
        }
      }
      await this.seedDirtyFiles(repo);
    }
    for (const dir of dirs) {
      if (this.watchers.size >= this.maxDirs) {
        this.status.capped = true;
        break;
      }
      this.watchDir(dir);
    }
    this.status = {
      ...this.status,
      state: "watching",
      repos: this.repos.map((repo) => repo.rel),
    };
  }

  private async discoverRepos(): Promise<RepoInfo[]> {
    await git(this.root, ["rev-parse", "--git-dir"]);
    const repos: RepoInfo[] = [{ rel: "", abs: this.root, baseRev: await this.headRev(this.root) }];
    let listing = "";
    try {
      listing = (await git(this.root, ["submodule", "status", "--recursive"])).toString("utf8");
    } catch {
      listing = "";
    }
    for (const line of listing.split("\n")) {
      if (line.length < 2 || line[0] === "-") continue; // uninitialized
      const [, subPath] = line.slice(1).trim().split(/\s+/);
      const rel = normalizeRelPath(subPath);
      if (!rel) continue;
      const abs = path.join(this.root, rel);
      if (!existsSync(abs)) continue;
      repos.push({ rel, abs, baseRev: await this.headRev(abs) });
    }
    // Longest root first, so ownership lookups find the innermost repo.
    return repos.sort((a, b) => b.rel.length - a.rel.length);
  }

  private async headRev(cwd: string): Promise<string | null> {
    try {
      return (await git(cwd, ["rev-parse", "--verify", "HEAD"])).toString("utf8").trim();
    } catch {
      return null;
    }
  }

  /** Remember the current content of files already modified at start. */
  private async seedDirtyFiles(repo: RepoInfo): Promise<void> {
    let tokens: string[];
    try {
      tokens = splitZ(
        await git(repo.abs, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=all",
        ]),
      );
    } catch {
      return;
    }
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      const code = token.slice(0, 2);
      const rel = joinRel(repo.rel, token.slice(3));
      if (code.includes("R") || code.includes("C")) i += 1; // skip the source path
      if (isExcludedPath(rel)) continue;
      const current = this.readCurrent(rel);
      if (current !== "skip") this.baseline.set(rel, current);
    }
  }

  // ── watching ─────────────────────────────────────────────────────────

  private watchDir(dirRel: string): void {
    const abs = path.join(this.root, dirRel);
    if (this.watchers.has(abs)) return;
    try {
      const watcher = watch(abs, { persistent: false }, (_type, filename) => {
        if (typeof filename !== "string" || filename.length === 0) return;
        this.schedule(joinRel(dirRel, filename.replace(/\\/g, "/")));
      });
      watcher.on("error", () => {
        watcher.close();
        this.watchers.delete(abs);
      });
      this.watchers.set(abs, watcher);
    } catch {
      // The directory vanished between listing and watching.
    }
  }

  private unwatchTree(dirRel: string): void {
    const abs = path.join(this.root, dirRel);
    for (const [watched, watcher] of this.watchers) {
      if (watched === abs || watched.startsWith(`${abs}${path.sep}`)) {
        watcher.close();
        this.watchers.delete(watched);
      }
    }
  }

  private schedule(rel: string): void {
    if (isExcludedPath(rel)) return;
    const existing = this.pending.get(rel);
    if (existing) clearTimeout(existing);
    this.pending.set(
      rel,
      setTimeout(() => {
        this.pending.delete(rel);
        this.queue = this.queue.then(() => this.process(rel)).catch(() => undefined);
      }, this.debounceMs),
    );
  }

  private async addDirTree(dirRel: string): Promise<void> {
    const stack = [dirRel];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (this.watchers.size >= this.maxDirs) {
        this.status.capped = true;
        return;
      }
      if (isSkippedDirName(path.posix.basename(current)) || isExcludedPath(`${current}/x`))
        continue;
      if (await this.isIgnored(`${current}/`)) continue;
      this.watchDir(current);
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(path.join(this.root, current), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const child = joinRel(current, entry.name);
        if (entry.isDirectory()) stack.push(child);
        else if (entry.isFile()) this.schedule(child);
      }
    }
  }

  // ── processing one save ──────────────────────────────────────────────

  private async process(rel: string): Promise<void> {
    const abs = path.join(this.root, rel);
    let stat: import("node:fs").Stats | null = null;
    try {
      stat = lstatSync(abs);
    } catch {
      stat = null;
    }
    if (stat?.isDirectory()) {
      if (!this.watchers.has(abs)) await this.addDirTree(rel);
      return;
    }
    if (stat?.isSymbolicLink()) return;
    if (!stat && this.watchers.has(abs)) {
      this.unwatchTree(rel);
      return;
    }
    if (!this.ownerRepo(rel)) return;
    if (!this.known.has(rel)) {
      if (!stat && !this.baseline.has(rel)) return; // a temp file that came and went
      if (stat && (await this.isIgnored(rel))) return;
    }

    const current = this.readCurrent(rel);
    if (current === "skip") {
      this.baseline.delete(rel);
      return;
    }
    const before = await this.baselineFor(rel);
    if (before === current) return;

    if (current === null) this.known.delete(rel);
    else this.known.add(rel);
    this.baseline.set(rel, current);

    const changedAt = Date.now();
    const repo = this.ownerRepo(rel) as RepoInfo;
    const change: RepoChange = {
      seq: ++this.seq,
      id: randomUUID(),
      at: new Date(changedAt).toISOString(),
      path: rel,
      repo: repo.rel,
      kind: before === null ? "added" : current === null ? "deleted" : "modified",
      patch: buildFilePatch(before, current),
      agent: this.attribute(rel, changedAt),
    };
    this.buffer.push(change);
    if (this.buffer.length > this.bufferSize)
      this.buffer.splice(0, this.buffer.length - this.bufferSize);
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // A broken subscriber must not stop the feed.
      }
    }
  }

  /** Current text content, null when absent, or "skip" for binary/oversized files. */
  private readCurrent(rel: string): string | null | "skip" {
    const abs = path.join(this.root, rel);
    let bytes: Buffer;
    try {
      const stat = lstatSync(abs);
      if (!stat.isFile()) return null;
      if (stat.size > MAX_FILE_BYTES) return "skip";
      bytes = readFileSync(abs);
    } catch {
      return null;
    }
    return decodeText(bytes) ?? "skip";
  }

  private async baselineFor(rel: string): Promise<string | null> {
    const cached = this.baseline.get(rel);
    if (cached !== undefined) return cached;
    const repo = this.ownerRepo(rel);
    if (!repo?.baseRev) return null;
    try {
      const bytes = await git(repo.abs, [
        "show",
        `${repo.baseRev}:./${this.repoRelative(rel, repo)}`,
      ]);
      return decodeText(bytes);
    } catch {
      return null;
    }
  }

  private async isIgnored(rel: string): Promise<boolean> {
    const cached = this.ignoreCache.get(rel);
    if (cached !== undefined) return cached;
    const repo = this.ownerRepo(rel.replace(/\/$/, ""));
    let ignored = true;
    if (repo) {
      try {
        await git(repo.abs, ["check-ignore", "-q", "--", this.repoRelative(rel, repo)]);
        ignored = true;
      } catch (error) {
        // Exit 1 means "not ignored"; any other failure stays ignored (fail closed).
        ignored = (error as { code?: unknown }).code !== 1;
      }
    }
    if (this.ignoreCache.size > 50_000) this.ignoreCache.clear();
    this.ignoreCache.set(rel, ignored);
    return ignored;
  }

  private ownerRepo(rel: string): RepoInfo | undefined {
    return this.repos.find(
      (repo) => repo.rel === "" || rel === repo.rel || rel.startsWith(`${repo.rel}/`),
    );
  }

  private repoRelative(rel: string, repo: RepoInfo): string {
    return repo.rel === "" ? rel : rel.slice(repo.rel.length + 1);
  }

  private attribute(rel: string, changedAt: number): ChangeAgent | null {
    const now = Date.now();
    if (!this.intentCache || now - this.intentCache.at > 750) {
      let intents: WriteIntent[] = [];
      try {
        intents = parseWriteIntents(this.readLedgerTail(), this.root);
      } catch {
        intents = [];
      }
      this.intentCache = { at: now, intents };
    }
    const match = matchWriteIntent(this.intentCache.intents, rel, changedAt);
    if (!match) return null;
    let name: string | undefined;
    try {
      name = this.resolveName(match.instanceId);
    } catch {
      name = undefined;
    }
    return {
      name: name ?? match.instanceId.replace(/^inst_/, "").slice(0, 8),
      instanceId: match.instanceId,
      tool: match.tool,
    };
  }
}
