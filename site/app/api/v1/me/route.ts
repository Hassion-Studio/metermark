/**
 * /api/v1/me
 *
 *   GET     who is calling, which org, and this month's quota.
 *   DELETE  someone deletes their own account: their personal org and everything in it, then their user
 *           row; the session cookie is cleared. Whichever org is active, it is the account that goes: a
 *           member of a company org simply leaves it, and an owner of one is refused until the org is
 *           handed over or deleted on the server (`bun run delete-org`).
 */
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { MeResponse } from "@metermark/core/wire";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { getDb, schema } from "@/db/client";
import { orgQuota } from "@/lib/auth/account";
import { DEV_LOGIN_COOKIE } from "@/lib/auth/dev-login";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { NO_STORE } from "@/lib/auth/http";
import { personalSlug } from "@/lib/auth/identity";
import { authenticate } from "@/lib/auth/request";
import { companyOrgsOwnedBy, deleteAccount } from "@/lib/data/delete";
import { notifyAccountDeleted } from "@/lib/email/notify";
import { deferWork, errorResponse, HttpError } from "@/lib/http";
import { taxonomyState } from "@/lib/taxonomy/service";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(req: Request) {
  try {
    const p = await authenticate(req);
    let user: MeResponse["user"] = p.user ?? null;
    if (!user && p.userId && p.via !== "api_key") {
      const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, p.userId) });
      if (u) user = { id: u.id, email: u.email, name: u.name };
    }
    const body: MeResponse = {
      user,
      org: { id: p.org.id, slug: p.org.slug, name: p.org.name, plan: p.org.plan, kind: p.org.kind },
      role: p.role,
      quota: await orgQuota(p.org),
      profile_version: PROFILE_VERSION,
      // Where the org's label schema stands: the agent re-labels a backfill window and caches the schema from it.
      taxonomy: await taxonomyState(p.orgId).catch(() => undefined),
      ...(p.apiKey ? { key: p.apiKey } : {}),
    };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}

const SESSION_COOKIES = [SESSION_COOKIE, DEV_LOGIN_COOKIE];

function signOut(res: NextResponse): NextResponse {
  for (const name of SESSION_COOKIES) res.cookies.set({ name, value: "", path: "/", maxAge: 0 });
  return res;
}

export interface DeleteMeResponse {
  deleted: true;
  org: { id: string; slug: string; name: string; kind: "personal" | "company" };
  counts: { members: number; sessions: number; usage_days: number; api_keys: number; quota_months: number; audit_rows: number; corrections: number; classify_events: number };
}

export async function DELETE(req: Request) {
  try {
    const p = await authenticate(req);
    if (p.via === "api_key" || !p.userId) throw new HttpError(403, "forbidden", "sign in to delete your account; an API key cannot delete the account that created it");
    const db = getDb();
    const user = await db.query.users.findFirst({ where: eq(schema.users.id, p.userId) });
    if (!user) throw new HttpError(404, "not_found", "no such account");

    const owned = await companyOrgsOwnedBy(db, user.id);
    if (owned.length) {
      throw new HttpError(403, "forbidden", `you own ${owned.length === 1 ? "a company organization" : `${owned.length} company organizations`} (${owned.map((o) => o.slug).join(", ")}); make someone else an owner first, or have the server's operator delete ${owned.length === 1 ? "it" : "them"} with \`bun run delete-org\``);
    }
    // Account-scoped, not org-scoped: a person who belongs to a company org may have it active
    // (lib/auth/active-org.ts prefers it), but what they delete is their own workspace and account.
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.slug, personalSlug(user.id)) });
    if (!org || org.kind !== "personal") throw new HttpError(404, "not_found", "no personal workspace found for this account");

    const r = await deleteAccount(db, user, org);
    // The confirmation goes to the address that just left, after the response.
    deferWork(notifyAccountDeleted({ id: user.id, email: user.email, name: user.name }, org.name, { counts: r.counts }));
    const body: DeleteMeResponse = {
      deleted: true, org: r.org, counts: r.counts };
    return signOut(NextResponse.json(body, { headers: NO_STORE }));
  } catch (err) {
    return errorResponse(err);
  }
}
