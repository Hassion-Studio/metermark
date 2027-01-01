/**
 * GET /api/health — JSON health report for the uptime probe and the runbook.
 * 200 when every required check passes, 503 otherwise; never cached. lib/ops/health.ts decides.
 */
import { deferWork } from "@/lib/http";
import { reportError } from "@/lib/ops/errors";
import { healthReport } from "@/lib/ops/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET() {
  try {
    const report = await healthReport();
    return Response.json(report, { status: report.ok ? 200 : 503, headers: NO_STORE });
  } catch (err) {
    deferWork(reportError("api.health", err));
    return Response.json({ ok: false, status: "degraded", error: "health check failed" }, { status: 503, headers: NO_STORE });
  }
}
