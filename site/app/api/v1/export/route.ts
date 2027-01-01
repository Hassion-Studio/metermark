/**
 * GET /api/v1/export — the organization's ledger as one JSON document, streamed: every session
 * and usage day the caller may see, in the Read API's shapes. Role-gated like every other read
 * (lib/data/access.ts): owners, admins and individuals get the org; a member of a company org gets
 * their own rows and nobody else's. Exporting rows of other people is written to the access log.
 *
 *   { "org": {…}, "access": {…}, "exported_at": "…", "counts": {…}, "sessions": [...], "usage_days": [...] }
 *
 * No period: an export is everything. Laptop paths and the classifier's raw blob are omitted as
 * on every other read (`sessionJson`).
 */
import { auditSink, requestIdFrom } from "@/lib/audit";
import { NO_STORE } from "@/lib/auth/http";
import { authenticate } from "@/lib/auth/request";
import { datasetForPrincipal } from "@/lib/data/access";
import { hiddenFrom, lowerEmail, ORG_VIEWER } from "@/lib/dashboard/access";
import { errorResponse } from "@/lib/http";
import { sessionJson } from "@/lib/query/service";

export const runtime = "nodejs";
export const maxDuration = 300;

const CHUNK_ROWS = 200;

/** Stream `head` and then the two arrays, a few hundred rows per chunk, without building one giant string. */
function jsonDocument(head: Record<string, unknown>, arrays: Record<string, unknown[]>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const headJson = JSON.stringify(head);
  const names = Object.keys(arrays);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(headJson.slice(0, -1)));
      for (const name of names) {
        controller.enqueue(enc.encode(`,${JSON.stringify(name)}:[`));
        const rows = arrays[name];
        for (let i = 0; i < rows.length; i += CHUNK_ROWS) {
          const part = rows.slice(i, i + CHUNK_ROWS).map((r) => JSON.stringify(r)).join(",");
          controller.enqueue(enc.encode(i === 0 ? part : `,${part}`));
        }
        controller.enqueue(enc.encode("]"));
      }
      controller.enqueue(enc.encode("}"));
      controller.close();
    },
  });
}

export async function GET(req: Request): Promise<Response> {
  try {
    const principal = await authenticate(req);
    const ds = await datasetForPrincipal(principal);
    const mine = (r: { user_email: string | null }) => !hiddenFrom(ds, r.user_email);
    const sessions = ds.sessions.filter(mine).map(sessionJson);
    const usageDays = ds.usageDays.filter(mine);

    // An export that carries anyone but the caller is a person-level read of the org.
    const self = lowerEmail(principal.user?.email);
    const others = [...sessions.map((s) => s.user_email), ...usageDays.map((u) => u.user_email)].some((e) => lowerEmail(e) !== self);
    if (others && ds.viewer?.scope !== "self") auditSink(principal, { requestId: requestIdFrom(req.headers) })("export", {});

    const head = {
      org: { id: principal.org.id, slug: principal.org.slug, name: principal.org.name, kind: principal.org.kind },
      access: ds.viewer ?? ORG_VIEWER,
      exported_at: new Date().toISOString(),
      counts: { sessions: sessions.length, usage_days: usageDays.length },
    };
    const day = head.exported_at.slice(0, 10);
    return new Response(jsonDocument(head, { sessions, usage_days: usageDays }), {
      headers: {
        ...NO_STORE,
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="metermark-${principal.org.slug}-${day}.json"`,
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
