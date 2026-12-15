"use client";

import { LogIn, LogOut, RotateCcw, Trophy } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { CodecPanelScene, CodecScene } from "@/lib/codec/contracts";
import { portraitSource } from "@/lib/codec/portrait";
import { deriveTheaterEvents, type TheaterEvent } from "@/lib/codec/theater-events";
import styles from "./theaterBroadcast.module.css";

export const THEATER_LABELS = {
  joined: "Joined",
  departed: "Signed off",
  completed: "Task complete",
  recovered: "Retry succeeded",
} as const;
const symbols = { joined: LogIn, departed: LogOut, completed: Trophy, recovered: RotateCcw };
export type TheaterPreview = { kind: TheaterEvent["kind"]; target: string; sequence: number };
type Shot = TheaterEvent & { src: string | null };
export interface BroadcastHandle {
  play(previous: CodecScene, next: CodecScene): TheaterEvent[];
  clear(): void;
}

function shot(event: TheaterEvent, panel: CodecPanelScene): Shot {
  return { ...event, src: portraitSource(panel) };
}

const angles = Array.from({ length: 10 }, (_, i) => i * 36);
const DURATION = 2500;

/** Only the live stream calls play. Mounting, changing a filter or reconnecting
 * must never turn existing state into a new arrival or celebration. */
export const TheaterBroadcast = forwardRef<
  BroadcastHandle,
  {
    preview?: TheaterPreview;
    panels: CodecPanelScene[];
    accepts: (panel: CodecPanelScene) => boolean;
  }
>(function TheaterBroadcast({ preview, panels, accepts }, ref) {
  const [queue, setQueue] = useState<Shot[]>([]);
  const current = queue[0];
  const seen = useRef(new Set<string>());
  useImperativeHandle(
    ref,
    () => ({
      clear() {
        setQueue([]);
      },
      play(previous, next) {
        if (document.hidden) return [];
        const shots: Shot[] = [];
        for (const event of deriveTheaterEvents(previous, next, { seenIds: seen.current })) {
          if (queue.length + shots.length >= 3) break;
          const roster = event.kind === "departed" ? previous : next;
          const panel = roster.panels.find((p) => p.instance_id === event.instanceId);
          if (!panel || !accepts(panel)) continue;
          seen.current.add(event.id);
          shots.push(shot(event, panel));
        }
        if (seen.current.size > 160) seen.current = new Set([...seen.current].slice(-80));
        if (shots.length) setQueue((q) => [...q, ...shots].slice(0, 3));
        return shots;
      },
    }),
    [accepts, queue.length],
  );
  useEffect(() => {
    if (!current) return;
    const timer = window.setTimeout(() => setQueue((q) => q.slice(1)), DURATION);
    return () => window.clearTimeout(timer);
  }, [current]);
  useEffect(() => {
    const clearHidden = () => {
      if (document.hidden) setQueue([]);
    };
    document.addEventListener("visibilitychange", clearHidden);
    return () => document.removeEventListener("visibilitychange", clearHidden);
  }, []);
  const lastPreview = useRef(0);
  useEffect(() => {
    if (!preview || preview.sequence <= lastPreview.current) return;
    lastPreview.current = preview.sequence;
    const panel = panels.find((p) => p.instance_id === preview.target);
    if (!panel) return;
    setQueue([
      shot(
        {
          id: `demo-${preview.sequence}`,
          kind: preview.kind,
          name: panel.identity.display_name,
          instanceId: panel.instance_id,
        },
        panel,
      ),
    ]);
  }, [preview, panels]);

  return (
    <div className={styles.stage} role="status" aria-atomic="true">
      {current && <BroadcastArt key={current.id} event={current} />}
    </div>
  );
});

export function BroadcastArt({ event }: { event: Shot }) {
  const Icon = symbols[event.kind];
  const [missing, setMissing] = useState(false);
  return (
    <div
      data-codec-broadcast={event.kind}
      className={styles.beacon}
      style={{ animationDuration: `${DURATION}ms` }}
    >
      <div className={styles.ribbon}>
        <span className={styles.frame} aria-hidden>
          {event.src && !missing ? (
            // biome-ignore lint/performance/noImgElement: reuse the exact portrait already on the card
            <img src={event.src} alt="" width={100} height={100} onError={() => setMissing(true)} />
          ) : (
            event.name.slice(0, 1)
          )}
        </span>
        <div className={styles.caption}>
          <strong>{event.name}</strong>
          <span>{THEATER_LABELS[event.kind]}</span>
        </div>
        <span className={styles.medal} aria-hidden>
          <Icon strokeWidth={2.5} />
        </span>
      </div>
      <div className={styles.flares} aria-hidden>
        {angles.map((angle) => (
          <i key={angle} style={{ transform: `rotate(${angle}deg)` }} />
        ))}
      </div>
    </div>
  );
}
