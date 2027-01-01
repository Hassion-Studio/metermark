import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PersonApp } from "@/components/dashboard/PersonApp";
import { getViewer } from "@/lib/auth/viewer";
import { datasetForViewer, personForViewer } from "@/lib/data/access";
import { findPerson } from "@/lib/dashboard/person";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ email: string }> };

function decode(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const viewer = await getViewer();
  if (!viewer) return { title: "People — Metermark" };
  const person = findPerson(await datasetForViewer(viewer), decode((await params).email));
  return { title: `${person?.name ?? "Person"} — People — Metermark` };
}

/**
 * /dashboard/people/<email> — one person's ledger inside the viewer's org. The org scope comes from
 * the viewer, never from the URL: an email the org has no rows for is a 404, not a lookup elsewhere.
 * A member's dataset knows only themselves, so anyone else's page is the same 404 (the API says 403).
 */
export default async function PersonPage({ params }: Params) {
  const viewer = await getViewer();
  if (!viewer) return null;
  const { dataset, person } = await personForViewer(viewer, decode((await params).email));
  if (!person) notFound();
  const account = { email: viewer.user.email, name: viewer.user.name, orgName: viewer.org.name };
  return <PersonApp dataset={dataset} person={person} account={account} />;
}
