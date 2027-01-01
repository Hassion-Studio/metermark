/**
 * Local sign-in as any seeded user, for working on Metermark (docs/development.md).
 *
 * Two inputs, one rule: a cookie set by /auth/dev-login (the picker at /auth/login) wins over the
 * AUTH_DEV_BYPASS environment variable, and the signed-out sentinel wins over both — so "Sign out"
 * really signs out even when the env var is set. Both are ignored, without exception, when
 * NODE_ENV=production or VERCEL is set, so nothing here can act on a deployment.
 *
 * Keep this module free of database imports: the login page and the viewer both use it.
 */
import { cookies } from "next/headers";

export const DEV_LOGIN_COOKIE = "mm_dev_user";
/** Cookie value meaning "explicitly signed out" (suppresses AUTH_DEV_BYPASS until the next pick). */
export const DEV_SIGNED_OUT = "-";

type Env = Record<string, string | undefined>;

export function devLoginAllowed(env: Env = process.env): boolean {
  return !(env.NODE_ENV === "production" || env.VERCEL);
}

/** The dev cookie inside a request scope; null outside one (tests, scripts), when unset, or when not allowed. */
export async function devLoginCookie(env: Env = process.env): Promise<string | null> {
  if (!devLoginAllowed(env)) return null;
  try {
    const jar = await cookies();
    const v = jar.get(DEV_LOGIN_COOKIE)?.value?.trim();
    return v || null;
  } catch {
    return null;
  }
}

/** Which email the dev bypass resolves to right now: cookie over env, signed-out sentinel over both. */
export async function devBypassIdentity(env: Env = process.env): Promise<string | null> {
  if (!devLoginAllowed(env)) return null;
  const c = await devLoginCookie(env);
  if (c === DEV_SIGNED_OUT) return null;
  if (c) return c.toLowerCase();
  return env.AUTH_DEV_BYPASS?.trim().toLowerCase() || null;
}

/** Only a same-site path is honoured as a return target (no protocol-relative or absolute URLs). */
export function safeReturnTo(v: string | null | undefined, fallback = "/dashboard"): string {
  const s = (v ?? "").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\") || /[\r\n]/.test(s)) return fallback;
  return s;
}

/** Cookie attributes for the dev login cookie: httpOnly and lax so a page script cannot read or forge it. */
export function devCookieOptions() {
  return { httpOnly: true, sameSite: "lax" as const, path: "/", secure: false, maxAge: 60 * 60 * 24 * 30 };
}
