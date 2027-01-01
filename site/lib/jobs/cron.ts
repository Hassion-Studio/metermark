/**
 * Cron routes accept Vercel's scheduler (Authorization: Bearer $CRON_SECRET, added by Vercel when
 * the env var exists) and nothing else. Without CRON_SECRET the routes answer 503, so a deploy
 * without the secret can never be driven by a stranger.
 */
import { timingSafeEqual } from "node:crypto";

type Env = Record<string, string | undefined>;

export type CronAuth = { ok: true } | { ok: false; status: 401 | 503; error: "unauthorized" | "not_configured" };

export function authorizeCron(req: Request, env: Env = process.env): CronAuth {
  const secret = env.CRON_SECRET?.trim();
  if (!secret) return { ok: false, status: 503, error: "not_configured" };
  const header = req.headers.get("authorization") ?? "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  const a = Buffer.from(token);
  const b = Buffer.from(secret);
  if (!token || a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true };
}

export function cronDenied(auth: Exclude<CronAuth, { ok: true }>): Response {
  return Response.json({ error: auth.error }, { status: auth.status, headers: { "cache-control": "no-store" } });
}
