/**
 * POST /api/team/invites/accept — the button on /invite/<token>.
 *
 *   form  { token }   → on success: `mm_org` cookie set to the new org, 303 to /dashboard?joined=<slug>;
 *                       otherwise 303 back to /invite/<token>, which renders the reason.
 *   JSON  { token }   → { ok, ... } (the same outcome as lib/team/invites.ts#acceptInvitation)
 *
 * GET never accepts: mail clients and link scanners fetch URLs, and a click must be a person's.
 */
import { ACTIVE_ORG_COOKIE, activeOrgCookieOptions } from "@/lib/auth/active-org";
import { seeOther } from "@/lib/auth/forms";
import { getViewer } from "@/lib/auth/viewer";
import { deferWork } from "@/lib/defer";
import { notifyInvitationAccepted } from "@/lib/email/notify";
import { json } from "@/lib/team/errors";
import { acceptInvitation, INVITE_PATH, looksLikeInviteToken } from "@/lib/team/invites";

export const runtime = "nodejs";

async function readToken(req: Request): Promise<{ token: unknown; form: boolean }> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { token?: unknown } | null;
    return { token: body?.token, form: false };
  }
  const form = await req.formData().catch(() => null);
  return { token: form?.get("token"), form: true };
}

export async function POST(req: Request) {
  const { token, form } = await readToken(req);
  if (!looksLikeInviteToken(token)) {
    return form ? seeOther("/dashboard") : json({ ok: false, reason: "not_found" }, 404);
  }
  const viewer = await getViewer();
  if (!viewer) {
    const back = `/auth/login?returnTo=${encodeURIComponent(`${INVITE_PATH}/${token}`)}`;
    return form ? seeOther(back) : json({ error: "unauthenticated", message: "Sign in first." }, 401);
  }

  const outcome = await acceptInvitation(token, { userId: viewer.user.id, email: viewer.user.email });
  if (!outcome.ok) {
    return form ? seeOther(`${INVITE_PATH}/${token}`) : json(outcome, outcome.reason === "wrong_user" ? 403 : 410);
  }
  // Tell the inviter, after the response, the first time this invitation is accepted.
  if (!outcome.alreadyMember) deferWork(notifyInvitationAccepted({ id: outcome.invitation.id, orgId: outcome.orgId, invitedBy: outcome.invitation.invitedBy, role: outcome.invitation.role }, { email: viewer.user.email, name: viewer.user.name }));
  const res = form ? seeOther(`/dashboard?joined=${encodeURIComponent(outcome.orgSlug)}`) : json(outcome);
  res.cookies.set(ACTIVE_ORG_COOKIE, outcome.orgId, activeOrgCookieOptions());
  return res;
}
