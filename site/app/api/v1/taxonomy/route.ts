/** GET /api/v1/taxonomy — the labels this org's sessions are classified into. */
import { loadTaxonomyContext } from "@/lib/classify/service";
import { readRoute } from "@/lib/query/route";
import { taxonomyOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ principal }) => taxonomyOf((await loadTaxonomyContext(principal.orgId)).taxonomy));
