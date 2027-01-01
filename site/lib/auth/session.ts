/**
 * The signed-in session: an HS256 token under AUTH_SECRET in an httpOnly cookie. It names the user
 * and a fingerprint of their password hash, so changing a password ends every other session, and
 * deleting a user ends theirs. Nothing is stored server-side. Nothing here logs a token.
 */
import { createHash } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { cookies } from "next/headers";
import { secureCookies } from "@/lib/urls";
import { devLoginAllowed } from "./dev-login";

export const SESSION_COOKIE = "mm_session";
export const SESSION_DAYS = 30;
export const AUTH_SECRET_MIN = 32;
const ISSUER = "metermark";

type Env = Record<string, string | undefined>;

/** AUTH_SECRET, or null when it is missing or too short. Local development has a fixed fallback; deployments do not. */
export function authSecret(env: Env = process.env): string | null {
  const s = env.AUTH_SECRET?.trim();
  if (s) return s.length >= AUTH_SECRET_MIN ? s : null;
  return devLoginAllowed(env) ? "metermark-local-development-secret-only" : null;
}

const fingerprint = (passwordHash: string) => createHash("sha256").update(passwordHash).digest("base64url").slice(0, 16);

export async function signSession(user: { id: string; passwordHash: string }, env: Env = process.env): Promise<string> {
  const secret = authSecret(env);
  if (!secret) throw new Error("AUTH_SECRET is not set (at least 32 characters)");
  return new SignJWT({ pv: fingerprint(user.passwordHash) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(ISSUER)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DAYS}d`)
    .sign(new TextEncoder().encode(secret));
}

export interface SessionClaims { userId: string; pv: string }

/** The claims of a valid token, else null. The caller still has to check `pv` against the user row (`sessionMatches`). */
export async function readSession(token: string | null | undefined, env: Env = process.env): Promise<SessionClaims | null> {
  const secret = authSecret(env);
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { issuer: ISSUER, algorithms: ["HS256"] });
    return typeof payload.sub === "string" && /^[0-9a-f-]{36}$/.test(payload.sub) && typeof payload.pv === "string" ? { userId: payload.sub, pv: payload.pv } : null;
  } catch {
    return null;
  }
}

export function sessionMatches(claims: SessionClaims, passwordHash: string | null): boolean {
  return passwordHash != null && fingerprint(passwordHash) === claims.pv;
}

/** The session cookie: from the request when a route has one, else from Next's request scope; null outside both (scripts). */
export async function sessionCookie(req?: Request): Promise<string | null> {
  if (req) {
    for (const part of (req.headers.get("cookie") ?? "").split(";")) {
      const at = part.indexOf("=");
      if (at > 0 && part.slice(0, at).trim() === SESSION_COOKIE) return part.slice(at + 1).trim() || null;
    }
    return null;
  }
  try {
    return (await cookies()).get(SESSION_COOKIE)?.value ?? null;
  } catch {
    return null;
  }
}

export function sessionCookieOptions(env: Env = process.env) {
  return { httpOnly: true, sameSite: "lax" as const, path: "/", secure: secureCookies(env), maxAge: SESSION_DAYS * 86_400 };
}
