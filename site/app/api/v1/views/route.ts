/**
 * GET | POST | PATCH | DELETE /api/v1/views — saved dashboard views. Rules in lib/views/service.ts.
 *
 *   GET                              every view this person may open, newest first
 *   POST   { name, sub?, cards, scope? }
 *   PATCH  ?id=…  { name?, sub?, cards?, scope? }   owner only
 *   DELETE ?id=…                     owner, or an org owner/admin for a shared view
 */
import { authenticate } from "@/lib/auth/request";
import { errorResponse, jsonOk, readJson } from "@/lib/http";
import { createView, deleteView, listViews, updateView } from "@/lib/views/service";

export const runtime = "nodejs";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "no-store" };
const idOf = (req: Request) => new URL(req.url).searchParams.get("id") ?? "";

export async function GET(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    return Response.json(await listViews(p), { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    return jsonOk(await createView(p, await readJson(req)), 201);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    return jsonOk(await updateView(p, idOf(req), await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: Request): Promise<Response> {
  try {
    const p = await authenticate(req);
    await deleteView(p, idOf(req));
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}
