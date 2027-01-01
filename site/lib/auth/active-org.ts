/**
 * Which of a person's organizations is the active one.
 *
 * A person can belong to several orgs: their personal workspace and every company that invited
 * them. The choice is a cookie (`mm_org` = org id) set by POST /api/orgs/switch. Without one, or
 * when it names an org they are no longer in, the default is the company org they joined first,
 * else their personal org.
 *
 * Keep this module free of database imports: the viewer, the switch route and the invite flow all
 * use it, and the pure chooser is what the tests exercise.
 */
import { cookies } from "next/headers";
import type { OrgKind } from "@metermark/core/wire";
import { secureCookies } from "@/lib/urls";

export const ACTIVE_ORG_COOKIE = "mm_org";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOrgId(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/** The org id the cookie names; null when unset, malformed, or outside a request scope (tests, scripts). */
export async function activeOrgCookie(): Promise<string | null> {
  try {
    const jar = await cookies();
    const v = jar.get(ACTIVE_ORG_COOKIE)?.value?.trim();
    return v && UUID.test(v) ? v.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** httpOnly + lax: a page script can neither read nor forge the choice. Secure over https. */
export function activeOrgCookieOptions(env: Record<string, string | undefined> = process.env) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: secureCookies(env),
    maxAge: 60 * 60 * 24 * 365,
  };
}

export interface OrgMembershipLike {
  org: { id: string; kind: OrgKind };
  /** Postgres timestamptz text (`2026-09-05 21:28:58.1+00`); same format for every row, so string order is time order. */
  joinedAt: string;
}

/**
 * Pure. The preferred id (cookie) wins when it is one of the memberships; otherwise the company org
 * joined first; otherwise the first membership (the personal org). Null when there are none.
 */
export function chooseActiveOrg<T extends OrgMembershipLike>(memberships: T[], preferred: string | null | undefined): T | null {
  if (memberships.length === 0) return null;
  if (preferred) {
    const hit = memberships.find((m) => m.org.id === preferred);
    if (hit) return hit;
  }
  const byJoin = [...memberships].sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
  return byJoin.find((m) => m.org.kind === "company") ?? byJoin[0];
}
