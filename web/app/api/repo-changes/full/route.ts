/** One file's whole diff against the checked-out commit, for `/changes`. */
import { repoChangeWatcher } from "@/lib/repo-changes/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const target = new URL(request.url).searchParams.get("path") ?? "";
  const result = await repoChangeWatcher().fullDiff(target);
  if ("error" in result) {
    return Response.json({ error: result.error }, { status: result.status });
  }
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
