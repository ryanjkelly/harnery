import type { CSSProperties } from "react";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import { type CodecEffectEndpoint, isRouteEffect } from "@/lib/codec/effects/contracts";
import styles from "./portraitAtmosphere.module.css";

type Motif = "scan" | "forge" | "trace" | "orbit" | "idle";

// The foreground follows the projected activity. An idle portrait must never
// inherit the last operation's glow while the card is showing its history.
function motif(panel: CodecPanelScene): Motif | undefined {
  if (panel.lifecycle.value === "blocked" || panel.lifecycle.value === "done") return;
  if (panel.activity.value === "idle") return "idle";
  if (panel.activity.value !== "working") return;
  const expression = panel.expression.value;
  if (["waiting", "dormant", "alert", "blocked", "wrapping-up"].includes(expression)) return;
  const category = panel.operation?.value.category;
  if (category === "test" || expression === "verifying") return "trace";
  if (category === "build" || category === "edit" || expression === "building") return "forge";
  if (category === "research" || ["investigating", "curious", "observing"].includes(expression))
    return "scan";
  return "orbit";
}

function reaction(effect?: CodecEffectEndpoint) {
  if (!effect) return;
  if (effect.kind === "completed") return "reward";
  if (isRouteEffect(effect.kind)) {
    return effect.phase;
  }
}

function Instrument({ mode }: { mode: Motif }) {
  switch (mode) {
    case "scan":
      return (
        <>
          <circle cx="24" cy="24" r="21" strokeDasharray="1 3.12" />
          <circle cx="24" cy="24" r="16" opacity=".55" />
          <circle cx="24" cy="24" r="8" opacity=".5" />
          <path d="M3 24h42M24 3v42" opacity=".35" />
          <g className={styles.sweep}>
            <path
              d="M24 24V5A19 19 0 0 1 40.5 14.5Z"
              fill="currentColor"
              fillOpacity=".28"
              stroke="none"
            />
            <path d="m24 24 16.5-9.5" stroke="white" />
          </g>
          <circle cx="16" cy="30" r="1.5" fill="white" />
          <circle cx="33" cy="19" r="2" fill="white" />
        </>
      );
    case "forge":
      return (
        <>
          <path d="M6 14v20l18 10 18-10V14M24 44V24" opacity=".65" strokeDasharray="2 2" />
          <path d="m6 34 18-10 18 10-18 10Z" fill="currentColor" fillOpacity=".21" />
          <path d="m6 24 18-10 18 10-18 10Z" fill="currentColor" fillOpacity=".32" />
          <g className={styles.plate}>
            <path d="m6 14 18-10 18 10-18 10Z" fill="currentColor" fillOpacity=".55" />
            <path d="m6 14 18 10 18-10" stroke="white" />
          </g>
        </>
      );
    case "trace":
      return (
        <>
          <path d="M4 15V9h7m26 0h7v6m0 18v6h-7m-26 0H4v-6" />
          <path d="M5 16h38M5 24h38M5 32h38" strokeDasharray="1 3" opacity=".65" />
          <path d="M4 24h8l3-5 5 14 5-20 6 15 3-4h10" strokeWidth="2" />
          <path className={styles.probe} d="M4 11v26" stroke="white" />
        </>
      );
    case "orbit":
      return (
        <g className={styles.sweep}>
          <circle cx="24" cy="24" r="18" strokeDasharray="27 8 1 9 7 5" opacity=".72" />
          <ellipse cx="24" cy="24" rx="22" ry="8" transform="rotate(-36 24 24)" />
          <circle cx="24" cy="24" r="3" fill="currentColor" />
          <circle cx="42" cy="11" r="2.5" fill="white" />
        </g>
      );
    case "idle":
      return <path d="M24 4Q25 22 38 24Q25 25 24 44Q23 25 10 24Q23 22 24 4Z" fill="white" />;
  }
}

export function PortraitAtmosphere({
  panel,
  effect,
  visible,
}: {
  panel: CodecPanelScene;
  effect?: CodecEffectEndpoint;
  visible: boolean;
}) {
  if (!visible || panel.presence.value !== "online" || panel.telemetry?.value === "degraded")
    return null;
  const pulse = reaction(effect);
  const mode = motif(panel);
  if (!mode && !pulse) return null;

  // Stable stagger, even when the roster moves between columns.
  let seed = 0;
  for (const char of panel.character.pack_id) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  return (
    <span
      aria-hidden
      className={styles.air}
      style={
        {
          "--offset": `-${(seed % 131) / 10}s`,
          "--altitude": `${32 + ((seed >>> 3) % 21)}%`,
        } as CSSProperties
      }
    >
      {mode && (
        <svg
          data-codec-atmosphere={mode}
          data-side={seed % 2 ? "right" : "left"}
          className={styles.instrument}
          viewBox="0 0 48 48"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <Instrument mode={mode} />
        </svg>
      )}
      {pulse && <span key={pulse} data-codec-reaction={pulse} className={styles.pulse} />}
    </span>
  );
}
