/**
 * GET|POST /auth/dev-login — local sign-in as an existing member.
 *
 *   GET  ?as=<email>&returnTo=/dashboard      (a link the demo script can print)
 *   POST form or JSON { email, returnTo }     (the picker at /auth/login)
 *
 * Sets the dev cookie and redirects. 404 in production, so the route is inert on any deployment.
 */
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema } from "@/db/client";
import { seeOther } from "@/lib/auth/forms";
import { DEV_LOGIN_COOKIE, devCookieOptions, devLoginAllowed, safeReturnTo } from "@/lib/auth/dev-login";

export const runtime = "nodejs";

function gone(): Response {
  return new NextResponse(null, { status: 404 });
}

async function signIn(req: Request, emailRaw: string | null, returnToRaw: string | null): Promise<Response> {
  const returnTo = safeReturnTo(returnToRaw);
  const email = (emailRaw ?? "").trim().toLowerCase();
  const back = (reason: string) => seeOther(`/auth/login?error=${reason}&returnTo=${encodeURIComponent(returnTo)}`);
  if (!email || email.length > 320) return back("unknown_user");
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
  if (!user) return back("unknown_user");
  const membership = await db.query.memberships.findFirst({ where: eq(schema.memberships.userId, user.id) });
  if (!membership) return back("no_membership");
  const res = seeOther(returnTo);
  res.cookies.set(DEV_LOGIN_COOKIE, user.email, devCookieOptions());
  return res;
}

export async function GET(req: Request): Promise<Response> {
  if (!devLoginAllowed()) return gone();
  const url = new URL(req.url);
  return signIn(req, url.searchParams.get("as"), url.searchParams.get("returnTo"));
}

export async function POST(req: Request): Promise<Response> {
  if (!devLoginAllowed()) return gone();
  const type = req.headers.get("content-type") ?? "";
  let email: string | null = null;
  let returnTo: string | null = null;
  if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { email?: unknown; returnTo?: unknown } | null;
    email = typeof body?.email === "string" ? body.email : null;
    returnTo = typeof body?.returnTo === "string" ? body.returnTo : null;
  } else {
    const form = await req.formData().catch(() => null);
    const e = form?.get("email"), r = form?.get("returnTo");
    email = typeof e === "string" ? e : null;
    returnTo = typeof r === "string" ? r : null;
  }
  return signIn(req, email, returnTo);
}
