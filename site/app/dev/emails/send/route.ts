/**
 * POST /dev/emails/send — sends the gallery (every catalog email, or one `kind` from the form) to the
 * signed-in viewer's own address, with a "[Preview]" subject. Only where the preview tools are open
 * (lib/email/preview.ts), only to yourself, five runs an hour. Straight through Resend: no send log,
 * no preferences. Redirects back to /dev/emails with the outcome.
 */
import { NextResponse } from "next/server";
import { getViewer } from "@/lib/auth/viewer";
import { CATALOG, CATALOG_BY_KIND } from "@/lib/email/catalog";
import { renderEmail } from "@/lib/email/layout";
import { previewEnabled, PREVIEW_SEND_SPACING_MS, sleep } from "@/lib/email/preview";
import { emailConfigured, sendEmail } from "@/lib/email/resend";
import { rateLimit } from "@/lib/ops/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request): Promise<Response> {
  if (!previewEnabled()) return new Response("Not found", { status: 404 });
  const back = (q: string) => NextResponse.redirect(new URL(`/dev/emails?${q}`, req.url), 303);
  const viewer = await getViewer();
  if (!viewer) return NextResponse.redirect(new URL(`/auth/login?returnTo=${encodeURIComponent("/dev/emails")}`, req.url), 303);
  if (!emailConfigured()) return back("send=email_off");

  const form = await req.formData().catch(() => null);
  const kind = form?.get("kind");
  const entries = typeof kind === "string" && kind ? (CATALOG_BY_KIND[kind] ? [CATALOG_BY_KIND[kind]] : []) : CATALOG;
  if (!entries.length) return back("send=unknown_kind");

  const limit = await rateLimit(`dev-emails:${viewer.user.id}`, { limit: 5, windowSeconds: 3600 });
  if (!limit.allowed) return back("send=rate_limited");

  let sent = 0;
  let failed = 0;
  for (const [i, e] of entries.entries()) {
    if (i > 0) await sleep(PREVIEW_SEND_SPACING_MS);
    const msg = renderEmail(e.sample());
    try {
      await sendEmail({ ...msg, to: viewer.user.email, subject: `[Preview] ${msg.subject}` });
      sent++;
    } catch (err) {
      failed++;
      console.error(`[email] preview send failed ${e.kind}`, { error: err instanceof Error ? err.message.slice(0, 120) : typeof err });
    }
  }
  return back(`send=ok&n=${sent}&failed=${failed}&to=${encodeURIComponent(viewer.user.email)}`);
}
