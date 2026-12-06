/** Cheap change detector for the `/changes` polling fallback. */
import { repoChangeWatcher } from "@/lib/repo-changes/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  const watcher = repoChangeWatcher();
  const status = watcher.getStatus();
  return Response.json(
    { v: `${status.boot}:${status.state}:${watcher.latestSeq()}` },
    { headers: { "Cache-Control": "no-store" } },
  );
}
