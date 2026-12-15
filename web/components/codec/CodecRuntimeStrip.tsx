"use client";

import { Info } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import type { CodecPanelScene, CodecRuntimeValue } from "@/lib/codec/contracts";

import styles from "./codecRuntime.module.css";

const FIELDS = ["harness", "model", "effort", "speed"] as const;
type RuntimeField = (typeof FIELDS)[number];

function modelLabel(model: string, effort: string | null | undefined): string {
  const suffix = effort?.trim().toLowerCase();
  if (!suffix || suffix === "unknown-effort" || !model.toLowerCase().endsWith(`-${suffix}`)) {
    return model;
  }
  return model.slice(0, -suffix.length - 1) || model;
}

/** Keep each reported value readable even when the harness omits other fields. */
export function CodecRuntimeStrip({ panel }: { panel: CodecPanelScene }) {
  const runtime = panel.runtime?.value;
  const reported = FIELDS.flatMap((field) => {
    const value = runtime?.[field]?.trim();
    return value && value !== `unknown-${field}` ? [{ field, value }] : [];
  });
  if (!reported.length) {
    return (
      <p data-codec-runtime className={styles.unavailable}>
        No runtime settings reported
      </p>
    );
  }
  const missing = FIELDS.filter((key) => !reported.some(({ field }) => field === key));
  const note = missing.length ? `Not reported: ${missing.join(", ")}.` : "";
  return (
    <ul data-codec-runtime className={styles.strip} aria-label="Agent runtime configuration">
      {reported.map(({ field, value }, index) => {
        const label = field === "model" ? modelLabel(value, runtime?.effort) : value;
        const explain = index === 0 && missing.some((key) => key !== "speed");
        return (
          <li key={field} className={styles.item}>
            <Tooltip
              side="bottom"
              align="start"
              triggerClassName={styles.trigger}
              content={
                <RuntimeTooltip
                  field={field}
                  value={value}
                  runtime={runtime}
                  panel={panel}
                  note={index === 0 ? note : ""}
                />
              }
            >
              <span
                role="note"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: focus opens the same explanation as touch and hover.
                tabIndex={0}
                data-runtime-field={field}
                className={styles.field}
                aria-label={`${field}: ${label}${explain ? `. ${note}` : ""}`}
              >
                <span className={styles.label}>
                  {field}
                  {explain && <Info aria-hidden size={11} />}
                </span>
                <strong className={styles.value}>{label}</strong>
              </span>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}

function RuntimeTooltip({
  field,
  value,
  runtime,
  panel,
  note,
}: {
  field: RuntimeField;
  value: string;
  runtime: CodecRuntimeValue | undefined;
  panel: CodecPanelScene;
  note: string;
}) {
  const source = panel.runtime;
  const details =
    field === "harness"
      ? runtime?.harness_version && `Harness version ${runtime.harness_version}.`
      : field === "model"
        ? runtime?.model_provider && `Provider: ${runtime.model_provider}.`
        : runtime?.harness === "cursor" && runtime.model?.split("-").includes(value)
          ? `Explicitly encoded in the canonical Cursor model id ${runtime.model}.`
          : `The adapter reported this ${field} setting.`;

  return (
    <div className="space-y-1">
      <p className="font-semibold wrap-anywhere">
        {field} · {value}
      </p>
      {details && <p>{details}</p>}
      {note && <p>{note}</p>}
      {source && (
        <p className="text-muted-foreground">
          {source.provenance} · {source.confidence} confidence
        </p>
      )}
    </div>
  );
}
