/**
 * Email through Resend's HTTP API: one function, no SDK. Optional — without both variables nothing is
 * sent, and every invitation link can be copied from the team page instead.
 *
 *   RESEND_API_KEY   a key with Sending access
 *   EMAIL_FROM       the sender, on a domain verified at Resend: `Metermark <metermark@example.com>`
 */

export interface EmailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  from?: string;
  /** Extra SMTP headers (List-Unsubscribe and friends). */
  headers?: Record<string, string>;
  /** Resend tags, for its dashboard and webhooks; values are [a-zA-Z0-9_-]. */
  tags?: { name: string; value: string }[];
  /** Resend refuses a second send with the same key for 24 hours — the last line of defence behind the send log. */
  idempotencyKey?: string;
}

type Env = Record<string, string | undefined>;

export function emailConfigured(env: Env = process.env): boolean {
  return Boolean(env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim());
}

/** Sends one email; resolves to Resend's message id. Throws on a non-2xx response so callers decide whether that matters. */
export async function sendEmail(msg: EmailMessage, env: Env = process.env, fetchImpl: typeof fetch = fetch): Promise<string> {
  const key = env.RESEND_API_KEY?.trim();
  const from = msg.from ?? env.EMAIL_FROM?.trim();
  if (!key || !from) throw new Error("RESEND_API_KEY and EMAIL_FROM are not both set");
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(msg.idempotencyKey ? { "idempotency-key": msg.idempotencyKey.slice(0, 256) } : {}),
    },
    body: JSON.stringify({
      from,
      to: Array.isArray(msg.to) ? msg.to : [msg.to],
      subject: msg.subject,
      text: msg.text,
      ...(msg.html ? { html: msg.html } : {}),
      ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
      ...(msg.headers && Object.keys(msg.headers).length ? { headers: msg.headers } : {}),
      ...(msg.tags?.length ? { tags: msg.tags } : {}),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`resend ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string };
  return data.id ?? "";
}
