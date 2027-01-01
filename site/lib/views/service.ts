/**
 * GET | POST | PATCH | DELETE /api/v1/views — saved dashboard views (db/schema.ts `views`).
 *
 * A view is a layout, not data: card refs from the Ledger's card library, re-read against the live
 * numbers (and the reader's own access) every time it opens. Who can open one:
 *   me    the owner only — an admin cannot open someone's private view
 *   team  members whose roster row (`people.team`) matches the team stamped at save time
 *   org   every member of the org
 * Only the owner edits a view. The owner, or an org owner/admin, deletes a shared one.
 */
import { and, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "@/db/client";
import type { ViewRow } from "@/db/schema";
import { isoTimestamp } from "@/lib/auth/account";
import type { Principal } from "@/lib/auth/request";
import { HttpError } from "@/lib/http";

export const VIEW_SCOPES = ["me", "team", "org"] as const;
export type ViewScope = (typeof VIEW_SCOPES)[number];
export const MAX_VIEW_CARDS = 40;
export const MAX_VIEWS_PER_USER = 100;

const CardRef = z.object({ id: z.string().regex(/^[a-z][a-zA-Z0-9]*\.[a-zA-Z0-9]+$/).max(64), span: z.union([z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(12)]).optional() }).strict();
const Fields = {
  name: z.string().trim().min(1).max(120),
  sub: z.string().trim().max(280),
  cards: z.array(CardRef).min(1).max(MAX_VIEW_CARDS),
  scope: z.enum(VIEW_SCOPES),
};
export const createViewSchema = z.object({ name: Fields.name, sub: Fields.sub.default(""), cards: Fields.cards, scope: Fields.scope.default("me") }).strict();
export const updateViewSchema = z.object({ name: Fields.name.optional(), sub: Fields.sub.optional(), cards: Fields.cards.optional(), scope: Fields.scope.optional() }).strict()
  .refine((v) => Object.keys(v).length > 0, { message: "nothing to update" });

export interface ViewSummary {
  id: string; title: string; sub: string; cards: { id: string; span?: number }[];
  scope: ViewScope; team: string | null;
  owner: { email: string | null; name: string | null } | null;
  mine: boolean; can_edit: boolean; can_delete: boolean;
  created_at: string; updated_at: string;
}

interface Me { userId: string; email: string; team: string | null; admin: boolean }

/** Views are a person's: an API key acts as the person who created it, and a key with no creator cannot own views. */
async function whoAmI(p: Principal): Promise<Me> {
  if (!p.userId) throw new HttpError(403, "forbidden", "views belong to a person; this key has no creator on record");
  const db = getDb();
  const email = p.user?.email ?? (await db.query.users.findFirst({ where: eq(schema.users.id, p.userId) }))?.email;
  if (!email) throw new HttpError(403, "forbidden", "no user on record for this principal");
  const roster = await db.query.people.findFirst({ where: and(eq(schema.people.orgId, p.orgId), sql`lower(${schema.people.email}) = ${email.toLowerCase()}`) });
  return { userId: p.userId, email, team: roster?.team?.trim() || null, admin: p.role === "owner" || p.role === "admin" || p.role === null };
}

const visible = (orgId: string, me: Me) => and(
  eq(schema.views.orgId, orgId),
  or(eq(schema.views.ownerId, me.userId), eq(schema.views.scope, "org"), me.team ? and(eq(schema.views.scope, "team"), eq(schema.views.team, me.team)) : sql`false`),
);

async function summarize(rows: ViewRow[], me: Me): Promise<ViewSummary[]> {
  const ids = [...new Set(rows.map((r) => r.ownerId).filter((x): x is string => !!x))];
  const users = ids.length ? await getDb().query.users.findMany({ where: or(...ids.map((id) => eq(schema.users.id, id))) }) : [];
  const byId = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => {
    const mine = r.ownerId === me.userId;
    const o = r.ownerId ? byId.get(r.ownerId) : null;
    return {
      id: r.id, title: r.name, sub: r.sub, cards: r.cards, scope: r.scope as ViewScope, team: r.team,
      owner: o ? { email: o.email, name: o.name } : null,
      mine, can_edit: mine, can_delete: mine || (me.admin && r.scope !== "me"),
      created_at: isoTimestamp(r.createdAt), updated_at: isoTimestamp(r.updatedAt),
    };
  });
}

function teamFor(scope: ViewScope, me: Me): string | null {
  if (scope !== "team") return null;
  if (!me.team) throw new HttpError(422, "invalid_request", "you have no team on this org's roster, so a view cannot be shared with your team; share it with the whole org or keep it to yourself");
  return me.team;
}

export async function listViews(p: Principal): Promise<ViewSummary[]> {
  const me = await whoAmI(p);
  const rows = await getDb().select().from(schema.views).where(visible(p.orgId, me)).orderBy(desc(schema.views.updatedAt));
  return summarize(rows, me);
}

export async function createView(p: Principal, input: unknown): Promise<ViewSummary> {
  const body = createViewSchema.parse(input);
  const me = await whoAmI(p);
  const db = getDb();
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.views).where(and(eq(schema.views.orgId, p.orgId), eq(schema.views.ownerId, me.userId)));
  if (n >= MAX_VIEWS_PER_USER) throw new HttpError(429, "rate_limited", `at most ${MAX_VIEWS_PER_USER} saved views per person; delete one first`);
  const [row] = await db.insert(schema.views).values({ orgId: p.orgId, ownerId: me.userId, name: body.name, sub: body.sub, cards: body.cards, scope: body.scope, team: teamFor(body.scope, me) }).returning();
  return (await summarize([row], me))[0];
}

async function load(p: Principal, id: string, me: Me): Promise<ViewRow> {
  if (!z.uuid().safeParse(id).success) throw new HttpError(422, "invalid_request", "id must be a view id");
  const [row] = await getDb().select().from(schema.views).where(and(eq(schema.views.id, id), visible(p.orgId, me)));
  if (!row) throw new HttpError(404, "not_found", "no such view");
  return row;
}

export async function updateView(p: Principal, id: string, input: unknown): Promise<ViewSummary> {
  const body = updateViewSchema.parse(input);
  const me = await whoAmI(p);
  const row = await load(p, id, me);
  if (row.ownerId !== me.userId) throw new HttpError(403, "forbidden", "only the person who saved a view can change it");
  const scope = body.scope ?? (row.scope as ViewScope);
  const [next] = await getDb().update(schema.views).set({
    ...(body.name !== undefined ? { name: body.name } : {}), ...(body.sub !== undefined ? { sub: body.sub } : {}), ...(body.cards ? { cards: body.cards } : {}),
    scope, team: body.scope !== undefined ? teamFor(scope, me) : row.team, updatedAt: new Date().toISOString(),
  }).where(eq(schema.views.id, row.id)).returning();
  return (await summarize([next], me))[0];
}

export async function deleteView(p: Principal, id: string): Promise<void> {
  const me = await whoAmI(p);
  const row = await load(p, id, me);
  const [s] = await summarize([row], me);
  if (!s.can_delete) throw new HttpError(403, "forbidden", "only the person who saved a view, or an org admin for a shared one, can delete it");
  await getDb().delete(schema.views).where(eq(schema.views.id, row.id));
}
