/** Compare the browser's full Codec roster with a fresh coordination read. */

import { compareCodecCards } from "@/lib/codec/card-audit";
import { validCapture } from "@/lib/codec/card-capture";
import { readAgents } from "@/lib/coord-reader";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  try {
    const text = await request.text();
    if (text.length > 256_000)
      return Response.json({ error: "capture too large" }, { status: 413 });
    let capture: unknown;
    try {
      capture = JSON.parse(text);
    } catch {
      return Response.json({ error: "invalid card capture" }, { status: 400 });
    }
    if (!validCapture(capture)) {
      return Response.json({ error: "invalid card capture" }, { status: 400 });
    }
    return Response.json(compareCodecCards(capture, readAgents(), new Date().toISOString()), {
      headers: { "cache-control": "no-store" },
    });
  } catch {
    return Response.json({ error: "card comparison unavailable" }, { status: 503 });
  }
}
