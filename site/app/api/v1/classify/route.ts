/**
 * POST /api/v1/classify
 * The body is read once, handed to the service, and never logged, stored, or echoed.
 *
 * Guardrails: after authentication the batch is rate limited per org and
 * per IP (429 rate_limited); the service reserves quota against the org's cap (402), the global
 * cap and the kill switch (503 classify_paused). The first 402 of a month emails the org's owner
 * once; a 5xx is recorded in ops_errors. Both happen after the response.
 */
import { authenticate, type Principal } from "@/lib/auth/request";
import { classifyForOrg } from "@/lib/classify/service";
import { deferWork, errorResponse, jsonOk, readJson } from "@/lib/http";
import { backendFromEnv, shadowFromEnv } from "@/lib/model";
import { reportError } from "@/lib/ops/errors";
import { notifyQuotaApproaching } from "@/lib/email/notify";
import { notifyQuotaExceeded } from "@/lib/ops/quota-email";
import { clientIp, enforceClassifyLimits } from "@/lib/ops/ratelimit";
import { QuotaExceededError } from "@/lib/quota";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  let principal: Principal | null = null;
  try {
    principal = await authenticate(req);
    await enforceClassifyLimits(principal.orgId, clientIp(req));
    const input = await readJson(req);
    const { body, settled } = await classifyForOrg(principal, input, backendFromEnv(), shadowFromEnv());
    deferWork(settled);
    // Past 80% of a capped month: one warning to the owner, once per month (lib/email/notify.ts).
    deferWork(notifyQuotaApproaching(principal.org, body.quota));
    return jsonOk(body);
  } catch (err) {
    if (err instanceof QuotaExceededError && principal) {
      const { id, name, quotaOverride, kind } = principal.org;
      deferWork(notifyQuotaExceeded({ id, name, quotaOverride, kind }));
    }
    const res = errorResponse(err);
    if (res.status >= 500) deferWork(reportError("api.classify", err, { status: res.status, org_id: principal?.orgId ?? null, via: principal?.via ?? null }));
    return res;
  }
}
