/**
 * The one place a principal or viewer becomes a dataset: load the org's rows, then shape them for
 * who is asking (lib/dashboard/access.ts). Every read path — the dashboard pages, the Read API's
 * route wrapper, the MCP tools — goes through here, so role gating cannot be forgotten by a route.
 * Server-only (the loader imports the DB client).
 */
import { headers } from "next/headers";
import { cache } from "react";
import { actorForViewer, recordAccess, requestIdFrom } from "@/lib/audit";
import type { Principal } from "@/lib/auth/request";
import type { Viewer } from "@/lib/auth/viewer";
import { applyAccess, type Access } from "@/lib/dashboard/access";
import { findPerson } from "@/lib/dashboard/person";
import type { Dataset, Person } from "@/lib/dashboard/types";
import { loadDataset, loadDatasetCached } from "./dataset";

/**
 * API keys carry the role of the person who created them (request.ts). A key with no creator on
 * record — seeded, or minted before keys recorded one — is treated as an admin's, which is what
 * every key was before roles were enforced; only owners and admins should mint such keys.
 */
export function accessOf(p: Pick<Principal, "org" | "role" | "user">): Access {
  return { role: p.role ?? "admin", email: p.user?.email ?? null, orgKind: p.org.kind };
}

export async function datasetForPrincipal(p: Principal): Promise<Dataset> {
  return applyAccess(await loadDataset(p.orgId), accessOf(p), p.user ?? null);
}

/** Per-request memoised like `loadDatasetCached`: the layout and the page share one load and one shaping. */
export const datasetForViewer = cache(async (v: Viewer): Promise<Dataset> => {
  return applyAccess(await loadDatasetCached(v.org.id), { role: v.role, email: v.user.email, orgKind: v.org.kind }, v.user);
});

/**
 * The dashboard's person page: the viewer's dataset and the person asked for. Opening someone
 * else's page is a person-level read and is logged like `GET /people/:email` (lib/audit.ts); a
 * member's dataset knows only themselves, so nothing of theirs is ever reported.
 */
export async function personForViewer(v: Viewer, email: string): Promise<{ dataset: Dataset; person: Person | null }> {
  const dataset = await datasetForViewer(v);
  const person = findPerson(dataset, email);
  if (person && dataset.viewer?.scope !== "self") {
    let requestId: string | null = null;
    try { requestId = requestIdFrom(await headers()); } catch { /* outside a request scope (tests) */ }
    recordAccess(actorForViewer(v, requestId), "get_person", { email: person.email });
  }
  return { dataset, person };
}
