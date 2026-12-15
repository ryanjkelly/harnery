/** Interactive synthetic harness for testing the real Codec view. */

import { CodecDebugLab } from "@/components/codec/CodecDebugLab";
import codecStyles from "@/components/codec/codec.module.css";
import { FALLBACK_PACK } from "@/lib/codec/contracts";
import type { CodecDebugAgent } from "@/lib/codec/debug-scene";
import { hasNeutralArt } from "@/lib/codec/neutral-art";
import { listPacks } from "@/lib/codec/packs";
import { COORD_NAMES } from "../../../../src/core/agents/state/name-pool";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function CodecDebugPage() {
  const packs = listPacks();
  const agents: CodecDebugAgent[] = COORD_NAMES.slice(0, 52).map((name, index) => {
    const pack = packs[index] ?? FALLBACK_PACK;
    return {
      id: `debug-agent-${index + 1}`,
      name,
      packId: pack.pack_id,
      packVersion: pack.pack_version,
      neutralMotion: hasNeutralArt(pack.pack_id, pack.pack_version),
    };
  });

  return (
    <main className={codecStyles.codecPage} data-codec-debug-page>
      <div className={codecStyles.pageGrid} aria-hidden />
      <CodecDebugLab agents={agents} />
    </main>
  );
}
