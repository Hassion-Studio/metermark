/** GET /api/v1/people/:email?period= — one person's ledger and where they sit in the org. */
import { HttpError } from "@/lib/http";
import { readRoute } from "@/lib/query/route";
import { personOf } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = readRoute<{ email: string }>(async ({ params, context }) => {
  const person = personOf(await context(), decodeURIComponent(params.email));
  if (!person) throw new HttpError(404, "not_found", "no such person in this organization");
  return person;
});
