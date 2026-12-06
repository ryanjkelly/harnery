/** Live stream of repo file changes for the `/changes` page. */
import { repoChangeWatcher } from "@/lib/repo-changes/server";
import type { RepoChange } from "@/lib/repo-changes/watcher";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const HEARTBEAT_INTERVAL_MS = 25_000;

export async function GET(request: Request): Promise<Response> {
  const watcher = repoChangeWatcher();
  const encoder = new TextEncoder();
  let cleanup = (): void => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let unsubscribe = (): void => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // controller closed; cleanup handles it
        }
      };
      cleanup = () => {
        if (closed) return;
        closed = true;
        request.signal.removeEventListener("abort", cleanup);
        unsubscribe();
        if (heartbeat) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      request.signal.addEventListener("abort", cleanup, { once: true });
      if (request.signal.aborted) {
        cleanup();
        return;
      }

      // Subscribe before the snapshot so nothing falls between them; the
      // client dedupes by seq.
      unsubscribe = watcher.subscribe((change: RepoChange) => send("change", change));
      send("ready", watcher.getStatus());
      await watcher.start();
      send("status", watcher.getStatus());
      send("snapshot", { changes: watcher.snapshot() });
      heartbeat = setInterval(() => send("heartbeat", { ts: Date.now() }), HEARTBEAT_INTERVAL_MS);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
