/**
 * Memberships of a company org: who is in, what they may do to each other, and the two changes
 * (role, removal).
 *
 * Rules (pure `assertCanAct`):
 *   owner  may set any role and remove anyone — except that the last owner stays.
 *   admin  may manage members and admins; never an owner, and never grant owner.
 *   member may look at their own row only (the page says so); the routes answer 403.
 *   nobody changes or removes themselves here (an owner hands over first; leaving is a later feature).
 */
import { and, count, eq } from "drizzle-orm";
import type { Role } from "@metermark/core/wire";
import { getDb, schema, type Db } from "@/db/client";
import { TeamError } from "./errors";

export const ROLES: readonly Role[] = ["owner", "admin", "member"] as const;

export function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

export interface MemberRow {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  joinedAt: string;
}

export function canManageTeam(role: Role | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

export interface Actor { userId: string; role: Role }

/** Throws TeamError when `actor` may not change `target` (to `newRole`, when given). */
export function assertCanAct(actor: Actor, target: { userId: string; role: Role }, newRole?: Role): void {
  if (!canManageTeam(actor.role)) throw new TeamError("forbidden", "Only owners and admins manage the team.", 403);
  if (actor.userId === target.userId) throw new TeamError("self", "You cannot change or remove yourself here. Ask another owner.", 400);
  if (actor.role === "admin") {
    if (target.role === "owner") throw new TeamError("forbidden", "Admins cannot change or remove an owner.", 403);
    if (newRole === "owner") throw new TeamError("forbidden", "Only an owner can make someone an owner.", 403);
  }
}

export async function listMembers(orgId: string, db: Db = getDb()): Promise<MemberRow[]> {
  const rows = await db
    .select({ userId: schema.users.id, email: schema.users.email, name: schema.users.name, role: schema.memberships.role, joinedAt: schema.memberships.createdAt })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.memberships.userId, schema.users.id))
    .where(eq(schema.memberships.orgId, orgId));
  const rank: Record<Role, number> = { owner: 0, admin: 1, member: 2 };
  return rows.sort((a, b) => rank[a.role] - rank[b.role] || a.joinedAt.localeCompare(b.joinedAt) || a.email.localeCompare(b.email));
}

export async function countOwners(orgId: string, db: Db = getDb()): Promise<number> {
  const [row] = await db.select({ n: count() }).from(schema.memberships).where(and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.role, "owner")));
  return Number(row?.n ?? 0);
}

async function membershipOf(orgId: string, userId: string, db: Db) {
  return db.query.memberships.findFirst({ where: and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, userId)) });
}

export async function changeRole(orgId: string, actor: Actor, targetUserId: string, newRole: Role, db: Db = getDb()): Promise<MemberRow[]> {
  const target = await membershipOf(orgId, targetUserId, db);
  if (!target) throw new TeamError("not_found", "That person is not a member of this organization.", 404);
  assertCanAct(actor, { userId: target.userId, role: target.role }, newRole);
  if (target.role === "owner" && newRole !== "owner" && (await countOwners(orgId, db)) <= 1) {
    throw new TeamError("last_owner", "An organization needs at least one owner. Make someone else an owner first.", 409);
  }
  if (target.role !== newRole) {
    await db.update(schema.memberships).set({ role: newRole }).where(and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, targetUserId)));
  }
  return listMembers(orgId, db);
}

export async function removeMember(orgId: string, actor: Actor, targetUserId: string, db: Db = getDb()): Promise<MemberRow[]> {
  const target = await membershipOf(orgId, targetUserId, db);
  if (!target) throw new TeamError("not_found", "That person is not a member of this organization.", 404);
  assertCanAct(actor, { userId: target.userId, role: target.role });
  if (target.role === "owner" && (await countOwners(orgId, db)) <= 1) {
    throw new TeamError("last_owner", "An organization needs at least one owner. Make someone else an owner first.", 409);
  }
  await db.delete(schema.memberships).where(and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, targetUserId)));
  return listMembers(orgId, db);
}
