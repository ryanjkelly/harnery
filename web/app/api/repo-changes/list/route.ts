/** Snapshot of recent repo changes, for the `/changes` polling fallback. */
import { repoChangeWatcher } from "@/lib/repo-changes/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const watcher = repoChangeWatcher();
  await watcher.start();
  const raw = new URL(request.url).searchParams.get("after");
  const after = raw && /^\d+$/.test(raw) ? Number(raw) : 0;
  return Response.json(
    { status: watcher.getStatus(), changes: watcher.snapshot(after) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
