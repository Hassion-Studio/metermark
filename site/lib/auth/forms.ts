/** What the sign-in, setup and invitation form routes share. */
import { NextResponse } from "next/server";
import { clientIp, limits, rateLimit } from "@/lib/ops/ratelimit";
import { ACTIVE_ORG_COOKIE, activeOrgCookieOptions } from "./active-org";
import type { SignedUser } from "./accounts";
import { DEV_LOGIN_COOKIE, DEV_SIGNED_OUT, devCookieOptions, devLoginAllowed } from "./dev-login";
import { SESSION_COOKIE, sessionCookieOptions, signSession } from "./session";

/** 303 to a path on this server. The Location is relative, so it is right behind any proxy. */
export function seeOther(path: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location: path, "cache-control": "no-store" } });
}

/**
 * Refuse a form another site submitted. Browsers send Origin with every cross-site POST; it has to name
 * the host this request was sent to. A client that sends none is not a browser and carries no session.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let host: string;
  try { host = new URL(origin).host; } catch { return false; }
  const hosts = [req.headers.get("x-forwarded-host"), req.headers.get("host"), new URL(req.url).host];
  try { if (process.env.APP_BASE_URL) hosts.push(new URL(process.env.APP_BASE_URL).host); } catch { /* not a URL */ }
  return hosts.includes(host);
}

export async function readForm(req: Request): Promise<Record<string, string>> {
  const form = await req.formData().catch(() => null);
  const out: Record<string, string> = {};
  for (const [k, v] of form?.entries() ?? []) if (typeof v === "string") out[k] = v;
  return out;
}

/** Password attempts, per address and per account. True when this one may go ahead. */
export async function attemptAllowed(req: Request, email?: string): Promise<boolean> {
  const l = limits();
  const ip = clientIp(req);
  if (ip && !(await rateLimit(`signin:ip:${ip}`, l.signInIp)).allowed) return false;
  const account = email?.trim().toLowerCase().slice(0, 320);
  return !account || (await rateLimit(`signin:email:${account}`, l.signInEmail)).allowed;
}

/** Put a signed-in session on the response, and make it win over a local dev sign-in. */
export async function startSession(res: NextResponse, user: Pick<SignedUser, "id" | "passwordHash">, orgId?: string): Promise<NextResponse> {
  res.cookies.set(SESSION_COOKIE, await signSession(user), sessionCookieOptions());
  if (orgId) res.cookies.set(ACTIVE_ORG_COOKIE, orgId, activeOrgCookieOptions());
  if (devLoginAllowed()) res.cookies.set(DEV_LOGIN_COOKIE, DEV_SIGNED_OUT, devCookieOptions());
  return res;
}
