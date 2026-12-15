"use client";

import { Radio, RefreshCw, WifiOff } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useTransition } from "react";

import { Tooltip } from "@/components/ui/tooltip";
import {
  createLiveRefreshScheduler,
  type LiveRefreshScheduler,
  liveRefreshIntervalMs,
} from "@/lib/live-refresh-scheduler";
import { createRefreshRecovery, type PageNavigateEvent } from "@/lib/refresh-recovery";
import { useLiveSignal } from "@/lib/useLiveSignal";

/**
 * Subscribes to /api/stream (SSE) and calls router.refresh() on each "refresh"
 * event so the dashboard re-renders against fresh disk state. Connection
 * lifecycle, the polling fallback (for tunnel-buffered SSE), and the status
 * badge state all live in the shared useLiveSignal hook.
 *
 * The event ledger changes several times per tool call. A direct
 * router.refresh() for each change repeatedly rebuilds the complete V3
 * projection, blocks the event loop, and eventually pushes Next over its memory
 * restart threshold. The scheduler keeps the first server render authoritative
 * while coalescing subsequent changes into a bounded refresh cadence. Routes
 * with their own client-side live stream retain the badge but skip the global
 * server refresh entirely.
 *
 * It also recovers from a failed refresh, on every route and for every caller
 * of router.refresh(), without moving the reader (see lib/refresh-recovery).
 */
export function LiveRefresher() {
  const router = useRouter();
  const pathname = usePathname();
  const [isPending, startTransition] = useTransition();
  const refreshComplete = useRef<(() => void) | null>(null);
  const schedulerRef = useRef<LiveRefreshScheduler | null>(null);
  const refreshIntervalMs = liveRefreshIntervalMs(pathname);

  useEffect(() => {
    if (isPending) return;
    const complete = refreshComplete.current;
    refreshComplete.current = null;
    complete?.();
  }, [isPending]);

  useEffect(() => {
    if (refreshIntervalMs === null) return;
    const scheduler = createLiveRefreshScheduler(
      (complete) => {
        refreshComplete.current = complete;
        startTransition(() => router.refresh());
      },
      refreshIntervalMs,
      {
        now: () => Date.now(),
        setTimeout: (callback, ms) => window.setTimeout(callback, ms),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
    );
    schedulerRef.current = scheduler;
    const visibilityChanged = () => scheduler.setVisible(!document.hidden);
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      scheduler.cancel();
      schedulerRef.current = null;
    };
  }, [refreshIntervalMs, router]);

  const recovery = useMemo(
    () =>
      createRefreshRecovery({
        currentUrl: () => window.location.href,
        reload: () => window.location.reload(),
      }),
    [],
  );

  useEffect(() => {
    const { navigation } = window as Window & { navigation?: EventTarget };
    if (!navigation) return;
    const onNavigate = (event: Event) => recovery.navigating(event as Event & PageNavigateEvent);
    navigation.addEventListener("navigate", onNavigate);
    window.addEventListener("popstate", recovery.historyChanged);
    return () => {
      navigation.removeEventListener("navigate", onNavigate);
      window.removeEventListener("popstate", recovery.historyChanged);
    };
  }, [recovery]);

  const events = useMemo(
    () => ({
      hello: recovery.serverAnswered,
      ping: recovery.serverAnswered,
      refresh: () => {
        recovery.serverAnswered();
        schedulerRef.current?.request();
      },
    }),
    [recovery],
  );

  const status = useLiveSignal({
    streamUrl: "/api/stream",
    events,
    onFallbackChange: () => schedulerRef.current?.request(),
    onPollAnswer: recovery.serverAnswered,
  });

  const isLive = status === "live";
  const isPolling = status === "polling";
  const isReconnecting = status === "reconnecting";

  const colorCls = isLive
    ? "text-emerald-600 dark:text-emerald-400"
    : isPolling
      ? "text-sky-600 dark:text-sky-400"
      : isReconnecting
        ? "text-amber-600 dark:text-amber-400"
        : "text-muted-foreground";

  const icon = isLive ? (
    <Radio className="size-3" />
  ) : isPolling ? (
    <RefreshCw className="size-3" />
  ) : isReconnecting ? (
    <WifiOff className="size-3" />
  ) : (
    <Radio className="size-3 opacity-50" />
  );

  const tip = isLive
    ? refreshIntervalMs === null
      ? "Live updates connected. This page folds updates into the current view."
      : "Live updates connected. Coordination changes are coalesced to keep the dashboard responsive."
    : isPolling
      ? "Live stream unavailable through this connection (proxy buffering the event stream); checking for changes by polling instead."
      : isReconnecting
        ? "Connection lost; retrying with exponential backoff. Manual refresh works in the meantime."
        : "Connecting to the live-update stream…";

  return (
    <Tooltip content={tip}>
      <span
        className={`inline-flex items-center gap-1 text-[10px] uppercase tracking-wider cursor-help ${colorCls}`}
      >
        {icon}
        {/* The initial "connecting" moment is routine (server-rendered content
            is already on screen), so it stays icon-only instead of shouting a
            state label that reads like an error. */}
        {(isLive || isPolling || isReconnecting) && (
          <span>{isLive ? "live" : isPolling ? "polling" : "reconnecting"}</span>
        )}
      </span>
    </Tooltip>
  );
}
