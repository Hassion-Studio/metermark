/**
 * Turning a personal workspace into a company organization, so its owner can invite people. The org
 * keeps its id, its owner, its ledger and its API keys; `kind` becomes company, and `name` and `slug`
 * change. The `u_…` slug is how personalOrg() finds a person's workspace, so it must not survive on a
 * company: the owner's next request creates a new, empty personal workspace behind it.
 */
import { eq } from "drizzle-orm";
import { schema, type Db } from "@/db/client";
import type { Org } from "@/db/schema";
import { uniqueSlugFor } from "@/lib/auth/identity";

export const COMPANY_NAME_MIN = 2;
export const COMPANY_NAME_MAX = 80;

/** Trim, collapse whitespace, bound the length; null when it is not a usable company name. */
export function normalizeCompanyName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim();
  if (s.length < COMPANY_NAME_MIN || s.length > COMPANY_NAME_MAX) return null;
  if (!/[\p{L}\p{N}]/u.test(s)) return null;
  return s;
}

export type CompanyPatch = Pick<Org, "kind" | "name" | "slug">;

/** What a personal org becomes for `name`; null when there is nothing to convert (already a company, or no usable name). */
export async function companyPatchFor(org: Pick<Org, "kind">, name: unknown, db: Db): Promise<CompanyPatch | null> {
  if (org.kind === "company") return null;
  const clean = normalizeCompanyName(name);
  if (!clean) return null;
  return { kind: "company", name: clean, slug: await uniqueSlugFor(clean, db) };
}

export async function convertToCompany(org: Org, name: unknown, db: Db): Promise<{ converted: boolean; org: Org }> {
  const patch = await companyPatchFor(org, name, db);
  if (!patch) return { converted: false, org };
  const [updated] = await db.update(schema.orgs).set(patch).where(eq(schema.orgs.id, org.id)).returning();
  return { converted: true, org: updated ?? { ...org, ...patch } };
}
