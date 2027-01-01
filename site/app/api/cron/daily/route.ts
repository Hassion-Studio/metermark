/**
 * GET /api/cron/daily — 15:00 UTC every day (vercel.json): install nudges, "agent went quiet",
 * and expiring-invitation reminders. Each sweep is idempotent through the send log.
 */
import { authorizeCron, cronDenied } from "@/lib/jobs/cron";
import { runDailyJobs } from "@/lib/jobs/nudges";
import { reportError } from "@/lib/ops/errors";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const auth = authorizeCron(req);
  if (!auth.ok) return cronDenied(auth);
  try {
    const summary = await runDailyJobs();
    return Response.json(summary, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    await reportError("cron.daily", err);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
