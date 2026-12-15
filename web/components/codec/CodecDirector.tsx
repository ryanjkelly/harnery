"use client";

import {
  ArrowRight,
  CircleAlert,
  CornerDownRight,
  Hand,
  LockKeyhole,
  Mail,
  Trophy,
  X,
} from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import type { CodecPanelScene, CodecScene } from "@/lib/codec/contracts";
import { DIRECTOR_DURATION_MS, Director, type DirectorShot } from "@/lib/codec/director";
import type { CodecEffectCue } from "@/lib/codec/effects/contracts";
import styles from "./codecDirector.module.css";

export interface DirectorHandle {
  play(cues: readonly CodecEffectCue[], scene: CodecScene): boolean;
  clear(): void;
}

interface DirectorProps {
  panels: readonly CodecPanelScene[];
  /** Evaluate a new child against the current filter before the grid commits. */
  accepts?: (panel: CodecPanelScene) => boolean;
}

const symbols = {
  completed: Trophy,
  "dependency-completed": Trophy,
  input: Hand,
  error: CircleAlert,
  blocked: LockKeyhole,
  ping: Mail,
  delegated: CornerDownRight,
};

export const CodecDirector = forwardRef<DirectorHandle, DirectorProps>(function CodecDirector(
  { panels, accepts },
  ref,
) {
  const [director] = useState(() => new Director());
  const [shot, setShot] = useState<DirectorShot>();

  useImperativeHandle(
    ref,
    () => ({
      clear() {
        setShot(undefined);
      },
      play(cues, scene) {
        if (document.hidden) return false;
        const visible = accepts ?? ((p) => panels.some((v) => v.instance_id === p.instance_id));
        const selected = director.select(cues, scene, visible, performance.now());
        if (!selected) return false;
        setShot(selected);
        return true;
      },
    }),
    [director, panels, accepts],
  );

  // Changing a filter, losing a participant or hiding the tab ends a shot.
  // Ordinary refreshes must not restart its timer or move a portrait.
  useEffect(() => {
    if (!shot) return;
    const present = (id: string) =>
      panels.some((p) => p.instance_id === id && p.presence.value === "online");
    if (!present(shot.target.id) || (shot.source && !present(shot.source.id))) setShot(undefined);
  }, [shot, panels]);

  useEffect(() => {
    if (!shot) return;
    const dismiss = () => setShot(undefined);
    const onVisibility = () => {
      if (document.hidden) dismiss();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const timer = window.setTimeout(dismiss, DIRECTOR_DURATION_MS);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("keydown", onKey);
    };
  }, [shot]);

  return (
    <div className={styles.stage}>
      <p role="status" className="sr-only">
        {shot &&
          (shot.source
            ? `${shot.title} · ${shot.source.name} to ${shot.target.name}`
            : `${shot.target.name} · ${shot.title}`)}
      </p>
      {shot && <DirectorCut key={shot.id} shot={shot} dismiss={() => setShot(undefined)} />}
    </div>
  );
});

function Face({ person }: { person: DirectorShot["target"] }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={styles.face}>
      {person.src && !failed ? (
        // biome-ignore lint/performance/noImgElement: reuse the loaded, versioned artwork in the grid
        <img alt="" src={person.src} width={512} height={512} onError={() => setFailed(true)} />
      ) : (
        person.name.slice(0, 1)
      )}
    </span>
  );
}

export function DirectorCut({ shot, dismiss }: { shot: DirectorShot; dismiss: () => void }) {
  const { source, target, kind } = shot;
  const Icon = symbols[kind];
  const roles =
    kind === "ping"
      ? ["From", "To"]
      : kind === "delegated"
        ? ["Assigned by", "Assigned to"]
        : ["Completed by", "For"];
  const caption = shot.reason ?? target.task;
  return (
    <button
      type="button"
      className={styles.cut}
      data-codec-director-shot={kind}
      data-pair={Boolean(source)}
      aria-label="Dismiss highlight and return to the wall"
      onClick={dismiss}
      style={{ animationDuration: `${DIRECTOR_DURATION_MS}ms` }}
    >
      <span className={styles.film} aria-hidden>
        <span className={styles.left}>
          <Face person={source ?? target} />
        </span>
        {source ? (
          <>
            <span className={styles.right}>
              <Face person={target} />
            </span>
            <span className={styles.line} />
            <span className={styles.sender}>
              <small>{roles[0]}</small>
              <strong>{source.name}</strong>
            </span>
            <span className={styles.recipient}>
              <small>{roles[1]}</small>
              <strong>{target.name}</strong>
            </span>
            <span className={styles.relay}>
              <span className={styles.seal}>
                <Icon />
              </span>
              <span className={styles.title}>
                {shot.title}
                <ArrowRight />
              </span>
            </span>
          </>
        ) : (
          <span className={styles.solo}>
            <span className={styles.seal}>
              <Icon />
            </span>
            <small>{shot.title}</small>
            <strong>{target.name}</strong>
            {caption && <span className={styles.caption}>{caption}</span>}
          </span>
        )}
        <span className={styles.close}>
          <X size={16} />
        </span>
      </span>
    </button>
  );
}
