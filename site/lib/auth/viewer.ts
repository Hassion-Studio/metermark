/**
 * Who is looking at the dashboard: the local dev sign-in, else the session cookie (session.ts).
 * The org is the one they chose (the `mm_org` cookie), else company over personal (active-org.ts).
 *
 * The dev sign-in is for working on Metermark: AUTH_DEV_BYPASS=<email> or the picker at /auth/login
 * act as a seeded user (dev-login.ts). It is ignored in production, without exception.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import type { OrgKind, Plan, Role } from "@metermark/core/wire";
import { activeOrgCookie, chooseActiveOrg } from "./active-org";
import { devBypassIdentity, devLoginAllowed } from "./dev-login";
import { identityOf, listUserOrgs } from "./identity";
import { readSession, sessionCookie, sessionMatches } from "./session";

export interface Viewer {
  user: { id: string; email: string; name: string | null };
  org: { id: string; slug: string; name: string; plan: Plan; kind: OrgKind; quotaOverride: number | null; seatCount: number };
  role: Role;
  via: "session" | "dev-bypass";
}

/** The environment half of the dev bypass (the cookie half lives in dev-login.ts). Null on Vercel and in production. */
export function devBypassEmail(): string | null {
  if (!devLoginAllowed()) return null;
  return process.env.AUTH_DEV_BYPASS?.trim() || null;
}

async function viewerForEmail(email: string, via: Viewer["via"]): Promise<Viewer | null> {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
  if (!user) return null;
  const m = chooseActiveOrg(await listUserOrgs(user.id, db), await activeOrgCookie());
  if (!m) return null;
  return { user: { id: user.id, email: user.email, name: user.name }, org: m.org, role: m.role, via };
}

/** Resolve the current viewer, or null when signed out. Server-only. */
export async function getViewer(req?: Request): Promise<Viewer | null> {
  const bypass = await devBypassIdentity();
  if (bypass) return viewerForEmail(bypass, "dev-bypass");
  const claims = await readSession(await sessionCookie(req));
  if (!claims) return null;
  const user = await getDb().query.users.findFirst({ where: eq(schema.users.id, claims.userId) });
  if (!user || !sessionMatches(claims, user.passwordHash)) return null;
  return { ...(await identityOf(user, { activeOrgId: await activeOrgCookie() })), via: "session" };
}
