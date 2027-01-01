/**
 * /api/v1/sessions
 *
 *   POST  label rows and usage days from the agent's `sync`; content-shaped fields are refused with 422.
 *   GET   the session ledger for a period, filterable and paged (Read API): labels and numbers only.
 */
import { authenticate } from "@/lib/auth/request";
import { notifyFirstSync } from "@/lib/email/notify";
import { deferWork, errorResponse, jsonOk, readJson } from "@/lib/http";
import { readRoute } from "@/lib/query/route";
import { sessionFilterFromSearch, sessionsOf } from "@/lib/query/service";
import { uploadForOrg } from "@/lib/sessions/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  try {
    const principal = await authenticate(req);
    const input = await readJson(req);
    const { firstSync, ...body } = await uploadForOrg(principal.orgId, input);
    // The org's first rows: tell the person who synced (or the owner) after the response.
    if (firstSync) deferWork(notifyFirstSync(principal.orgId, principal.userId, firstSync));
    return jsonOk(body);
  } catch (err) {
    return errorResponse(err);
  }
}

export const GET = readRoute(async ({ url, context }) => sessionsOf(await context(), sessionFilterFromSearch(url.searchParams)));
