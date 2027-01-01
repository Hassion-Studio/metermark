/** GET /api/v1/sessions/:id — one session record (labels and numbers; there is no content to fetch). */
import { datasetForPrincipal } from "@/lib/data/access";
import { HttpError } from "@/lib/http";
import { readRoute } from "@/lib/query/route";
import { sessionOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute<{ id: string }>(async ({ principal, params, audit }) => {
  const session = sessionOf({ ds: await datasetForPrincipal(principal), audit }, decodeURIComponent(params.id));
  if (!session) throw new HttpError(404, "not_found", "no such session in this organization");
  return session;
});
