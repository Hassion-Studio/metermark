import type { Metadata } from "next";
import { PeopleDirectory } from "@/components/dashboard/PeopleDirectory";
import { listAudit } from "@/lib/audit";
import { getViewer } from "@/lib/auth/viewer";
import { datasetForViewer } from "@/lib/data/access";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "People — Metermark" };

/**
 * /dashboard/people — everyone in the viewer's org, one row each, linking to their page. The layout
 * gates auth; the dataset is shaped for the viewer's role, so a member's directory is themselves.
 * Owners and admins also get the access log: who read whose person-level detail (lib/audit.ts).
 */
export default async function PeoplePage() {
  const viewer = await getViewer();
  if (!viewer) return null;
  const dataset = await datasetForViewer(viewer);
  const account = { email: viewer.user.email, name: viewer.user.name, orgName: viewer.org.name };
  const accessLog = dataset.viewer?.scope === "self" ? null : await listAudit(viewer.org.id, { limit: 25 });
  return <PeopleDirectory dataset={dataset} account={account} accessLog={accessLog} />;
}
