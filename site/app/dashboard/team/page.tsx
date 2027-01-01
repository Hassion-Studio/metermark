/**
 * /dashboard/team — members with roles, and invitations. Owners and
 * admins manage; a member sees their own row and who to ask. Server-rendered from lib/team/view.ts;
 * every change goes through /api/team/* from TeamPanel and re-reads the same view.
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import "@/app/(account)/account.css";
import "./team.css";
import { AccountShell } from "@/app/(account)/AccountShell";
import { getViewer } from "@/lib/auth/viewer";
import { loadTeamView } from "@/lib/team/view";
import { TeamPanel } from "./TeamPanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Team — Metermark", robots: { index: false, follow: false } };

export default async function TeamPage() {
  const viewer = await getViewer();
  if (!viewer) redirect("/auth/login?returnTo=/dashboard/team");
  const view = await loadTeamView(viewer);
  const lede = view.org.kind === "personal"
    ? "Your personal workspace: your own ledger. Name your organization to invite people."
    : "Who is in this organization, what each person can see, and the invitations still open.";
  return (
    <AccountShell viewer={viewer} active="/dashboard/team" title="Team" lede={lede}>
      <TeamPanel initial={view} />
    </AccountShell>
  );
}
