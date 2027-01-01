/**
 * Shared bits for the email tests: a recording Resend double (as a fetch implementation, and
 * installable as the global fetch for routes that do not take one), and row helpers.
 * Import classify-helpers FIRST in a test file: it pins DATABASE_URL to the `metermark_m` database.
 */
import { eq, like } from "drizzle-orm";
import { getDb, schema } from "@/db/client";

export interface ResendCall { to: string[]; subject: string; text: string; html?: string; reply_to?: string; headers?: Record<string, string>; tags?: { name: string; value: string }[]; idempotencyKey: string | null }

export function fakeResend(status = 200) {
  const calls: ResendCall[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ ...body, idempotencyKey: headers["idempotency-key"] ?? null });
    return new Response(status === 200 ? JSON.stringify({ id: `msg_${calls.length}` }) : "nope", { status });
  }) as unknown as typeof fetch;
  const real = globalThis.fetch;
  return {
    calls,
    fetchImpl,
    /** Route the process-wide fetch through the double (for routes that call deliver() without a fetchImpl). */
    install() { globalThis.fetch = fetchImpl; },
    restore() { globalThis.fetch = real; },
    subjects: () => calls.map((c) => c.subject),
  };
}

export async function sendsFor(orgId: string) {
  return getDb().select().from(schema.emailSends).where(eq(schema.emailSends.orgId, orgId));
}

export async function sendsLike(prefix: string) {
  return getDb().select().from(schema.emailSends).where(like(schema.emailSends.dedupeKey, `${prefix}%`));
}

export async function deleteUsers(emails: string[]) {
  const db = getDb();
  for (const e of emails) await db.delete(schema.users).where(eq(schema.users.email, e));
}
