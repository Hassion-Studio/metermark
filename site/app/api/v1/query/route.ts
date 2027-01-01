/**
 * A plain-English question answered from the org's ledger: the query it maps to, its explanation,
 * and the rows.
 *
 *   GET  /api/v1/query?q=…&period=30d
 *   POST /api/v1/query { question, period? | from?, to? }
 */
import { z } from "zod";
import { auditSink, requestIdFrom } from "@/lib/audit";
import { NO_STORE } from "@/lib/auth/http";
import { authenticate } from "@/lib/auth/request";
import { datasetForPrincipal } from "@/lib/data/access";
import { errorResponse, HttpError, readJson } from "@/lib/http";
import { resolvePeriod } from "@/lib/query/period";
import { readRoute } from "@/lib/query/route";
import { askOf, contextFor } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const QUESTION_MAX_CHARS = 500;

const QueryBody = z.object({
  question: z.string().trim().min(1).max(QUESTION_MAX_CHARS),
  period: z.enum(["7d", "30d", "90d"]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export const GET = readRoute(async ({ url, context }) => {
  const question = url.searchParams.get("q")?.trim() ?? "";
  if (!question) throw new HttpError(422, "invalid_request", "`q` is required");
  if (question.length > QUESTION_MAX_CHARS) throw new HttpError(422, "invalid_request", "`q` is too long");
  return askOf(await context(), question);
});

export async function POST(req: Request): Promise<Response> {
  try {
    const principal = await authenticate(req);
    const input = QueryBody.parse(await readJson(req));
    const ctx = contextFor(await datasetForPrincipal(principal), resolvePeriod(input), auditSink(principal, { requestId: requestIdFrom(req.headers) }));
    return Response.json(askOf(ctx, input.question), { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}
