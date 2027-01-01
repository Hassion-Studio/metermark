/**
 * A Bun.serve stand-in for a Metermark server, for the agent's
 * tests. No network beyond localhost. Implements just enough of the wire contract to exercise the
 * agent: canned labels keyed by session id, a monthly quota counter (402), a per-request session cap
 * (413), a sessions upload that records what it received and rejects content-shaped fields (422),
 * and `me`.
 */
import {
  CLASSIFY_MAX_SESSIONS, FORBIDDEN_UPLOAD_FIELDS, UPLOAD_MAX_ROWS,
  type ClassifyRequest, type ClassifyResponse, type MeResponse, type Quota, type SessionsUploadRequest,
} from "@metermark/core/wire";
import type { Classification } from "@metermark/core/classify";
import type { SessionRecord, UsageDay } from "@metermark/core/schema";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import type { AuthProvider } from "../api.ts";

export interface StubOptions {
  /** Bearers the endpoint accepts — API keys. */
  tokens?: string[];
  /** Sessions per month before the endpoint answers 402 (null/undefined = unlimited). */
  quotaLimit?: number | null;
  /** Server-side cap per classify request → 413 above it. Default CLASSIFY_MAX_SESSIONS. */
  maxSessions?: number;
  /** The PROFILE_VERSION the endpoint claims to keep (default: the current one). `null` mimics an endpoint from before the field. */
  profileVersion?: number | null;
}

export interface Seen { path: string; method: string; auth: string | null; status: number; count: number }

export interface Stub {
  url: string;
  requests: Seen[];
  classifyRequests(): Seen[];
  quotaUsed: number;
  received: { sessions: SessionRecord[]; usage_days: UsageDay[] };
  /** Make the next `times` classify/sessions requests fail with `status` (after auth). */
  failNext(status: number, times?: number): void;
  /** Change what the endpoint claims to keep from now on (a site deploy, in one line). */
  setProfileVersion(v: number | null): void;
  stop(): void;
}

export const RESETS_AT = "2026-10-01T00:00:00.000Z";

export const ME: MeResponse = {
  user: { id: "u_1", email: "dev@example.com", name: "Dev" },
  org: { id: "o_1", slug: "u_1", name: "Dev (personal)", plan: "free", kind: "personal" },
  role: "owner",
  quota: { used: 12, limit: 50, resets_at: RESETS_AT },
};

export function cannedLabel(id: string): Classification {
  return {
    intent: "fix-bug", intents: [{ label: "fix-bug", share: 1 }], topics: ["stub"],
    work_relatedness: "work", work_confidence: 0.9, label: `stub label ${id.slice(0, 6)}`,
    classifier_model: "mock-1", confidence: 0.8, raw: "{}", practice: null,
  };
}

/** An AuthProvider that always presents one key. */
export const keyAuth = (key: string): AuthProvider => () => `Bearer ${key}`;

export const noSleep = async () => {};

export function startStub(o: StubOptions = {}): Stub {
  let profileVersion: number | null = o.profileVersion === undefined ? PROFILE_VERSION : o.profileVersion;
  const tokens = new Set(o.tokens ?? ["mm_test_key", "mm_live_abc"]);
  const failures: number[] = [];
  const stub: Stub = {
    url: "",
    requests: [],
    classifyRequests: () => stub.requests.filter((r) => r.path === "/api/v1/classify"),
    quotaUsed: 0,
    received: { sessions: [], usage_days: [] },
    setProfileVersion(v) { profileVersion = v; },
    failNext: (status, times = 1) => { for (let i = 0; i < times; i += 1) failures.push(status); },
    stop: () => server.stop(true),
  };
  const quota = (): Quota => ({ used: stub.quotaUsed, limit: o.quotaLimit ?? null, resets_at: RESETS_AT });

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const seen: Seen = { path, method: req.method, auth: req.headers.get("authorization"), status: 200, count: 0 };
      stub.requests.push(seen);
      const reply = (body: unknown, status = 200) => { seen.status = status; return Response.json(body, { status }); };

      if (!path.startsWith("/api/v1/")) return reply({ error: "not_found", message: "no such route" }, 404);
      const bearer = seen.auth?.startsWith("Bearer ") ? seen.auth.slice(7) : null;
      if (!bearer || !tokens.has(bearer)) return reply({ error: "unauthenticated", message: "bad bearer" }, 401);
      if (path === "/api/v1/me") return reply(ME);
      if (failures.length) { const s = failures.shift()!; return reply({ error: "internal", message: `injected ${s}` }, s); }

      if (path === "/api/v1/classify" && req.method === "POST") {
        const body = (await req.json()) as ClassifyRequest;
        seen.count = body.sessions.length;
        if (body.sessions.length > (o.maxSessions ?? CLASSIFY_MAX_SESSIONS)) return reply({ error: "too_many_sessions", message: "too many sessions" }, 413);
        if (o.quotaLimit != null && stub.quotaUsed >= o.quotaLimit) {
          return reply({ error: "quota_exceeded", message: "monthly quota reached", quota: quota() }, 402);
        }
        stub.quotaUsed += body.sessions.length;
        const res: ClassifyResponse = {
          results: body.sessions.map((s) => ({ session_id: s.record.session_id, classification: cannedLabel(s.record.session_id) })),
          model: "mock-1", quota: quota(),
        };
        return reply(res);
      }
      if (path === "/api/v1/sessions" && req.method === "POST") {
        const body = (await req.json()) as SessionsUploadRequest;
        const rows: object[] = [...(body.sessions ?? []), ...(body.usage_days ?? [])];
        if (rows.some((r) => FORBIDDEN_UPLOAD_FIELDS.some((f) => f in r))) return reply({ error: "invalid_request", message: "content-shaped field" }, 422);
        if ((body.sessions?.length ?? 0) > UPLOAD_MAX_ROWS || (body.usage_days?.length ?? 0) > UPLOAD_MAX_ROWS) return reply({ error: "invalid_request", message: "too many rows" }, 413);
        seen.count = rows.length;
        stub.received.sessions.push(...(body.sessions ?? []));
        stub.received.usage_days.push(...(body.usage_days ?? []));
        return reply({ sessions: body.sessions?.length ?? 0, usage_days: body.usage_days?.length ?? 0, ...(profileVersion === null ? {} : { profile_version: profileVersion }) });
      }
      return reply({ error: "not_found", message: "no such route" }, 404);
    },
  });
  stub.url = `http://localhost:${server.port}`;
  return stub;
}
