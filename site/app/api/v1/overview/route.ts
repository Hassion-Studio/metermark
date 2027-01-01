/** GET /api/v1/overview?period=30d | from=&to= — the org ledger for a period. */
import { readRoute } from "@/lib/query/route";
import { overviewOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ context }) => overviewOf(await context()));
