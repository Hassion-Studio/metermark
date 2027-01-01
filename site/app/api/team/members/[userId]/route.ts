/**
 * PATCH  /api/team/members/<userId>  { role }   → { members }   change a member's role
 * DELETE /api/team/members/<userId>             → { members }   remove them
 * Owners and admins only; the rules are in lib/team/members.ts.
 */
import { getViewer } from "@/lib/auth/viewer";
import { json, TeamError, teamErrorResponse } from "@/lib/team/errors";
import { changeRole, isRole, removeMember } from "@/lib/team/members";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ userId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: Request, ctx: Ctx) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  const { userId } = await ctx.params;
  try {
    if (!UUID.test(userId)) throw new TeamError("not_found", "That person is not a member of this organization.", 404);
    const body = (await req.json().catch(() => null)) as { role?: unknown } | null;
    if (!isRole(body?.role)) throw new TeamError("invalid_request", "Role must be owner, admin or member.", 400);
    const members = await changeRole(viewer.org.id, { userId: viewer.user.id, role: viewer.role }, userId.toLowerCase(), body.role);
    return json({ members });
  } catch (err) {
    return teamErrorResponse(err);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  const { userId } = await ctx.params;
  try {
    if (!UUID.test(userId)) throw new TeamError("not_found", "That person is not a member of this organization.", 404);
    const members = await removeMember(viewer.org.id, { userId: viewer.user.id, role: viewer.role }, userId.toLowerCase());
    return json({ members });
  } catch (err) {
    return teamErrorResponse(err);
  }
}
