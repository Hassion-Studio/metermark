/**
 * POST /api/v1/taxonomy/suggest { description } — draft one dimension from plain words (one model call,
 * rate limited per org), previewed against recent sessions by its rules. Saves nothing.
 */
import { authenticate } from "@/lib/auth/request";
import { errorResponse, jsonOk, readJson } from "@/lib/http";
import { backendFromEnv } from "@/lib/model";
import { limits, rateLimit, rateLimitResponse } from "@/lib/ops/ratelimit";
import { suggestDimension } from "@/lib/taxonomy/service";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    const rl = await rateLimit(`taxonomy-draft:org:${p.orgId}`, limits().taxonomyDraftOrg);
    if (!rl.allowed) return rateLimitResponse(rl);
    return jsonOk(await suggestDimension(p, await readJson(req), backendFromEnv()));
  } catch (err) { return errorResponse(err); }
}
