import { DashboardApp } from "@/components/dashboard/DashboardApp";
import { getViewer } from "@/lib/auth/viewer";
import { datasetForViewer } from "@/lib/data/access";

// Reads the signed-in viewer's org from Postgres on every request; never prerendered.
export const dynamic = "force-dynamic";

/**
 * /dashboard — the signed-in product: the viewer's org, read from Postgres, shaped for their role
 * (a member of a company org sees aggregates and their own rows; lib/data/access.ts), and handed to
 * the same components that render the public demo at /demo. When nobody is signed in the layout
 * redirects; this page renders nothing rather than guessing.
 */
export default async function DashboardPage() {
  const viewer = await getViewer();
  if (!viewer) return null;
  const dataset = await datasetForViewer(viewer);
  const account = { email: viewer.user.email, name: viewer.user.name, orgName: viewer.org.name };
  return <DashboardApp dataset={dataset} account={account} />;
}
