"use client";

import {
  ArrowDown,
  FileDiff,
  FilePlus2,
  FileX2,
  Loader2,
  Search,
  Trash2,
  WrapText,
} from "lucide-react";
import Link from "next/link";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AgentChip } from "@/components/AgentChip";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import { EmptyState } from "@/components/layout/EmptyState";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import type { DiffHunk, FilePatch } from "@/lib/repo-changes/patch";
import type { ChangeKind, RepoChange, WatcherStatus } from "@/lib/repo-changes/watcher";
import { TONE, type Tone } from "@/lib/tone";
import { useLiveSignal } from "@/lib/useLiveSignal";

/** Changes kept in the browser. */
const CLIENT_LIMIT = 300;
/** Distance from the bottom that still counts as "following". */
const FOLLOW_THRESHOLD_PX = 120;

/** How often a live page double-checks for changes the stream did not deliver. */
const LIVE_CATCH_UP_MS = 4_000;
/** Browser storage key for the word-wrap choice. */
const WRAP_KEY = "harnery.changes.wrap";

/**
 * Where sticky things sit on phones: under the nav bar while it shows
 * (`--nav-offset`, set by the nav bar) and, for card tops, under this
 * page's own bar too (`--changes-bar-h`). Wider screens scroll a panel.
 */
const CARD_TOP_STICKY =
  "sticky top-[calc(var(--nav-offset,0px)+var(--changes-bar-h,0px))] transition-[top] duration-200 motion-reduce:transition-none md:top-0";

const KIND_TONE: Record<ChangeKind, Tone> = { added: "done", modified: "act", deleted: "danger" };
const KIND_LABEL: Record<ChangeKind, string> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
};

function mergeChanges(current: RepoChange[], incoming: RepoChange[]): RepoChange[] {
  if (incoming.length === 0) return current;
  const seen = new Set(current.map((change) => change.seq));
  const merged = [...current];
  for (const change of incoming) if (!seen.has(change.seq)) merged.push(change);
  merged.sort((a, b) => a.seq - b.seq);
  return merged.length > CLIENT_LIMIT ? merged.slice(-CLIENT_LIMIT) : merged;
}

export function ChangesFeed() {
  const [changes, setChanges] = useState<RepoChange[]>([]);
  const [status, setStatus] = useState<WatcherStatus | null>(null);
  const [filter, setFilter] = useState("");
  const [following, setFollowing] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [wrap, setWrap] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  followingRef.current = following;
  const bootRef = useRef<string | null>(null);
  const lastSeqRef = useRef(0);

  const accept = useCallback((incoming: RepoChange[], boot?: string) => {
    if (boot && bootRef.current && boot !== bootRef.current) {
      // The dashboard restarted: its history starts over.
      lastSeqRef.current = 0;
      setChanges([]);
    }
    if (boot) bootRef.current = boot;
    if (incoming.length === 0) return;
    lastSeqRef.current = Math.max(lastSeqRef.current, ...incoming.map((change) => change.seq));
    setChanges((current) => mergeChanges(current, incoming));
    if (!followingRef.current) setUnseen((count) => count + incoming.length);
  }, []);

  const onStatus = useCallback(
    (next: WatcherStatus) => {
      setStatus(next);
      accept([], next.boot);
    },
    [accept],
  );

  const pollSnapshot = useCallback(async () => {
    try {
      const response = await fetch(`/api/repo-changes/list?after=${lastSeqRef.current}`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const body = (await response.json()) as { status: WatcherStatus; changes: RepoChange[] };
      if (bootRef.current && body.status.boot !== bootRef.current) {
        onStatus(body.status);
        const full = await fetch("/api/repo-changes/list", { cache: "no-store" });
        if (full.ok) accept(((await full.json()) as { changes: RepoChange[] }).changes);
        return;
      }
      onStatus(body.status);
      accept(body.changes);
    } catch {
      // The next poll retries.
    }
  }, [accept, onStatus]);

  const live = useLiveSignal({
    streamUrl: "/api/repo-changes",
    versionUrl: "/api/repo-changes/version",
    pollMs: 2_000,
    fetchOnFallbackStart: true,
    onFallbackChange: () => void pollSnapshot(),
    events: {
      ready: (event) => onStatus(JSON.parse(event.data) as WatcherStatus),
      status: (event) => onStatus(JSON.parse(event.data) as WatcherStatus),
      snapshot: (event) => accept((JSON.parse(event.data) as { changes: RepoChange[] }).changes),
      change: (event) => accept([JSON.parse(event.data) as RepoChange]),
      heartbeat: () => undefined,
    },
  });

  // Load the history with a plain request too. A tunnel can pass the stream's
  // small first event yet hold back its large snapshot, which would leave the
  // page "live" but empty. Cards are deduplicated by sequence number.
  useEffect(() => {
    void pollSnapshot();
  }, [pollSnapshot]);

  // A tunnel can also hold back later stream events while the stream still
  // looks live, so catch up with a small request every few seconds. Polling
  // mode already fetches on its own.
  useEffect(() => {
    if (live !== "live") return;
    const timer = window.setInterval(() => void pollSnapshot(), LIVE_CATCH_UP_MS);
    return () => window.clearInterval(timer);
  }, [live, pollSnapshot]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return changes;
    return changes.filter(
      (change) =>
        change.path.toLowerCase().includes(needle) ||
        (change.agent?.name.toLowerCase().includes(needle) ?? false),
    );
  }, [changes, filter]);

  // Wide screens scroll the list inside its own panel; phones scroll the
  // whole page, because a panel under the header and toolbar leaves only a
  // sliver of the screen for diffs. The panel's computed overflow tells
  // which one is in use.
  const scroller = useCallback((): HTMLElement | null => {
    const panel = scrollRef.current;
    if (!panel) return null;
    if (getComputedStyle(panel).overflowY !== "visible") return panel;
    return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
  }, []);

  // Follow the newest change at the bottom while the reader is there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `visible` is the trigger; each new card must re-pin the scroll.
  useLayoutEffect(() => {
    if (!following) return;
    const el = scroller();
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible, following, scroller]);

  const onScroll = useCallback((): void => {
    const el = scroller();
    if (!el) return;
    const viewport = el === scrollRef.current ? el.clientHeight : window.innerHeight;
    const nearBottom = el.scrollHeight - el.scrollTop - viewport < FOLLOW_THRESHOLD_PX;
    if (nearBottom !== followingRef.current) {
      setFollowing(nearBottom);
      if (nearBottom) setUnseen(0);
    }
  }, [scroller]);

  // Page scrolling (phones) reports on the window, not the panel.
  useEffect(() => {
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [onScroll]);

  // Word wrap is off unless this browser turned it on before.
  useEffect(() => {
    try {
      setWrap(window.localStorage.getItem(WRAP_KEY) === "1");
    } catch {
      // Storage blocked: keep the default.
    }
  }, []);

  function toggleWrap(): void {
    setWrap((current) => {
      try {
        window.localStorage.setItem(WRAP_KEY, current ? "0" : "1");
      } catch {
        // Storage blocked: the choice lasts until reload.
      }
      return !current;
    });
  }

  // Card tops stick under this bar on phones, so publish its height.
  useEffect(() => {
    const bar = barRef.current;
    const root = rootRef.current;
    if (!bar || !root) return;
    const observer = new ResizeObserver(() => {
      root.style.setProperty("--changes-bar-h", `${bar.offsetHeight}px`);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  function jumpToLive(): void {
    setFollowing(true);
    setUnseen(0);
    const el = scroller();
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  return (
    <div ref={rootRef} className="relative flex flex-1 flex-col md:min-h-0">
      {/* On phones this bar sticks to the top of the scrolling page (under the
          nav bar while it shows), so the title, live state and filter stay in
          view; wider screens keep it static. */}
      <div
        ref={barRef}
        className="sticky top-(--nav-offset,0px) z-10 -mx-4 transition-[top] duration-200 motion-reduce:transition-none mb-2 flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-background px-4 py-2 text-sm sm:-mx-6 sm:px-6 md:static md:mx-0 md:border-0 md:bg-transparent md:p-0"
      >
        <h1 className="text-lg font-semibold tracking-tight md:hidden">Changes</h1>
        <LiveBadge live={live} status={status} />
        <span className="text-muted-foreground">
          {changes.length} {changes.length === 1 ? "change" : "changes"}
          {status?.state === "watching" ? (
            <span className="hidden sm:inline">
              {` · ${status.dirs.toLocaleString()} folders in ${status.repos.length} ${status.repos.length === 1 ? "repository" : "repositories"}`}
            </span>
          ) : null}
        </span>
        {status?.capped ? (
          <span className={cn("rounded border px-1.5 py-0.5 text-xs", TONE.warn.pill)}>
            Folder limit reached; some folders are not watched
          </span>
        ) : null}
        <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
          <label className="relative min-w-0 flex-1 sm:flex-none">
            <span className="sr-only">Filter by path or agent</span>
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter"
              className="h-8 w-full rounded-md border border-border bg-background pl-7 pr-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>
          <Button
            size="sm"
            variant={wrap ? "secondary" : "outline"}
            aria-pressed={wrap}
            onClick={toggleWrap}
            tooltip={
              wrap
                ? "Long lines wrap. Turn off to scroll them sideways."
                : "Long lines scroll sideways. Turn on to wrap them."
            }
          >
            <WrapText aria-hidden />
            Wrap
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setChanges([]);
              setUnseen(0);
            }}
            disabled={changes.length === 0}
            tooltip="Clear the cards on this screen. New saves keep arriving."
          >
            <Trash2 aria-hidden />
            Clear
          </Button>
        </div>
      </div>

      {status?.state === "failed" ? (
        <div className={cn("mb-2 rounded-md border px-3 py-2 text-sm", TONE.danger.surface)}>
          The watcher could not start: {status.error ?? "unknown error"}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="rounded-md border border-border bg-card/30 md:min-h-0 md:flex-1 md:overflow-y-auto"
      >
        {visible.length === 0 ? (
          <EmptyState icon={<FileDiff aria-hidden />} className="m-4">
            {changes.length === 0
              ? status?.state === "watching"
                ? "Watching. Saved files will appear here as diffs."
                : "Starting the watcher…"
              : "No changes match this filter."}
          </EmptyState>
        ) : (
          <ol className="flex flex-col gap-3 p-2 sm:p-3">
            {visible.map((change) => (
              <li key={change.seq}>
                <ChangeCard change={change} wrap={wrap} />
              </li>
            ))}
          </ol>
        )}
      </div>

      {!following ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-20 flex justify-center md:absolute md:bottom-4">
          <Button size="sm" className="pointer-events-auto shadow-md" onClick={jumpToLive}>
            <ArrowDown aria-hidden />
            {unseen > 0 ? `Jump to live (${unseen} new)` : "Jump to live"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function LiveBadge({ live, status }: { live: string; status: WatcherStatus | null }) {
  const starting = !status || status.state === "starting" || status.state === "idle";
  const tone: Tone =
    status?.state === "failed"
      ? "danger"
      : live === "live"
        ? "done"
        : live === "connecting" || starting
          ? "neutral"
          : "act";
  const label =
    status?.state === "failed"
      ? "Stopped"
      : starting
        ? "Starting"
        : live === "live"
          ? "Live"
          : live === "connecting"
            ? "Connecting"
            : "Live (polling)";
  const hint =
    live === "live"
      ? "Changes stream in as files are saved."
      : "This connection buffers streaming, so the page checks for new changes every 2 seconds.";
  return (
    <Tooltip content={hint}>
      <span
        className={cn(
          "inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs",
          TONE[tone].pill,
        )}
      >
        {starting ? (
          <Loader2 aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />
        ) : (
          <span aria-hidden className={cn("size-1.5 rounded-full", TONE[tone].dot)} />
        )}
        {label}
      </span>
    </Tooltip>
  );
}

const ChangeCard = memo(function ChangeCard({
  change,
  wrap,
}: {
  change: RepoChange;
  wrap: boolean;
}) {
  const [mode, setMode] = useState<"save" | "commit">("save");
  // This card's own wrap choice. Pressing the page's Wrap resets every card
  // to the page-wide choice.
  const [own, setOwn] = useState<boolean | null>(null);
  const [pageWrap, setPageWrap] = useState(wrap);
  if (pageWrap !== wrap) {
    setPageWrap(wrap);
    setOwn(null);
  }
  const cardWrap = own ?? wrap;
  const [full, setFull] = useState<{ patch?: FilePatch; error?: string; loading: boolean }>({
    loading: false,
  });
  const tone = KIND_TONE[change.kind];
  const KindIcon =
    change.kind === "added" ? FilePlus2 : change.kind === "deleted" ? FileX2 : FileDiff;

  async function showSinceCommit(): Promise<void> {
    setMode("commit");
    setFull({ loading: true });
    try {
      const response = await fetch(
        `/api/repo-changes/full?path=${encodeURIComponent(change.path)}`,
        {
          cache: "no-store",
        },
      );
      const body = (await response.json()) as { patch?: FilePatch; error?: string; kind?: string };
      if (!response.ok) setFull({ loading: false, error: body.error ?? `HTTP ${response.status}` });
      else if (body.kind === "unchanged")
        setFull({ loading: false, error: "The file now matches the last commit." });
      else setFull({ loading: false, patch: body.patch });
    } catch {
      setFull({ loading: false, error: "Could not load the diff." });
    }
  }

  const patch = mode === "save" ? change.patch : full.patch;
  const slash = change.path.lastIndexOf("/");
  const dir = slash >= 0 ? change.path.slice(0, slash + 1) : "";
  const base = change.path.slice(slash + 1);
  const meta = (
    <>
      {change.agent ? (
        <span className="inline-flex min-w-0 items-center gap-1">
          <AgentChip name={change.agent.name} />
          {change.agent.tool ? <span className="truncate">via {change.agent.tool}</span> : null}
        </span>
      ) : (
        <Tooltip content="No agent's write tool named this file just before the save. It may have come from a person, a script, or a shell command.">
          <span>No agent recorded</span>
        </Tooltip>
      )}
      <span className="shrink-0 whitespace-nowrap">
        <FormattedDateTime iso={change.at} kind="timestamp" />
      </span>
    </>
  );

  return (
    // overflow-clip, not overflow-hidden: a clipping box that is not a scroll
    // container lets the card top stick while the card scrolls past.
    <article
      className={cn(
        "overflow-clip rounded-md border border-l-4 border-border bg-card",
        TONE[tone].accentBorder,
      )}
    >
      {/* The card top stays in view while a long diff scrolls under it. */}
      <div className={cn(CARD_TOP_STICKY, "z-[5] border-b border-border bg-card")}>
        <header className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm sm:gap-3">
          <Tooltip content={KIND_LABEL[change.kind]}>
            <KindIcon
              aria-label={KIND_LABEL[change.kind]}
              className={cn("size-4 shrink-0", TONE[tone].text)}
            />
          </Tooltip>
          {/* The folder part gives way first, so the file name stays readable. */}
          <Link
            href={`/files?path=${encodeURIComponent(change.path)}`}
            aria-label={change.path}
            className="flex min-w-0 font-mono text-[13px] font-medium underline-offset-2 hover:underline"
          >
            {dir ? <span className="min-w-0 truncate text-muted-foreground">{dir}</span> : null}
            <span className="max-w-full shrink-0 truncate">{base}</span>
          </Link>
          <span className="shrink-0 font-mono text-xs">
            <span className={TONE.done.text}>+{change.patch.added}</span>{" "}
            <span className={TONE.danger.text}>−{change.patch.removed}</span>
          </span>
          <span className="ml-auto hidden min-w-0 shrink-0 items-center gap-3 text-xs text-muted-foreground sm:flex">
            {meta}
          </span>
        </header>

        <div className="flex min-w-0 items-center gap-1 border-t border-border px-2 py-1 text-xs">
          <Button
            size="xs"
            variant={mode === "save" ? "secondary" : "ghost"}
            aria-pressed={mode === "save"}
            onClick={() => setMode("save")}
          >
            This save
          </Button>
          <Button
            size="xs"
            variant={mode === "commit" ? "secondary" : "ghost"}
            aria-pressed={mode === "commit"}
            onClick={() => void showSinceCommit()}
            disabled={change.kind === "deleted"}
            tooltip="The file's whole diff against the last commit, as it is on disk now."
          >
            Since last commit
          </Button>
          <Button
            size="icon-xs"
            variant={cardWrap ? "secondary" : "ghost"}
            aria-pressed={cardWrap}
            aria-label="Wrap long lines in this file"
            onClick={() => setOwn(!cardWrap)}
            tooltip={
              cardWrap
                ? "This file's long lines wrap. Turn off to scroll them sideways."
                : "This file's long lines scroll sideways. Turn on to wrap them."
            }
          >
            <WrapText aria-hidden />
          </Button>
          {/* Phones: just the agent's name when one is recorded, and the time. */}
          <span className="ml-auto flex min-w-0 items-center gap-2 overflow-hidden pr-1 text-muted-foreground sm:hidden">
            {change.agent ? (
              <span className="min-w-0 truncate">
                <AgentChip name={change.agent.name} />
              </span>
            ) : null}
            <span className="shrink-0 whitespace-nowrap">
              <FormattedDateTime iso={change.at} kind="timestamp" />
            </span>
          </span>
        </div>
      </div>

      {mode === "commit" && full.loading ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">Loading…</p>
      ) : mode === "commit" && full.error ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{full.error}</p>
      ) : patch ? (
        <UnifiedDiff patch={patch} wrap={cardWrap} />
      ) : null}
    </article>
  );
});

function UnifiedDiff({ patch, wrap }: { patch: FilePatch; wrap: boolean }) {
  if (patch.hunks.length === 0) {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        No line changes (whitespace or line endings only).
      </p>
    );
  }
  return (
    <div className={wrap ? undefined : "overflow-x-auto"}>
      <table className="w-full border-collapse font-mono text-xs leading-5">
        <tbody>
          {patch.hunks.map((hunk) => (
            <HunkRows key={`${hunk.oldStart}:${hunk.newStart}`} hunk={hunk} wrap={wrap} />
          ))}
        </tbody>
      </table>
      {patch.truncated ? (
        <p className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
          {patch.omittedLines.toLocaleString()} more diff lines not shown. Open the file to see all
          of it.
        </p>
      ) : null}
    </div>
  );
}

function HunkRows({ hunk, wrap }: { hunk: DiffHunk; wrap: boolean }) {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const rows = hunk.lines.map((line, index) => {
    let left = "";
    let right = "";
    if (line.op === " ") {
      left = String(oldLine++);
      right = String(newLine++);
    } else if (line.op === "-") {
      left = String(oldLine++);
    } else if (line.op === "+") {
      right = String(newLine++);
    }
    const rowTone =
      line.op === "+" ? TONE.done.surface : line.op === "-" ? TONE.danger.surface : "";
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: hunk lines have no identity beyond position
      <tr key={index} className={rowTone}>
        <td className="w-10 select-none px-2 text-right align-top text-subtle-foreground">
          {left}
        </td>
        <td className="w-10 select-none px-2 text-right align-top text-subtle-foreground">
          {right}
        </td>
        <td
          className={cn(
            "w-4 select-none align-top",
            line.op === "+"
              ? TONE.done.text
              : line.op === "-"
                ? TONE.danger.text
                : "text-subtle-foreground",
          )}
        >
          {line.op === "\\" ? "" : line.op}
        </td>
        <td
          className={cn(
            "pr-3",
            wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
            line.op === "\\" && "italic text-muted-foreground",
          )}
        >
          {line.text}
        </td>
      </tr>
    );
  });
  return (
    <>
      <tr className="bg-muted/50">
        <td colSpan={4} className="px-2 py-0.5 text-muted-foreground">
          @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
        </td>
      </tr>
      {rows}
    </>
  );
}
