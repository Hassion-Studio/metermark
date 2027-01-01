/**
 * POST /api/v1/corrections
 */
import { authenticate } from "@/lib/auth/request";
import { correctForOrg } from "@/lib/corrections/service";
import { errorResponse, jsonOk, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  try {
    const principal = await authenticate(req);
    const input = await readJson(req);
    return jsonOk(await correctForOrg(principal, input));
  } catch (err) {
    return errorResponse(err);
  }
}
