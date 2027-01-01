/**
 * GET | PUT | DELETE /api/v1/taxonomy/schema — the org's label schema for the Classification editor
 * (lib/taxonomy/service.ts). GET: the published dimensions, label coverage, and (owners and admins) the draft.
 * PUT { dimensions }: replace the draft. DELETE: discard it. Nothing a draft does touches a session.
 */
import { authenticate } from "@/lib/auth/request";
import { errorResponse, jsonOk, readJson } from "@/lib/http";
import { discardDraft, saveDraft, schemaView } from "@/lib/taxonomy/service";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(req: Request): Promise<Response> {
  try { return jsonOk(await schemaView(await authenticate(req))); } catch (err) { return errorResponse(err); }
}
export async function PUT(req: Request): Promise<Response> {
  try { const p = await authenticate(req); return jsonOk(await saveDraft(p, await readJson(req))); } catch (err) { return errorResponse(err); }
}
export async function DELETE(req: Request): Promise<Response> {
  try { return jsonOk(await discardDraft(await authenticate(req))); } catch (err) { return errorResponse(err); }
}
