/**
 * GET | POST | DELETE /api/v1/keys — org API keys and enrollment keys.
 * Only a person (cookie session or login JWT) may manage keys; a key cannot mint or revoke keys.
 * POST returns the plaintext once; only its sha256 is stored, and an org may mint 10 an hour (lib/ops/ratelimit.ts).
 *
 *   POST { name, scope?: "full" | "ingest" }   `ingest` mints an enrollment key (`mm_enroll_…`): owners and admins only
 *   GET  ?scope=full|ingest                     list one kind, or everything active when omitted
 *   DELETE ?id=…                                revoke; enrollment keys: owners and admins only
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { ApiKeyCreated, ApiKeySummary, KeyScope } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import type { ApiKey } from "@/db/schema";
import { isoTimestamp } from "@/lib/auth/account";
import { apiError, errorResponse, NO_STORE } from "@/lib/auth/http";
import { generateApiKey, scopeOfKey } from "@/lib/auth/keys";
import { AuthError, authenticate, type Principal } from "@/lib/auth/request";
import { deferWork } from "@/lib/defer";
import { notifyKeyCreated } from "@/lib/email/notify";
import { limits, rateLimit, rateLimitResponse } from "@/lib/ops/ratelimit";

export const runtime = "nodejs";
export const maxDuration = 300;

const Scope = z.enum(["full", "ingest"]);
const CreateBody = z.object({ name: z.string().trim().min(1).max(80), scope: Scope.default("full") });
const KeyId = z.uuid();

async function person(req: Request): Promise<Principal> {
  const p = await authenticate(req);
  if (p.via === "api_key") throw new AuthError(403, "API keys cannot manage API keys; use a signed-in session or login token");
  return p;
}

/** Enrollment keys let a whole fleet write into the org; only owners and admins hand them out or take them back. */
function requireAdmin(p: Principal, what: string): void {
  if (p.role !== "owner" && p.role !== "admin") throw new AuthError(403, `only owners and admins can ${what} enrollment keys`);
}

async function summaries(rows: ApiKey[]): Promise<ApiKeySummary[]> {
  const ids = [...new Set(rows.map((r) => r.userId).filter((id): id is string => !!id))];
  const users = ids.length ? await getDb().query.users.findMany({ where: inArray(schema.users.id, ids) }) : [];
  const email = new Map(users.map((u) => [u.id, u.email]));
  return rows.map((k) => ({
    id: k.id, name: k.name, prefix: k.prefix, scope: scopeOfKey(k), created_by: k.userId ? (email.get(k.userId) ?? null) : null,
    created_at: isoTimestamp(k.createdAt), last_used_at: k.lastUsedAt ? isoTimestamp(k.lastUsedAt) : null,
  }));
}

export async function GET(req: Request) {
  try {
    const p = await person(req);
    const want = new URL(req.url).searchParams.get("scope");
    const scope: KeyScope | null = want ? (Scope.safeParse(want).success ? (want as KeyScope) : null) : null;
    if (want && !scope) return apiError(422, "invalid_request", "scope must be full or ingest");
    const rows = await getDb().query.apiKeys.findMany({
      where: and(eq(schema.apiKeys.orgId, p.orgId), isNull(schema.apiKeys.revokedAt)),
      orderBy: desc(schema.apiKeys.createdAt),
    });
    const list = await summaries(scope ? rows.filter((r) => scopeOfKey(r) === scope) : rows);
    return NextResponse.json(list, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request) {
  try {
    const p = await person(req);
    const rl = await rateLimit(`keys:org:${p.orgId}`, limits().keysOrg);
    if (!rl.allowed) return rateLimitResponse(rl);
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return apiError(422, "invalid_request", "body must be a JSON object");
    }
    const parsed = CreateBody.safeParse(raw);
    if (!parsed.success) return apiError(422, "invalid_request", "name is required (1–80 characters); scope, if given, is full or ingest");
    if (parsed.data.scope === "ingest") requireAdmin(p, "create");
    const { key, prefix, hash, scopes } = generateApiKey(parsed.data.scope);
    const [row] = await getDb()
      .insert(schema.apiKeys)
      .values({ orgId: p.orgId, userId: p.userId, name: parsed.data.name, prefix, hash, scopes })
      .returning();
    const [summary] = await summaries([row]);
    const body: ApiKeyCreated = { ...summary, key };
    // Every new key is announced to the org's owners and admins, after the response (never the key itself).
    deferWork(notifyKeyCreated({ id: p.orgId, name: p.org.name }, { id: summary.id, name: summary.name, prefix: summary.prefix, scope: summary.scope, createdAt: summary.created_at, createdBy: summary.created_by }));
    return NextResponse.json(body, { status: 201, headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: Request) {
  try {
    const p = await person(req);
    const id = new URL(req.url).searchParams.get("id");
    if (!KeyId.safeParse(id).success) return apiError(422, "invalid_request", "id must be a key id");
    const db = getDb();
    const where = and(eq(schema.apiKeys.id, id as string), eq(schema.apiKeys.orgId, p.orgId));
    const existing = await db.query.apiKeys.findFirst({ where });
    if (!existing) return apiError(404, "not_found", "no such key in this organization");
    if (scopeOfKey(existing) === "ingest") requireAdmin(p, "revoke");
    if (!existing.revokedAt) {
      await db.update(schema.apiKeys).set({ revokedAt: new Date().toISOString() }).where(and(where, isNull(schema.apiKeys.revokedAt)));
    }
    return new NextResponse(null, { status: 204, headers: NO_STORE });
  } catch (err) {
    return errorResponse(err);
  }
}
