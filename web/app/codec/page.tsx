/**
 * Codec visual director — Phase 1 experimental view (truth-first projection).
 *
 * Server component: builds the initial sanitized scene on the server so the
 * page renders complete without JS, then hands live updates to the CodecView
 * client leaf (SSE with polling fallback). Read-only by contract; there are
 * presentation controls on this surface never mutate the underlying ledger
 * or coordination state (see the host repo's Codec visual-director plan).
 */

import { CodecView } from "@/components/codec/CodecView";
import styles from "@/components/codec/codec.module.css";
import { getSharedCodecScene } from "@/lib/codec/scene-service";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function CodecPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; director?: string }>;
}) {
  const [scene, params] = await Promise.all([getSharedCodecScene(), searchParams]);

  return (
    <main className={styles.codecPage}>
      <div className={styles.pageGrid} aria-hidden />
      <div className={styles.codecStage}>
        <CodecView
          initialScene={scene}
          initialTheater={params.view !== "cards"}
          initialDirector={params.director === "1"}
        />
      </div>
    </main>
  );
}
