/** GET /api/v1/people?period= — everyone in the org for the period, one row each. */
import { readRoute } from "@/lib/query/route";
import { peopleOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute(async ({ context }) => peopleOf(await context()));
