/** The team page's data, shared by the server-rendered page and GET /api/team so both agree. */
import { eq } from "drizzle-orm";
import type { OrgKind, Role } from "@metermark/core/wire";
import { getDb, schema, type Db } from "@/db/client";
import type { Viewer } from "@/lib/auth/viewer";
import { TeamError } from "./errors";
import { inviteGate, listInvitations, type InviteSummary } from "./invites";
import { canManageTeam, listMembers, type MemberRow } from "./members";

export interface TeamView {
  org: { id: string; slug: string; name: string; kind: OrgKind };
  viewer: { userId: string; role: Role };
  canManage: boolean;
  canInvite: boolean;
  /** Why inviting is off (a personal workspace has no team yet). */
  gate: { code: string; message: string } | null;
  /** Owners and admins see everyone; a member sees only their own row. */
  members: MemberRow[];
  invitations: InviteSummary[];
}

export async function loadTeamView(viewer: Viewer, db: Db = getDb()): Promise<TeamView> {
  const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, viewer.org.id) });
  if (!org) throw new TeamError("not_found", "Organization not found.", 404);
  const manage = canManageTeam(viewer.role);
  const members = manage ? await listMembers(org.id, db) : [{ userId: viewer.user.id, email: viewer.user.email, name: viewer.user.name, role: viewer.role, joinedAt: "" }];
  const invitations = manage ? await listInvitations(org.id, db) : [];
  const gate = inviteGate(org);
  return {
    org: { id: org.id, slug: org.slug, name: org.name, kind: org.kind },
    viewer: { userId: viewer.user.id, role: viewer.role },
    canManage: manage,
    canInvite: manage && !gate,
    gate: gate ? { code: gate.code, message: gate.message } : null,
    members,
    invitations,
  };
}
