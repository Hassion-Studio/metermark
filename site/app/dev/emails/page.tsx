import { notFound } from "next/navigation";
import { CATALOG } from "@/lib/email/catalog";
import { previewEnabled } from "@/lib/email/preview";

export const dynamic = "force-dynamic";
export const metadata = { title: "Email previews", robots: { index: false, follow: false } };

const STATUS: Record<string, (q: Record<string, string>) => string> = {
  ok: (q) => `Sent ${q.n ?? "0"} to ${q.to ?? "you"}${q.failed && q.failed !== "0" ? ` · ${q.failed} failed (see the function logs)` : ""}. Subjects start with [Preview].`,
  email_off: () => "RESEND_API_KEY is not set on this deployment, so nothing can be sent from here.",
  rate_limited: () => "Five sends an hour. Try again later.",
  unknown_kind: () => "No email of that kind.",
};

/**
 * /dev/emails — every email in the catalog rendered with sample data, in a gallery with a live
 * frame, and a button that sends them to your own inbox. Off in production unless EMAIL_PREVIEW=1;
 * previews and local dev always have it.
 */
export default async function EmailPreviewPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!previewEnabled()) notFound();
  const raw = await searchParams;
  const q = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v[0] ?? "" : v ?? ""]));
  const status = q.send && STATUS[q.send] ? STATUS[q.send](q) : null;
  const button = { display: "inline-block", border: 0, borderRadius: 8, background: "#3b3ff2", color: "#fff", font: "600 13px Inter, -apple-system, Segoe UI, Helvetica, Arial, sans-serif", padding: "9px 14px", cursor: "pointer" } as const;

  return (
    <div style={{ display: "grid", gridTemplateColumns: "340px 1fr", height: "100vh", fontFamily: "Inter, -apple-system, Segoe UI, Helvetica, Arial, sans-serif", fontSize: 14, color: "#070607", background: "#f5f5f7" }}>
      <aside style={{ overflow: "auto", borderRight: "1px solid #e6e6ea", background: "#fff" }}>
        <h1 style={{ fontSize: 15, margin: 0, padding: "18px 20px 6px", letterSpacing: "-.2px" }}>Metermark emails · {CATALOG.length}</h1>
        <p style={{ margin: 0, padding: "0 20px 12px", color: "#6e6e73", fontSize: 12 }}>Sample data. Each one has a plain-text twin at <code>?text=1</code>.</p>
        <form method="post" action="/dev/emails/send" style={{ padding: "0 20px 14px" }}>
          <button type="submit" style={button}>Send all {CATALOG.length} to my inbox</button>
        </form>
        {status ? <p role="status" style={{ margin: "0 20px 14px", padding: "10px 12px", background: "#eef0ff", borderLeft: "3px solid #3b3ff2", borderRadius: 6, fontSize: 12, lineHeight: 1.5, color: "#3c3c43" }}>{status}</p> : null}
        <ul style={{ listStyle: "none", margin: 0, padding: "0 0 30px" }}>
          {CATALOG.map((e) => {
            const subject = e.sample().subject;
            return (
              <li key={e.kind} style={{ borderTop: "1px solid #f0f0f2" }}>
                <a href={`/dev/emails/${e.kind}`} target="mm-email-frame" style={{ display: "block", padding: "10px 20px 4px", textDecoration: "none", color: "inherit" }}>
                  <b style={{ display: "block", fontWeight: 600 }}>{e.name}</b>
                  <span style={{ display: "block", color: "#8e8e93", fontSize: 12 }}>{e.category} · to {e.to}</span>
                  <em style={{ display: "block", color: "#3c3c43", fontSize: 12, fontStyle: "normal", marginTop: 2 }}>{subject}</em>
                </a>
                <form method="post" action="/dev/emails/send" style={{ padding: "0 20px 10px" }}>
                  <input type="hidden" name="kind" value={e.kind} />
                  <button type="submit" style={{ border: 0, background: "none", padding: 0, color: "#3b3ff2", font: "600 12px Inter, -apple-system, Segoe UI, Helvetica, Arial, sans-serif", cursor: "pointer" }}>Send this one to me →</button>
                </form>
              </li>
            );
          })}
        </ul>
      </aside>
      <iframe name="mm-email-frame" title="Email preview" src={`/dev/emails/${CATALOG[0].kind}`} style={{ border: 0, width: "100%", height: "100%", background: "#f5f5f7" }} />
    </div>
  );
}
