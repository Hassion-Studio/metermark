/**
 * GET /api/team — everything the team page renders (lib/team/view.ts): the org, the viewer's role,
 * members (owners and admins see everyone; a member sees their own row), pending and recent
 * invitations, and why inviting is gated when it is.
 */
import { getViewer } from "@/lib/auth/viewer";
import { json, teamErrorResponse } from "@/lib/team/errors";
import { loadTeamView } from "@/lib/team/view";

export const runtime = "nodejs";

export async function GET() {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  try {
    return json(await loadTeamView(viewer));
  } catch (err) {
    return teamErrorResponse(err);
  }
}
