"use client";

import type { CSSProperties } from "react";
import { Tooltip } from "@/components/ui/tooltip";
import { adapterLabel } from "@/lib/adapter";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import { badgeModel, EFFORT_LEVELS, reportedRuntime } from "@/lib/codec/runtime-labels";
import styles from "./codecRuntime.module.css";

const harnesses = new Map([
  ["codex", { color: "#65eeff", path: "M2 2l6 6-6 6M9 14h6" }],
  [
    "claude-code",
    { color: "#ffad83", path: "M8 1v14M1 8h14M3 3l10 10M3 13L13 3M5 1.6l6 12.8M1.6 11l12.8-6" },
  ],
  ["antigravity", { color: "#cea1ff", path: "M1 13C5 13 5 2 8 2S11 13 15 13M6 11l2-3 2 3" }],
  ["cursor", { color: "#fbfdff", path: "M2 1l12 8-6 1-3 5zM8 10l5 5" }],
  ["opencode", { color: "#9ef68b", path: "M2 2h12v12H2zM6 7h4v7H6z" }],
]);

function HarnessMark({ name }: { name: string | null }) {
  const mark = harnesses.get(name ?? "");
  return mark ? (
    <path
      d={mark.path}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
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
  const accent = harnesses.get(harness ?? "")?.color ?? "#bbccdf";
  const ink = { "--badge-ink": accent } as CSSProperties;
  const rows = [
    {
      name: "Harness",
      value: harness ? adapterLabel(harness) : null,
      mark: <HarnessMark name={harness} />,
      extra: runtime?.harness_version,
    },
    { name: "Model", value: model?.base, mark: null, extra: runtime?.model_provider },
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
                      (model?.code ?? "?")
                    )}
                  </span>
                  {row.name}
                </dt>
                <dd>
                  {row.value ?? "Not reported"}
                  {row.extra && <small>{row.extra}</small>}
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
          <g transform="translate(6 4)">
            <HarnessMark name={harness} />
          </g>
          <g transform="translate(27 4)">
            <SpeedMark speed={speed} />
          </g>
          <text
            x="24"
            y="34"
            textAnchor="middle"
            fill="white"
            fontSize={(model?.code.length ?? 0) > 4 ? 12 : 15}
            letterSpacing="-.6"
          >
            {model?.code ?? "?"}
          </text>
          <g transform="translate(5.6 38)">
            <EffortMark effort={effort} />
          </g>
        </svg>
      </span>
    </Tooltip>
  );
}
