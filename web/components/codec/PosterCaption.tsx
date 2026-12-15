import type { CodecPanelScene } from "@/lib/codec/contracts";
import { primaryIncident } from "@/lib/codec/incident-summary";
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
  if (!primary) return null;
  const repeated = compact && detail === primaryIncident(panel)?.value.action;
  return (
    <span className={styles.lines} data-compact={compact || undefined}>
      <span className={styles.primary} data-codec-caption="primary">
        {primary}
      </span>
      {detail && !repeated && (
        <span className={styles.detail} data-codec-caption="detail">
          {detail}
        </span>
      )}
    </span>
  );
}
