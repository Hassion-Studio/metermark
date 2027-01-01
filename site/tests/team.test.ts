/**
 * Teams: invitations (create, accept, revoke, expiry, wrong user), memberships (roles, removal,
 * the last-owner rule), the routes behind /dashboard/team, and the invitation email.
 * Shares the auth tests' database (auth-helpers pins DATABASE_URL and migrates on setup).
 */
import { resetDb, setupDb } from "./auth-helpers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db/client";
import { invitationEmail } from "@/lib/team/email";
import { TeamError } from "@/lib/team/errors";
import { acceptInvitation, createInvitation, hashInviteToken, inviteGate, listInvitations, lookupInvitation, pgDate, revokeInvitation, statusOf } from "@/lib/team/invites";
import { assertCanAct, changeRole, listMembers, removeMember } from "@/lib/team/members";
import { loadTeamView } from "@/lib/team/view";
import { GET as teamView } from "@/app/api/team/route";
import { POST as postInvite } from "@/app/api/team/invites/route";
import { DELETE as deleteInvite } from "@/app/api/team/invites/[id]/route";
import { POST as acceptRoute } from "@/app/api/team/invites/accept/route";
import { DELETE as deleteMember, PATCH as patchMember } from "@/app/api/team/members/[userId]/route";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => {
  delete process.env.AUTH_DEV_BYPASS;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
});

const BASE = "https://metermark.test";

async function makeOrg(over: Partial<typeof schema.orgs.$inferInsert> = {}) {
  const nonce = Math.random().toString(36).slice(2, 8);
  const [org] = await getDb().insert(schema.orgs).values({ slug: `acme-${nonce}`, name: "Acme", kind: "company", plan: "team", ...over }).returning();
  return org;
}
async function makeUser(email = `${Math.random().toString(36).slice(2, 8)}@acme.test`, name: string | null = null) {
  const [user] = await getDb().insert(schema.users).values({ email, name }).returning();
  return user;
}
async function join(orgId: string, userId: string, role: "owner" | "admin" | "member") {
  await getDb().insert(schema.memberships).values({ orgId, userId, role });
}
/** A person with a personal workspace, as every signed-in user has (the dev bypass needs a membership to resolve a viewer). */
async function makePerson(email: string) {
  const user = await makeUser(email);
  const [personal] = await getDb().insert(schema.orgs).values({ slug: `u_${user.id.replace(/-/g, "").slice(0, 12)}`, name: email, kind: "personal" }).returning();
  await join(personal.id, user.id, "owner");
  return user;
}
async function membership(orgId: string, userId: string) {
  return getDb().query.memberships.findFirst({ where: and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, userId)) });
}
const actor = (u: { id: string; email: string }, role: "owner" | "admin" | "member") => ({ userId: u.id, role, email: u.email });

async function teamOrgWithOwner() {
  const org = await makeOrg();
  const owner = await makeUser("owner@acme.test", "Olive Owner");
  await join(org.id, owner.id, "owner");
  return { org, owner };
}

describe("inviteGate", () => {
  test("a personal workspace has to be named as an organization first; a company can invite", () => {
    expect(inviteGate({ kind: "personal" })?.code).toBe("company_required");
    expect(inviteGate({ kind: "company" })).toBeNull();
  });
});

describe("createInvitation", () => {
  test("owner invites a member: a row with the token's hash, a 7-day expiry, and a link carrying the plaintext once", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const r = await createInvitation(org, actor(owner, "owner"), { email: " New.Person@Acme.test ", role: "member" }, BASE);
    expect(r.url).toBe(`${BASE}/invite/${r.token}`);
    expect(r.invitation).toMatchObject({ email: "new.person@acme.test", role: "member", status: "pending", invitedBy: { email: "owner@acme.test", name: "Olive Owner" } });
    const row = await getDb().query.invitations.findFirst({ where: eq(schema.invitations.id, r.invitation.id) });
    expect(row?.tokenHash).toBe(hashInviteToken(r.token));
    expect(row?.tokenHash).not.toContain(r.token);
    const ttl = pgDate(row!.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(6.9 * 86_400_000);
    expect(ttl).toBeLessThan(7.1 * 86_400_000);
  });

  test("re-inviting an address revokes the earlier pending invitation", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const first = await createInvitation(org, actor(owner, "owner"), { email: "p@acme.test", role: "member" }, BASE);
    const second = await createInvitation(org, actor(owner, "owner"), { email: "p@acme.test", role: "admin" }, BASE);
    const list = await listInvitations(org.id);
    expect(list.find((i) => i.id === first.invitation.id)?.status).toBe("revoked");
    expect(list.find((i) => i.id === second.invitation.id)).toMatchObject({ status: "pending", role: "admin" });
    expect((await lookupInvitation(first.token)).found && (await lookupInvitation(first.token) as { status: string }).status).toBe("revoked");
  });

  test("rules: members cannot invite, admins cannot invite owners, bad emails and existing members are rejected, personal workspaces get company_required", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const member = await makeUser("m@acme.test");
    await join(org.id, member.id, "member");
    const admin = await makeUser("a@acme.test");
    await join(org.id, admin.id, "admin");

    await expect(createInvitation(org, actor(member, "member"), { email: "x@acme.test", role: "member" }, BASE)).rejects.toMatchObject({ code: "forbidden" });
    await expect(createInvitation(org, actor(admin, "admin"), { email: "x@acme.test", role: "owner" }, BASE)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createInvitation(org, actor(owner, "owner"), { email: "not-an-email", role: "member" }, BASE)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createInvitation(org, actor(owner, "owner"), { email: "owner@acme.test", role: "member" }, BASE)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createInvitation(org, actor(owner, "owner"), { email: "m@acme.test", role: "member" }, BASE)).rejects.toMatchObject({ code: "conflict" });
    const free = await makeOrg({ kind: "personal" });
    await join(free.id, owner.id, "owner");
    await expect(createInvitation(free, actor(owner, "owner"), { email: "x@acme.test", role: "member" }, BASE)).rejects.toMatchObject({ code: "company_required" });
    // An admin may invite an admin; the default role is member.
    expect((await createInvitation(org, actor(admin, "admin"), { email: "y@acme.test", role: "admin" }, BASE)).invitation.role).toBe("admin");
    expect((await createInvitation(org, actor(admin, "admin"), { email: "z@acme.test", role: undefined }, BASE)).invitation.role).toBe("member");
  });
});

describe("acceptInvitation", () => {
  test("the invited person joins with the invited role, and the row is settled", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const { token, invitation } = await createInvitation(org, actor(owner, "owner"), { email: "new@acme.test", role: "admin" }, BASE);
    const newcomer = await makeUser("New@Acme.test");

    const r = await acceptInvitation(token, { userId: newcomer.id, email: newcomer.email });
    expect(r).toMatchObject({ ok: true, orgId: org.id, orgSlug: org.slug, role: "admin", alreadyMember: false });
    expect((await membership(org.id, newcomer.id))?.role).toBe("admin");
    const row = await getDb().query.invitations.findFirst({ where: eq(schema.invitations.id, invitation.id) });
    expect(row?.acceptedAt).not.toBeNull();
    expect(row?.acceptedBy).toBe(newcomer.id);

    // A second click on the same link is "accepted", not a second membership.
    const again = await acceptInvitation(token, { userId: newcomer.id, email: newcomer.email });
    expect(again).toMatchObject({ ok: false, reason: "accepted" });
  });

  test("wrong user: someone signed in with another address gets wrong_user and no membership", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const { token } = await createInvitation(org, actor(owner, "owner"), { email: "invited@acme.test", role: "member" }, BASE);
    const stranger = await makeUser("stranger@else.test");
    const r = await acceptInvitation(token, { userId: stranger.id, email: stranger.email });
    expect(r).toMatchObject({ ok: false, reason: "wrong_user", invitedEmail: "invited@acme.test", orgName: "Acme" });
    expect(await membership(org.id, stranger.id)).toBeUndefined();
    const lookup = await lookupInvitation(token);
    expect(lookup.found && lookup.status).toBe("pending");
  });

  test("expired token: past expires_at answers expired and adds nobody", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const { token, invitation } = await createInvitation(org, actor(owner, "owner"), { email: "late@acme.test", role: "member" }, BASE);
    await getDb().update(schema.invitations).set({ expiresAt: new Date(Date.now() - 60_000).toISOString() }).where(eq(schema.invitations.id, invitation.id));
    const late = await makeUser("late@acme.test");
    expect(await acceptInvitation(token, { userId: late.id, email: late.email })).toMatchObject({ ok: false, reason: "expired" });
    expect(await membership(org.id, late.id)).toBeUndefined();
    expect((await listInvitations(org.id))[0]).toMatchObject({ id: invitation.id, status: "expired" });
  });

  test("revoked token answers revoked; unknown and malformed tokens are not_found", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const { token, invitation } = await createInvitation(org, actor(owner, "owner"), { email: "gone@acme.test", role: "member" }, BASE);
    await revokeInvitation(org.id, actor(owner, "owner"), invitation.id);
    const gone = await makeUser("gone@acme.test");
    expect(await acceptInvitation(token, { userId: gone.id, email: gone.email })).toMatchObject({ ok: false, reason: "revoked" });
    expect(await acceptInvitation("A".repeat(43), { userId: gone.id, email: gone.email })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await acceptInvitation("short", { userId: gone.id, email: gone.email })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await acceptInvitation("../../etc", { userId: gone.id, email: gone.email })).toMatchObject({ ok: false, reason: "not_found" });
  });

  test("an existing member accepting keeps their current role", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const admin = await makeUser("admin@acme.test");
    await join(org.id, admin.id, "admin");
    // The invite was created before they were added by other means.
    const { token, hash } = (await import("@/lib/team/invites")).generateInviteToken();
    await getDb().insert(schema.invitations).values({ orgId: org.id, email: "admin@acme.test", role: "member", tokenHash: hash, invitedBy: owner.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const r = await acceptInvitation(token, { userId: admin.id, email: admin.email });
    expect(r).toMatchObject({ ok: true, role: "admin", alreadyMember: true });
  });

  test("statusOf orders accepted > revoked > expired > pending", () => {
    const soon = new Date(Date.now() + 1000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    expect(statusOf({ acceptedAt: null, revokedAt: null, expiresAt: soon })).toBe("pending");
    expect(statusOf({ acceptedAt: null, revokedAt: null, expiresAt: past })).toBe("expired");
    expect(statusOf({ acceptedAt: null, revokedAt: past, expiresAt: past })).toBe("revoked");
    expect(statusOf({ acceptedAt: past, revokedAt: past, expiresAt: past })).toBe("accepted");
  });
});

describe("memberships: roles and removal", () => {
  test("assertCanAct encodes the rules", () => {
    const owner = { userId: "o", role: "owner" as const };
    const admin = { userId: "a", role: "admin" as const };
    expect(() => assertCanAct({ userId: "m", role: "member" }, { userId: "x", role: "member" })).toThrow(TeamError);
    expect(() => assertCanAct(owner, owner)).toThrow(/yourself/);
    expect(() => assertCanAct(admin, { userId: "o2", role: "owner" })).toThrow(/owner/);
    expect(() => assertCanAct(admin, { userId: "m", role: "member" }, "owner")).toThrow(/Only an owner/);
    expect(() => assertCanAct(admin, { userId: "m", role: "member" }, "admin")).not.toThrow();
    expect(() => assertCanAct(owner, { userId: "o2", role: "owner" }, "member")).not.toThrow();
  });

  test("an owner moves a member through admin and owner and back; the list is ordered by role", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const m = await makeUser("m@acme.test");
    await join(org.id, m.id, "member");
    const me = { userId: owner.id, role: "owner" as const };
    expect((await changeRole(org.id, me, m.id, "admin")).map((r) => [r.email, r.role])).toEqual([["owner@acme.test", "owner"], ["m@acme.test", "admin"]]);
    expect((await changeRole(org.id, me, m.id, "owner")).map((r) => r.role)).toEqual(["owner", "owner"]);
    expect((await changeRole(org.id, me, m.id, "member")).map((r) => r.role)).toEqual(["owner", "member"]);
    expect((await membership(org.id, m.id))?.role).toBe("member");
  });

  test("an admin manages members and admins, never owners, and cannot grant owner", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const admin = await makeUser("admin@acme.test");
    await join(org.id, admin.id, "admin");
    const m = await makeUser("m@acme.test");
    await join(org.id, m.id, "member");
    const asAdmin = { userId: admin.id, role: "admin" as const };
    await changeRole(org.id, asAdmin, m.id, "admin");
    await changeRole(org.id, asAdmin, m.id, "member");
    await expect(changeRole(org.id, asAdmin, m.id, "owner")).rejects.toMatchObject({ code: "forbidden" });
    await expect(changeRole(org.id, asAdmin, owner.id, "member")).rejects.toMatchObject({ code: "forbidden" });
    await expect(removeMember(org.id, asAdmin, owner.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(changeRole(org.id, { userId: m.id, role: "member" }, admin.id, "member")).rejects.toMatchObject({ code: "forbidden" });
    expect((await removeMember(org.id, asAdmin, m.id)).map((r) => r.email)).toEqual(["owner@acme.test", "admin@acme.test"]);
  });

  test("the last owner stays: demoting or removing the only owner is refused even for an owner-role actor", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const second = await makeUser("second@acme.test");
    await join(org.id, second.id, "owner");
    // Two owners: stepping one down is fine.
    await changeRole(org.id, { userId: second.id, role: "owner" }, owner.id, "admin");
    expect((await membership(org.id, owner.id))?.role).toBe("admin");
    // `second` is now the only owner. A stale owner-role session for `owner` still cannot demote or remove them.
    await expect(changeRole(org.id, { userId: owner.id, role: "owner" }, second.id, "member")).rejects.toMatchObject({ code: "last_owner" });
    await expect(removeMember(org.id, { userId: owner.id, role: "owner" }, second.id)).rejects.toMatchObject({ code: "last_owner" });
    expect((await membership(org.id, second.id))?.role).toBe("owner");
    // Promote `owner` back and the demotion goes through.
    await changeRole(org.id, { userId: second.id, role: "owner" }, owner.id, "owner");
    await changeRole(org.id, { userId: owner.id, role: "owner" }, second.id, "member");
    expect((await membership(org.id, second.id))?.role).toBe("member");
  });

  test("self guard and not_found", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const me = { userId: owner.id, role: "owner" as const };
    await expect(changeRole(org.id, me, owner.id, "member")).rejects.toMatchObject({ code: "self" });
    await expect(removeMember(org.id, me, owner.id)).rejects.toMatchObject({ code: "self" });
    await expect(changeRole(org.id, me, "00000000-0000-4000-8000-000000000000", "member")).rejects.toMatchObject({ code: "not_found" });
    await expect(removeMember(org.id, me, "00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ code: "not_found" });
  });

  test("removing a member deletes the membership", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const m = await makeUser("m@acme.test");
    await join(org.id, m.id, "member");
    const r = await removeMember(org.id, { userId: owner.id, role: "owner" }, m.id);
    expect(r.map((x) => x.email)).toEqual(["owner@acme.test"]);
    expect(await membership(org.id, m.id)).toBeUndefined();
    expect((await listMembers(org.id)).map((x) => x.role)).toEqual(["owner"]);
  });
});

describe("routes", () => {
  const jsonReq = (path: string, method: string, body?: unknown) =>
    new Request(`http://localhost${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });

  test("POST /api/team/invites: 401 signed out, 403 for members, 201 with the link (and emailed=false without Resend)", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const member = await makeUser("m@acme.test");
    await join(org.id, member.id, "member");
    expect((await postInvite(jsonReq("/api/team/invites", "POST", { email: "x@acme.test" }))).status).toBe(401);

    process.env.AUTH_DEV_BYPASS = member.email;
    expect((await postInvite(jsonReq("/api/team/invites", "POST", { email: "x@acme.test" }))).status).toBe(403);

    process.env.AUTH_DEV_BYPASS = owner.email;
    const res = await postInvite(jsonReq("/api/team/invites", "POST", { email: "x@acme.test", role: "admin" }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { invitation: { email: string; role: string; status: string }; url: string; emailed: boolean };
    expect(body.invitation).toMatchObject({ email: "x@acme.test", role: "admin", status: "pending" });
    expect(body.url).toMatch(/^http:\/\/localhost\/invite\/[A-Za-z0-9_-]{43}$/);
    expect(body.emailed).toBe(false);

    const view = await teamView();
    expect(view.status).toBe(200);
    const v = (await view.json()) as { canInvite: boolean; members: unknown[]; invitations: { status: string }[] };
    expect(v.canInvite).toBe(true);
    expect(v.members).toHaveLength(2);
    expect(v.invitations.map((i) => i.status)).toEqual(["pending"]);
    // A member's view is just themselves.
    process.env.AUTH_DEV_BYPASS = member.email;
    const mv = (await (await teamView()).json()) as { canManage: boolean; members: { email: string }[]; invitations: unknown[] };
    expect(mv.canManage).toBe(false);
    expect(mv.members.map((m) => m.email)).toEqual(["m@acme.test"]);
    expect(mv.invitations).toEqual([]);
  });

  test("POST /api/team/invites sends through Resend when configured", async () => {
    const { org, owner } = await teamOrgWithOwner();
    process.env.AUTH_DEV_BYPASS = owner.email;
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM = "Metermark <mm@example.com>";
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url));
      const sent = JSON.parse(String(init?.body)) as { to: string[]; subject: string; html: string };
      expect(sent.to).toEqual(["p@acme.test"]);
      expect(sent.subject).toBe("Olive Owner invited you to Acme on Metermark");
      expect(sent.html).toContain("/invite/");
      return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
    }) as typeof fetch;
    try {
      const res = await postInvite(jsonReq("/api/team/invites", "POST", { email: "p@acme.test" }));
      expect(res.status).toBe(201);
      expect(((await res.json()) as { emailed: boolean }).emailed).toBe(true);
      expect(calls).toEqual(["https://api.resend.com/emails"]);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(org.id).toBeTruthy();
  });

  test("DELETE /api/team/invites/<id> revokes; PATCH and DELETE members enforce the rules", async () => {
    const { org, owner } = await teamOrgWithOwner();
    process.env.AUTH_DEV_BYPASS = owner.email;
    const created = (await (await postInvite(jsonReq("/api/team/invites", "POST", { email: "x@acme.test" }))).json()) as { invitation: { id: string } };
    const revoked = await deleteInvite(jsonReq(`/api/team/invites/${created.invitation.id}`, "DELETE"), { params: Promise.resolve({ id: created.invitation.id }) });
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { invitations: { status: string }[] }).invitations[0].status).toBe("revoked");
    expect((await deleteInvite(jsonReq("/api/team/invites/nope", "DELETE"), { params: Promise.resolve({ id: "nope" }) })).status).toBe(404);

    const m = await makeUser("m@acme.test");
    await join(org.id, m.id, "member");
    const promoted = await patchMember(jsonReq(`/api/team/members/${m.id}`, "PATCH", { role: "admin" }), { params: Promise.resolve({ userId: m.id }) });
    expect(promoted.status).toBe(200);
    expect((await membership(org.id, m.id))?.role).toBe("admin");
    expect((await patchMember(jsonReq(`/api/team/members/${m.id}`, "PATCH", { role: "king" }), { params: Promise.resolve({ userId: m.id }) })).status).toBe(400);
    expect((await patchMember(jsonReq(`/api/team/members/${owner.id}`, "PATCH", { role: "member" }), { params: Promise.resolve({ userId: owner.id }) })).status).toBe(400);

    // The admin cannot remove the owner; the owner can remove the admin.
    process.env.AUTH_DEV_BYPASS = m.email;
    expect((await deleteMember(jsonReq(`/api/team/members/${owner.id}`, "DELETE"), { params: Promise.resolve({ userId: owner.id }) })).status).toBe(403);
    process.env.AUTH_DEV_BYPASS = owner.email;
    const removed = await deleteMember(jsonReq(`/api/team/members/${m.id}`, "DELETE"), { params: Promise.resolve({ userId: m.id }) });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { members: { email: string }[] }).members.map((x) => x.email)).toEqual([owner.email]);
    expect(await membership(org.id, m.id)).toBeUndefined();
  });

  test("POST /api/team/invites/accept: form post joins, sets the org cookie and redirects; wrong user bounces back", async () => {
    const { org, owner } = await teamOrgWithOwner();
    const { token } = await createInvitation(org, actor(owner, "owner"), { email: "new@acme.test", role: "member" }, BASE);
    const form = (t: string) => new Request("http://localhost/api/team/invites/accept", { method: "POST", body: new URLSearchParams({ token: t }), headers: { "content-type": "application/x-www-form-urlencoded" } });

    // Signed out → login with a returnTo back to the invite.
    const out = await acceptRoute(form(token));
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe(`/auth/login?returnTo=${encodeURIComponent(`/invite/${token}`)}`);

    const stranger = await makePerson("stranger@else.test");
    process.env.AUTH_DEV_BYPASS = stranger.email;
    const wrong = await acceptRoute(form(token));
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get("location")).toBe(`/invite/${token}`);
    expect(wrong.headers.get("set-cookie")).toBeNull();

    const newcomer = await makePerson("new@acme.test");
    process.env.AUTH_DEV_BYPASS = newcomer.email;
    const ok = await acceptRoute(form(token));
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe(`/dashboard?joined=${org.slug}`);
    expect(ok.headers.get("set-cookie")).toContain(`mm_org=${org.id}`);
    expect(ok.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await membership(org.id, newcomer.id))?.role).toBe("member");

    // JSON flavour, already accepted → 410 with the reason.
    const j = await acceptRoute(jsonReq("/api/team/invites/accept", "POST", { token }));
    expect(j.status).toBe(410);
    expect(await j.json()).toMatchObject({ ok: false, reason: "accepted" });
  });

  test("loadTeamView for a personal workspace explains the gate", async () => {
    const solo = await makeUser("solo@me.test");
    const [personal] = await getDb().insert(schema.orgs).values({ slug: "u_solo", name: "solo@me.test", kind: "personal", plan: "free" }).returning();
    await join(personal.id, solo.id, "owner");
    const view = await loadTeamView({ user: { id: solo.id, email: solo.email, name: null }, org: { ...personal }, role: "owner", via: "dev-bypass" });
    expect(view.canManage).toBe(true);
    expect(view.canInvite).toBe(false);
    expect(view.gate).toMatchObject({ code: "company_required" });
    expect(view.gate?.message).toContain("Name your organization");
  });
});

describe("invitationEmail", () => {
  test("branded HTML with the link, the invited address, and escaped names", () => {
    const m = invitationEmail({ to: "p@acme.test", orgName: "Acme <Labs> & Co", inviterName: "O'Neil \"Ol\"", inviterEmail: "owner@acme.test", role: "admin", url: "https://metermark.test/invite/tok_123", expiresDays: 7 });
    expect(m.to).toBe("p@acme.test");
    expect(m.replyTo).toBe("owner@acme.test");
    expect(m.subject).toBe("O'Neil \"Ol\" invited you to Acme <Labs> & Co on Metermark");
    expect(m.text).toContain("https://metermark.test/invite/tok_123");
    expect(m.html).toContain("Acme &lt;Labs&gt; &amp; Co");
    expect(m.html).toContain("O&#39;Neil &quot;Ol&quot;");
    expect(m.html).not.toContain("<Labs>");
    expect(m.html).toContain('href="https://metermark.test/invite/tok_123"');
    expect(m.html).toContain("/brand/mark-512.png");
    expect(m.html).toContain("expires in 7 days");
    expect(m.html).toContain("p@acme.test");
    expect(invitationEmail({ to: "p@acme.test", orgName: "Acme", inviterName: null, inviterEmail: "owner@acme.test", role: "member", url: "https://metermark.test/invite/u", expiresDays: 7 }).subject).toBe("owner@acme.test invited you to Acme on Metermark");
  });
});
