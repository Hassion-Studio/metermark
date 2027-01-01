/**
 * The org switcher (lib/auth/active-org.ts).
 *
 *   GET   { current, orgs: [{ id, slug, name, kind, plan, role }] } for the account menu.
 *   POST  form or JSON { org_id, returnTo } → sets the `mm_org` cookie when the viewer belongs to
 *         that org; form posts get a 303 back to `returnTo` (same-site paths only), JSON gets { ok }.
 *         An org the viewer is not in is a 403 and the cookie is left alone.
 */
import { ACTIVE_ORG_COOKIE, activeOrgCookieOptions, isOrgId } from "@/lib/auth/active-org";
import { safeReturnTo } from "@/lib/auth/dev-login";
import { seeOther } from "@/lib/auth/forms";
import { listUserOrgs } from "@/lib/auth/identity";
import { getViewer } from "@/lib/auth/viewer";
import { json } from "@/lib/team/errors";

export const runtime = "nodejs";

export async function GET() {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  const orgs = (await listUserOrgs(viewer.user.id)).map(({ org, role }) => ({ id: org.id, slug: org.slug, name: org.name, kind: org.kind, plan: org.plan, role }));
  return json({ current: viewer.org.id, orgs });
}

async function readBody(req: Request): Promise<{ orgId: unknown; returnTo: unknown; form: boolean }> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { org_id?: unknown; returnTo?: unknown } | null;
    return { orgId: body?.org_id, returnTo: body?.returnTo, form: false };
  }
  const form = await req.formData().catch(() => null);
  return { orgId: form?.get("org_id"), returnTo: form?.get("returnTo"), form: true };
}

export async function POST(req: Request) {
  const viewer = await getViewer();
  if (!viewer) return json({ error: "unauthenticated", message: "Sign in first." }, 401);
  const { orgId, returnTo, form } = await readBody(req);
  if (!isOrgId(orgId)) return json({ error: "invalid_request", message: "org_id must be an organization id." }, 400);
  const mine = (await listUserOrgs(viewer.user.id)).find((m) => m.org.id === orgId.toLowerCase());
  if (!mine) return json({ error: "forbidden", message: "You are not a member of that organization." }, 403);

  const res = form
    ? seeOther(safeReturnTo(typeof returnTo === "string" ? returnTo : null))
    : json({ ok: true, current: mine.org.id });
  res.cookies.set(ACTIVE_ORG_COOKIE, mine.org.id, activeOrgCookieOptions());
  return res;
}
