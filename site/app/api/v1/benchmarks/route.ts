/**
 * GET /api/v1/benchmarks?period= | from=&to= [&team=&intent=&email=] — top-quartile vs the rest,
 * per intent cohort, with the practice differential.
 */
import { readRoute } from "@/lib/query/route";
import { benchmarksFor } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ url, context }) => {
  const q = url.searchParams;
  return benchmarksFor(await context(), { team: q.get("team"), intent: q.get("intent"), email: q.get("email") });
});
