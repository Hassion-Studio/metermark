/**
 * Users, their organizations and the accounts they sign in with.
 *
 *   setup        the first account on an install: creates the owner and names the organization
 *   invitation   everyone after that: the link lets the invited address set a password (accounts.ts)
 *   personal org every account also owns a one-person workspace (slug u_<first 12 hex of user id>);
 *                it is where someone lands when they are removed from a company
 *
 * Every write is insert-if-absent + re-read, so two first requests racing each other converge.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import type { Org, User } from "@/db/schema";
import type { OrgKind, Plan, Role } from "@metermark/core/wire";
import { chooseActiveOrg } from "./active-org";

export interface OrgSummary {
  id: string; slug: string; name: string; plan: Plan; kind: OrgKind; quotaOverride: number | null; seatCount: number;
}
export interface Identity {
  user: { id: string; email: string; name: string | null };
  org: OrgSummary;
  role: Role;
}

/** One of a user's organizations, for the switcher and the team page. */
export interface UserOrg {
  org: OrgSummary;
  role: Role;
  joinedAt: string;
}

export function summarizeOrg(o: Org): OrgSummary {
  return { id: o.id, slug: o.slug, name: o.name, plan: o.plan, kind: o.kind, quotaOverride: o.quotaOverride, seatCount: o.seatCount };
}

export function personalSlug(userId: string): string {
  return `u_${userId.replace(/-/g, "").slice(0, 12)}`;
}

/** URL-safe slug from an org name: lowercase ASCII, hyphens, ≤ 40 chars. Never collides with `u_…`. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "org";
}

/** The org a user is acting in: the one they chose (the `mm_org` cookie) when they belong to it, else company over personal. */
export async function identityOf(user: User, opts: { activeOrgId?: string | null } = {}, db: Db = getDb()): Promise<Identity> {
  const personal = await personalOrg(db, user);
  await db.insert(schema.memberships).values({ orgId: personal.id, userId: user.id, role: "owner" }).onConflictDoNothing();
  const active = chooseActiveOrg(await listUserOrgs(user.id, db), opts.activeOrgId);
  if (!active) throw new Error("no membership after ensuring the personal org");
  return { user: { id: user.id, email: user.email, name: user.name }, org: active.org, role: active.role };
}

/** Every org the user belongs to: company orgs first (by when they joined), the personal workspace last. */
export async function listUserOrgs(userId: string, db: Db = getDb()): Promise<UserOrg[]> {
  const rows = await db.query.memberships.findMany({ where: eq(schema.memberships.userId, userId), with: { org: true } });
  const list = rows.map((m) => ({ org: summarizeOrg(m.org), role: m.role, joinedAt: m.createdAt }));
  return list.sort((a, b) => (a.org.kind === b.org.kind ? a.joinedAt.localeCompare(b.joinedAt) : a.org.kind === "company" ? -1 : 1));
}

/** A slug for `name` that no org holds: the slugified name, else it with a short random suffix. Never `u_…`. */
export async function uniqueSlugFor(name: string, db: Db = getDb()): Promise<string> {
  const base = slugify(name);
  for (let attempt = 0; attempt < 8; attempt++) {
    const slug = attempt === 0 ? base : `${base.slice(0, 33)}-${Math.random().toString(36).slice(2, 8)}`;
    const taken = await db.query.orgs.findFirst({ where: eq(schema.orgs.slug, slug), columns: { id: true } });
    if (!taken) return slug;
  }
  throw new Error("could not find a free slug");
}

async function personalOrg(db: Db, user: User): Promise<Org> {
  const where = and(eq(schema.orgs.slug, personalSlug(user.id)));
  const found = await db.query.orgs.findFirst({ where });
  if (found) return found;
  await db.insert(schema.orgs).values({ slug: personalSlug(user.id), name: user.email, kind: "personal" }).onConflictDoNothing();
  const org = await db.query.orgs.findFirst({ where });
  if (!org) throw new Error("personal organization could not be created");
  return org;
}
