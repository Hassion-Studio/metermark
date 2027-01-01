/**
 * POST /auth/invite { token, name, password } — someone invited who has no account yet: create it for the
 * invited address, accept the invitation, and sign them in. People with an account sign in first and
 * use /api/team/invites/accept.
 */
import { AccountError, createInvitedAccount } from "@/lib/auth/accounts";
import { attemptAllowed, readForm, sameOrigin, seeOther, startSession } from "@/lib/auth/forms";
import { authSecret } from "@/lib/auth/session";
import { deferWork } from "@/lib/defer";
import { notifyInvitationAccepted, notifyWelcome } from "@/lib/email/notify";
import { acceptInvitation, INVITE_PATH, looksLikeInviteToken } from "@/lib/team/invites";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const form = await readForm(req);
  if (!looksLikeInviteToken(form.token)) return seeOther("/auth/login");
  const back = (error?: string) => seeOther(`${INVITE_PATH}/${form.token}${error ? `?error=${error}` : ""}`);
  if (!sameOrigin(req)) return back("origin");
  if (!authSecret()) return seeOther("/auth/login");
  if (!(await attemptAllowed(req))) return back("too_many");
  try {
    const user = await createInvitedAccount(form.token, { name: form.name, password: form.password });
    const joined = await acceptInvitation(form.token, { userId: user.id, email: user.email });
    if (!joined.ok) return await startSession(back(), user);
    deferWork(notifyInvitationAccepted({ id: joined.invitation.id, orgId: joined.orgId, invitedBy: joined.invitation.invitedBy, role: joined.invitation.role }, { email: user.email, name: user.name }));
    deferWork(notifyWelcome(user, { name: joined.orgName }));
    return await startSession(seeOther("/dashboard"), user, joined.orgId);
  } catch (err) {
    if (err instanceof AccountError) return back(err.code === "closed" ? undefined : err.code);
    throw err;
  }
}
