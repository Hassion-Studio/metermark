/**
 * GET /api/cron/weekly-recap — Monday 13:00 UTC (vercel.json): the recap for the Mon–Sun week that
 * just ended, one email per person per active org. Idempotent: the send log carries the week.
 * `?org=<id>` limits a manual run to one org.
 */
import { authorizeCron, cronDenied } from "@/lib/jobs/cron";
import { reportError } from "@/lib/ops/errors";
import { runWeeklyRecap } from "@/lib/recap/run";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = authorizeCron(req);
  if (!auth.ok) return cronDenied(auth);
  const only = new URL(req.url).searchParams.getAll("org").filter(Boolean);
  try {
    const summary = await runWeeklyRecap({ orgIds: only.length ? only : undefined });
    return Response.json(summary, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    await reportError("cron.weekly-recap", err);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
