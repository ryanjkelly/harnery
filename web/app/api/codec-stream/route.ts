/**
 * SSE stream of sanitized Codec scenes.
 *
 * Emits named `snapshot`, `scene`, `heartbeat`, and `stale` events. `snapshot`
 * and `scene` both carry a complete, coalesced CodecScene — never animation
 * frames or raw source events — so a new or recovered connection starts from
 * a current snapshot and a missed interval is never replayed.
 *
 * Transport policy mirrors /api/events-stream (watch + debounce + filesize
 * poll safety net); the reducer stays server-side, and scene emissions are
 * coalesced to a bounded cadence and deduplicated by content so an event
 * burst becomes one scene.
 */

import { connectSharedCodecScene } from "@/lib/codec/scene-service";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const HEARTBEAT_INTERVAL_MS = 5_000;
export async function GET(request: Request): Promise<Response> {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  let flush = () => {};

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let closeSceneConnection: (() => void) | null = null;
      let closed = false;
      let pending: { event: string; data: unknown } | undefined;

      function send(event: string, data: unknown): void {
        if (closed) return;
        // Keep at most one replacement behind the queued frame. A suspended
        // reader needs the latest complete scene, never a backlog of ticks.
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          if (event !== "heartbeat") pending = { event, data };
          return;
        }
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      }

      flush = () => {
        if (!pending) return;
        const { event, data } = pending;
        pending = undefined;
        send(event, data);
      };

      cleanup = (): void => {
        if (closed) return;
        closed = true;
        pending = undefined;
        request.signal.removeEventListener("abort", cleanup);
        closeSceneConnection?.();
        if (heartbeat) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      request.signal.addEventListener("abort", cleanup, { once: true });
      if (request.signal.aborted) {
        cleanup();
        return;
      }

      try {
        const connection = await connectSharedCodecScene(
          (scene) => send("scene", scene),
          () => send("stale", { reason: "scene_build_failed" }),
        );
        closeSceneConnection = connection.close;
        if (closed) {
          connection.close();
          return;
        }
        if (request.signal.aborted) {
          cleanup();
          return;
        }
        send("snapshot", connection.snapshot);
        if (closed) return;
      } catch {
        send("stale", { reason: "scene_build_failed" });
        cleanup();
        return;
      }

      heartbeat = setInterval(() => {
        send("heartbeat", { ts: new Date().toISOString() });
      }, HEARTBEAT_INTERVAL_MS);
    },
    pull() {
      flush();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
