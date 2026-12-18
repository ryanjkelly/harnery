"use client";

import type { CSSProperties } from "react";
import { Tooltip } from "@/components/ui/tooltip";
import { adapterLabel } from "@/lib/adapter";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import { badgeModel, EFFORT_LEVELS, reportedRuntime } from "@/lib/codec/runtime-labels";
import { standaloneViewer, viewerAssets } from "@/lib/codec/viewer";
import styles from "./codecRuntime.module.css";

// Keep asset URLs local and independent of arbitrary runtime identifiers.
// SVG artwork and attribution live together in public/codec-logos.
const harnessColors = new Map([
  ["codex", "#65eeff"],
  ["claude-code", "#ffad83"],
  ["antigravity", "#cea1ff"],
  ["cursor", "#fbfdff"],
  ["opencode", "#9ef68b"],
]);
const providers = new Set(["openai", "anthropic", "google", "gemini"]);

function logoUrl(name?: string | null) {
  const id = name?.trim().toLowerCase();
  const base = standaloneViewer ? `${viewerAssets}codec-logos` : "/codec-logos";
  return id && (harnessColors.has(id) || providers.has(id)) ? `${base}/${id}.svg` : null;
}

function HarnessMark({ name }: { name: string | null }) {
  const logo = logoUrl(name);
  return logo ? (
    <image href={logo} width="16" height="16" />
  ) : (
    <text x="8" y="13" textAnchor="middle" fontSize="12" fill="currentColor">
      {name?.slice(0, 2).toUpperCase() ?? "?"}
    </text>
  );
}

function SpeedMark({ speed }: { speed: string | null }) {
  if (!speed) return <path d="M4 8h8" stroke="#9faac2" strokeWidth="2" strokeLinecap="round" />;
  if (speed === "fast") return <path fill="#ffe276" d="M9 0h6L9 6h5L3 16l3-7H1z" />;
  if (speed === "standard")
    return (
      <path
        d="M3 4l5 4-5 4M9 4l5 4-5 4"
        fill="none"
        stroke="#eff7ff"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    );
  return (
    <text x="8" y="13" textAnchor="middle" fontSize="12" fill="white">
      {speed.slice(0, 2).toUpperCase()}
    </text>
  );
}

function EffortMark({ effort }: { effort: string | null }) {
  const level = EFFORT_LEVELS.indexOf(effort ?? "");
  if (!effort) return <path stroke="#9faac2" strokeDasharray="2 3" strokeWidth="2" d="M1 3h36" />;
  if (level < 0)
    return (
      <text x="18" y="6" textAnchor="middle" fontSize="8" fill="currentColor">
        {effort.slice(0, 6).toUpperCase()}
      </text>
    );
  return (
    <>
      {[1, 2, 3, 4, 5, 6, 7].map((i) => (
        <rect
          key={i}
          x={(i - 1) * 5.4}
          y="0"
          width="4.3"
          height="5"
          rx="1"
          fill={i <= level ? "currentColor" : "#394356"}
        />
      ))}
    </>
  );
}

export function CodecRuntimeBadge({ panel }: { panel: CodecPanelScene }) {
  const runtime = panel.runtime?.value;
  const values = reportedRuntime(runtime);
  const { harness, speed, effort } = values;
  const model = badgeModel(values);
  const missingModel = panel.machine ? `Not reported by ${panel.machine}` : "Not reported";
  const modelCode = model?.code ?? (panel.machine ? "—" : "?");
  const providerLogo = logoUrl(runtime?.model_provider);
  const accent = harnessColors.get(harness ?? "") ?? "#bbccdf";
  const ink = { "--badge-ink": accent } as CSSProperties;
  const rows = [
    {
      name: "Harness",
      value: harness ? adapterLabel(harness) : null,
      mark: <HarnessMark name={harness} />,
      extra: runtime?.harness_version,
    },
    {
      name: "Model",
      value: model?.base ?? missingModel,
      mark: null,
      extra: runtime?.model_provider,
    },
    { name: "Effort", value: effort, mark: <EffortMark effort={effort} /> },
    { name: "Speed", value: speed, mark: <SpeedMark speed={speed} /> },
  ];
  const label = rows.map((r) => `${r.name} ${r.value ?? "not reported"}`).join(", ");
  return (
    <Tooltip
      align="end"
      side="bottom"
      delay={120}
      triggerClassName={styles.badgePosition}
      className={styles.badgePopup}
      content={
        <div data-codec-runtime-details className={styles.legend} style={ink}>
          <strong>{panel.identity.display_name} · Runtime</strong>
          <dl>
            {rows.map((row) => (
              <div key={row.name}>
                <dt>
                  <span aria-hidden>
                    {row.mark ? (
                      <svg
                        aria-hidden="true"
                        role="presentation"
                        viewBox={row.name === "Effort" ? "0 -4 37 14" : "0 0 16 16"}
                      >
                        {row.mark}
                      </svg>
                    ) : (
                      modelCode
                    )}
                  </span>
                  {row.name}
                </dt>
                <dd>
                  {row.value ?? "Not reported"}
                  {row.extra && (
                    <small>
                      {row.name === "Model" && providerLogo && (
                        <svg aria-hidden="true" role="presentation" viewBox="0 0 16 16">
                          <image href={providerLogo} width="16" height="16" />
                        </svg>
                      )}
                      {row.extra}
                    </small>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      }
    >
      <span
        role="note"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the badge exposes the same details on keyboard focus and touch.
        tabIndex={0}
        aria-label={`${panel.identity.display_name} runtime. ${label}`}
        data-codec-runtime-badge
        className={styles.badge}
        style={ink}
      >
        <svg viewBox="0 0 48 48" aria-hidden="true" role="presentation">
          <g transform="translate(4.5 2) scale(1.25)">
            <HarnessMark name={harness} />
          </g>
          <g transform="translate(28 5) scale(.9)">
            <SpeedMark speed={speed} />
          </g>
          <text
            x="24"
            y="35"
            textAnchor="middle"
            fill="white"
            fontSize={(model?.code.length ?? 0) > 4 ? 13.5 : 16.5}
            letterSpacing="-.6"
          >
            {modelCode}
          </text>
          <g transform="translate(5.6 39)">
            <EffortMark effort={effort} />
          </g>
        </svg>
      </span>
    </Tooltip>
  );
}
