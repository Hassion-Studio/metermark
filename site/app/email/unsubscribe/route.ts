/**
 * /email/unsubscribe
 *   ?u=<user>&c=<recap|nudges>&t=<hmac>   an account holder's category switch (lib/email/prefs.ts)
 *
 *   GET   a confirmation page (mail clients and link scanners fetch URLs; a click must be a person's)
 *   POST  turns it off. Also the RFC 8058 one-click target: the List-Unsubscribe-Post header points
 *         here and clients POST `List-Unsubscribe=One-Click`.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { appBaseUrl } from "@/lib/urls";
import { invalidLinkPage, unsubscribePage } from "@/lib/email/pages";
import { isOptionalCategory, preferencesUrl, setPreference, verifyPrefsToken, type OptionalCategory } from "@/lib/email/prefs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" };

interface Target { userId: string; category: OptionalCategory; action: string; prefs: string }

function parse(req: Request): Target | null {
  const url = new URL(req.url);
  const t = url.searchParams.get("t");
  const base = appBaseUrl(req);
  const u = url.searchParams.get("u") ?? "";
  const c = url.searchParams.get("c") ?? "";
  if (!isOptionalCategory(c) || !verifyPrefsToken(u, t)) return null;
  return { userId: u, category: c, action: `${base}/email/unsubscribe?u=${encodeURIComponent(u)}&c=${c}&t=${encodeURIComponent(t!)}`, prefs: preferencesUrl(base, u) };
}

const invalid = () => new Response(invalidLinkPage(), { status: 400, headers: HTML });
const page = (html: string) => new Response(html, { headers: HTML });

async function isOneClick(req: Request): Promise<boolean> {
  if (!(req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) return false;
  return (await req.text().catch(() => "")).includes("List-Unsubscribe=One-Click");
}

export async function GET(req: Request): Promise<Response> {
  const p = parse(req);
  if (!p) return invalid();
  return page(unsubscribePage({ category: p.category, done: false, action: p.action, preferencesUrl: p.prefs }));
}

export async function POST(req: Request): Promise<Response> {
  const p = parse(req);
  if (!p) return invalid();
  const user = await getDb().query.users.findFirst({ where: eq(schema.users.id, p.userId), columns: { id: true } });
  if (!user) return invalid();
  await setPreference(p.userId, p.category, false);
  // One-click clients want a 2xx and nothing else; people get the page.
  if (await isOneClick(req)) return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  return page(unsubscribePage({ category: p.category, done: true, action: p.action, preferencesUrl: p.prefs }));
}
