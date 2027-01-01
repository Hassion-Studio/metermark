/**
 * POST /api/v1/taxonomy/publish { backfill_days?: 0 | 30 | 90 } — the draft becomes the next version.
 * Rule values are applied to every stored session before this answers; described values are labelled by
 * agents as they classify, re-labelling the backfill window as their logs allow (lib/taxonomy/service.ts).
 */
import { authenticate } from "@/lib/auth/request";
import { errorResponse, jsonOk, readJson } from "@/lib/http";
import { publish } from "@/lib/taxonomy/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    const body = req.headers.get("content-length") === "0" || !req.body ? {} : await readJson(req);
    return jsonOk(await publish(p, body));
  } catch (err) { return errorResponse(err); }
}
