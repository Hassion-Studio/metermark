/**
 * GET /auth/logout: end this browser's session. Locally the dev sign-in is set to its signed-out
 * sentinel, not deleted, so an AUTH_DEV_BYPASS in the environment does not sign the browser back in.
 */
import { seeOther } from "@/lib/auth/forms";
import { DEV_LOGIN_COOKIE, DEV_SIGNED_OUT, devCookieOptions, devLoginAllowed } from "@/lib/auth/dev-login";
import { SESSION_COOKIE, sessionCookieOptions } from "@/lib/auth/session";

export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  const res = seeOther("/auth/login");
  res.cookies.set(SESSION_COOKIE, "", { ...sessionCookieOptions(), maxAge: 0 });
  if (devLoginAllowed()) res.cookies.set(DEV_LOGIN_COOKIE, DEV_SIGNED_OUT, devCookieOptions());
  return res;
}
