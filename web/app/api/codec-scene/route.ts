/**
 * Read-only current Codec scene. The polling-fallback counterpart of
 * /api/codec-stream: returns one complete sanitized CodecScene, never raw
 * events. See docs plan "Harnery Codec visual director" (host repo).
 */

import { codecSceneTag, getSharedCodecScene } from "@/lib/codec/scene-service";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  try {
    const scene = await getSharedCodecScene();
    const etag = codecSceneTag(scene);
    const headers = { "cache-control": "private, no-store", etag };
    if (request.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    return Response.json(scene, { headers });
  } catch {
    // Fail closed: an unavailable director must not fabricate panels.
    return Response.json(
      { error: "codec scene unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
