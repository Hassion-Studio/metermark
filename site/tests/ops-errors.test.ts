/** lib/ops/errors.ts: scrubbing, fingerprints, one row per report, one email per fingerprint per hour. */
import "./classify-helpers"; // pins DATABASE_URL before the first getDb()
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { cleanContext, fingerprintOf, opsAlertRecipients, reportError, scrub } from "@/lib/ops/errors";

function fakeResend() {
  const calls: { to: string[]; subject: string; text: string }[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "msg" }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("scrub + context", () => {
  test("blanks emails, API keys, bearer tokens, vendor secrets, and long hex", () => {
    const s = scrub("user cto@acme.example sent Bearer eyJhbGciOi.xx with key mm_live_abcDEF123 and " + "sk_" + "live_1234567890 hash 0123456789abcdef0123456789abcdef");
    expect(s).toBe("user [email] sent Bearer [token] with key [api-key] and [secret] hash [hex]");
    expect(scrub("ordinary message with org 7f3e")).toBe("ordinary message with org 7f3e");
  });

  test("keeps ids and codes, drops anything named like a secret or a body, and non-primitives", () => {
    const c = cleanContext({ status: 500, org_id: "abc", via: "api_key", ok: false, email: "x@y.z", prompt: "hi", authorization: "Bearer x", body: { a: 1 }, nested: { a: 1 }, note: "for cto@acme.example", apiKey: "mm_live_x", none: null });
    expect(c).toEqual({ status: 500, org_id: "abc", via: "api_key", ok: false, note: "for [email]", none: null });
  });

  test("fingerprints ignore digits and line numbers, not the scope or class", () => {
    const a = fingerprintOf("api.classify", { name: "TypeError", message: "row 12 failed", frame: "at f (/app/x.ts)" });
    const b = fingerprintOf("api.classify", { name: "TypeError", message: "row 99 failed", frame: "at f (/app/x.ts)" });
    const c = fingerprintOf("api.mcp", { name: "TypeError", message: "row 12 failed", frame: "at f (/app/x.ts)" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[a-f0-9]{16}$/);
  });

  test("no recipients unless set; commas split", () => {
    expect(opsAlertRecipients({})).toEqual([]);
    expect(opsAlertRecipients({ OPS_ALERT_TO: "a@x.io, b@x.io" })).toEqual(["a@x.io", "b@x.io"]);
  });
});

describe("reportError", () => {
  const scope = `test.${randomBytes(4).toString("hex")}`;

  test("writes one scrubbed row and emails the first occurrence in an hour only", async () => {
    const r = fakeResend();
    const env = { RESEND_API_KEY: "re_test", EMAIL_FROM: "Metermark <mm@example.com>", OPS_ALERT_TO: "ops@example.com", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_SHA: "abcdef0123456789" };
    const err = new Error("boom for cto@acme.example on row 7");
    const t0 = new Date("2099-08-01T10:00:00Z");

    const first = await reportError(scope, err, { status: 500, email: "leak@x.io", org_id: "org-1" }, { env, fetchImpl: r.fetchImpl, now: t0 });
    expect(first).toMatchObject({ recorded: true, alerted: true });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].to).toEqual(["ops@example.com"]);
    expect(r.calls[0].subject).toBe(`[metermark preview] ${scope}: Error`);
    expect(r.calls[0].text).toContain("boom for [email] on row 7");
    expect(r.calls[0].text).toContain(`fingerprint: ${first.fingerprint}`);
    expect(r.calls[0].text).toContain("abcdef0 (preview)");
    expect(r.calls[0].text).not.toContain("leak@x.io");

    const second = await reportError(scope, new Error("boom for cto@acme.example on row 8"), { status: 500 }, { env, fetchImpl: r.fetchImpl, now: new Date("2099-08-01T10:30:00Z") });
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second).toMatchObject({ recorded: true, alerted: false });
    expect(r.calls).toHaveLength(1);

    const later = await reportError(scope, err, {}, { env, fetchImpl: r.fetchImpl, now: new Date("2099-08-01T12:00:00Z") });
    expect(later.alerted).toBe(true);
    expect(r.calls).toHaveLength(2);

    const rows = await getDb().select().from(schema.opsErrors).where(eq(schema.opsErrors.scope, scope)).orderBy(desc(schema.opsErrors.id));
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ name: "Error", message: "boom for [email] on row 7", ctx: { status: 500, org_id: "org-1" }, release: "abcdef0", env: "preview", fingerprint: first.fingerprint });
    expect(rows[2].stack).toContain("at ");
    expect(JSON.stringify(rows)).not.toContain("leak@x.io");
    expect(JSON.stringify(rows)).not.toContain("cto@acme.example");
  });

  test("without a Resend key it records and does not email; non-Error values are fine", async () => {
    const r = fakeResend();
    const out = await reportError(scope, "a string, not an Error", {}, { env: {}, fetchImpl: r.fetchImpl, now: new Date("2099-08-02T10:00:00Z") });
    expect(out).toMatchObject({ recorded: true, alerted: false });
    expect(r.calls).toHaveLength(0);
    const [row] = await getDb().select().from(schema.opsErrors).where(eq(schema.opsErrors.fingerprint, out.fingerprint));
    expect(row).toMatchObject({ name: "string", message: "a string, not an Error", stack: null });
  });
});
