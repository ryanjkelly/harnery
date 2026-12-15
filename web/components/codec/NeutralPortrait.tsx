"use client";

import { type CSSProperties, memo, useId } from "react";
import { neutralDrawing } from "@/lib/codec/neutral-motion";
import styles from "./neutralPortrait.module.css";

/** The original img stays underneath as a stationary background. Move the
 * traced figure as a unit, pivoting the head at the neck and feathering
 * that second layer into the collar. All coordinates are native art pixels. */
export const NeutralPortrait = memo(function NeutralPortrait({
  id,
  version,
  src,
}: {
  id: string;
  version: string;
  src: string;
}) {
  const key = useId().replaceAll(":", "");
  const art = neutralDrawing(id, version);
  if (!art) return null;
  const shape = `${key}-body`;
  const fade = `${key}-fade`;
  const mask = `${key}-mask`;
  const pixels = `${key}-art`;
  return (
    <span className={styles.bounds} data-codec-motion={id} aria-hidden>
      <svg
        className={styles.plane}
        viewBox="0 0 512 768"
        aria-hidden="true"
        style={
          {
            "--breath": `${art.breath}ms`,
            "--tilt": `${art.tilt}ms`,
            "--phase": `${art.phase}ms`,
          } as CSSProperties
        }
      >
        <defs>
          <clipPath id={shape}>
            <path d={art.silhouette} />
          </clipPath>
          <linearGradient id={fade} x1="0" x2="0" y1="0" y2="1">
            <stop offset=".52" stopColor="white" />
            <stop offset=".72" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <mask id={mask}>
            <rect width="512" height="768" fill={`url(#${fade})`} />
          </mask>
          <image id={pixels} href={src} width="512" height="768" />
        </defs>
        <g className={styles.breath}>
          <use href={`#${pixels}`} clipPath={`url(#${shape})`} />
          <g mask={`url(#${mask})`}>
            <g className={styles.tilt} clipPath={`url(#${shape})`}>
              <use href={`#${pixels}`} />
              {art.eyes && (
                <g className={styles.blink} data-codec-blink="">
                  {art.eyes.map(([lid, lash, skin]) => (
                    <g key={lash}>
                      <path d={lid} fill={skin} stroke={skin} strokeWidth="1" strokeOpacity=".65" />
                      <path
                        d={lash}
                        fill="none"
                        stroke="#251719"
                        strokeWidth="3.6"
                        strokeLinecap="round"
                      />
                    </g>
                  ))}
                </g>
              )}
            </g>
          </g>
        </g>
      </svg>
    </span>
  );
});
