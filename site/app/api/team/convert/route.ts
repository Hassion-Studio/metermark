/** POST /api/team/convert { name } → { org }: turn a personal workspace into a company its owner can invite people to. */
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { getViewer } from "@/lib/auth/viewer";
import { convertToCompany, normalizeCompanyName } from "@/lib/team/company";
import { json } from "@/lib/team/errors";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  if (viewer.role !== "owner") return json({ error: "forbidden", message: "Only the owner can name the company." }, 403);
  const body = (await req.json().catch(() => ({}))) as { name?: unknown };
  const name = normalizeCompanyName(body.name);
  if (!name) return json({ error: "invalid_request", message: "Enter a company name (2 to 80 characters)." }, 400);
  const db = getDb();
  const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, viewer.org.id) });
  if (!org) return json({ error: "not_found", message: "Organization not found." }, 404);
  if (org.kind === "company") return json({ error: "conflict", message: "This organization is already a company." }, 409);
  const r = await convertToCompany(org, name, db);
  return json({ org: { id: r.org.id, slug: r.org.slug, name: r.org.name, kind: r.org.kind } });
}
