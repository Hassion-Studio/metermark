/**
 * The read API's route wrapper: authenticate (API key, JWT, session, or the local dev sign-in),
 * load the org's dataset once, resolve the period from the query string, hand a `QueryContext`
 * to the route body, and answer JSON with `cache-control: no-store`. Errors go through the same
 * §5 mapper as the write routes, so an unauthenticated read is the same 401 shape as an
 * unauthenticated classify.
 */
import { auditSink, requestIdFrom, type AuditSink, type AuditVia } from "@/lib/audit";
import { NO_STORE } from "@/lib/auth/http";
import { authenticate, type Principal } from "@/lib/auth/request";
import { datasetForPrincipal } from "@/lib/data/access";
import { errorResponse } from "@/lib/http";
import { resolvePeriod } from "./period";
import { contextFor, type QueryContext } from "./service";

export interface ReadArgs<P extends Record<string, string>> {
  principal: Principal;
  url: URL;
  params: P;
  /** Loads the dataset and computes the period's stats on first use. */
  context(): Promise<QueryContext>;
  /** Where a cross-person read is reported (lib/audit.ts); the context carries the same sink. */
  audit: AuditSink;
}

type RouteContext<P> = { params: Promise<P> };

export function readRoute<P extends Record<string, string> = Record<string, string>>(
  body: (args: ReadArgs<P>) => Promise<unknown>,
): (req: Request, ctx?: RouteContext<P>) => Promise<Response> {
  return async (req, ctx) => {
    try {
      const principal = await authenticate(req);
      const url = new URL(req.url);
      const params = ctx?.params ? await ctx.params : ({} as P);
      const requestId = requestIdFrom(req.headers);
      let cached: Promise<QueryContext> | null = null;
      const context = () => (cached ??= contextForPrincipal(principal, url, { requestId }));
      const result = await body({ principal, url, params, context, audit: auditSink(principal, { requestId }) });
      return Response.json(result, { headers: NO_STORE });
    } catch (err) {
      return errorResponse(err);
    }
  };
}

export async function contextForPrincipal(principal: Principal, url: URL, audit: { via?: AuditVia; requestId?: string | null } = {}): Promise<QueryContext> {
  const q = url.searchParams;
  const period = resolvePeriod({ period: q.get("period"), from: q.get("from"), to: q.get("to") });
  // Shaped for the caller's role before any number is computed (lib/data/access.ts).
  const ds = await datasetForPrincipal(principal);
  return contextFor(ds, period, auditSink(principal, audit));
}
