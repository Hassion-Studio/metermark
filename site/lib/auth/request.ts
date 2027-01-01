/**
 * Authenticate an API request: an API key, else the dashboard session (or the local dev sign-in).
 *
 *   Bearer mm_…   sha256 → `api_keys` (not revoked) → org. `last_used_at` updated asynchronously.
 *                 `mm_enroll_…` is an enrollment key (keys.ts): scope `ingest`, accepted only by the
 *                 routes in INGEST_ROUTES and refused with 403 everywhere else — the read API, MCP,
 *                 key management — before any route code runs.
 *   cookie        `getViewer()`.
 *
 * Nothing here logs a token.
 */
import { and, eq, isNull } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import type { KeyScope, OrgKind, Plan, Role } from "@metermark/core/wire";
import { hashApiKey, looksLikeApiKey, scopeOfKey } from "./keys";
import { getViewer } from "./viewer";

export interface Principal {
  orgId: string;
  org: { id: string; slug: string; name: string; plan: Plan; kind: OrgKind; quotaOverride: number | null; seatCount: number };
  userId: string | null;
  /** The person behind a session/dev-bypass principal, or the creator of an API key; null when a key has none on record. */
  user?: { id: string; email: string; name: string | null } | null;
  /** Their membership role; null only for API keys with no creator on record (treated as admin by lib/data/access.ts). */
  role: Role | null;
  apiKeyId: string | null;
  via: "api_key" | "session" | "dev-bypass";
  /** `ingest` for an enrollment key (upload + classify only); absent or `full` otherwise. */
  scope?: KeyScope;
  /** The key that authenticated the call, for `me` and the agent's `whoami`. */
  apiKey?: { id: string; name: string; scope: KeyScope } | null;
}

export class AuthError extends Error {
  constructor(public status: 401 | 403, message: string) { super(message); }
}

/** Everything an enrollment key may call: the agent's upload and classify, and `me` so a machine can verify its key. */
export const INGEST_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: "POST", path: "/api/v1/sessions" },
  { method: "POST", path: "/api/v1/classify" },
  { method: "GET", path: "/api/v1/me" },
];

export const INGEST_ONLY_MESSAGE = "an enrollment key can only upload sessions and classify; use an API key or sign in for anything else";

export function ingestRouteAllows(req: Request): boolean {
  let path: string;
  try { path = new URL(req.url).pathname.replace(/\/+$/, ""); } catch { return false; }
  const method = req.method.toUpperCase();
  return INGEST_ROUTES.some((r) => r.method === method && r.path === path);
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * A key acts with the role of the person who minted it: their membership decides what person-level
 * data it may read (lib/data/access.ts). A key whose creator has since left the org stops working
 * rather than outliving their access. Keys with no creator on record (seeded before keys tracked
 * one) carry `role: null`, which the access layer treats as an admin's key.
 *
 * An enrollment key is different: it is the machine's credential, not a person's. It names nobody
 * (`userId`, `user`, `role` all null — it never reaches the access layer) and keeps working after the
 * admin who created it leaves; revoking it in Settings → Machines is how a fleet is stopped.
 */
async function viaApiKey(token: string): Promise<Principal | null> {
  const db = getDb();
  const row = await db.query.apiKeys.findFirst({ where: and(eq(schema.apiKeys.hash, hashApiKey(token)), isNull(schema.apiKeys.revokedAt)) });
  if (!row) return null;
  const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, row.orgId) });
  if (!org) return null;
  const scope = scopeOfKey(row);
  let role: Role | null = null;
  let user: Principal["user"] = null;
  if (row.userId && scope === "full") {
    const m = await db.query.memberships.findFirst({ where: and(eq(schema.memberships.orgId, org.id), eq(schema.memberships.userId, row.userId)), with: { user: true } });
    if (!m) throw new AuthError(403, "the person who created this API key is no longer a member of the organization");
    role = m.role;
    user = { id: m.user.id, email: m.user.email, name: m.user.name };
  }
  // fire-and-forget; a failed timestamp update must never fail the request
  void db.update(schema.apiKeys).set({ lastUsedAt: new Date().toISOString() }).where(eq(schema.apiKeys.id, row.id)).catch(() => {});
  return {
    orgId: org.id,
    org: { id: org.id, slug: org.slug, name: org.name, plan: org.plan, kind: org.kind, quotaOverride: org.quotaOverride, seatCount: org.seatCount },
    userId: scope === "full" ? row.userId : null, user, role, apiKeyId: row.id, via: "api_key",
    scope, apiKey: { id: row.id, name: row.name, scope },
  };
}

/**
 * Throws AuthError(401) when nobody can be identified, AuthError(403) when an enrollment key is used
 * outside INGEST_ROUTES. Never logs the token.
 */
export async function authenticate(req: Request): Promise<Principal> {
  const token = bearer(req);
  if (token && looksLikeApiKey(token)) {
    const p = await viaApiKey(token);
    if (!p) throw new AuthError(401, "invalid or revoked API key");
    if (p.scope === "ingest" && !ingestRouteAllows(req)) throw new AuthError(403, INGEST_ONLY_MESSAGE);
    return p;
  }
  if (token) throw new AuthError(401, "invalid API key");
  const viewer = await getViewer(req);
  if (viewer) {
    return { orgId: viewer.org.id, org: viewer.org, userId: viewer.user.id, user: viewer.user, role: viewer.role, apiKeyId: null, via: viewer.via, scope: "full" };
  }
  throw new AuthError(401, "unauthenticated");
}
