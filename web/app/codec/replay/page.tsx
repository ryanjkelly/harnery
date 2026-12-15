/** Synthetic Codec choreography. This route never reads or streams live coordination state. */

import { CodecView } from "@/components/codec/CodecView";
import styles from "@/components/codec/codec.module.css";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";

export default function CodecReplayPage() {
  const phases = createCodecReplayPhases();
  const scene = phases[0]?.scene;
  if (!scene) return null;

  return (
    <main className={styles.codecPage} data-codec-replay-page>
      <div className={styles.pageGrid} aria-hidden />
      <div className={styles.codecStage}>
        <CodecView initialScene={scene} mode="replay" replayPhases={phases} />
      </div>
    </main>
  );
}
