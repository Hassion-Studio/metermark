/**
 * POST /api/team/invites  { email, role? }  → { invitation, url, emailed }
 *
 * Creates the invitation and emails the link through Resend when RESEND_API_KEY is set. The link is
 * returned either way so the inviter can copy it — it only works for the invited address.
 * Owners and admins of a company org; see lib/team/invites.ts for every rule.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { getViewer } from "@/lib/auth/viewer";
import { appBaseUrl } from "@/lib/urls";
import { deliver } from "@/lib/email/send";
import { invitationDoc } from "@/lib/team/email";
import { json, teamErrorResponse } from "@/lib/team/errors";
import { createInvitation, INVITE_TTL_DAYS } from "@/lib/team/invites";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  try {
    const body = (await req.json().catch(() => ({}))) as { email?: unknown; role?: unknown };
    const db = getDb();
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, viewer.org.id) });
    if (!org) return json({ error: "not_found", message: "Organization not found." }, 404);

    const created = await createInvitation(org, { userId: viewer.user.id, role: viewer.role, email: viewer.user.email }, { email: body.email, role: body.role }, appBaseUrl(req), db);

    // Through the send log (lib/email/send.ts): once per invitation, recorded, never thrown.
    const doc = invitationDoc({ to: created.invitation.email, orgName: org.name, inviterName: viewer.user.name, inviterEmail: viewer.user.email, role: created.invitation.role, url: created.url, expiresDays: INVITE_TTL_DAYS });
    const sent = await deliver({ doc, dedupeKey: `team.invitation:${created.invitation.id}`, orgId: org.id });
    const emailed = sent.outcome === "sent";
    return json({ invitation: created.invitation, url: created.url, emailed }, 201);
  } catch (err) {
    return teamErrorResponse(err);
  }
}
