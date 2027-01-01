/**
 * GET /api/v1/audit?limit=&offset= — the organization's access log, newest first: who read whose
 * person-level detail, through which channel. Owners and admins only (a member's person-level
 * world is themselves, so there is nothing for them to audit). lib/audit.ts writes it.
 */
import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT, listAudit } from "@/lib/audit";
import { accessOf } from "@/lib/data/access";
import { viewerFor } from "@/lib/dashboard/access";
import { HttpError } from "@/lib/http";
import { readRoute } from "@/lib/query/route";
import { intParam } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ principal, url }) => {
  if (viewerFor(accessOf(principal)).scope !== "org") {
    throw new HttpError(403, "forbidden", "the access log is for owners and admins of the organization");
  }
  const q = url.searchParams;
  return listAudit(principal.orgId, {
    limit: intParam(q, "limit", AUDIT_DEFAULT_LIMIT, 1, AUDIT_MAX_LIMIT),
    offset: intParam(q, "offset", 0, 0, Number.MAX_SAFE_INTEGER),
  });
});
