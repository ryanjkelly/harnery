import { Cloud } from "lucide-react";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import { primaryIncident } from "@/lib/codec/incident-summary";
import { imaginedMonologue } from "@/lib/codec/semantic-contract";
import { theaterCaptions } from "@/lib/codec/theater";
import styles from "./posterCaption.module.css";

export function PosterCaption({
  panel,
  explanation,
  compact,
}: {
  panel: CodecPanelScene;
  explanation?: string;
  compact: boolean;
}) {
  const { primary, detail } = theaterCaptions(panel, explanation);
  const monologue = imaginedMonologue(panel);
  if (!primary && !monologue) return null;
  const repeated = compact && detail === primaryIncident(panel)?.value.action;
  return (
    <span className={styles.lines} data-compact={compact || undefined}>
      {primary && (
        <span className={styles.primary} data-codec-caption="primary">
          {primary}
        </span>
      )}
      {detail && !repeated && (
        <span className={styles.detail} data-codec-caption="detail">
          {detail}
        </span>
      )}
      {monologue && (
        <span className={styles.monologue} data-codec-caption="monologue">
          <span className={styles.imagined}>
            <Cloud aria-hidden size={14} /> Imagined
          </span>{" "}
          <i>{monologue}</i>
        </span>
      )}
    </span>
  );
}
