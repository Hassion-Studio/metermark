/**
 * /email/preferences?u=<user>&t=<hmac>
 *   GET   the two switches (recap, reminders) for the account the link was issued to
 *   POST  saves them (form-encoded checkboxes)
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { appBaseUrl } from "@/lib/urls";
import { invalidLinkPage, preferencesPage } from "@/lib/email/pages";
import { getPreferences, OPTIONAL_CATEGORIES, setPreference, verifyPrefsToken } from "@/lib/email/prefs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" };

async function parse(req: Request): Promise<{ userId: string; email: string; action: string } | null> {
  const url = new URL(req.url);
  const u = url.searchParams.get("u") ?? "";
  const t = url.searchParams.get("t");
  if (!verifyPrefsToken(u, t)) return null;
  const user = await getDb().query.users.findFirst({ where: eq(schema.users.id, u), columns: { id: true, email: true } });
  if (!user) return null;
  return { userId: u, email: user.email, action: `${appBaseUrl(req)}/email/preferences?u=${encodeURIComponent(u)}&t=${encodeURIComponent(t!)}` };
}

export async function GET(req: Request): Promise<Response> {
  const p = await parse(req);
  if (!p) return new Response(invalidLinkPage(), { status: 400, headers: HTML });
  return new Response(preferencesPage({ prefs: await getPreferences(p.userId), action: p.action, email: p.email }), { headers: HTML });
}

export async function POST(req: Request): Promise<Response> {
  const p = await parse(req);
  if (!p) return new Response(invalidLinkPage(), { status: 400, headers: HTML });
  const form = await req.formData().catch(() => null);
  let prefs = await getPreferences(p.userId);
  for (const c of OPTIONAL_CATEGORIES) prefs = await setPreference(p.userId, c, form?.get(c) === "on");
  return new Response(preferencesPage({ prefs, action: p.action, email: p.email, saved: true }), { headers: HTML });
}
