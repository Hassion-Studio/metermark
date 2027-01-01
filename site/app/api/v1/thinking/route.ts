/**
 * GET /api/v1/thinking?period= | from=&to= [&model=&effort=] — delivered thinking per model × effort:
 * tokens per invocation and per turn, the zero-thinking share, fragmentation, and the daily series.
 */
import { readRoute } from "@/lib/query/route";
import { thinkingOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ url, context }) => {
  const q = url.searchParams;
  return thinkingOf(await context(), { model: q.get("model"), effort: q.get("effort") });
});
