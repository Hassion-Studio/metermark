/** DELETE /api/team/invites/<id> → { invitations }. Revokes a pending invitation; owners and admins only. */
import { getViewer } from "@/lib/auth/viewer";
import { json, TeamError, teamErrorResponse } from "@/lib/team/errors";
import { revokeInvitation } from "@/lib/team/invites";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  const { id } = await ctx.params;
  try {
    if (!UUID.test(id)) throw new TeamError("not_found", "No such invitation.", 404);
    const invitations = await revokeInvitation(viewer.org.id, { userId: viewer.user.id, role: viewer.role }, id.toLowerCase());
    return json({ invitations });
  } catch (err) {
    return teamErrorResponse(err);
  }
}
