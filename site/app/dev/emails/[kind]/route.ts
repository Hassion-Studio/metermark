/** GET /dev/emails/<kind> — one catalog email rendered with sample data; `?text=1` for the plain-text twin. */
import { CATALOG_BY_KIND } from "@/lib/email/catalog";
import { renderEmail } from "@/lib/email/layout";
import { previewEnabled } from "@/lib/email/preview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ kind: string }> }): Promise<Response> {
  if (!previewEnabled()) return new Response("Not found", { status: 404 });
  const { kind } = await ctx.params;
  const entry = CATALOG_BY_KIND[kind];
  if (!entry) return new Response("Not found", { status: 404 });
  const msg = renderEmail(entry.sample());
  const text = new URL(req.url).searchParams.get("text") === "1";
  return new Response(text ? msg.text : msg.html, {
    headers: { "content-type": text ? "text/plain; charset=utf-8" : "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}
