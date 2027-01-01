/**
 * /invite/<token> — the link an invitation carries. Someone with no account sets a password here and
 * joins in one step (/auth/invite); someone who has one signs in and comes back to an Accept button
 * (/api/team/invites/accept). The page itself never changes anything.
 */
import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { AuthCard, Field, MissingSecret, NewPassword } from "@/components/auth/AuthCard";
import { getDb, schema } from "@/db/client";
import { authSecret } from "@/lib/auth/session";
import { getViewer } from "@/lib/auth/viewer";
import { INVITE_PATH, lookupInvitation, looksLikeInviteToken } from "@/lib/team/invites";
import "./invite.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Invitation — Metermark", robots: { index: false, follow: false } };

export default async function InvitePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ error?: string }> }) {
  const { token } = await params;
  const { error } = await searchParams;
  if (!looksLikeInviteToken(token)) {
    return <AuthCard title="This invitation link is not valid"><p>Check that the whole link was copied, or ask for a new invitation.</p><p><a href="/dashboard">Open your dashboard</a></p></AuthCard>;
  }

  const found = await lookupInvitation(token);
  if (!found.found) {
    return <AuthCard title="This invitation link is not valid"><p>It may have been replaced by a newer invitation. Ask the person who invited you to send another.</p><p><a href="/dashboard">Open your dashboard</a></p></AuthCard>;
  }
  const { invitation, org, inviter, status } = found;
  const inviterLabel = inviter ? (inviter.name?.trim() || inviter.email) : "Someone";

  if (status === "accepted") {
    return <AuthCard title={`You are in ${org.name}`}><p>This invitation was already accepted.</p><p><a className="mm-btn mm-btn-primary" href="/dashboard">Open the dashboard</a></p></AuthCard>;
  }
  if (status === "revoked") {
    return <AuthCard title="This invitation was revoked"><p>{inviterLabel} withdrew the invitation to {org.name}. Ask them for a new one if that was a mistake.</p><p><a href="/dashboard">Open your dashboard</a></p></AuthCard>;
  }
  if (status === "expired") {
    return <AuthCard title="This invitation has expired"><p>Links work for 7 days. Ask {inviterLabel} to invite you again to {org.name}.</p><p><a href="/dashboard">Open your dashboard</a></p></AuthCard>;
  }
  const joining = <>You are joining as <b>{invitation.role}</b>{invitation.role === "admin" ? ": you will see everyone's ledger and can invite people." : ": you will see the team's aggregates and your own ledger."} Metermark stores labels and counts, never your prompts.</>;
  const viewer = await getViewer();
  if (!viewer) {
    if (!authSecret()) return <MissingSecret />;
    const account = await getDb().query.users.findFirst({ where: eq(schema.users.email, invitation.email), columns: { id: true } });
    return (
      <AuthCard title={`${inviterLabel} invited you to ${org.name}`} error={error}>
        <p>{joining}</p>
        {account ? (
          <p><a className="mm-btn mm-btn-primary" href={`/auth/login?returnTo=${encodeURIComponent(`${INVITE_PATH}/${token}`)}`}>Sign in as {invitation.email} to accept</a></p>
        ) : (
          <form method="post" action="/auth/invite" className="mm-auth-form">
            <input type="hidden" name="token" value={token} />
            <Field label="Email" type="email" value={invitation.email} readOnly autoComplete="username" />
            <Field label="Your name" name="name" maxLength={120} autoComplete="name" />
            <NewPassword />
            <button type="submit" className="mm-btn mm-btn-primary">Create your account and join</button>
          </form>
        )}
      </AuthCard>
    );
  }
  if (invitation.email !== viewer.user.email.toLowerCase()) {
    return (
      <AuthCard title="This invitation is for a different address">
        <p>It was sent to <b>{invitation.email}</b>, and you are signed in as <b>{viewer.user.email}</b>. Sign out, then sign in with the invited address and open the link again.</p>
        <p className="mm-invite-actions"><a className="mm-btn mm-btn-primary" href="/auth/logout">Sign out</a> <a href="/dashboard">Stay signed in</a></p>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={`${inviterLabel} invited you to ${org.name}`}>
      <p>{joining}</p>
      <form method="post" action="/api/team/invites/accept" className="mm-invite-actions">
        <input type="hidden" name="token" value={token} />
        <button type="submit" className="mm-btn mm-btn-primary">Accept and open the dashboard</button>
        <a href="/dashboard">Not now</a>
      </form>
      <p className="muted small">Signed in as {viewer.user.email}.</p>
    </AuthCard>
  );
}
