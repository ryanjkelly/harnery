"use client";

/**
 * Codec panel grid — evidence-first presentation with the cinematic layer.
 *
 * Renders one reusable panel per agent from a sanitized CodecScene and keeps
 * it current over /api/codec-stream via the shared useLiveSignal primitive
 * (SSE, watchdogs, polling fallback, visibility handling). Every visual cue
 * keeps a text equivalent, all motion sits behind prefers-reduced-motion,
 * View-only controls may change presentation (side panels, replay, fullscreen)
 * but never mutate coordination state.
 *
 * Transient rule (plan § browser transport): snapshot hydration is static —
 * cue ids arriving in a snapshot are marked seen without animating; effects
 * run only for previously unseen cue ids delivered by later `scene` events,
 * so a missed interval is never replayed.
 */

import {
  Activity,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  CircleCheck,
  CircleDashed,
  Clapperboard,
  ExternalLink,
  FolderOpen,
  Gem,
  Hammer,
  LayoutGrid,
  Link2,
  LockOpen,
  Mail,
  Maximize2,
  MessageCircleMore,
  Minimize2,
  Network,
  PackageCheck,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Pencil,
  Play,
  Radio,
  Search,
  ShieldMinus,
  Star,
  TestTube,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import {
  type CSSProperties,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentChip } from "@/components/AgentChip";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import {
  CODEC_SCHEMA_VERSION,
  type CodecIntentSignal,
  type CodecPanelScene,
  type CodecRecentAction,
  type CodecRemoteMachine,
  type CodecScene,
  type CodecSemanticServiceStatus,
} from "@/lib/codec/contracts";
import type {
  CodecEffectEndpoint,
  CodecEffectEndpointMap,
  CodecEffectPreview,
  CodecEffectRuntimeHandle,
} from "@/lib/codec/effects/contracts";
import { deriveCodecEffects, effectForPreview } from "@/lib/codec/effects/derive";
import { CODEC_FEED_STALE_AFTER_MS, codecFeedHealth } from "@/lib/codec/feed-health";
import { incidentCitation, primaryIncident } from "@/lib/codec/incident-summary";
import { type CodecLayout, type CodecViewMode, deriveCodecLayout } from "@/lib/codec/layout";
import { stableCodecPanelOrder } from "@/lib/codec/panel-order";
import {
  beginPortraitRetry,
  type PortraitFailure,
  portraitImageSrc,
  portraitRetryDelayMs,
  portraitSource,
  recordPortraitFailure,
} from "@/lib/codec/portrait";
import type { CodecReplayPhase } from "@/lib/codec/replay-scene";
import { codecSemanticBriefLines, readerIssue, summaryIssue } from "@/lib/codec/semantic-brief";
import { codecSemantic, imaginedMonologue } from "@/lib/codec/semantic-contract";
import {
  formatSemanticUsageAggregate,
  formatSemanticUsageReceipt,
} from "@/lib/codec/semantic-usage";
import { summarizeCodecTeam } from "@/lib/codec/team-summary";
import { theaterCaption, theaterGrid } from "@/lib/codec/theater";
import { type CodecViewerFeed, standaloneViewer } from "@/lib/codec/viewer";
import { wallGroups } from "@/lib/codec/wall-groups";
import { useLiveSignal } from "@/lib/useLiveSignal";
import { CodecCardAudit } from "./CodecCardAudit";
import { CodecDirector, type DirectorHandle } from "./CodecDirector";
import { CodecDurationStrip } from "./CodecDurationStrip";
import { CodecEffectsLayer } from "./CodecEffectsLayer";
import { CodecPortraitImage } from "./CodecPortraitImage";
import {
  activityLabel,
  IncidentNotice,
  InspectAgent,
  InspectName,
  RosterControls,
  type RosterFilter,
  SessionInspector,
  selectRoster,
} from "./CodecRoster";
import { CodecRuntimeBadge } from "./CodecRuntimeBadge";
import { CodecRuntimeStrip } from "./CodecRuntimeStrip";
import { CodecStatusArt, signalStyle } from "./CodecStatusArt";
import styles from "./codec.module.css";
import { LocalMachine, machineTitle, usePanelMachine } from "./machineLabel";
import { PortraitAtmosphere } from "./PortraitAtmosphere";
import { PosterCaption } from "./PosterCaption";
import { type BroadcastHandle, TheaterBroadcast, type TheaterPreview } from "./TheaterBroadcast";
import { usePortraitVisible } from "./usePortraitVisible";
import { WallCaptionLine } from "./WallCaptionLine";

/* eslint-disable @next/next/no-img-element -- pack portraits are local
 * runtime assets served by our own route; next/image optimization would
 * re-encode already-sized webp files for no benefit. */

const CATEGORY_ICONS: Record<CodecRecentAction["category"], typeof Search> = {
  research: Search,
  diagnostic: Wrench,
  build: Hammer,
  edit: Pencil,
  test: TestTube,
  coordinate: Network,
  other: CircleDashed,
};

const AMBIENCE_CLASS: Record<string, string | undefined> = {
  calm: styles.ambCalm,
  busy: styles.ambBusy,
  alert: styles.ambAlert,
};

const REMOTE_PANEL_STORAGE_KEY = "harnery.codec.remote-panel";
const TEAM_PANEL_STORAGE_KEY = "harnery.codec.team-panel";

export interface CodecViewportOverride {
  width: number;
  height: number;
}

export type CodecDisplayLayout =
  | CodecLayout
  | { composition: "theater"; columns: number; rows: number };

interface CodecViewProps {
  initialScene: CodecScene;
  feed?: CodecViewerFeed;
  initialTheater?: boolean;
  initialDirector?: boolean;
  mode?: CodecViewMode;
  replayPhases?: CodecReplayPhase[];
  effectPreview?: CodecEffectPreview;
  theaterPreview?: TheaterPreview;
  viewportOverride?: CodecViewportOverride;
  onLayoutChange?: (layout: CodecDisplayLayout) => void;
}

// Only time readouts subscribe to ticks. A clock update should not rebuild
// every tooltip, portrait and history entry across the roster.
const SceneClock = createContext<number | null>(null);
function SessionDurations({ panel }: { panel: CodecPanelScene }) {
  return <CodecDurationStrip panel={panel} nowMs={useContext(SceneClock)} />;
}

export function CodecView({
  initialScene,
  feed,
  mode = "live",
  initialTheater = mode === "live",
  initialDirector = false,
  replayPhases = [],
  effectPreview,
  theaterPreview,
  viewportOverride,
  onLayoutChange,
}: CodecViewProps) {
  const [theater, setTheater] = useState(initialTheater);
  const [director, setDirector] = useState(initialDirector);
  const directorRef = useRef<DirectorHandle>(null);
  const toggleDirector = () => {
    setDirector(!director);
    effectsRef.current?.cancelAll();
    broadcastRef.current?.clear();
    if (mode === "live") {
      const url = new URL(window.location.href);
      if (director && standaloneViewer) url.searchParams.set("director", "0");
      else if (director) url.searchParams.delete("director");
      else url.searchParams.set("director", "1");
      window.history.replaceState(null, "", url);
    }
  };
  const toggleTheater = () => {
    effectsRef.current?.cancelAll();
    setTheater(!theater);
    if (mode === "live") {
      const url = new URL(window.location.href);
      if (theater) url.searchParams.set("view", "cards");
      else url.searchParams.delete("view");
      window.history.replaceState(null, "", url);
    }
  };
  const [scene, setScene] = useState<CodecScene>(initialScene);
  const [effectEndpoints, setEffectEndpoints] = useState<CodecEffectEndpointMap>({});
  const [announcement, setAnnouncement] = useState("");
  const [lastSignalAt, setLastSignalAt] = useState(initialScene.generated_at);
  const [feedFault, setFeedFault] = useState(false);
  const [clockNow, setClockNow] = useState<number | null>(null);
  const [replayIndex, setReplayIndex] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(true);
  const [remotePreference, setShowRemotePanel] = useState<boolean | null>(null);
  const [teamPreference, setShowTeamPanel] = useState<boolean | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenAvailable, setFullscreenAvailable] = useState(false);
  const [layout, setLayout] = useState<CodecLayout>(() =>
    deriveCodecLayout({
      panelCount: initialScene.panels.length,
      viewportWidth: viewportOverride?.width ?? 1_200,
      viewportHeight: viewportOverride?.height ?? 0,
      stageWidth: 0,
      rootFontSize: 16,
      remotePanelOpen: true,
      teamPanelOpen: true,
      fullscreen: false,
      mode,
    }),
  );
  const showRemotePanel =
    remotePreference ??
    (scene.panels.length === 0 ||
      (layout.viewport === "desktop" &&
        scene.remote_machines.some((machine) => machine.visible_agent_count > 0)));
  const showTeamPanel = teamPreference ?? layout.viewport === "desktop";
  const arenaRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const effectsRef = useRef<CodecEffectRuntimeHandle | null>(null);
  const broadcastRef = useRef<BroadcastHandle>(null);
  const sceneRef = useRef(initialScene);
  const replayHydrated = useRef(false);
  const debugHydrated = useRef(false);
  // The server-rendered scene counts as a snapshot: its cues never animate.
  const seenCues = useRef<Set<string>>(new Set(initialScene.transients.map((t) => t.cue_id)));

  useEffect(() => {
    if (mode !== "live") return;
    const tick = () => {
      if (!document.hidden) setClockNow(Date.now());
    };
    tick();
    const timer = setInterval(tick, 1_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [mode]);

  useEffect(() => {
    try {
      const remote = localStorage.getItem(REMOTE_PANEL_STORAGE_KEY);
      if (remote !== null) setShowRemotePanel(remote === "visible");
      const team = localStorage.getItem(TEAM_PANEL_STORAGE_KEY);
      if (team !== null) setShowTeamPanel(team === "visible");
    } catch {
      // Storage can be unavailable in hardened browser contexts; keep responsive defaults.
    }
    const syncFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
    setFullscreenAvailable(Boolean(document.fullscreenEnabled));
    syncFullscreen();
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  const toggleRemotePanel = () => {
    setShowRemotePanel(!showRemotePanel);
    try {
      localStorage.setItem(REMOTE_PANEL_STORAGE_KEY, showRemotePanel ? "hidden" : "visible");
    } catch {
      /* Keep the in-memory preference. */
    }
  };
  const toggleTeamPanel = () => {
    setShowTeamPanel(!showTeamPanel);
    try {
      localStorage.setItem(TEAM_PANEL_STORAGE_KEY, showTeamPanel ? "hidden" : "visible");
    } catch {
      /* Keep the in-memory preference. */
    }
  };

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      setAnnouncement("Browser fullscreen request was blocked");
    }
  }, []);

  const ingestScene = useCallback((next: CodecScene, animate: boolean) => {
    if (!animate) {
      broadcastRef.current?.clear();
      directorRef.current?.clear();
      effectsRef.current?.cancelAll();
    }
    const cues = animate
      ? deriveCodecEffects(sceneRef.current, next, { seenTransientIds: seenCues.current })
      : [];
    const cut = cues.length > 0 && directorRef.current?.play(cues, next);
    if (cut) {
      broadcastRef.current?.clear();
      effectsRef.current?.cancelAll();
    }
    const highlights =
      animate && !cut ? broadcastRef.current?.play(sceneRef.current, next) : undefined;
    const effects = cut
      ? []
      : cues.filter(
          (cue) =>
            cue.kind !== "completed" ||
            !highlights?.some(
              (event) => event.kind === "completed" && event.instanceId === cue.targetInstanceId,
            ),
        );
    for (const cue of next.transients) seenCues.current.add(cue.cue_id);
    if (seenCues.current.size > 500) {
      seenCues.current = new Set([...seenCues.current].slice(-250));
    }
    sceneRef.current = next;
    setScene(next);
    setLastSignalAt(new Date().toISOString());
    setFeedFault(false);
    if (effects.length > 0) effectsRef.current?.playMany(effects, next);
  }, []);

  const handleEffectEndpoint = useCallback(
    (instanceId: string, endpoint: CodecEffectEndpoint | null) => {
      setEffectEndpoints((current) => {
        if (endpoint) return { ...current, [instanceId]: endpoint };
        const { [instanceId]: _removed, ...rest } = current;
        return rest;
      });
    },
    [],
  );

  useEffect(() => {
    if (!effectPreview || effectPreview.sequence <= 0) return;
    effectsRef.current?.cancelAll();
    const cue = effectForPreview(effectPreview);
    broadcastRef.current?.clear();
    if (!directorRef.current?.play([cue], sceneRef.current)) {
      directorRef.current?.clear();
      effectsRef.current?.play(cue, sceneRef.current);
    }
  }, [effectPreview]);

  const parseScene = (ev: MessageEvent): CodecScene | null => {
    try {
      const value: unknown = JSON.parse(ev.data as string);
      return feed ? feed.decode(value) : parseCodecScene(value);
    } catch {
      return null;
    }
  };

  const snapshotLoader = useMemo(
    () =>
      createCodecSnapshotLoader(
        (next) => ingestScene(next, false),
        () => setFeedFault(true),
        fetch,
        () => {
          setLastSignalAt(new Date().toISOString());
          setFeedFault(false);
        },
        feed,
      ),
    [ingestScene, feed],
  );

  useEffect(() => {
    if (mode === "live") return () => snapshotLoader.cancel();
  }, [snapshotLoader, mode]);

  const receiveScene = (ev: MessageEvent, animate: boolean) => {
    const next = parseScene(ev);
    if (!next) {
      setFeedFault(true);
      return;
    }
    snapshotLoader.cancel();
    ingestScene(next, animate);
  };

  useLiveSignal({
    streamUrl: feed?.streamUrl ?? "/api/codec-stream",
    staleMs: CODEC_FEED_STALE_AFTER_MS,
    events: {
      snapshot: (ev) => receiveScene(ev, false),
      scene: (ev) => receiveScene(ev, true),
      heartbeat: () => {
        if (!feedFault) setLastSignalAt(new Date().toISOString());
      },
      stale: () => setFeedFault(true),
    },
    pollSnapshot: snapshotLoader.load,
    enabled: mode === "live",
  });

  const activeReplayPhase = replayPhases[replayIndex];

  useEffect(() => {
    if (mode !== "replay" || !activeReplayPhase) return;
    ingestScene(activeReplayPhase.scene, replayHydrated.current);
    replayHydrated.current = true;
  }, [activeReplayPhase, ingestScene, mode]);

  useEffect(() => {
    if (mode !== "debug") return;
    ingestScene(initialScene, debugHydrated.current);
    debugHydrated.current = true;
  }, [initialScene, ingestScene, mode]);

  useEffect(() => {
    if (mode !== "replay") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setReplayPlaying(false);
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== "replay" || !replayPlaying || replayPhases.length < 2) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        setReplayIndex((index) => (index + 1) % replayPhases.length);
      }
    }, 3_600);
    return () => clearInterval(timer);
  }, [mode, replayPhases.length, replayPlaying]);

  const ordered = useMemo(() => {
    const current = stableCodecPanelOrder(
      scene.panels.filter((p) => p.presence.value === "online"),
    );
    const stale = stableCodecPanelOrder(scene.panels.filter((p) => p.presence.value === "unknown"));
    const ended = stableCodecPanelOrder(scene.panels.filter((p) => p.presence.value === "offline"));
    return [...current, ...stale, ...ended];
  }, [scene.panels]);
  const [filter, setFilter] = useState<RosterFilter>("All");
  const [query, setQuery] = useState("");
  const [inspected, setInspected] = useState<string | null>(null);
  const inspectedPanel = inspected
    ? scene.panels.find((panel) => panel.instance_id === inspected)
    : undefined;
  useEffect(() => {
    if (inspected && !inspectedPanel) setInspected(null);
  }, [inspected, inspectedPanel]);
  const { visible: panels, counts } = useMemo(
    () => selectRoster(ordered, filter, query),
    [ordered, filter, query],
  );
  const visibleScene = useMemo(() => {
    const ids = new Set(panels.map((panel) => panel.instance_id));
    return {
      ...scene,
      panels,
      relationships: scene.relationships.filter(
        (edge) => ids.has(edge.from_instance_id) && ids.has(edge.to_instance_id),
      ),
    };
  }, [scene, panels]);
  const panelNames = useMemo(
    () => new Map(scene.panels.map((panel) => [panel.instance_id, panel.identity.display_name])),
    [scene.panels],
  );
  const showFleet = !theater || scene.panels.length === 0;
  const remotePanelOpen = showFleet && showRemotePanel && scene.remote_machines.length > 0;
  const teamPanelOpen = !theater && showTeamPanel && panels.length > 0;

  useEffect(() => {
    const syncLayout = () => {
      const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const rem = Number.isFinite(rootFontSize) ? rootFontSize : 16;
      const stageWidth =
        layout.composition === "mobile-deck"
          ? (arenaRef.current?.clientWidth ?? 0)
          : (gridRef.current?.clientWidth ?? arenaRef.current?.clientWidth ?? 0);
      const next = deriveCodecLayout({
        panelCount: panels.length,
        viewportWidth: viewportOverride?.width ?? window.innerWidth,
        viewportHeight: viewportOverride?.height ?? window.innerHeight,
        stageWidth,
        rootFontSize: rem,
        remotePanelOpen,
        teamPanelOpen,
        fullscreen,
        mode,
      });
      setLayout((currentLayout) =>
        currentLayout.geometryKey === next.geometryKey ? currentLayout : next,
      );
    };

    syncLayout();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncLayout);
    if (arenaRef.current) observer?.observe(arenaRef.current);
    if (gridRef.current) observer?.observe(gridRef.current);
    window.addEventListener("resize", syncLayout);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncLayout);
    };
  }, [
    fullscreen,
    layout.composition,
    mode,
    panels.length,
    remotePanelOpen,
    teamPanelOpen,
    viewportOverride?.height,
    viewportOverride?.width,
  ]);

  const wall = usePortraitWall(theater ? panels.length : 0);
  const displayLayout = useMemo<CodecDisplayLayout>(
    () => (theater ? { composition: "theater", rows: wall.rows, columns: wall.columns } : layout),
    [layout, theater, wall.rows, wall.columns],
  );
  useEffect(() => {
    onLayoutChange?.(displayLayout);
  }, [displayLayout, onLayoutChange]);

  useEffect(() => {
    if (displayLayout.rows === 0) return;
    const frame = requestAnimationFrame(() => effectsRef.current?.refreshLayout());
    return () => cancelAnimationFrame(frame);
  }, [displayLayout]);

  const feedHealth =
    mode === "live" && clockNow !== null
      ? codecFeedHealth(lastSignalAt, clockNow, feedFault)
      : { silenceMs: 0, stale: false };
  const parentNameFor = useCallback(
    (panel: CodecPanelScene) =>
      panel.parent_instance_id ? panelNames.get(panel.parent_instance_id.value) : undefined,
    [panelNames],
  );
  const mobileLayout = layout.viewport === "mobile";
  const balancedTwoRows = layout.composition === "balanced-two-row";

  return (
    <div
      ref={arenaRef}
      data-codec-scene
      data-theater={theater}
      data-remote-panel={remotePanelOpen ? "open" : "closed"}
      data-team-panel={teamPanelOpen ? "open" : "closed"}
      data-fullscreen={fullscreen ? "true" : "false"}
      data-codec-composition={displayLayout.composition}
      data-codec-layout={layout.viewport}
      data-codec-layout-rows={displayLayout.rows}
      data-codec-layout-columns={displayLayout.columns}
      data-codec-card-height={theater ? "portrait" : layout.cardHeight}
      data-codec-feed-state={
        mode === "replay"
          ? "replay"
          : mode === "debug"
            ? "debug"
            : feedHealth.stale
              ? "stale"
              : "current"
      }
      className={cn(styles.codecArena, AMBIENCE_CLASS[scene.team_ambience.value])}
    >
      {theater && director && !inspectedPanel && !feedHealth.stale && (
        <CodecDirector
          ref={directorRef}
          panels={panels}
          accepts={(panel) => selectRoster([panel], filter, query).visible.length > 0}
        />
      )}
      {(theater || mode === "debug") && (
        <TheaterBroadcast
          key={mode === "debug" ? mode : JSON.stringify([filter, query])}
          ref={theater ? broadcastRef : undefined}
          panels={panels}
          preview={theaterPreview}
          accepts={(panel) => selectRoster([panel], filter, query).visible.length > 0}
        />
      )}
      <CodecEffectsLayer
        ref={effectsRef}
        anchorRootRef={arenaRef}
        onEndpointChange={handleEffectEndpoint}
        onAnnouncement={setAnnouncement}
      />
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div className={styles.sceneStatus}>
        {mode === "replay" && activeReplayPhase && (
          <section
            data-codec-replay-banner
            data-codec-replay-phase={activeReplayPhase.label}
            className={styles.replayBanner}
            aria-label="Replay controls"
          >
            <div>
              <p className={styles.replayKicker}>Synthetic replay · no live agents</p>
              <h2>{activeReplayPhase.label}</h2>
              <p>{activeReplayPhase.note}</p>
            </div>
            <div className={styles.replayControls}>
              <button
                type="button"
                aria-label="Previous replay phase"
                onClick={() => {
                  setReplayPlaying(false);
                  setReplayIndex(
                    (index) => (index - 1 + replayPhases.length) % replayPhases.length,
                  );
                }}
              >
                <ChevronLeft aria-hidden />
              </button>
              <button
                type="button"
                aria-label={replayPlaying ? "Pause replay" : "Play replay"}
                aria-pressed={replayPlaying}
                onClick={() => setReplayPlaying((playing) => !playing)}
              >
                {replayPlaying ? <Pause aria-hidden /> : <Play aria-hidden />}
              </button>
              <button
                type="button"
                aria-label="Next replay phase"
                onClick={() => {
                  setReplayPlaying(false);
                  setReplayIndex((index) => (index + 1) % replayPhases.length);
                }}
              >
                <ChevronRight aria-hidden />
              </button>
              <span>
                {replayIndex + 1} / {replayPhases.length}
              </span>
            </div>
          </section>
        )}
        <div data-codec-top-bar className={styles.sceneStatusBar}>
          <header data-codec-top-bar-identity className={styles.headerTitleRow}>
            <span
              className={mode === "live" ? styles.headerBeacon : styles.headerBeaconReplay}
              aria-hidden
            />
            <p className={styles.headerKicker}>
              {mode === "replay"
                ? "Non-live visual study"
                : mode === "debug"
                  ? "Synthetic debug harness"
                  : feedHealth.stale
                    ? "Last known"
                    : "Live"}
            </p>
            <h1 className={styles.codecTitle}>
              {mode === "replay" ? "Codec replay" : mode === "debug" ? "Codec debug" : "Codec"}
            </h1>
            {standaloneViewer ? null : mode !== "live" ? (
              <Link className={styles.rosterLink} href="/codec" prefetch={false}>
                Live Codec
              </Link>
            ) : (
              <div className={styles.tools}>
                <button type="button" popoverTarget="codec-tools" className={styles.rosterLink}>
                  Tools ▾
                </button>
                <nav
                  popover="auto"
                  id="codec-tools"
                  aria-label="Codec tools"
                  className={styles.toolMenu}
                >
                  <Link className={styles.rosterLink} href="/codec/roster" prefetch={false}>
                    Roster lab
                  </Link>
                  <Link className={styles.rosterLink} href="/codec/replay" prefetch={false}>
                    Replay lab
                  </Link>
                  <Link className={styles.rosterLink} href="/codec/debug" prefetch={false}>
                    Debug console
                  </Link>
                  <Link className={styles.rosterLink} href="/codec/evaluate" prefetch={false}>
                    Comprehension test
                  </Link>
                  <Link className={styles.rosterLink} href="/codec/review" prefetch={false}>
                    Meaning review
                  </Link>
                </nav>
              </div>
            )}
            <button
              type="button"
              onClick={toggleTheater}
              className={styles.theaterToggle}
              data-codec-theater-toggle
              title={
                theater
                  ? "Return to detailed cards"
                  : "Watch the roster as a wall of live portraits"
              }
            >
              {theater ? <LayoutGrid aria-hidden /> : <Clapperboard aria-hidden />}
              {theater ? "Cards" : "Theater"}
            </button>
            {theater && (
              <Tooltip
                side="bottom"
                content="Show brief close-ups for messages, handoffs, problems and completed tasks. Press Esc to return to the wall."
              >
                <button
                  type="button"
                  className={styles.directorToggle}
                  data-codec-director-toggle
                  aria-pressed={director}
                  onClick={toggleDirector}
                >
                  <Clapperboard aria-hidden />
                  Director
                </button>
              </Tooltip>
            )}
          </header>
          <div className={styles.sceneRail}>
            {feedHealth.stale && (
              <Badge
                data-codec-feed-stale
                role="alert"
                variant="outline"
                className={styles.feedStaleAlert}
                title={
                  feedFault
                    ? "The feed reported an update failure. Showing the last known scene."
                    : `No feed update for ${formatElapsed(feedHealth.silenceMs)}. Showing the last known scene.`
                }
              >
                <TriangleAlert aria-hidden />
                feed stale ·{" "}
                {feedFault ? "update failed" : `${formatElapsed(feedHealth.silenceMs)} no update`}
              </Badge>
            )}
            {(ordered.length > 0 || query || filter !== "All") && (
              <RosterControls
                counts={counts}
                filter={filter}
                query={query}
                onQuery={setQuery}
                onFilter={setFilter}
              />
            )}
            {!theater && scene.semantic_service && (
              <SemanticServiceUsage status={scene.semantic_service} />
            )}
          </div>
          {!standaloneViewer && !theater && mode === "live" && <CodecCardAudit scene={scene} />}
          <SceneControls
            theater={theater}
            remoteAvailable={scene.remote_machines.length > 0}
            teamAvailable={panels.length > 0}
            remoteOpen={remotePanelOpen}
            teamOpen={teamPanelOpen}
            fullscreen={fullscreen}
            fullscreenAvailable={fullscreenAvailable}
            onToggleRemote={toggleRemotePanel}
            onToggleTeam={toggleTeamPanel}
            onToggleFullscreen={toggleFullscreen}
          />
        </div>
      </div>

      <InspectAgent.Provider value={setInspected}>
        <LocalMachine.Provider value={scene.local_machine}>
          <SceneClock.Provider
            value={
              mode === "live" ? (feedHealth.stale ? Date.parse(lastSignalAt) : clockNow) : null
            }
          >
            {inspectedPanel && (
              <SessionInspector
                key={inspectedPanel.instance_id}
                panel={inspectedPanel}
                scene={scene}
                live={!standaloneViewer && mode === "live"}
                stale={feedHealth.stale}
                onClose={() => setInspected(null)}
              >
                <CodecRuntimeStrip panel={inspectedPanel} />
                <SessionDurations panel={inspectedPanel} />
                {inspectedPanel.artifact_cue && mode === "live" && !inspectedPanel.machine && (
                  <ArtifactCueDetails
                    key={inspectedPanel.artifact_cue.observed_at}
                    cue={inspectedPanel.artifact_cue}
                  />
                )}
              </SessionInspector>
            )}
            {showFleet &&
              scene.remote_machines.length > 0 &&
              (mobileLayout ? (
                <details className={styles.mobileFleet}>
                  <summary>Remote fleet ({scene.remote_machines.length})</summary>
                  <RemoteFleet machines={scene.remote_machines} />
                </details>
              ) : (
                remotePanelOpen && <RemoteFleet machines={scene.remote_machines} />
              ))}
            {panels.length === 0 ? (
              <div className={styles.emptyScene} role="status">
                {query || filter !== "All" ? (
                  <>
                    No agents match.{" "}
                    <button
                      type="button"
                      className="text-cyan-300 underline"
                      onClick={() => {
                        setFilter("All");
                        setQuery("");
                      }}
                    >
                      Clear filters
                    </button>
                  </>
                ) : (
                  "No active agents. Panels appear when a session starts."
                )}
              </div>
            ) : theater ? (
              <PortraitWall
                relationships={visibleScene.relationships}
                panels={panels}
                endpoints={effectEndpoints}
                grid={wall}
              />
            ) : mobileLayout ? (
              <MobileCodecDeck
                scene={visibleScene}
                panels={panels}
                parentNameFor={parentNameFor}
                effectEndpoints={effectEndpoints}
              />
            ) : (
              <>
                {teamPanelOpen && <TeamPulse scene={visibleScene} />}
                <div ref={gridRef} data-codec-card-stage className={styles.cardStage}>
                  <RelationshipLines scene={visibleScene} gridRef={gridRef} />
                  <div
                    data-codec-grid
                    data-panel-count={panels.length}
                    data-codec-composition={layout.composition}
                    data-codec-centering={layout.centering}
                    data-codec-card-height={layout.cardHeight}
                    data-codec-body-overflow={layout.bodyOverflow}
                    data-codec-layout-rows={layout.rows}
                    data-codec-layout-columns={layout.columns}
                    className={styles.panelGrid}
                    style={
                      balancedTwoRows
                        ? ({
                            "--codec-balanced-track-count": layout.columns * 2,
                          } as CSSProperties)
                        : undefined
                    }
                  >
                    {panels.map((panel, index) => (
                      <CodecPanel
                        key={panel.instance_id}
                        panel={panel}
                        parentName={parentNameFor(panel)}
                        effect={effectEndpoints[panel.instance_id]}
                        balancedRowStart={
                          layout.centering === "last-row" && index === layout.columns
                        }
                      />
                    ))}
                  </div>
                </div>
              </>
            )}
          </SceneClock.Provider>
        </LocalMachine.Provider>
      </InspectAgent.Provider>
    </div>
  );
}

const effectIcons = {
  ping: Mail,
  delegated: Network,
  resumed: ChevronsRight,
  online: Radio,
  input: MessageCircleMore,
  completed: Star,
  artifact: Gem,
  blocked: ShieldMinus,
  unblocked: LockOpen,
  restored: Activity,
  "dependency-completed": Link2,
  passed: CircleCheck,
  error: TriangleAlert,
};

function EffectEndpointCue({ effect }: { effect: CodecEffectEndpoint }) {
  const source = effect.role === "source";
  const Icon = effectIcons[effect.kind];
  return (
    <div
      data-codec-effect-endpoint
      data-effect-kind={effect.kind}
      data-role={effect.role}
      className={cn(
        styles.pingEndpointCue,
        source ? styles.pingEndpointSource : styles.pingEndpointDestination,
      )}
    >
      <Icon aria-hidden />
      <span>{effect.label}</span>
      {effect.peerName && <AgentChip name={effect.peerName} prefix="" />}
    </div>
  );
}

const MobileCodecDeck = memo(function MobileCodecDeck({
  scene,
  panels,
  parentNameFor,
  effectEndpoints,
}: {
  scene: CodecScene;
  panels: CodecPanelScene[];
  parentNameFor: (panel: CodecPanelScene) => string | undefined;
  effectEndpoints: CodecEffectEndpointMap;
}) {
  const summary = summarizeCodecTeam(scene);
  const track = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string>();
  const current = panels.find((p) => p.instance_id === active) ?? panels[0];
  useEffect(() => {
    const root = track.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting && entry.intersectionRatio >= 0.55) {
            const id = entry.target.getAttribute("data-instance");
            if (id) setActive(id);
          }
      },
      { root, threshold: 0.55 },
    );
    for (const panel of panels) {
      const child = document.getElementById(`mobile-agent-${panel.instance_id}`);
      if (child) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [panels]);
  const currentId = current?.instance_id;
  useEffect(() => {
    const button = document.getElementById(`mobile-jump-${currentId}`);
    const rail = button?.parentElement;
    if (!button || !rail) return;
    const bounds = button.getBoundingClientRect();
    const viewport = rail.getBoundingClientRect();
    if (bounds.left < viewport.left || bounds.right > viewport.right)
      rail.scrollLeft += bounds.left - viewport.left - (viewport.width - bounds.width) / 2;
  }, [currentId]);
  const focusAgent = (panel: CodecPanelScene) => {
    const root = track.current;
    const card = document.getElementById(`mobile-agent-${panel.instance_id}`);
    if (!root || !card) return;
    // A relative scroll obeys scroll-snap-stop and stops at the next card.
    // An absolute target reaches any agent while a swipe still moves one card.
    root.scrollTo({
      left: root.scrollLeft + card.getBoundingClientRect().left - root.getBoundingClientRect().left,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  };

  return (
    <section data-codec-mobile-view className={styles.mobileDeck} aria-label="Mobile Codec view">
      {(summary.relationships.length > 0 || summary.machines.length > 1) && (
        <div data-codec-mobile-overview className={styles.mobileOverview}>
          <div className={styles.mobileOverviewLead}>
            <p className={styles.mobileEyebrow}>Team activity</p>
            <h2>{panels.length} agents in view</h2>
            <p>
              {summary.working} working · {summary.needs_input}{" "}
              {summary.needs_input === 1 ? "needs" : "need"} input · {summary.machines.length}{" "}
              machine
              {summary.machines.length === 1 ? "" : "s"}
            </p>
          </div>
          {summary.delegated > 0 && <p>{summary.delegated} delegated</p>}
        </div>
      )}

      <nav
        data-codec-mobile-agent-rail
        className={styles.mobileAgentRail}
        aria-label="Jump to agent card"
      >
        {panels.map((panel) => (
          <button
            key={panel.instance_id}
            type="button"
            id={`mobile-jump-${panel.instance_id}`}
            aria-current={panel === current ? "true" : undefined}
            data-activity={panel.presence.value === "online" ? panel.activity.value : "unknown"}
            onClick={() => focusAgent(panel)}
            aria-label={`Show ${panel.identity.display_name}`}
          >
            <span className={styles.mobileAgentBeacon} aria-hidden />
            <AgentChip name={panel.identity.display_name} prefix="" />
          </button>
        ))}
      </nav>

      <div ref={track} data-codec-mobile-card-track className={styles.mobileCardTrack}>
        {panels.map((panel, index) => (
          <MobileCodecPanel
            key={panel.instance_id}
            panel={panel}
            parentName={parentNameFor(panel)}
            effect={effectEndpoints[panel.instance_id]}
            position={index + 1}
            total={panels.length}
          />
        ))}
      </div>
    </section>
  );
});

function MobileCodecPanel({
  panel,
  parentName,
  effect,
  position,
  total,
}: {
  panel: CodecPanelScene;
  parentName?: string;
  effect?: CodecEffectEndpoint;
  position: number;
  total: number;
}) {
  const offline = panel.presence.value === "offline";
  const unknownPresence = panel.presence.value === "unknown";

  return (
    <article
      id={`mobile-agent-${panel.instance_id}`}
      aria-label={`Agent ${panel.identity.display_name}, card ${position} of ${total}`}
      data-instance={panel.instance_id}
      data-codec-effect-anchor={panel.instance_id}
      style={signalStyle(effect)}
      data-codec-mobile-card
      data-effect-kind={effect?.kind ?? "idle"}
      data-effect-role={effect?.role ?? "idle"}
      data-effect-phase={effect?.phase ?? "idle"}
      data-ping-arrival={effect?.kind === "ping" && effect.role === "target" ? "active" : "idle"}
      data-ping-role={effect?.kind === "ping" ? effect.role : "idle"}
      data-ping-phase={effect?.kind === "ping" ? effect.phase : "idle"}
      data-activity={panel.activity.value}
      data-attention={panel.attention.value}
      className={cn(
        styles.mobileCodecCard,
        panelPalette(panel.identity.display_name),
        ATTENTION_RING[panel.attention.value],
        effect?.kind === "ping" && effect.role === "source" && styles.pingSource,
        effect?.kind === "ping" && effect.role === "target" && styles.pingDestination,
        effect?.kind === "ping" &&
          effect.role === "target" &&
          effect.phase === "impact" &&
          styles.pingDestinationImpact,
        effect && effect.kind !== "ping" && styles.statusEvent,
        !effect && styles.pingIdle,
        offline && styles.panelOffline,
        unknownPresence && styles.panelStale,
      )}
    >
      <header className={styles.mobileCardHeader}>
        <div>
          <p className={styles.mobileCardOrdinal}>
            Agent {String(position).padStart(2, "0")} / {String(total).padStart(2, "0")}
          </p>
          <InspectName panel={panel} className={styles.mobileCardName} />
        </div>
        <div className={styles.cardUtilities}>
          {!standaloneViewer && panel.has_artifact_workspace && (
            <a
              data-codec-artifacts-link
              href={`/browse?agent=${encodeURIComponent(panel.instance_id)}`}
              target="_blank"
              rel="noreferrer"
              className={styles.artifactFolderButton}
              aria-label={`Browse ${panel.identity.display_name}'s artifacts in a new tab`}
            >
              <FolderOpen aria-hidden />
            </a>
          )}
          <ContextGauge panel={panel} />
        </div>
      </header>

      <div className={styles.mobileCardHero}>
        <div className={styles.mobilePortraitColumn}>
          <PortraitSurface panel={panel} effect={effect} />
        </div>
        <div className={styles.mobileCardSnapshot}>
          <p className={styles.mobileTaskLabel}>Current assignment</p>
          <p className={styles.mobileTask}>
            {panel.identity.task?.value ??
              panel.broadcastInheritedTask ??
              "No task has been declared"}
          </p>
          <WallCaptionLine panel={panel} />
          <CodecRuntimeStrip panel={panel} />
        </div>
      </div>
      <div className={styles.mobileCardDetails}>
        <CardActivity panel={panel} parentName={parentName} />
        <RelayAge panel={panel} />
      </div>
    </article>
  );
}

function SceneControls({
  theater,
  remoteAvailable,
  teamAvailable,
  remoteOpen,
  teamOpen,
  fullscreen,
  fullscreenAvailable,
  onToggleRemote,
  onToggleTeam,
  onToggleFullscreen,
}: {
  theater: boolean;
  remoteAvailable: boolean;
  teamAvailable: boolean;
  remoteOpen: boolean;
  teamOpen: boolean;
  fullscreen: boolean;
  fullscreenAvailable: boolean;
  onToggleRemote: () => void;
  onToggleTeam: () => void;
  onToggleFullscreen: () => Promise<void>;
}) {
  const RemoteIcon = remoteOpen ? PanelLeftClose : PanelLeftOpen;
  const TeamIcon = teamOpen ? PanelRightClose : PanelRightOpen;
  const FullscreenIcon = fullscreen ? Minimize2 : Maximize2;
  return (
    <nav
      data-codec-scene-controls
      className={styles.sceneControls}
      aria-label="Codec view controls"
    >
      {!theater && (
        <>
          <Tooltip
            side="bottom"
            align="end"
            content={`${remoteOpen ? "Hide" : "Show"} the Remote fleet side panel. This preference persists in this browser.`}
          >
            <button
              type="button"
              data-codec-panel-toggle="remote"
              aria-label={`${remoteOpen ? "Hide" : "Show"} Remote fleet panel`}
              aria-pressed={remoteOpen}
              disabled={!remoteAvailable}
              onClick={onToggleRemote}
            >
              <RemoteIcon aria-hidden />
              <span>Fleet</span>
            </button>
          </Tooltip>
          <Tooltip
            side="bottom"
            align="end"
            content={`${teamOpen ? "Hide" : "Show"} the Team side panel. This preference persists in this browser.`}
          >
            <button
              type="button"
              data-codec-panel-toggle="team"
              aria-label={`${teamOpen ? "Hide" : "Show"} Team panel`}
              aria-pressed={teamOpen}
              disabled={!teamAvailable}
              onClick={onToggleTeam}
            >
              <TeamIcon aria-hidden />
              <span>Team</span>
            </button>
          </Tooltip>
        </>
      )}
      <Tooltip
        side="bottom"
        align="end"
        content={
          fullscreenAvailable
            ? `${fullscreen ? "Exit" : "Enter"} browser fullscreen mode.`
            : "This browser does not expose the Fullscreen API."
        }
      >
        <button
          type="button"
          data-codec-fullscreen-toggle
          aria-label={`${fullscreen ? "Exit" : "Enter"} browser fullscreen`}
          aria-pressed={fullscreen}
          disabled={!fullscreenAvailable}
          onClick={() => void onToggleFullscreen()}
        >
          <FullscreenIcon aria-hidden />
          <span>{fullscreen ? "Exit full screen" : "Full screen"}</span>
        </button>
      </Tooltip>
    </nav>
  );
}

function RemoteFleet({ machines }: { machines: CodecRemoteMachine[] }) {
  const fresh = machines.filter((machine) => machine.state === "fresh").length;
  const aging = machines.filter((machine) => machine.state === "aging").length;
  const offline = machines
    .filter((machine) => machine.state === "offline")
    .sort((a, b) => a.age_ms - b.age_ms);
  const active = machines.filter((machine) => machine.state !== "offline");
  return (
    <section
      data-codec-remote-fleet
      className={styles.remoteFleet}
      aria-label="Remote fleet health"
    >
      <header>
        <div>
          <p className={styles.teamPulseKicker}>Remote fleet</p>
          <strong>
            {fresh} fresh · {aging} aging · {offline.length} offline
          </strong>
        </div>
      </header>
      {active.length > 0 && <FleetList machines={active} />}
      {offline.length > 0 && (
        <details>
          <summary>Offline machines ({offline.length})</summary>
          <FleetList machines={offline} />
        </details>
      )}
    </section>
  );
}

function FleetList({ machines }: { machines: CodecRemoteMachine[] }) {
  return (
    <ul>
      {machines.map((machine) => (
        <li key={machine.machine} data-state={machine.state}>
          <span aria-hidden />
          <strong>{machine.machine}</strong>
          <small>
            {machine.state} ·{" "}
            {machine.age_ms >= 86_400_000
              ? `${Math.floor(machine.age_ms / 86_400_000)}d`
              : formatElapsed(machine.age_ms)}{" "}
            ago
            {machine.visible_agent_count > 0
              ? ` · ${machine.visible_agent_count} ${machine.visible_agent_count === 1 ? "agent" : "agents"}`
              : ""}
          </small>
        </li>
      ))}
    </ul>
  );
}

function parseCodecScene(value: unknown): CodecScene | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<CodecScene>;
  if (
    candidate.schema_version !== CODEC_SCHEMA_VERSION ||
    typeof candidate.generated_at !== "string" ||
    !candidate.team_ambience ||
    !Array.isArray(candidate.panels) ||
    !Array.isArray(candidate.relationships) ||
    !Array.isArray(candidate.remote_machines) ||
    !Array.isArray(candidate.transients)
  ) {
    return null;
  }
  return value as CodecScene;
}

type SnapshotResponse = Pick<Response, "ok" | "json"> &
  Partial<Pick<Response, "headers" | "status">>;

/** Polling is a snapshot recovery path; a later request or stream scene wins. */
export function createCodecSnapshotLoader(
  onScene: (scene: CodecScene) => void,
  onFailure: () => void,
  fetchSnapshot: (
    url: string,
    options: { cache: "no-store"; signal: AbortSignal; headers?: Record<string, string> },
  ) => Promise<SnapshotResponse> = fetch,
  onUnchanged?: () => void,
  feed?: CodecViewerFeed,
) {
  let active: AbortController | null = null;
  let etag: string | null = null;

  const cancel = () => {
    active?.abort();
    active = null;
    etag = null;
  };

  const load = async (pollSignal?: AbortSignal): Promise<void> => {
    if (pollSignal?.aborted) return;
    active?.abort();
    const controller = new AbortController();
    const signal = pollSignal
      ? AbortSignal.any([pollSignal, controller.signal])
      : controller.signal;
    active = controller;
    try {
      const response = await fetchSnapshot(feed?.snapshotUrl ?? "/api/codec-scene", {
        cache: "no-store",
        signal,
        ...(etag ? { headers: { "If-None-Match": etag } } : {}),
      });
      if (active !== controller || signal.aborted) return;
      if (response.status === 304 && etag) {
        onUnchanged?.();
        return;
      }
      if (feed && (response.status === 401 || response.status === 403)) {
        feed.onAccessDenied();
        return;
      }
      if (!response.ok) throw new Error("Codec snapshot request failed");
      const next: unknown = await response.json();
      // Aborting fetch is best effort; a response may already be decoding.
      if (active !== controller || signal.aborted) return;
      const scene = feed ? feed.decode(next) : parseCodecScene(next);
      if (!scene) throw new Error("Codec snapshot returned an unsupported scene");
      onScene(scene);
      etag = response.headers?.get("etag") ?? null;
    } catch {
      if (active === controller && !signal.aborted) onFailure();
    } finally {
      if (active === controller) active = null;
    }
  };

  return { load, cancel };
}

/** Relationship line colors: violet = shared coordination (delegation), and
 * the dependency ramp cyan (active) / amber (waiting) / red (blocked). */
const LINE_COLORS: Record<string, string> = {
  "shared-coordination": "rgba(167, 139, 250, 0.55)",
  active: "rgba(56, 189, 248, 0.55)",
  waiting: "rgba(245, 158, 11, 0.6)",
  blocked: "rgba(239, 68, 68, 0.6)",
};

interface LineGeom {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  label: string;
  kind: "dependency" | "shared-coordination";
  status: "active" | "waiting" | "blocked";
}

/** Persistent directional lines between panels, measured from the rendered
 * grid. Lines are structure, not events: they redraw with the scene and on
 * resize, and never animate into existence. */
function RelationshipLines({
  scene,
  gridRef,
}: {
  scene: CodecScene;
  gridRef: { current: HTMLDivElement | null };
}) {
  const [lines, setLines] = useState<LineGeom[]>([]);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const nameOf = (id: string) =>
      scene.panels.find((p) => p.instance_id === id)?.identity.display_name ?? id.slice(0, 8);

    const measure = () => {
      const gridRect = grid.getBoundingClientRect();
      const next: LineGeom[] = [];
      for (const rel of scene.relationships) {
        const fromEl = grid.querySelector(`[data-instance="${CSS.escape(rel.from_instance_id)}"]`);
        const toEl = grid.querySelector(`[data-instance="${CSS.escape(rel.to_instance_id)}"]`);
        if (!fromEl || !toEl) continue;
        const a = fromEl.getBoundingClientRect();
        const b = toEl.getBoundingClientRect();
        const colorKey = rel.kind === "shared-coordination" ? rel.kind : rel.status;
        next.push({
          id: rel.relationship_id,
          x1: a.left + a.width / 2 - gridRect.left,
          y1: a.top + a.height / 2 - gridRect.top,
          x2: b.left + b.width / 2 - gridRect.left,
          y2: b.top + b.height / 2 - gridRect.top,
          color: LINE_COLORS[colorKey] ?? LINE_COLORS.active ?? "",
          kind: rel.kind,
          status: rel.status,
          label:
            rel.kind === "shared-coordination"
              ? `${nameOf(rel.to_instance_id)} delegated by ${nameOf(rel.from_instance_id)}`
              : `${nameOf(rel.to_instance_id)} depends on ${nameOf(rel.from_instance_id)} (${rel.status})`,
        });
      }
      setLines(next);
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(grid);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [scene, gridRef]);

  if (lines.length === 0) return null;
  return (
    <>
      <svg
        aria-hidden
        className="pointer-events-none absolute inset-0 h-full w-full"
        style={{ zIndex: 1 }}
      >
        <title>Agent relationships</title>
        {lines.map((line) => (
          <g key={line.id}>
            <line
              x1={line.x1}
              y1={line.y1}
              x2={line.x2}
              y2={line.y2}
              stroke={line.color}
              strokeWidth={2}
              strokeLinecap="round"
              data-relationship-kind={line.kind}
              data-relationship-status={line.status}
              className={cn(
                styles.flowLine,
                line.kind === "shared-coordination" && styles.flowLineCoordination,
                line.status === "waiting" && styles.flowLineWaiting,
                line.status === "blocked" && styles.flowLineBlocked,
              )}
            />
            {line.status !== "blocked" && (
              <line
                className={cn(
                  styles.flowPulse,
                  line.kind === "shared-coordination" && styles.flowLineCoordination,
                  line.status === "waiting" && styles.flowLineWaiting,
                )}
                x1={line.x1}
                y1={line.y1}
                x2={line.x2}
                y2={line.y2}
                stroke={line.color}
                strokeWidth={4}
                strokeLinecap="round"
              />
            )}
          </g>
        ))}
      </svg>
      <ul className="sr-only" aria-label="Agent relationships">
        {lines.map((line) => (
          <li key={line.id}>{line.label}</li>
        ))}
      </ul>
    </>
  );
}

const TeamPulse = memo(function TeamPulse({ scene }: { scene: CodecScene }) {
  const summary = summarizeCodecTeam(scene);
  return (
    <section
      data-codec-team-map
      className={styles.teamPulse}
      aria-labelledby="codec-team-map-title"
    >
      <header className={styles.teamPulseHeader}>
        <div>
          <p className={styles.teamPulseKicker}>Team</p>
          <h2 id="codec-team-map-title">
            {summary.online} online · {summary.working} working
          </h2>
          {summary.needs_input > 0 && (
            <p className="text-xs text-amber-300">{summary.needs_input} awaiting input</p>
          )}
          {summary.blocked > 0 && <p className="text-xs text-red-300">{summary.blocked} blocked</p>}
        </div>
      </header>
      <section className={styles.machineLanes} aria-label="Agents by machine">
        {summary.machines.map((machine) => (
          <article
            key={machine.key}
            className={cn(styles.machineLane, machine.remote && styles.machineLaneRemote)}
          >
            <header>
              <span className={styles.machineBeacon} aria-hidden />
              <strong>{machine.label}</strong>
              <small>{machine.panels.length}</small>
            </header>
            <ul>
              {machine.panels.map((panel) => {
                const parent =
                  panel.parent_instance_id &&
                  scene.panels.find((p) => p.instance_id === panel.parent_instance_id?.value);
                return (
                  <li
                    key={panel.instance_id}
                    data-presence={panel.presence.value}
                    data-activity={activityLabel(panel)}
                  >
                    <InspectName panel={panel} />
                    <small>{activityLabel(panel)}</small>
                    {parent && (
                      <small className={styles.delegation}>
                        From {parent.identity.display_name}
                      </small>
                    )}
                  </li>
                );
              })}
            </ul>
          </article>
        ))}
      </section>
    </section>
  );
});

/** Attention overlays tint the panel edge; the house color grammar (sky =
 * act now, amber = friction, red = error, emerald = done) carries state. */
const ATTENTION_RING: Record<string, string> = {
  input: "ring-1 ring-sky-400/60",
  error: "ring-1 ring-red-500/70",
  friction: "ring-1 ring-amber-400/50",
  completion: "ring-1 ring-emerald-400/60",
};

const PANEL_PALETTES = [
  styles.paletteCyan,
  styles.paletteViolet,
  styles.paletteCoral,
  styles.paletteLime,
  styles.paletteGold,
  styles.palettePink,
];

function panelPalette(name: string): string | undefined {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return PANEL_PALETTES[hash % PANEL_PALETTES.length];
}

function usePortraitWall(count: number) {
  const enabled = count > 0;
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 1280, height: 800 });
  useEffect(() => {
    if (!enabled) return;
    const wall = ref.current;
    if (!wall) return;
    const measure = () => {
      const width = wall.clientWidth;
      const height = wall.clientHeight;
      if (width && height)
        setBounds((prev) =>
          prev.width === width && prev.height === height ? prev : { width, height },
        );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wall);
    return () => observer.disconnect();
  }, [enabled]);
  const { columns, rows } = theaterGrid(count, bounds.width, bounds.height);
  return { ref, columns, rows };
}

function PortraitWall({
  panels,
  relationships,
  endpoints,
  grid: { ref, columns, rows },
}: {
  grid: ReturnType<typeof usePortraitWall>;
  relationships: CodecScene["relationships"];
  panels: CodecPanelScene[];
  endpoints: CodecEffectEndpointMap;
}) {
  const groups = useMemo(() => wallGroups(panels, relationships), [panels, relationships]);
  return (
    <div
      ref={ref}
      data-codec-theater
      className={styles.wall}
      style={{ "--columns": columns * 2, "--rows": rows } as CSSProperties}
    >
      {groups.map(({ panel, parentSeat, children }, index) => (
        <CodecPanel
          parentSeat={parentSeat}
          childCount={children}
          parentName={parentSeat ? groups[parentSeat - 1]?.panel.identity.display_name : undefined}
          key={panel.instance_id}
          panel={panel}
          effect={endpoints[panel.instance_id]}
          balancedRowStart={false}
          seat={index + 1}
          startTrack={
            index === (rows - 1) * columns ? columns * rows - panels.length + 1 : undefined
          }
        />
      ))}
    </div>
  );
}

function SignalBars() {
  return (
    <span aria-hidden className={styles.signalBars}>
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

function Poster({
  parentSeat,
  childCount,
  parentName,
  panel,
  effect,
  seat,
}: {
  panel: CodecPanelScene;
  effect?: CodecEffectEndpoint;
  seat: number;
  parentName?: string;
  parentSeat?: number;
  childCount?: number;
}) {
  const inspect = useContext(InspectAgent);
  const machine = usePanelMachine(panel);
  const caption = theaterCaption(panel);
  const active = hasLiveMotion(panel);
  const state = activityLabel(panel);
  const incident = primaryIncident(panel);
  const recovered = incident && "failed_at" in incident.value;
  const citation = incident && incidentCitation(incident, panel.semantic);
  const monologue = imaginedMonologue(panel);
  const action = incident?.value.action !== caption ? incident?.value.action : undefined;
  const issue =
    incident &&
    [
      recovered ? "Retry succeeded" : "Last error",
      recovered ? action : undefined,
      recovered ? `Previously ${incident.value.reason}` : incident.value.reason,
      incident.value.exit_code !== undefined ? `exit ${incident.value.exit_code}` : undefined,
      !recovered ? action : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div data-codec-portrait-surface className={styles.posterSurface}>
      <Portrait panel={panel} effect={effect} />
      <div aria-hidden className={styles.vignette} />
      <CodecRuntimeBadge panel={panel} />
      {effect ? (
        <EffectEndpointCue effect={effect} />
      ) : (
        <div className={styles.channel}>
          <span>{String(seat).padStart(2, "0")}</span>
          {active && <SignalBars />}
          {parentSeat ? (
            <span className={styles.teamSeat} data-codec-parent-seat={parentSeat}>
              ↳ {String(parentSeat).padStart(2, "0")}
            </span>
          ) : childCount ? (
            <span className={styles.teamSeat} data-codec-child-count={childCount}>
              <Network aria-hidden />
              {childCount}
            </span>
          ) : null}
        </div>
      )}
      {effect && effect.kind !== "ping" && <CodecStatusArt effect={effect} />}
      <button
        type="button"
        className={styles.posterInspect}
        aria-haspopup="dialog"
        aria-label={`Inspect ${panel.identity.display_name} on ${machine?.name ?? "this machine"}${parentName ? `, delegated by ${parentName}` : childCount ? `, ${childCount} delegated` : ""}${issue ? `. ${issue}` : ""}${monologue ? `. Imagined monologue. ${monologue}` : ""}`}
        onClick={() => inspect(panel.instance_id)}
      >
        <span className={styles.posterText} data-codec-machine-tab={machine ? true : undefined}>
          <span className={styles.posterState}>
            <i className={styles.portraitReadoutBeacon} />
            {state}
            {active && panel.operation && <span> / {panel.operation.value.category}</span>}
          </span>
          <strong className={styles.posterName}>{panel.identity.display_name}</strong>
          <PosterCaption panel={panel} explanation={citation?.text} compact={Boolean(issue)} />
          {issue && (
            <span
              className={cn(styles.posterCaption, styles.posterFailure)}
              data-codec-last-failure={recovered ? undefined : true}
              data-codec-recovery={recovered || undefined}
              data-incident-history={(!recovered && panel.attention.value === "none") || undefined}
            >
              {issue}
              {citation?.explanation && ` · AI · ${citation.explanation}`}
            </span>
          )}
          {machine && (
            <small
              className={styles.posterMachine}
              data-codec-machine={machine.name}
              data-codec-machine-local={machine.local || undefined}
              title={machineTitle(machine)}
            >
              @ {machine.name}
            </small>
          )}
        </span>
      </button>
    </div>
  );
}

const CodecPanel = memo(function CodecPanel({
  panel,
  parentName,
  effect,
  balancedRowStart,
  seat,
  parentSeat,
  childCount,
  startTrack,
}: {
  panel: CodecPanelScene;
  parentName?: string;
  effect?: CodecEffectEndpoint;
  balancedRowStart: boolean;
  seat?: number;
  parentSeat?: number;
  childCount?: number;
  startTrack?: number;
}) {
  const offline = panel.presence.value === "offline";
  const unknownPresence = panel.presence.value === "unknown";

  return (
    <section
      aria-label={`Agent ${panel.identity.display_name}`}
      data-instance={panel.instance_id}
      data-codec-effect-anchor={panel.instance_id}
      style={
        startTrack ? { ...signalStyle(effect), gridColumnStart: startTrack } : signalStyle(effect)
      }
      data-codec-card
      data-effect-kind={effect?.kind ?? "idle"}
      data-effect-role={effect?.role ?? "idle"}
      data-effect-phase={effect?.phase ?? "idle"}
      data-ping-arrival={effect?.kind === "ping" && effect.role === "target" ? "active" : "idle"}
      data-ping-role={effect?.kind === "ping" ? effect.role : "idle"}
      data-ping-phase={effect?.kind === "ping" ? effect.phase : "idle"}
      data-balanced-row-start={balancedRowStart ? "true" : undefined}
      data-activity={panel.activity.value}
      data-attention={panel.attention.value}
      data-expression={panel.expression.value}
      data-telemetry={panel.telemetry?.value ?? "unknown"}
      className={cn(
        styles.codecPanel,
        seat && styles.poster,
        panelPalette(panel.identity.display_name),
        ATTENTION_RING[panel.attention.value],
        panel.friction && "ring-1 ring-amber-400/50",
        effect?.kind === "ping" && effect.role === "source" && styles.pingSource,
        effect?.kind === "ping" && effect.role === "target" && styles.pingDestination,
        effect?.kind === "ping" &&
          effect.role === "target" &&
          effect.phase === "impact" &&
          styles.pingDestinationImpact,
        effect && effect.kind !== "ping" && styles.statusEvent,
        !effect && styles.pingIdle,
        offline && styles.panelOffline,
        unknownPresence && styles.panelStale,
      )}
    >
      {seat ? (
        <Poster
          seat={seat}
          panel={panel}
          effect={effect}
          parentName={parentName}
          parentSeat={parentSeat}
          childCount={childCount}
        />
      ) : (
        <>
          <div className={styles.portraitColumn}>
            <PortraitSurface panel={panel} effect={effect} />
          </div>

          <div className={styles.panelBody}>
            <div className={styles.cardHeading}>
              <div className="min-w-0 flex-1">
                <div data-codec-agent-name className="truncate">
                  <InspectName panel={panel} className={styles.panelName} />
                </div>
                <Tooltip
                  side="bottom"
                  align="start"
                  triggerClassName={styles.fullWidthTooltip}
                  content={
                    panel.identity.task ? (
                      <div className="space-y-1">
                        <p className="font-semibold">Declared task</p>
                        <p>{panel.identity.task.value}</p>
                        <p className="text-muted-foreground">
                          {panel.identity.task.provenance} · {panel.identity.task.confidence}{" "}
                          confidence · observed {formatReceiptTime(panel.identity.task.observed_at)}
                        </p>
                      </div>
                    ) : (
                      (panel.broadcastInheritedTask ?? "No task has been declared for this agent.")
                    )
                  }
                >
                  <p
                    data-codec-task
                    className="break-words text-pretty text-xs text-muted-foreground"
                  >
                    {panel.identity.task?.value ??
                      panel.broadcastInheritedTask ??
                      "no declared task"}
                  </p>
                </Tooltip>
                <WallCaptionLine panel={panel} />
              </div>
              <div className={styles.cardUtilities}>
                {!standaloneViewer && panel.has_artifact_workspace && (
                  <Tooltip
                    side="bottom"
                    align="end"
                    content={`Open ${panel.identity.display_name}'s managed artifact workspaces in Harnery Browse.`}
                  >
                    <a
                      data-codec-artifacts-link
                      href={`/browse?agent=${encodeURIComponent(panel.instance_id)}`}
                      target="_blank"
                      rel="noreferrer"
                      className={styles.artifactFolderButton}
                      aria-label={`Browse ${panel.identity.display_name}'s artifacts in a new tab`}
                    >
                      <FolderOpen aria-hidden />
                    </a>
                  </Tooltip>
                )}
                <ContextGauge panel={panel} />
              </div>
            </div>

            <CodecRuntimeStrip panel={panel} />
            <div className={styles.cardScroll}>
              <CardActivity panel={panel} parentName={parentName} />
              <RelayAge panel={panel} />
            </div>
          </div>
        </>
      )}
    </section>
  );
});

function RelayAge({ panel }: { panel: CodecPanelScene }) {
  const source = panel.remote_source;
  if (!source) return null;
  return (
    <p data-codec-remote-source className="mt-2 text-xs text-muted-foreground">
      Relay {source.relay.value.state} · {formatElapsed(source.relay.value.age_ms)} old ·{" "}
      {source.digest
        ? `digest ${source.digest.value.state} · ${formatElapsed(source.digest.value.age_ms)} old`
        : "digest unavailable"}
    </p>
  );
}

function isWorking(panel: CodecPanelScene) {
  return panel.presence.value === "online" && panel.activity.value === "working";
}

function hasLiveMotion(panel: CodecPanelScene) {
  return (
    isWorking(panel) &&
    panel.lifecycle.value !== "done" &&
    panel.lifecycle.value !== "blocked" &&
    panel.telemetry?.value !== "degraded"
  );
}

function CardActivity({ panel, parentName }: { panel: CodecPanelScene; parentName?: string }) {
  const working = isWorking(panel);
  // The projector discards closed spans and retains explicit waits while idle.
  const operation = panel.presence.value === "online" ? panel.operation : undefined;
  const incident = primaryIncident(panel);
  const focus =
    working &&
    !operation &&
    panel.focus_bubble?.value.text !== panel.identity.task?.value &&
    !(
      incident &&
      panel.focus_bubble?.value.basis === "inferred" &&
      panel.focus_bubble.value.text === incidentCitation(incident, panel.semantic)?.text
    )
      ? panel.focus_bubble
      : undefined;
  const latest = panel.intent_history?.[0];
  const currentFocus =
    focus && latest && focus.evidence_event_ids?.includes(latest.event_id)
      ? latest.text
      : focus?.value.text;
  const current = operation?.value.intent ?? operation?.value.label ?? currentFocus;
  const history = (panel.intent_history ?? []).filter(
    (intent, i, intents) =>
      intent.text !== current && intents.findIndex((item) => item.text === intent.text) === i,
  );
  return (
    <>
      <SessionDurations panel={panel} />
      <PanelStatusRail panel={panel} parentName={parentName} />
      <IncidentNotice panel={panel} />
      {operation ? (
        <OperationCue panel={panel} operation={operation} />
      ) : currentFocus ? (
        <FocusBubble panel={panel} text={currentFocus} />
      ) : null}
      <SemanticRead panel={panel} current={current} />
      {history.length > 0 && <IntentHistory intents={history} />}
      {panel.recent_actions.length > 0 && (
        <details className={styles.actions}>
          <summary>Recent actions ({panel.recent_actions.length})</summary>
          <ActionTrail actions={panel.recent_actions} />
        </details>
      )}
    </>
  );
}

function PortraitSurface({
  panel,
  effect,
}: {
  panel: CodecPanelScene;
  effect?: CodecEffectEndpoint;
}) {
  const label = activityLabel(panel);
  const detail =
    isWorking(panel) &&
    ![
      "neutral",
      "blocked",
      "waiting",
      "focused",
      "dormant",
      "celebrating",
      "alert",
      "strained",
      "curious",
      "weighing",
      "deliberating",
    ].includes(panel.expression.value)
      ? humanizeCueToken(panel.expression.value)
      : null;
  return (
    <Tooltip
      side="right"
      triggerClassName={styles.portraitTooltipTrigger}
      content={
        <div className="space-y-1">
          <p className="font-semibold">{panel.identity.display_name}&apos;s live portrait</p>
          <p>
            Expression {humanizeCueToken(panel.expression.value)} · activity{" "}
            {humanizeCueToken(panel.activity.value)} · presence {panel.presence.value}
          </p>
          <p className="text-muted-foreground">
            Activity from {panel.activity.provenance} · portrait from {panel.expression.provenance}{" "}
            · {panel.expression.confidence} confidence
          </p>
        </div>
      }
    >
      <div data-codec-portrait-surface className={styles.portraitTooltipSurface}>
        <Portrait panel={panel} effect={effect} />
        {effect && <EffectEndpointCue effect={effect} />}
        {effect && effect.kind !== "ping" && <CodecStatusArt effect={effect} />}
        <div
          data-codec-portrait-readout
          data-presence={panel.presence.value}
          className={styles.portraitReadout}
        >
          <strong>
            <span className={styles.portraitReadoutBeacon} aria-hidden />
            {label}
            {hasLiveMotion(panel) && panel.operation && <SignalBars />}
          </strong>
          {detail && <span className={styles.portraitDetail}>{detail}</span>}
        </div>
      </div>
    </Tooltip>
  );
}

function PanelStatusRail({ panel, parentName }: { panel: CodecPanelScene; parentName?: string }) {
  const machine = usePanelMachine(panel);
  return (
    <div className={styles.statusRail}>
      {panel.ledger_state?.value === "recovery-required" && (
        <Badge
          variant="destructive"
          title="Ledger state: recovery-required (open spans after the turn closed)"
        >
          recovering
        </Badge>
      )}
      {panel.ledger_state?.value === "ending" && (
        <Badge variant="secondary" title="Ledger state: ending (finalization pending)">
          ending
        </Badge>
      )}
      {panel.attention.value === "error" && !panel.last_failure && (
        <Badge variant="destructive" title="A recent operation reported an error.">
          Recent error
        </Badge>
      )}
      {panel.artifact_cue && <ArtifactCue cue={panel.artifact_cue} />}
      {panel.friction && !(panel.friction.value === "recent-error" && panel.last_failure) && (
        <Badge
          variant="secondary"
          className="border-amber-400/50 text-amber-700 dark:text-amber-300"
          title={`Friction: ${panel.friction.value} (${panel.friction.provenance}, ${panel.friction.confidence} confidence)`}
        >
          <TriangleAlert className="mr-1 size-3" aria-hidden />
          {humanizeCueToken(panel.friction.value)}
        </Badge>
      )}
      {panel.telemetry?.value === "degraded" && (
        <Badge
          variant="outline"
          className={cn(
            "border-dashed border-muted-foreground/60 text-foreground/80",
            styles.flexibleBadge,
          )}
          title={`Observer telemetry is degraded${panel.telemetry_reason ? `: ${humanizeCueToken(panel.telemetry_reason.value)}` : ""}; order-sensitive animation is suppressed`}
        >
          observer degraded
        </Badge>
      )}
      {parentName && (
        <Badge variant="outline" title={`Delegated by ${parentName} (event-backed parentage)`}>
          ↳ {parentName}
        </Badge>
      )}
      {machine && (
        <Badge
          variant="secondary"
          data-codec-machine={machine.name}
          data-codec-machine-local={machine.local || undefined}
          title={machineTitle(machine)}
        >
          @ {machine.name}
        </Badge>
      )}
    </div>
  );
}

function SemanticRead({ panel, current }: { panel: CodecPanelScene; current?: string }) {
  const semantic = codecSemantic(panel);
  if (!semantic) return null;
  const monologue = imaginedMonologue(panel);
  if (semantic.state !== "current") {
    if (!monologue && !primaryIncident(panel)) return null;
    return (
      <small>
        {monologue && (
          <>
            <i>Imagined · {monologue}</i>
            <br />
          </>
        )}
        AI summary · {summaryIssue(semantic)}
      </small>
    );
  }
  const working = isWorking(panel);
  const incident = primaryIncident(panel);
  const citation = incident && incidentCitation(incident, semantic)?.text;
  const briefLines = codecSemanticBriefLines(semantic).filter(
    (line) =>
      !line.missing &&
      line.text !== citation &&
      (line.kind === "result" ||
        (working && line.text !== current && line.text !== panel.identity.task?.value)),
  );
  const attention = semantic.attention?.value !== citation ? semantic.attention : undefined;
  if (!briefLines.length && !monologue && !(working && (semantic.purpose || attention)))
    return null;
  const readerLabel = semantic.reader.resolved_model_id ?? semantic.reader.configured_model;

  return (
    <details data-codec-semantic-read data-state={semantic.state} className={styles.semanticRead}>
      <summary className={styles.semanticSummaryLine}>
        <span className={styles.semanticBriefHeader}>
          <span className={styles.semanticEyebrow}>AI summary</span>
          {working && semantic.phase?.value && semantic.phase.value !== "unknown" && (
            <span className={styles.semanticPhase}>{humanizeCueToken(semantic.phase.value)}</span>
          )}
        </span>
        <span className={styles.semanticBriefLines}>
          {briefLines.map((line) => (
            <span
              key={line.kind}
              data-codec-semantic-brief-line={line.kind}
              className={styles.semanticBriefLine}
            >
              <span className={styles.semanticBriefLabel}>{line.label}</span>
              <Tooltip
                side="bottom"
                align="start"
                triggerClassName={styles.semanticBriefTooltipTrigger}
                className="max-w-sm"
                content={
                  <div className="space-y-1">
                    <p className="font-semibold">
                      {line.label} · {line.text}
                    </p>
                    {line.field ? (
                      <p className="text-muted-foreground">
                        {humanizeCueToken(line.field.basis)} · {line.field.confidence} confidence ·
                        observed {formatReceiptTime(line.field.observed_at)} ·{" "}
                        {line.field.evidence_event_ids?.length ?? 0} cited evidence events
                      </p>
                    ) : (
                      <p className="text-muted-foreground">
                        No current model-generated value was recorded for this line.
                      </p>
                    )}
                  </div>
                }
              >
                <span className={styles.semanticBriefText}>{line.text}</span>
              </Tooltip>
            </span>
          ))}
        </span>
      </summary>
      <div className={styles.semanticBody}>
        {working && (
          <>
            {semantic.headline && semantic.summary && semantic.summary.value !== citation && (
              <p className={styles.semanticDetail}>
                <span>Summary</span> {semantic.summary.value}
              </p>
            )}
            {monologue && (
              <p className={styles.semanticDetail}>
                <span>Imagined monologue</span> <i>{monologue}</i>
              </p>
            )}
            {semantic.purpose && (
              <p className={styles.semanticDetail}>
                <span>Purpose</span> {semantic.purpose.value}
              </p>
            )}
            {attention && (
              <p className={styles.semanticDetail}>
                <span>Attention</span> {attention.value}
              </p>
            )}
            {semantic.tags && semantic.tags.value.length > 0 && (
              <p className={styles.semanticTags}>{semantic.tags.value.join(" · ")}</p>
            )}
          </>
        )}
        <p className={styles.semanticReceipt}>
          <span>{semantic.reader.harness}</span>
          <span>{readerLabel}</span>
          <span>model synthesis</span>
          {semantic.reader.model_attestation && (
            <span>{humanizeCueToken(semantic.reader.model_attestation)}</span>
          )}
          {(semantic.usage ||
            semantic.reader_outcome === "accepted" ||
            semantic.reader_outcome === "invalid") && (
            <span>{formatSemanticUsageReceipt(semantic.usage)}</span>
          )}
          {semantic.state === "current" && (
            <span>expires {formatSemanticTime(semantic.expires_at)}</span>
          )}
        </p>
      </div>
    </details>
  );
}

function SemanticServiceUsage({ status }: { status: CodecSemanticServiceStatus }) {
  const calls = status.rolling_calls;
  const quality = status.rolling_quality;
  const summaryState = !status.running
    ? "off"
    : !calls.limit
      ? "waiting for readers"
      : !calls.available
        ? "at limit"
        : calls.routine_available === 0
          ? "priority only"
          : "on";
  const reserved = calls.available - (calls.routine_available ?? calls.available);
  const rollingLines = formatSemanticUsageAggregate("rolling hour", status.rolling_usage);
  const processLines = formatSemanticUsageAggregate("this reader process", status.process_usage);
  return (
    <details
      data-codec-semantic-usage
      data-state={status.state}
      className={styles.semanticServiceDetails}
    >
      <summary className={styles.semanticServiceSummary}>
        <Badge
          data-codec-semantic-service
          data-state={status.state}
          variant={status.running ? "outline" : "secondary"}
          title="Open semantic reader usage details"
        >
          Summaries {summaryState}
          {calls.limit > 0 && ` · ${calls.used}/${calls.limit} calls`}
          {status.last_error_code ? ` · ${humanizeCueToken(status.last_error_code)}` : ""}
        </Badge>
      </summary>
      <div className={styles.semanticServicePanel}>
        <p>
          Reader {status.running ? "running" : "stopped"} · {status.pending_count} pending
          {status.last_error_code
            ? ` · latest error ${humanizeCueToken(status.last_error_code)}`
            : ""}
        </p>
        {calls.active_sessions !== undefined && (
          <div className={styles.semanticServiceTotals}>
            <p>
              Rolling hour · {calls.active_sessions} active sessions · {calls.eligible_readers}{" "}
              eligible readers
            </p>
            <p>
              {calls.routine_available} calls left for routine updates · {reserved} reserved for
              priority events
            </p>
            {calls.eligible_after && <p>Next slot at {formatSemanticTime(calls.eligible_after)}</p>}
            <p>Verified summaries reused from cache this run · {status.cache_hits ?? 0}</p>
          </div>
        )}
        {(quality || status.summary_counts) && (
          <div className={styles.semanticServiceTotals} data-codec-summary-quality>
            {status.summary_counts && (
              <p>
                Summaries now · {status.summary_counts.current} current ·{" "}
                {status.summary_counts.stale} stale
              </p>
            )}
            {quality &&
              (quality.failures_observed ? (
                <>
                  <p>
                    Past hour · {quality.failures_observed} failures
                    {quality.at_capacity ? " tracked (limit reached)" : ""} ·{" "}
                    {quality.failures_recovered} recovered
                  </p>
                  <p>
                    Cause recorded for {quality.failures_observed - quality.missing_reason} of{" "}
                    {quality.failures_observed}
                    {quality.missing_reason > 0 && ` · ${quality.missing_reason} unknown`}
                  </p>
                  <p>
                    AI cited the cause for {quality.failures_explained} of{" "}
                    {quality.failures_observed}
                    {quality.median_ms !== undefined &&
                      ` · median ${Math.round(quality.median_ms / 1000)}s`}
                  </p>
                </>
              ) : (
                <p>No failures recorded in the past hour</p>
              ))}
          </div>
        )}
        <div className={styles.semanticServiceRoutes}>
          {status.routes.map((route) => (
            <p key={route.harness}>
              <span>{route.harness}</span>
              {" → "}
              {route.resolved_model_id ?? route.invocation_model_id}
              {route.available === false
                ? ` · ${readerIssue(route.reason_code)}`
                : route.model_attestation
                  ? ` · ${humanizeCueToken(route.model_attestation)}`
                  : " · not yet attested"}
            </p>
          ))}
        </div>
        <div className={styles.semanticServiceTotals}>
          {[
            ...rollingLines.map((line) => ({ scope: "rolling", line })),
            ...processLines.map((line) => ({ scope: "process", line })),
          ].map(({ scope, line }) => (
            <p key={`${scope}:${line}`}>{line}</p>
          ))}
        </div>
        {status.rolling_usage.breakdowns.length > 0 && (
          <div className={styles.semanticServiceBreakdowns}>
            {status.rolling_usage.breakdowns.map((row) => {
              const label = `${row.harness ?? "unattributed"} · ${row.resolved_model_id ?? row.configured_model ?? "unresolved model"}`;
              const key = JSON.stringify([
                row.harness ?? "unattributed",
                row.configured_model ?? "unattributed",
                row.resolved_model_id ?? "unresolved",
                row.model_attestation ?? "unattested",
              ]);
              const lines = formatSemanticUsageAggregate(label, { ...row, breakdowns: [] });
              return (
                <div key={key}>
                  {lines.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </details>
  );
}

function formatSemanticTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : "unknown";
}

function ArtifactCue({ cue }: { cue: NonNullable<CodecPanelScene["artifact_cue"]> }) {
  return (
    <Tooltip
      side="top"
      align="start"
      className="max-w-sm p-2"
      content={<ArtifactCueDetails cue={cue} />}
    >
      <Badge data-codec-artifact-cue variant="secondary">
        <PackageCheck className="mr-1 size-3" aria-hidden />
        {cue.value.operation} {humanizeCueToken(cue.value.kind)}
      </Badge>
    </Tooltip>
  );
}

function ArtifactCueDetails({ cue }: { cue: NonNullable<CodecPanelScene["artifact_cue"]> }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const imageHash = cue.value.kind === "image" ? cue.value.image_hash : undefined;
  const imageUrl = !standaloneViewer && imageHash ? `/api/image/${imageHash}` : undefined;
  return (
    <div className="space-y-2">
      <div>
        <p className="font-semibold">
          Artifact · {cue.value.operation} {humanizeCueToken(cue.value.kind)}
        </p>
        <p className="text-muted-foreground">
          {cue.provenance} · {cue.confidence} confidence · observed{" "}
          {formatReceiptTime(cue.observed_at)}
        </p>
        {(cue.value.image_media_type || cue.value.image_bytes !== undefined) && (
          <p className="text-muted-foreground">
            {[cue.value.image_media_type, formatCompactBytes(cue.value.image_bytes)]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
      </div>
      {imageUrl && (
        <a
          data-codec-artifact-image-link
          href={imageUrl}
          target="_blank"
          rel="noreferrer"
          className="group block overflow-hidden rounded-md border border-border bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {previewFailed ? (
            <span className="flex h-28 items-center justify-center px-4 text-center text-muted-foreground">
              Preview unavailable · open the retained image in a new tab
            </span>
          ) : (
            // biome-ignore lint/performance/noImgElement: content-addressed Harnery thumbnail is already resized by the image API
            <img
              src={`${imageUrl}?w=360`}
              alt="Created artifact preview"
              loading="lazy"
              decoding="async"
              onError={() => setPreviewFailed(true)}
              className="max-h-52 w-full object-contain"
            />
          )}
          <span className="flex items-center justify-center gap-1 border-t border-border px-2 py-1.5 font-medium text-foreground group-hover:bg-muted/50">
            Open full-size image in a new tab <ExternalLink className="size-3" aria-hidden />
          </span>
        </a>
      )}
    </div>
  );
}

function formatCompactBytes(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function IntentHistory({ intents }: { intents: CodecIntentSignal[] }) {
  const visible = intents.slice(0, 3);
  return (
    <section data-codec-intent-history className={styles.intentHistory} aria-label="Recent intents">
      <h3>Recent activity</h3>
      <ol>
        {visible.map((intent, index) => (
          <li key={intent.event_id} data-depth={index + 1}>
            <Tooltip
              side="bottom"
              align="start"
              triggerClassName={styles.intentTooltipTrigger}
              className="max-w-sm"
              content={
                <div className="space-y-1">
                  <p className="font-semibold">
                    #{index + 1} · {intent.text}
                  </p>
                  <p className="text-muted-foreground">
                    {intent.tool_name ?? humanizeCueToken(intent.category)} ·{" "}
                    {humanizeCueToken(intent.event_type)} · observed{" "}
                    {formatReceiptTime(intent.observed_at)}
                  </p>
                  <p className="text-muted-foreground">
                    {intent.live_overlay ? "Local live-display overlay" : "Sanitized event label"}
                    {intent.adapter ? ` · ${intent.adapter}` : ""}
                  </p>
                  <code className="block break-all text-[10px] text-foreground/75">
                    {intent.event_id}
                  </code>
                </div>
              }
            >
              <span data-codec-intent-line className={styles.intentLine}>
                {intent.text}
              </span>
            </Tooltip>
          </li>
        ))}
      </ol>
    </section>
  );
}

function formatReceiptTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })
    : "unknown time";
}

/** Current operation is a span-derived fact, separate from declared task and
 * expressive styling. Its state names observable flow, never cognition. */
function OperationCue({
  panel,
  operation,
}: {
  panel: CodecPanelScene;
  operation: NonNullable<CodecPanelScene["operation"]>;
}) {
  const Icon = CATEGORY_ICONS[operation.value.category] ?? CircleDashed;
  const headline = operation.value.intent ?? operation.value.label;
  const metadata = [
    operation.value.tool_name ? humanizeCueToken(operation.value.tool_name) : operation.value.label,
    humanizeCueToken(operation.value.category),
    humanizeCueToken(operation.value.state),
    operation.value.elapsed_ms !== undefined
      ? formatElapsed(operation.value.elapsed_ms)
      : undefined,
  ]
    .filter((part) => part && part !== headline)
    .join(" · ");
  const outputSummary = operation?.value.output_observations
    ? `${operation.value.output_observations} output ${operation.value.output_observations === 1 ? "signal" : "signals"}${
        operation.value.output_bytes !== undefined
          ? ` · ${formatCompactBytes(operation.value.output_bytes)}`
          : ""
      }`
    : undefined;
  return (
    <Tooltip
      side="bottom"
      align="start"
      triggerClassName={styles.fullWidthTooltip}
      content={
        <div className="space-y-1">
          <p className="font-semibold">{headline}</p>
          {operation.value.intent && (
            <p className="text-muted-foreground">Observed operation · {operation.value.label}</p>
          )}
          <p>{metadata}</p>
          {outputSummary && <p>{outputSummary}</p>}
          {operation.value.duration_sample_count !== undefined && (
            <p className="text-muted-foreground">
              {operation.value.duration_sample_count} comparable successful duration samples
              {operation.value.long_running_threshold_ms !== undefined
                ? ` · long-running after ${formatElapsed(operation.value.long_running_threshold_ms)}`
                : " · baseline still forming"}
            </p>
          )}
          <p className="text-muted-foreground">
            {operation.provenance} · {operation.confidence} confidence · observed{" "}
            {formatReceiptTime(operation.observed_at)}
          </p>
        </div>
      }
    >
      <div
        data-codec-operation-cue
        data-enriched="true"
        role="status"
        className={cn(
          styles.operationCue,
          panel.presence.value === "online" &&
            panel.activity.value === "working" &&
            panel.telemetry?.value !== "degraded" &&
            styles.operationCueLive,
        )}
        aria-label={`Current operation: ${headline}. ${metadata}`}
      >
        <Icon className={styles.operationIcon} aria-hidden />
        <span className={styles.operationLabel}>{headline}</span>
        <span
          className={cn(
            styles.operationState,
            operation?.value.state === "output-flow" &&
              isWorking(panel) &&
              panel.telemetry?.value !== "degraded" &&
              styles.outputFlow,
          )}
        >
          {metadata}
          {outputSummary && ` · ${outputSummary}`}
        </span>
      </div>
    </Tooltip>
  );
}

function humanizeCueToken(value: string): string {
  return value.replace(/[_-]+/g, " ");
}

function formatElapsed(value: number): string {
  const seconds = Math.max(0, Math.floor(value / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Intent capsule: solid treatment for event-backed focus, dotted + labeled
 * for inferred. Never inner monologue; always carries a text equivalent. */
function FocusBubble({ panel, text }: { panel: CodecPanelScene; text: string }) {
  const bubble = panel.focus_bubble;
  if (!bubble) return null;
  const inferred = bubble.value.basis === "inferred";
  return (
    <Tooltip
      side="bottom"
      align="start"
      triggerClassName={styles.fullWidthTooltip}
      content={
        <div className="space-y-1">
          <p className="font-semibold">Latest focus · {text}</p>
          <p className="text-muted-foreground">
            {bubble.value.basis} · {bubble.provenance} provenance · {bubble.confidence} confidence
            {bubble.value.live_overlay ? " · local live-display overlay" : ""}
          </p>
        </div>
      }
    >
      <p
        data-codec-focus
        className={cn(
          "mt-2 flex w-full max-w-full flex-wrap items-center gap-x-1 gap-y-0 rounded-2xl border px-2.5 py-1 text-pretty text-xs leading-relaxed",
          styles.focusBubble,
          inferred ? "border-dashed text-muted-foreground" : "text-foreground",
        )}
      >
        <span className={styles.focusText}>{text}</span>
        {inferred && <span className="flex-none opacity-90">· inferred</span>}
      </p>
    </Tooltip>
  );
}

/** Character-pack portrait with the neutral-letter treatment as fallback.
 * The scanline frame matches the pack art; working portraits breathe gently
 * (motion-gated); offline/unknown presence renders subdued static. A failed
 * request is keyed to its exact source and retried on a bounded backoff
 * (lib/codec/portrait.ts), so one transient miss never holds the letter for
 * the life of the mount. */
function Portrait({ panel, effect }: { panel: CodecPanelScene; effect?: CodecEffectEndpoint }) {
  const frame = useRef<HTMLSpanElement>(null);
  const visible = usePortraitVisible(frame);
  const [failure, setFailure] = useState<PortraitFailure | null>(null);
  const letter = (panel.identity.display_name[0] ?? "?").toUpperCase();
  const source = portraitSource(panel);
  const src = portraitImageSrc(source, failure);
  const online = panel.presence.value === "online";

  useEffect(() => {
    if (failure?.phase !== "waiting" || failure.source !== source) return;
    const delay = portraitRetryDelayMs(failure);
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      setFailure((current) => (current === failure ? beginPortraitRetry(current) : current));
    }, delay);
    return () => clearTimeout(timer);
  }, [failure, source]);

  return (
    <span
      ref={frame}
      className={cn(styles.portraitFrame, !online && styles.portraitStatic)}
      aria-hidden
    >
      {src ? (
        <CodecPortraitImage
          src={src}
          motion={
            visible &&
            online &&
            panel.expression.value === "neutral" &&
            panel.character.neutral_motion
              ? panel.character
              : undefined
          }
          onLoad={() => {
            if (failure) setFailure(null);
          }}
          onError={() => {
            if (source) setFailure((current) => recordPortraitFailure(source, current));
          }}
          className={cn(styles.portraitImage, !online && styles.portraitImageOffline)}
        />
      ) : (
        <span
          className={cn(
            styles.portraitFallback,
            online ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {letter}
        </span>
      )}
      <PortraitAtmosphere panel={panel} effect={effect} visible={visible && Boolean(src)} />
    </span>
  );
}

/** Permanent context-reserve instrument. Exact measurements paint the dial;
 * missing telemetry keeps the instrument in place but marks it unavailable. */
function ContextGauge({ panel }: { panel: CodecPanelScene }) {
  const band = panel.context_band.value;
  const usage = panel.context_usage?.value;
  const remaining = usage ? Math.max(0, Math.min(100, usage.remaining_percent)) : undefined;
  const remainingLabel = remaining === undefined ? "—" : `${Math.round(remaining)}%`;
  const label =
    remaining === undefined
      ? "Context remaining unavailable"
      : `Context remaining ${remaining.toFixed(1)} percent, ${band} capacity`;
  const gaugeStyle = {
    "--codec-context-remaining": `${remaining ?? 0}%`,
  } as CSSProperties;
  const visualBand = remaining === undefined ? "unknown" : band;

  return (
    <Tooltip
      side="left"
      triggerClassName={styles.contextGaugeTooltipTrigger}
      content={
        <div className="space-y-1">
          <p className="font-semibold">
            Context reserve ·{" "}
            {remaining === undefined ? "awaiting telemetry" : `${remaining.toFixed(1)}% remaining`}
          </p>
          {usage ? (
            <>
              <p>
                {usage.used_percent.toFixed(1)}% used · {usage.remaining_percent.toFixed(1)}%
                remaining
              </p>
              {usage.used_tokens !== undefined && usage.limit_tokens !== undefined && (
                <p>
                  {usage.used_tokens.toLocaleString()} / {usage.limit_tokens.toLocaleString()}{" "}
                  tokens
                  {usage.remaining_tokens !== undefined
                    ? ` · ${usage.remaining_tokens.toLocaleString()} remaining`
                    : ""}
                </p>
              )}
            </>
          ) : (
            <p>Exact usage is unavailable for this observation.</p>
          )}
          <p className="text-muted-foreground">
            {panel.context_band.provenance} · {panel.context_band.confidence} confidence · observed{" "}
            {formatReceiptTime(panel.context_band.observed_at)}
          </p>
        </div>
      }
    >
      <span
        data-codec-context-gauge
        data-context-band={visualBand}
        className={styles.contextGauge}
        style={gaugeStyle}
        aria-label={label}
        role="img"
      >
        <span className={styles.contextGaugeDial} aria-hidden>
          <span className={styles.contextGaugeValue}>{remainingLabel}</span>
        </span>
        <span className={styles.contextGaugeCaption} aria-hidden>
          context left
        </span>
        <span className="sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}

function ActionTrail({ actions }: { actions: CodecRecentAction[] }) {
  if (actions.length === 0) return null;
  return (
    <ul className={styles.actionTrail} aria-label="Recent actions">
      {actions.map((action) => {
        const Icon = CATEGORY_ICONS[action.category] ?? CircleDashed;
        return (
          <li key={action.event_id}>
            <Tooltip
              side="top"
              content={`${humanizeCueToken(action.category)} action · ${action.outcome} · observed ${formatReceiptTime(action.observed_at)} · event ${action.event_id}`}
            >
              <span
                data-codec-action
                className={cn(
                  styles.actionIcon,
                  action.outcome === "error"
                    ? "border-red-300 text-red-600 dark:border-red-900 dark:text-red-400"
                    : "text-muted-foreground",
                )}
              >
                <Icon className="size-3.5" aria-hidden />
                <span>
                  {action.category} {action.outcome}
                </span>
              </span>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}
