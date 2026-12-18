import { createRoot } from "react-dom/client";
import { CodecView } from "../components/codec/CodecView";
import styles from "../components/codec/codec.module.css";
import { type BroadcastSnapshot, broadcastScene } from "../lib/codec/broadcast-scene";
import type { CodecViewerFeed } from "../lib/codec/viewer";

declare const __CODEC_FEED_PATH__: string;
const feed: CodecViewerFeed = {
  streamUrl: `${__CODEC_FEED_PATH__}/stream`,
  snapshotUrl: `${__CODEC_FEED_PATH__}/snapshot`,
  onAccessDenied: () => {
    root.render(
      <main className="grid min-h-dvh place-content-center gap-4 text-center" role="alert">
        <p>Your session expired or you no longer have access to this wall.</p>
        <button type="button" className="underline" onClick={() => location.reload()}>
          Check access
        </button>
      </main>,
    );
  },
  decode: (raw) => {
    const snapshot = raw as BroadcastSnapshot;
    if (!Array.isArray(snapshot?.frames) || !Number.isFinite(snapshot.now)) {
      throw new Error("Unexpected viewer snapshot");
    }
    return broadcastScene(snapshot);
  },
};

// Keep fragment references in the animated SVGs local to this document.
// Pin the stylesheet first so the browser never resolves it at the site root.
const stylesheet = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
if (stylesheet) stylesheet.setAttribute("href", stylesheet.href);
document.querySelector("base")?.remove();
const root = createRoot(document.getElementById("root")!);
const params = new URLSearchParams(location.search);
async function start() {
  try {
    const response = await fetch(feed.snapshotUrl, {
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) return feed.onAccessDenied();
    if (!response.ok) throw new Error("Snapshot unavailable");
    const scene = feed.decode(await response.json());
    root.render(
      <main className={styles.codecPage}>
        <div className={styles.pageGrid} aria-hidden />
        <div className={styles.codecStage}>
          <CodecView
            initialScene={scene}
            initialDirector={params.get("director") !== "0"}
            initialTheater={params.get("view") !== "cards"}
            feed={feed}
          />
        </div>
      </main>,
    );
  } catch {
    root.render(
      <main className="grid min-h-dvh place-content-center gap-4 text-center" role="alert">
        <p>Could not load live activity. Check your sign-in and connection.</p>
        <button type="button" className="underline" onClick={() => location.reload()}>
          Try again
        </button>
      </main>,
    );
  }
}
void start();
