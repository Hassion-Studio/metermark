/**
 * Invitations to a company org.
 *
 *   create   owner/admin of a company org → a row with sha256(token), a
 *            7-day expiry, and the one-time plaintext token for the email / copy-link. A pending
 *            invitation for the same address is revoked first, so re-inviting is re-sending.
 *   accept   the signed-in person must hold the invited address (case-insensitive); the membership
 *            is inserted with the invited role (an existing membership keeps its role) and the row
 *            is marked accepted.
 *   revoke   owner/admin; a revoked or expired link answers with a reason, never a membership.
 *
 * The token is 32 random bytes, base64url. Only its hash is stored, so a database read cannot
 * produce a working link. Binding to the email is what makes forwarding the link harmless.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Role } from "@metermark/core/wire";
import { getDb, schema, type Db } from "@/db/client";
import type { Invitation, Org } from "@/db/schema";
import { TeamError } from "./errors";
import { canManageTeam, type Actor } from "./members";

export const INVITE_TTL_DAYS = 7;
export const INVITE_PATH = "/invite";
/** Roles an invitation may carry. Ownership is granted on the team page, never by link. */
export const INVITABLE_ROLES: readonly Role[] = ["member", "admin"] as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;

export function generateInviteToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashInviteToken(token) };
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function looksLikeInviteToken(v: unknown): v is string {
  return typeof v === "string" && TOKEN.test(v);
}

export function inviteUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${INVITE_PATH}/${token}`;
}

export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return s.length <= 320 && EMAIL.test(s) ? s : null;
}

export type InviteStatus = "pending" | "accepted" | "revoked" | "expired";

export interface InviteSummary {
  id: string;
  email: string;
  role: Role;
  status: InviteStatus;
  invitedBy: { email: string; name: string | null } | null;
  createdAt: string;
  expiresAt: string;
}

/** Postgres timestamptz text → Date. Drizzle hands timestamps back as strings (`mode: "string"`). */
export function pgDate(pg: string): Date {
  const normalized = pg.includes("T") ? pg : pg.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  return new Date(normalized);
}

export function statusOf(inv: Pick<Invitation, "acceptedAt" | "revokedAt" | "expiresAt">, now = new Date()): InviteStatus {
  if (inv.acceptedAt) return "accepted";
  if (inv.revokedAt) return "revoked";
  if (pgDate(inv.expiresAt).getTime() <= now.getTime()) return "expired";
  return "pending";
}

function summarize(inv: Invitation & { inviter?: { email: string; name: string | null } | null }): InviteSummary {
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    status: statusOf(inv),
    invitedBy: inv.inviter ? { email: inv.inviter.email, name: inv.inviter.name } : null,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
  };
}

/** Pending invitations first, then the last few settled ones, newest first. */
export async function listInvitations(orgId: string, db: Db = getDb()): Promise<InviteSummary[]> {
  const rows = await db.query.invitations.findMany({ where: eq(schema.invitations.orgId, orgId), with: { inviter: true }, orderBy: [desc(schema.invitations.createdAt)], limit: 200 });
  const all = rows.map(summarize);
  const pending = all.filter((i) => i.status === "pending");
  const settled = all.filter((i) => i.status !== "pending").slice(0, 20);
  return [...pending, ...settled];
}

/** Why this org cannot invite right now, or null when it can. Used by the page to render the gate before any form. */
export function inviteGate(org: Pick<Org, "kind">): TeamError | null {
  return org.kind === "company" ? null : new TeamError("company_required", "This is a personal workspace. Name your organization to turn it into one you can invite people to.", 403);
}

export interface CreateInviteInput { email: unknown; role: unknown }

export interface CreatedInvite { invitation: InviteSummary; token: string; url: string }

export async function createInvitation(org: Org, actor: Actor & { email: string }, input: CreateInviteInput, baseUrl: string, db: Db = getDb()): Promise<CreatedInvite> {
  if (!canManageTeam(actor.role)) throw new TeamError("forbidden", "Only owners and admins can invite people.", 403);
  const gate = inviteGate(org);
  if (gate) throw gate;
  const email = normalizeEmail(input.email);
  if (!email) throw new TeamError("invalid_request", "Enter a valid email address.", 400);
  const role = input.role === undefined || input.role === null || input.role === "" ? "member" : input.role;
  if (!(INVITABLE_ROLES as readonly unknown[]).includes(role)) throw new TeamError("invalid_request", "Role must be member or admin.", 400);
  if (email === actor.email.toLowerCase()) throw new TeamError("invalid_request", "You are already here.", 400);

  const existingUser = await db.query.users.findFirst({ where: eq(schema.users.email, email), columns: { id: true } });
  if (existingUser) {
    const member = await db.query.memberships.findFirst({ where: and(eq(schema.memberships.orgId, org.id), eq(schema.memberships.userId, existingUser.id)) });
    if (member) throw new TeamError("conflict", "That person is already a member of this organization.", 409);
  }

  const { token, hash } = generateInviteToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000).toISOString();
  const created = await db.transaction(async (tx) => {
    await tx
      .update(schema.invitations)
      .set({ revokedAt: new Date().toISOString() })
      .where(and(eq(schema.invitations.orgId, org.id), eq(schema.invitations.email, email), isNull(schema.invitations.acceptedAt), isNull(schema.invitations.revokedAt)));
    const [row] = await tx.insert(schema.invitations).values({ orgId: org.id, email, role: role as Role, tokenHash: hash, invitedBy: actor.userId, expiresAt }).returning();
    return row;
  });
  const inviter = await db.query.users.findFirst({ where: eq(schema.users.id, actor.userId), columns: { email: true, name: true } });
  return { invitation: summarize({ ...created, inviter: inviter ?? null }), token, url: inviteUrl(baseUrl, token) };
}

export async function revokeInvitation(orgId: string, actor: Actor, id: string, db: Db = getDb()): Promise<InviteSummary[]> {
  if (!canManageTeam(actor.role)) throw new TeamError("forbidden", "Only owners and admins can revoke invitations.", 403);
  const inv = await db.query.invitations.findFirst({ where: and(eq(schema.invitations.id, id), eq(schema.invitations.orgId, orgId)) });
  if (!inv) throw new TeamError("not_found", "No such invitation.", 404);
  if (statusOf(inv) === "pending") {
    await db.update(schema.invitations).set({ revokedAt: new Date().toISOString() }).where(eq(schema.invitations.id, id));
  }
  return listInvitations(orgId, db);
}

export type InviteLookup =
  | { found: true; status: InviteStatus; invitation: Invitation; org: { id: string; name: string; slug: string }; inviter: { email: string; name: string | null } | null }
  | { found: false };

/** The invitation behind a link, with its org and inviter, for the accept page. Never mutates. */
export async function lookupInvitation(token: string, db: Db = getDb()): Promise<InviteLookup> {
  if (!looksLikeInviteToken(token)) return { found: false };
  const inv = await db.query.invitations.findFirst({ where: eq(schema.invitations.tokenHash, hashInviteToken(token)), with: { org: true, inviter: true } });
  if (!inv) return { found: false };
  return { found: true, status: statusOf(inv), invitation: inv, org: { id: inv.org.id, name: inv.org.name, slug: inv.org.slug }, inviter: inv.inviter ? { email: inv.inviter.email, name: inv.inviter.name } : null };
}

export type AcceptReason = "not_found" | "expired" | "revoked" | "accepted" | "wrong_user";

export type AcceptOutcome =
  | { ok: true; orgId: string; orgName: string; orgSlug: string; role: Role; alreadyMember: boolean; invitation: { id: string; invitedBy: string | null; role: Role } }
  | { ok: false; reason: AcceptReason; invitedEmail?: string; orgName?: string };

/** Accept on behalf of the signed-in person. The email on the invitation must be theirs. */
export async function acceptInvitation(token: string, viewer: { userId: string; email: string }, db: Db = getDb()): Promise<AcceptOutcome> {
  const found = await lookupInvitation(token, db);
  if (!found.found) return { ok: false, reason: "not_found" };
  const { invitation: inv, org, status } = found;
  if (status !== "pending") return { ok: false, reason: status, invitedEmail: inv.email, orgName: org.name };
  if (inv.email !== viewer.email.toLowerCase()) return { ok: false, reason: "wrong_user", invitedEmail: inv.email, orgName: org.name };

  const result = await db.transaction(async (tx) => {
    // Re-read under the transaction: two clicks on the same link accept once.
    const fresh = await tx.query.invitations.findFirst({ where: eq(schema.invitations.id, inv.id) });
    if (!fresh || statusOf(fresh) !== "pending") return null;
    const existing = await tx.query.memberships.findFirst({ where: and(eq(schema.memberships.orgId, org.id), eq(schema.memberships.userId, viewer.userId)) });
    if (!existing) await tx.insert(schema.memberships).values({ orgId: org.id, userId: viewer.userId, role: inv.role }).onConflictDoNothing();
    await tx.update(schema.invitations).set({ acceptedAt: new Date().toISOString(), acceptedBy: viewer.userId }).where(eq(schema.invitations.id, inv.id));
    return { role: existing?.role ?? inv.role, alreadyMember: Boolean(existing) };
  });
  if (!result) return { ok: false, reason: "accepted", invitedEmail: inv.email, orgName: org.name };

  return { ok: true, orgId: org.id, orgName: org.name, orgSlug: org.slug, role: result.role, alreadyMember: result.alreadyMember, invitation: { id: inv.id, invitedBy: inv.invitedBy, role: inv.role } };
}
